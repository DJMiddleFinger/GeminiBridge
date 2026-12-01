// Headless Gemini web client: cookies -> token scrape -> StreamGenerate -> parse, with
// conversation continuity and a re-init retry on auth/parse failure.
import { randomUUID } from "node:crypto";
import { readCookies, type CookieJar } from "./cookies.js";
import { buildAuthHeaders, ORIGIN } from "./auth.js";
import { buildFReq, parseStreamGenerate, type ChatReply, type Conversation } from "./protocol.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/140.0.0.0 Safari/537.36";
const APP_URL = ORIGIN + "/app";
const GEN_URL =
  ORIGIN + "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";

// OPT-IN since 2026-12-01 (see MODEL_PICK below). Model selector header, captured from the Gemini desktop app's own traffic with
// "Deeper analysis" (4 Neon) + Thinking level High selected. In this `x-goog-ext-525001261-jspb`
// value: field 5 = model code ("e6fa609c3fa255c0" = Neon) and field 16 = thinking level
// (2 = High on the Low/Med/High = 0/1/2 scale). The build label (bl) is filled per session.
// This makes GemBridge default to Neon + High reasoning regardless of the app's current picker.
//   Override: env GEMBRIDGE_MODEL_HEADER='<raw jspb value>'.
//   Disable (use the account/app default): env GEMBRIDGE_NO_MODEL_HEADER=1.
//   Named per-model overrides may be added to MODEL_HEADERS and chosen via the `model` arg.
// Thinking level: 0=Low, 1=Medium (default), 2=High. Higher = deeper reasoning but much slower.
const THINK_LEVEL = (() => {
  const t = Number.parseInt(process.env.GEMBRIDGE_THINKING ?? "1", 10);
  return t === 0 || t === 1 || t === 2 ? t : 1;
})();
const NEON_HIGH = (bl: string) => {
  // Full chat-send selector (Neon): field 7=0, field 11=2 ("model explicitly selected" — WITHOUT
  // this the server falls back to Auto), field 14/15 = 3,<level> (thinking), with a live timestamp.
  const now = Date.now();
  const sec = Math.floor(now / 1000);
  const nanos = (now % 1000) * 1_000_000;
  return (
    `[1,null,null,null,"e6fa609c3fa255c0",null,"en",0,[4,33,22,5,6,8,16,19,20,38],` +
    `null,null,2,null,null,3,${THINK_LEVEL},"8D27F904-CFD4-4D90-94E8-646B97CDA267",["${bl}"],null,` +
    `[[24,703800000],[${sec},${nanos}],"America/New_York"],null,null,null,null,null,null,null,"America/New_York"]`
  );
};
const MODEL_HEADERS: Record<string, string> = {};

// 2026-12-01: Gemini web started refusing EVERY explicit model pick from GemBridge (even the
// exact header the web app sends): the web app's request also carries an anti-abuse token that a
// headless client can't make. So by default no model header is sent and the account's default
// model answers. Opt back in with GEMBRIDGE_NEON=1 (Neon + thinking level) or
// GEMBRIDGE_MODEL_HEADER='<raw jspb>'; if Google lifts the restriction they work again.
const MODEL_PICK = process.env.GEMBRIDGE_NO_MODEL_HEADER !== "1" &&
  (process.env.GEMBRIDGE_NEON === "1" || !!process.env.GEMBRIDGE_MODEL_HEADER);

// The Gemini web app's canned failure replies. They arrive as a normal chat answer, so without
// this check they were handed to Claude as if Gemini had answered.
export const CANNED_FAILURE =
  /^(?:I'm having a hard time fulfilling your request|Something went wrong|Sorry, something went wrong|I encountered an error|I seem to be encountering an error|I'm not able to help with that right now)/i;
export const isCannedFailure = (t: string) => t.length < 300 && CANNED_FAILURE.test(t.trim());

// Every chat goes to the "GemBridge" Gem, whose standing instructions (docs/gem-instructions.md)
// keep Gemini in the bridge's reply format on every turn. Override with GEMBRIDGE_GEM_ID=<id>;
// GEMBRIDGE_NO_GEM=1 talks to plain Gemini. If the Gem is unreachable (e.g. deleted), a new chat
// falls back to plain Gemini on its last attempt.
const GEM_ID =
  process.env.GEMBRIDGE_NO_GEM === "1" ? undefined : process.env.GEMBRIDGE_GEM_ID || "6524b2ed55e3";

