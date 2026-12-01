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

/** Index of the Gem id in the inner f.req array (captured from gemini.google.com/gem/<id>,
 *  2026-12-01: the web app sends a 99-slot array with the Gem id at [19]). */
export const GEM_SLOT = 19;

/** f.req body: [null, "[[prompt], null, <context|null>, ..., <gemId at 19>]"] */
export function buildFReq(prompt: string, conversation?: Conversation, gemId?: string): string {
  const context = conversation
    ? [conversation.conversationId, conversation.responseId, conversation.choiceId]
    : null;
  const innerArr: unknown[] = [[prompt], null, context];
  if (gemId) {
    while (innerArr.length < GEM_SLOT) innerArr.push(null);
    innerArr[GEM_SLOT] = gemId;
  }
  return JSON.stringify([null, JSON.stringify(innerArr)]);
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
  let errCode: unknown;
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
      if (Array.isArray(chunk) && chunk[0] === "wrb.fr" && chunk[2] == null && chunk[5] != null) {
        errCode = chunk[5]; // server-side error status, e.g. [13] or [8] (quota)
      }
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
  if (!last) {
    const detail = errCode !== undefined
      ? `server error status ${JSON.stringify(errCode)}`
      : `response began: ${JSON.stringify(raw.slice(0, 160))}`;
    throw new Error(`could not parse a chat reply from StreamGenerate response (${detail})`);
  }
  return last;
}
