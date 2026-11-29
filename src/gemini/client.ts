// Headless Gemini web client: cookies -> token scrape -> StreamGenerate -> parse, with
// conversation continuity and a re-init retry on auth/parse failure.
import { readCookies, type CookieJar } from "./cookies.js";
import { buildAuthHeaders, ORIGIN } from "./auth.js";
import { buildFReq, parseStreamGenerate, type ChatReply, type Conversation } from "./protocol.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/140.0.0.0 Safari/537.36";
const APP_URL = ORIGIN + "/app";
const GEN_URL =
  ORIGIN + "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";

// Default model selector header, captured from the Gemini desktop app's own traffic with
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

  private async post(s: Session, prompt: string, conversation?: Conversation, model?: string) {
    const url = new URL(GEN_URL);
    url.searchParams.set("bl", s.bl);
    if (s.fsid) url.searchParams.set("f.sid", s.fsid);
    url.searchParams.set("hl", "en");
    url.searchParams.set("_reqid", String((this.reqid += 100000)));
    url.searchParams.set("rt", "c");

    const body = new URLSearchParams({ "f.req": buildFReq(prompt, conversation), at: s.at });
    const headers: Record<string, string> = {
      "User-Agent": UA,
      Cookie: s.cookieHeader,
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      Referer: APP_URL,
      ...buildAuthHeaders(s.jar),
    };
    if (process.env.GEMBRIDGE_NO_MODEL_HEADER !== "1") {
      headers["x-goog-ext-525001261-jspb"] =
        (model && MODEL_HEADERS[model]) || process.env.GEMBRIDGE_MODEL_HEADER || NEON_HIGH(s.bl);
    }
    return fetch(url, { method: "POST", headers, body: body.toString() });
  }

  /** Ask Gemini. Pass `conversation` to continue a thread. Re-inits once on failure. */
  async ask(prompt: string, conversation?: Conversation, model?: string): Promise<ChatReply> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const s = await this.session_();
      try {
        const res = await this.post(s, prompt, conversation, model);
        const text = await res.text();
        if (res.status !== 200) throw new Error(`StreamGenerate HTTP ${res.status}`);
        return parseStreamGenerate(text);
      } catch (err) {
        this.session = undefined; // force a fresh token scrape on retry
        if (attempt === 1) throw err;
      }
    }
    throw new Error("unreachable");
  }
}
