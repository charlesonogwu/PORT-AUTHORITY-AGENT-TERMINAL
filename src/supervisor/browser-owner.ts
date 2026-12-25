import { describePortHolder } from "../core/browsers.js";
import type { ChromeAttachVerdict, LaunchResult } from "../core/chrome.js";
import type { Lane } from "../core/lane.js";
import { laneBrowser, nowIso } from "../core/lane.js";
import type {
  SupervisorCloseRequest,
  SupervisorCloseResult,
  SupervisorHandlers,
  SupervisorLaunchRequest,
  SupervisorLaunchResult,
} from "./protocol.js";

export interface BrowserOwnerDependencies {
  supervisorId: string;
  getLane(id: string): Promise<Lane | undefined>;
  check(lane: Lane, signal?: AbortSignal): Promise<ChromeAttachVerdict>;
  launch(lane: Lane, request: SupervisorLaunchRequest): Promise<LaunchResult>;
  /** Cheap test for "the launched browser has opened its debug port". Without it, every retry runs a full check. */
  isListening?(port: number): Promise<boolean>;
  persist(lane: Lane): Promise<void>;
  close(lane: Lane): Promise<boolean>;
  verifyAttempts?: number;
  verifyDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  operationTimeoutMs?: number;
}

function withIdentity(lane: Lane, args: {
  supervisorId: string;
  state: Lane["browserState"];
  pid?: number;
  startedAt?: string;
  clearIdentity?: boolean;
  replaceStartedAt?: boolean;
}): Lane {
  const status = args.state === "active"
    ? "active"
    : args.state === "crashed"
      ? "stale"
      : args.state === "closed"
        ? "reserved"
        : lane.status;
  const updated: Lane = {
    ...lane,
    status,
    browserState: args.state,
    supervisorId: args.supervisorId,
    lastSeen: nowIso(),
    ...(args.pid !== undefined ? { pid: args.pid, browserPid: args.pid } : {}),
    ...(args.startedAt !== undefined ? { browserStartedAt: args.startedAt } : {}),
  };
  if (args.clearIdentity) {
    delete updated.pid;
    delete updated.browserPid;
    delete updated.browserStartedAt;
  } else if (args.replaceStartedAt && args.startedAt === undefined) {
    delete updated.browserStartedAt;
  }
  return updated;
}

