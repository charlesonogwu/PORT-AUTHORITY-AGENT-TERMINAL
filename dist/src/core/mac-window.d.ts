import { Lane } from "./lane.js";
/**
 * Makes each session's Chrome recognisable on macOS.
 *
 * Every lane there is a copy of the same app: one Dock icon, one name, and
 * windows Chrome opens at the same default spot, so several sessions look like
 * one window. Each lane gets its own colour and its own place on screen.
 *
 * All of it is launch switches. Profile files are never edited, so saved
 * sign-ins are untouched.
 */
/** Theme seeds ("r,g,b"), ordered so neighbouring debug ports look different. */
export declare const SESSION_COLORS: readonly string[];
/** Launch switches for one lane's window on macOS. */
export declare function macWindowArgs(lane: Lane): string[];
