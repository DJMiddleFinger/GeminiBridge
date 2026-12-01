// Unit tests for the pure protocol functions.  npm run build && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildFReq, parseStreamGenerate } from "../src/gemini/protocol.js";

test("buildFReq: first message has null context", () => {
  const freq = buildFReq("hello");
  const [outerNull, inner] = JSON.parse(freq);
  assert.equal(outerNull, null);
  assert.deepEqual(JSON.parse(inner), [["hello"], null, null]);
});

test("buildFReq: continuation carries conversation ids", () => {
  const freq = buildFReq("again", { conversationId: "c_1", responseId: "r_1", choiceId: "rc_1" });
  const inner = JSON.parse(JSON.parse(freq)[1]);
  assert.deepEqual(inner, [["again"], null, ["c_1", "r_1", "rc_1"]]);
});

test("buildFReq: Gem id goes in slot 19; no Gem keeps the short array", () => {
  const inner = JSON.parse(JSON.parse(buildFReq("hi", undefined, "6524b2ed55e3"))[1]);
  assert.equal(inner.length, 20);
  assert.equal(inner[19], "6524b2ed55e3");
  assert.deepEqual(inner[0], ["hi"]);
  assert.equal(JSON.parse(JSON.parse(buildFReq("hi"))[1]).length, 3);
});

test("parseStreamGenerate: extracts text + conversation ids", () => {
  const body: any[] = [];
  body[1] = ["c_abc", "r_def"];
  body[4] = [["rc_test", ["Hello there"]]];
  const outer = [["wrb.fr", "GenId", JSON.stringify(body)]];
  const raw = `)]}'\n\n${JSON.stringify(outer).length}\n${JSON.stringify(outer)}\n`;
  const reply = parseStreamGenerate(raw);
  assert.equal(reply.text, "Hello there");
  assert.deepEqual(reply.conversation, {
    conversationId: "c_abc",
    responseId: "r_def",
    choiceId: "rc_test",
  });
});

test("parseStreamGenerate: returns the LAST (complete) streamed chunk, not a partial", () => {
  const mk = (text: string) => {
    const body: any[] = [];
    body[1] = ["c_abc", "r_def"];
    body[4] = [["rc_test", [text]]];
    return `${JSON.stringify([["wrb.fr", "GenId", JSON.stringify(body)]])}`;
  };
  // partial chunk first, full chunk second (cumulative stream)
  const raw = `)]}'\n\n10\n${mk('{"')}\n55\n${mk('{"tool":"finish","summary":"done"}')}\n`;
  const reply = parseStreamGenerate(raw);
  assert.equal(reply.text, '{"tool":"finish","summary":"done"}');
});

test("parseStreamGenerate: throws on unparseable body", () => {
  assert.throws(() => parseStreamGenerate(")]}'\n\n4\n[[\"e\",1]]\n"));
});