export function createBrowserOwner(deps: BrowserOwnerDependencies): SupervisorHandlers {
  const laneLocks = new Map<string, Promise<void>>();

  async function withLaneLock<T>(laneId: string, operation: () => Promise<T>): Promise<T> {
    const previous = laneLocks.get(laneId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    laneLocks.set(laneId, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (laneLocks.get(laneId) === tail) laneLocks.delete(laneId);
    }
  }

  async function requireLane(id: string): Promise<Lane> {
    const lane = await deps.getLane(id);
    if (!lane) throw new Error(`lane not found: ${id}`);
    if (lane.status === "released") throw new Error(`lane is released: ${id}`);
    return lane;
  }

  return {
    async launch(request: SupervisorLaunchRequest): Promise<SupervisorLaunchResult> {
      return withLaneLock(request.laneId, async () => {
        const lane = await requireLane(request.laneId);
        const controller = new AbortController();
        const timer = setTimeout(
          () => controller.abort(new Error("browser launch verification deadline exceeded")),
          deps.operationTimeoutMs ?? 12_000,
        );
        timer.unref?.();
        let spawnedPid: number | undefined;
        let launchStarted = false;
        const startedAt = nowIso();
        const waitForRetry = async (ms: number): Promise<void> => {
          if (deps.sleep) {
            await deps.sleep(ms);
            controller.signal.throwIfAborted();
            return;
          }
          await new Promise<void>((resolve, reject) => {
            if (controller.signal.aborted) {
              reject(controller.signal.reason);
              return;
            }
            const onAbort = () => {
              clearTimeout(delay);
              reject(controller.signal.reason);
            };
            const delay = setTimeout(() => {
              controller.signal.removeEventListener("abort", onAbort);
              resolve();
            }, ms);
            controller.signal.addEventListener("abort", onAbort, { once: true });
          });
        };
        try {
          controller.signal.throwIfAborted();
          const verdict = await deps.check(lane, controller.signal);
          controller.signal.throwIfAborted();
          if (verdict.kind === "safe-attach") {
            const pid = verdict.observation.pid;
            await deps.persist(withIdentity(lane, {
              supervisorId: deps.supervisorId,
              state: "active",
              ...(pid !== undefined ? { pid } : {}),
              startedAt: verdict.observation.processStartedAt,
              replaceStartedAt: true,
            }));
            return { laneId: lane.id, ...(pid !== undefined ? { pid } : {}), reused: true };
          }
          if (verdict.kind !== "safe-free") {
            const holder = describePortHolder(verdict);
            throw new Error(`unsafe to launch lane ${lane.id}: ${verdict.kind}${holder ? `; ${holder}` : ""}`);
          }

          await deps.persist(withIdentity(lane, {
            supervisorId: deps.supervisorId,
            state: "starting",
            startedAt,
            clearIdentity: true,
          }));
          launchStarted = true;
          controller.signal.throwIfAborted();
          const result = await deps.launch(lane, request);
          spawnedPid = result.pid;
          let verified: ChromeAttachVerdict | undefined;
          // The deadline above ends the wait: polling a closed port is quick, so a count would give up first.
          const attempts = deps.verifyAttempts ?? Number.POSITIVE_INFINITY;
          for (let attempt = 0; attempt < attempts; attempt += 1) {
            controller.signal.throwIfAborted();
            // A check scans every port and process. Hold it until the port is open: earlier it can only
            // say "not yet", and a scan that straddles the opening can miss who opened it.
            if (!deps.isListening || !lane.chromeDebugPort || await deps.isListening(lane.chromeDebugPort)) {
              verified = await deps.check(lane, controller.signal);
              controller.signal.throwIfAborted();
              if (verified.kind === "safe-attach") break;
              if (verified.kind !== "safe-free") throw new Error(`launched browser failed identity verification: ${verified.kind}`);
            }
            if (attempt + 1 < attempts) await waitForRetry(deps.verifyDelayMs ?? 100);
          }
          if (!verified || verified.kind !== "safe-attach") {
            throw new Error(`launched browser did not become attachable on port ${lane.chromeDebugPort}`);
          }
          const verifiedPid = verified.observation.pid;
          if (laneBrowser(lane) !== "firefox" && result.pid !== undefined && verifiedPid !== undefined && result.pid !== verifiedPid) {
            throw new Error(`launched browser pid mismatch: spawned ${result.pid}, observed ${verifiedPid}`);
          }
          const pid = verifiedPid ?? result.pid;
          await deps.persist(withIdentity(lane, {
            supervisorId: deps.supervisorId,
            state: "active",
            ...(pid !== undefined ? { pid } : {}),
            startedAt: verified.observation.processStartedAt,
            replaceStartedAt: true,
          }));
          return {
            laneId: lane.id,
            ...(pid !== undefined ? { pid } : {}),
            reused: false,
            command: { binary: result.binary, args: result.args },
            mode: result.mode,
          };
        } catch (error) {
          if (launchStarted && (spawnedPid !== undefined || !controller.signal.aborted)) {
            await deps.persist(withIdentity(lane, {
              supervisorId: deps.supervisorId,
              state: spawnedPid !== undefined ? "recoverable" : "crashed",
              ...(spawnedPid !== undefined ? { pid: spawnedPid } : {}),
              clearIdentity: spawnedPid === undefined,
              replaceStartedAt: true,
            }));
          }
          throw error;
        } finally {
          clearTimeout(timer);
        }
      });
    },

    async close(request: SupervisorCloseRequest): Promise<SupervisorCloseResult> {
      return withLaneLock(request.laneId, async () => {
        const lane = await requireLane(request.laneId);
        const closed = await deps.close(lane);
        await deps.persist(withIdentity(lane, {
          supervisorId: deps.supervisorId,
          state: "closed",
          clearIdentity: true,
        }));
        return { laneId: lane.id, closed };
      });
    },
  };
}
