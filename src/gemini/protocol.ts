// Build + parse the gemini.google.com batchexecute (StreamGenerate) RPC. Pure, no I/O.
// Verified empirically against the live endpoint.

export interface Conversation {
  conversationId: string; // c_...
  responseId: string; // r_...
  choiceId: string; // rc_...
}

export interface ChatReply {
  text: string;
  conversation: Conversation;
}

/** f.req body: [null, "[[prompt], null, <context|null>]"] */
export function buildFReq(prompt: string, conversation?: Conversation): string {
  const context = conversation
    ? [conversation.conversationId, conversation.responseId, conversation.choiceId]
    : null;
  const inner = JSON.stringify([[prompt], null, context]);
  return JSON.stringify([null, inner]);
}

/**
 * Parse a StreamGenerate response. The body is a `)]}'`-guarded, length-prefixed stream of
 * JSON arrays; the chat payload is a `wrb.fr` chunk whose [2] is an escaped JSON string with
 * candidates at [4] and conversation ids at [1].
 */
export function parseStreamGenerate(raw: string): ChatReply {
  // The response is a stream of cumulative snapshots; the LAST valid chat chunk is the complete
  // answer. Earlier chunks hold partial text, so we must not return on the first match.
  let last: ChatReply | undefined;
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("[")) continue;
    let outer: unknown;
    try {
      outer = JSON.parse(t);
    } catch {
      continue;
    }
    if (!Array.isArray(outer)) continue;
    for (const chunk of outer) {
      if (!Array.isArray(chunk) || chunk[0] !== "wrb.fr" || typeof chunk[2] !== "string") continue;
      let body: any;
      try {
        body = JSON.parse(chunk[2]);
      } catch {
        continue;
      }
      const candidates = body?.[4];
      const meta = body?.[1];
      if (Array.isArray(candidates) && candidates[0] && Array.isArray(meta)) {
        const cand = candidates[0];
        const text = cand?.[1]?.[0];
        if (typeof text === "string") {
          last = {
            text,
            conversation: { conversationId: meta[0], responseId: meta[1], choiceId: cand[0] },
          };
        }
      }
    }
  }
  if (!last) throw new Error("could not parse a chat reply from StreamGenerate response");
  return last;
}
