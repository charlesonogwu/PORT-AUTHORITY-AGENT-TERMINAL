import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveShot } from "../src/core/pagecontrol.js";

const dirs: string[] = [];
after(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });
const png = (tail: string): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tail)]);

test("a screenshot is saved as a .png, and may replace an earlier one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "portpilot-shot-"));
  dirs.push(dir);
  const path = join(dir, "page.PNG");
  await saveShot(path, png("first"));
  await saveShot(path, png("second"));
  assert.deepEqual(await readFile(path), png("second"));
});

test("a screenshot never replaces another kind of file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "portpilot-shot-"));
  dirs.push(dir);
  await assert.rejects(saveShot(join(dir, ".bashrc"), png("x")), /must end in \.png/);
  const disguised = join(dir, "notes.png");
  for (const content of ["plain text, not a picture", "", "abc"]) {
    await writeFile(disguised, content);
    await assert.rejects(saveShot(disguised, png("x")), /isn't a PNG/);
    assert.equal(await readFile(disguised, "utf8"), content);
  }
  await assert.rejects(saveShot(join(dir, "missing", "a.png"), png("x")));
});