interface Session {
  jar: CookieJar;
  cookieHeader: string;
  at: string;
  bl: string;
  fsid: string | null;
}

export class GeminiClient {
  private session?: Session;
  private reqid = Math.floor(Math.random() * 900000) + 100000;

  private async initSession(): Promise<Session> {
    const jar = await readCookies();
    const cookieHeader = jar.header();
    const res = await fetch(APP_URL, {
      headers: { "User-Agent": UA, Cookie: cookieHeader, "X-Goog-AuthUser": "0" },
      redirect: "follow",
    });
    const html = await res.text();
    if (res.status !== 200) throw new Error(`GET /app failed: HTTP ${res.status}`);
    const grab = (re: RegExp) => html.match(re)?.[1] ?? null;
    const at = grab(/"SNlM0e":"(.*?)"/);
    const bl = grab(/"cfb2h":"(.*?)"/);
    const fsid = grab(/"FdrFJe":"(.*?)"/);
    if (!at) {
      throw new Error(
        "Not authenticated: no SNlM0e token on /app. Sign in to the Gemini desktop app.",
      );
    }
    this.session = {
      jar,
      cookieHeader,
      at,
      bl: bl ?? "boq_gemini-web-uiserver_20261125.05_p0",
      fsid,
    };
    return this.session;
  }

  private async session_(): Promise<Session> {
    return this.session ?? (await this.initSession());
  }

  private async post(
    s: Session, prompt: string, conversation?: Conversation, model?: string, gemId?: string, pick = MODEL_PICK,
  ) {
    const url = new URL(GEN_URL);
    url.searchParams.set("bl", s.bl);
    if (s.fsid) url.searchParams.set("f.sid", s.fsid);
    url.searchParams.set("hl", "en");
    url.searchParams.set("_reqid", String((this.reqid += 100000)));
    url.searchParams.set("rt", "c");

    const body = new URLSearchParams({ "f.req": buildFReq(prompt, conversation, gemId), at: s.at });
    const headers: Record<string, string> = {
      "User-Agent": UA,
      Cookie: s.cookieHeader,
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      Referer: APP_URL,
      ...buildAuthHeaders(s.jar),
    };
    const named = model ? MODEL_HEADERS[model] : undefined;
    if (pick || named) {
      headers["x-goog-ext-525001261-jspb"] = named || process.env.GEMBRIDGE_MODEL_HEADER || NEON_HIGH(s.bl);
      // The companion headers the web app sends with a model pick (captured 2026-12-01): a
      // per-request client id plus three feature flags.
      headers["x-goog-ext-525005358-jspb"] = `["${randomUUID().toUpperCase()}",1]`;
      headers["x-goog-ext-73010989-jspb"] = "[0]";
      headers["x-goog-ext-73010990-jspb"] = "[0,0,0]";
    }
    return fetch(url, { method: "POST", headers, body: body.toString() });
  }

  /** Ask Gemini. Pass `conversation` to continue a thread. Retries with a fresh session and a
   *  growing pause: most "could not parse" failures are transient (rate limits, rotating cookie). */
  async ask(prompt: string, conversation?: Conversation, model?: string): Promise<ChatReply> {
    const pauses = [0, 3000, 8000];
    let lastErr: unknown;
    for (const [i, pause] of pauses.entries()) {
      if (pause) await new Promise((r) => setTimeout(r, pause));
      // The last try drops the extras that can make Gemini refuse: the model pick always, and the
      // Gem for a NEW chat (a continued chat has to stay in the Gem it started in).
      const last = i === pauses.length - 1;
      const gem = last && !conversation ? undefined : GEM_ID;
      try {
        const s = await this.session_();
        const res = await this.post(s, prompt, conversation, model, gem, last ? false : MODEL_PICK);
        const text = await res.text();
        if (res.status !== 200) throw new Error(`StreamGenerate HTTP ${res.status}`);
        const reply = parseStreamGenerate(text);
        if (isCannedFailure(reply.text)) {
          throw new Error(`Gemini returned its canned failure reply: "${reply.text.trim()}"`);
        }
        return reply;
      } catch (err: any) {
        lastErr = err;
        process.stderr.write(`gembridge: ask failed (${err?.message ?? err}); retrying\n`);
        this.session = undefined; // force a fresh token scrape on retry
      }
    }
    throw lastErr;
  }
}
