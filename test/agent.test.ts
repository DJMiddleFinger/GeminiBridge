// Unit tests for the agent reply parser and file tools.  npm run build && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReply } from "../src/agent/loop.js";
import { runAction } from "../src/agent/tools.js";

test("parseReply: plain JSON action", () => {
  assert.deepEqual(parseReply('{"tool":"read_file","path":"a.lua"}').action, {
    tool: "read_file", path: "a.lua", start_line: undefined,
  });
});

test("parseReply: JSON wrapped in prose and a fence still parses", () => {
  const r = parseReply('Sure! Here is the action:\n```json\n{"tool":"run","command":"npm test"}\n```');
  assert.deepEqual(r.action, { tool: "run", command: "npm test" });
});

test("parseReply: write_file with raw @@CONTENT keeps quotes, braces and backslashes", () => {
  const body = 'local t = { a = "x\\n", b = {1, 2} }\nprint("}")\nreturn t';
  const r = parseReply(`{"tool":"write_file","path":"src/t.lua"}\n@@CONTENT\n${body}\n@@END`);
  assert.deepEqual(r.action, { tool: "write_file", path: "src/t.lua", content: body + "\n", append: false });
});

test("parseReply: write_file content inside a stray code fence is unwrapped", () => {
  const r = parseReply('{"tool":"write_file","path":"x.js"}\n@@CONTENT\n```js\nlet a = 1;\n```\n@@END');
  assert.equal((r.action as any).content, "let a = 1;\n");
});

test("parseReply: whole reply in a fence (JSON + blocks) parses", () => {
  const r = parseReply('```\n{"tool":"write_file","path":"x.js"}\n@@CONTENT\nlet a = 1;\n@@END\n```');
  assert.equal((r.action as any).content, "let a = 1;\n");
});

test("parseReply: write_file missing @@END is reported as cut off", () => {
  const r = parseReply('{"tool":"write_file","path":"x.js"}\n@@CONTENT\nlet a = 1;');
  assert.equal(r.action, undefined);
  assert.match(r.error!, /cut off/);
});

test("parseReply: legacy JSON content still works", () => {
  const r = parseReply('{"tool":"write_file","path":"x.js","content":"a\\nb"}');
  assert.equal((r.action as any).content, "a\nb");
});

test("parseReply: edit_file with two pairs", () => {
  const r = parseReply(
    '{"tool":"edit_file","path":"a.js"}\n@@OLD\nconst a = 1;\n@@NEW\nconst a = 2;\n@@OLD\nfoo();\n@@NEW\nbar();\n@@END',
  );
  assert.deepEqual(r.action, {
    tool: "edit_file", path: "a.js",
    edits: [{ old: "const a = 1;", new: "const a = 2;" }, { old: "foo();", new: "bar();" }],
  });
});

test("parseReply: edit_file without @@END is rejected", () => {
  assert.match(parseReply('{"tool":"edit_file","path":"a.js"}\n@@OLD\nx\n@@NEW\ny').error!, /@@END/);
});

test("parseReply: no JSON at all gives an error, not a crash", () => {
  assert.match(parseReply("I can't run commands, but here's what you should do...").error!, /No JSON/);
});

const ws = () => mkdtempSync(join(tmpdir(), "gembridge-test-"));

test("edit_file: replaces once, keeps CRLF, refuses ambiguous matches", () => {
  const root = ws();
  writeFileSync(join(root, "a.lua"), "local a = 1\r\nlocal b = 2\r\nlocal b = 2\r\n");
  const ok = runAction(root, { tool: "edit_file", path: "a.lua", edits: [{ old: "local a = 1", new: "local a = 9" }] });
  assert.equal(ok.ok, true);
  assert.equal(readFileSync(join(root, "a.lua"), "utf8"), "local a = 9\r\nlocal b = 2\r\nlocal b = 2\r\n");
  const dup = runAction(root, { tool: "edit_file", path: "a.lua", edits: [{ old: "local b = 2", new: "x" }] });
  assert.equal(dup.ok, false);
  assert.match(dup.output, /2 times/);
});

test("edit_file: all-or-nothing when a later edit misses", () => {
  const root = ws();
  writeFileSync(join(root, "a.js"), "one\ntwo\n");
  const r = runAction(root, {
    tool: "edit_file", path: "a.js",
    edits: [{ old: "one", new: "ONE" }, { old: "three", new: "x" }],
  });
  assert.equal(r.ok, false);
  assert.equal(readFileSync(join(root, "a.js"), "utf8"), "one\ntwo\n");
});

test("read_file: long files come back in labelled pages", () => {
  const root = ws();
  const lines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1} ${"x".repeat(20)}`);
  writeFileSync(join(root, "big.txt"), lines.join("\n"));
  const p1 = runAction(root, { tool: "read_file", path: "big.txt" });
  assert.match(p1.output, /PARTIAL/);
  const next = Number(p1.output.match(/"start_line":(\d+)/)![1]);
  const p2 = runAction(root, { tool: "read_file", path: "big.txt", start_line: next });
  assert.ok(p2.output.includes(`line ${next} `));
  assert.match(p2.output, /end of file/);
});

test("write_file append builds a file in pieces", () => {
  const root = ws();
  runAction(root, { tool: "write_file", path: "n/x.txt", content: "a\n" });
  runAction(root, { tool: "write_file", path: "n/x.txt", content: "b\n", append: true });
  assert.equal(readFileSync(join(root, "n/x.txt"), "utf8"), "a\nb\n");
});
