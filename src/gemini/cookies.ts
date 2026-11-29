// Read + decrypt the Gemini desktop app's Chromium cookie store (Windows, classic DPAPI).
//
// The app can hold the Cookies DB under an exclusive lock while it is active, so a live read
// isn't always possible. Strategy: retry the live read briefly to catch a free moment; on success
// cache the cookies (DPAPI-encrypted, like Chromium itself); when the DB is locked, fall back to
// the cache so GemBridge keeps working while the app is in use.
import { execFileSync } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function geminiProfileDir(): string {
  if (process.env.GEMBRIDGE_PROFILE) return process.env.GEMBRIDGE_PROFILE;
  const roaming = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  return join(roaming, "Gemini");
}

const CACHE_FILE = join(
  process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
  "gembridge",
  "cookies.dpapi",
);
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/140.0.0.0 Safari/537.36";

export interface CookieJar {
  get(name: string): string | undefined;
  has(name: string): boolean;
  header(): string;
  size: number;
}

let memCache: Map<string, string> | null = null;

function sleep(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* SharedArrayBuffer unavailable: skip the delay */
  }
}

function ps(script: string, envName: string, value: string): string {
  return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, [envName]: value },
  }).trim();
}

/** DPAPI-unprotect the AES key. Node has no DPAPI; delegate the one unwrap to PowerShell. */
function unprotectKey(localStatePath: string): Buffer {
  const raw = JSON.parse(readFileSync(localStatePath, "utf8"));
  const b64: string | undefined = raw?.os_crypt?.encrypted_key;
  if (!b64) throw new Error("Local State has no os_crypt.encrypted_key");
  const wrapped = Buffer.from(b64, "base64");
  if (wrapped.subarray(0, 5).toString("ascii") !== "DPAPI") {
    throw new Error("encrypted_key is not DPAPI-wrapped (App-Bound Encryption not supported)");
  }
  const out = ps(
    "Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String($env:GB_ENC);" +
      "$k=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null," +
      "[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Convert]::ToBase64String($k)",
    "GB_ENC",
    wrapped.subarray(5).toString("base64"),
  );
  const key = Buffer.from(out, "base64");
  if (key.length !== 32) throw new Error(`unexpected AES key length ${key.length}`);
  return key;
}

function decryptValue(key: Buffer, enc: Buffer): string | null {
  if (enc.length < 3 + 12 + 16) return null;
  const prefix = enc.subarray(0, 3).toString("ascii");
  if (prefix !== "v10" && prefix !== "v11") return null;
  const nonce = enc.subarray(3, 15);
  const tag = enc.subarray(enc.length - 16);
  const ct = enc.subarray(15, enc.length - 16);
  const d = createDecipheriv("aes-256-gcm", key, nonce);
  d.setAuthTag(tag);
  let pt: Buffer;
  try {
    pt = Buffer.concat([d.update(ct), d.final()]);
  } catch {
    return null;
  }
  // Chromium prepends a 32-byte domain hash to the plaintext value.
  return (pt.length > 32 ? pt.subarray(32) : pt).toString("utf8");
}

/** One live read of the cookie DB. Throws if the DB is locked/unreadable. */
function liveReadCookies(): Map<string, string> {
  const profile = geminiProfileDir();
  // Open the DB FIRST (cheap, no PowerShell) so a locked DB fails fast and retries stay cheap.
  const db = new DatabaseSync(join(profile, "Network", "Cookies"), { readOnly: true }); // throws if locked
  let rows: Array<{ name: string; encrypted_value: Uint8Array }>;
  try {
    rows = db
      .prepare("SELECT name, encrypted_value FROM cookies WHERE host_key LIKE '%google.com'")
      .all() as unknown as Array<{ name: string; encrypted_value: Uint8Array }>;
  } finally {
    db.close();
  }
  const key = unprotectKey(join(profile, "Local State")); // only pay the DPAPI cost on a successful read
  const jar = new Map<string, string>();
  for (const r of rows) {
    const val = decryptValue(key, Buffer.from(r.encrypted_value));
    if (val != null && !jar.has(r.name)) jar.set(r.name, val);
  }
  return jar;
}

