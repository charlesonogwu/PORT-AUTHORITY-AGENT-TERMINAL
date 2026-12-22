import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { PromptError, readHidden } from "../src/cli/prompt.js";

type FakeTty = PassThrough & { isTTY: boolean; rawModes: boolean[]; setRawMode(mode: boolean): FakeTty };

function fakeTty(isTTY = true): FakeTty {
  const input = new PassThrough() as FakeTty;
  input.isTTY = isTTY;
  input.rawModes = [];
  input.setRawMode = (mode: boolean) => {
    input.rawModes.push(mode);
    return input;
  };
  return input;
}

function capture(): { output: PassThrough; shown: () => string } {
  const output = new PassThrough();
  let text = "";
  output.on("data", (d: Buffer) => { text += d.toString("utf8"); });
  return { output, shown: () => text };
}

test("reads a line without showing what was typed", async () => {
  const input = fakeTty();
  const { output, shown } = capture();
  const answer = readHidden("Master password: ", input, output);
  input.write("se");
  input.write("cx\x7fret\r");
  assert.equal(await answer, "secret");
  assert.ok(shown().startsWith("Master password: "));
  assert.ok(!shown().includes("sec"), "typed characters are never echoed");
  assert.deepEqual(input.rawModes, [true, false], "the terminal goes back to normal");
});

test("a pasted value ends at its line break and keeps inner spaces", async () => {
  const input = fakeTty();
  const answer = readHidden("Password: ", input, capture().output);
  input.write("two words ’ok’\r\nleftover");
  assert.equal(await answer, "two words ’ok’");
});

test("Ctrl+C cancels and restores the terminal", async () => {
  const input = fakeTty();
  const answer = readHidden("Password: ", input, capture().output);
  input.write("abc\x03");
  await assert.rejects(answer, (err: unknown) => err instanceof PromptError && err.message.includes("cancelled"));
  assert.deepEqual(input.rawModes, [true, false]);
});

test("refuses to prompt when input isn't a terminal", async () => {
  await assert.rejects(readHidden("Password: ", fakeTty(false), capture().output), PromptError);
});

test("an empty answer is refused", async () => {
  const input = fakeTty();
  const answer = readHidden("Password: ", input, capture().output);
  input.write("\r");
  await assert.rejects(answer, (err: unknown) => err instanceof PromptError && err.message.includes("empty"));
});