function saveCache(jar: Map<string, string>): void {
  const b64 = Buffer.from(JSON.stringify([...jar.entries()]), "utf8").toString("base64");
  const enc = ps(
    "Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String($env:GB_DATA);" +
      "$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null," +
      "[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Convert]::ToBase64String($p)",
    "GB_DATA",
    b64,
  );
  mkdirSync(dirname(CACHE_FILE), { recursive: true });
  writeFileSync(CACHE_FILE, enc, "utf8");
}

function loadCache(): Map<string, string> | null {
  try {
    if (!existsSync(CACHE_FILE)) return null;
    const b64 = ps(
      "Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String($env:GB_ENC);" +
        "$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null," +
        "[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Convert]::ToBase64String($p)",
      "GB_ENC",
      readFileSync(CACHE_FILE, "utf8").trim(),
    );
    return new Map(JSON.parse(Buffer.from(b64, "base64").toString("utf8")));
  } catch {
    return null;
  }
}

function wrap(j: Map<string, string>): CookieJar {
  return {
    size: j.size,
    get: (n) => j.get(n),
    has: (n) => j.has(n),
    header: () => [...j.entries()].map(([k, v]) => `${k}=${v}`).join("; "),
  };
}

/** Get the cookie map: live DB when possible (and cache it), else the cached copy. */
function readCookieMap(): Map<string, string> {
  let jar: Map<string, string> | null = null;
  let lastErr: unknown;
  // A couple of quick tries catch a brief write-window; a sustained lock falls back to the cache.
  for (let i = 0; i < 2; i++) {
    try {
      jar = liveReadCookies();
      break;
    } catch (e) {
      lastErr = e;
      if (i < 1) sleep(250);
    }
  }
  if (jar && jar.has("__Secure-1PSID")) {
    memCache = jar;
    try {
      saveCache(jar);
    } catch {
      /* best-effort */
    }
    return jar;
  }
  if (jar && !jar.has("__Secure-1PSID")) {
    throw new Error("No __Secure-1PSID cookie found — sign in to the Gemini desktop app first.");
  }
  jar = memCache ?? loadCache();
  if (!jar) {
    throw new Error(
      "Could not read Gemini cookies: the Gemini desktop app is holding its cookie database " +
        "locked and no cached cookies are available yet. Let the app sit idle for a few seconds " +
        "(or close it once) so GemBridge can read and cache them, then retry. " +
        `(${(lastErr as any)?.message ?? lastErr})`,
    );
  }
  if (!jar.has("__Secure-1PSID")) {
    throw new Error("Cached cookies are invalid — let the Gemini app idle so GemBridge can re-read them.");
  }
  return jar;
}

/** Sync read (no refresh) — kept for callers that don't need freshness. */
export function readGeminiCookies(): CookieJar {
  return wrap(readCookieMap());
}

/**
 * Refresh the rotating __Secure-1PSIDTS from the long-lived __Secure-1PSID via Google's
 * RotateCookies endpoint. This keeps cached cookies valid even when the app holds the DB locked
 * (so the DB can't be re-read). Best-effort: returns true if it updated the token.
 */
async function refreshSidts(map: Map<string, string>): Promise<boolean> {
  if (!map.has("__Secure-1PSID")) return false;
  try {
    const header = [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fetch("https://accounts.google.com/RotateCookies", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": UA, Cookie: header },
      body: '[000,"-0000000000000000000"]',
      redirect: "manual",
    });
    const setCookies = (res.headers as any).getSetCookie?.() ?? [];
    for (const c of setCookies) {
      const first = c.split(";")[0];
      const eq = first.indexOf("=");
      const name = first.slice(0, eq);
      const val = first.slice(eq + 1);
      if (name === "__Secure-1PSIDTS" && val) {
        map.set(name, val);
        return true;
      }
    }
  } catch {
    /* network/endpoint change: fall back to whatever cookies we have */
  }
  return false;
}

/** Read cookies and refresh the rotating token, so auth works even while the app is locked. */
export async function readCookies(): Promise<CookieJar> {
  const map = readCookieMap();
  if (await refreshSidts(map)) {
    memCache = map;
    try {
      saveCache(map);
    } catch {
      /* best-effort */
    }
  }
  return wrap(map);
}
