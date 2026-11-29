// Google SAPISIDHASH authorization header (matches what the desktop app sends).
//   Authorization: SAPISIDHASH <ts>_<sha1(ts + " " + SAPISID + " " + origin)>  (+1P/3P variants)
import { createHash } from "node:crypto";
import type { CookieJar } from "./cookies.js";

export const ORIGIN = "https://gemini.google.com";

function hash(secret: string, origin: string, now = Date.now()): string {
  const ts = Math.floor(now / 1000).toString();
  const digest = createHash("sha1").update(`${ts} ${secret} ${origin}`).digest("hex");
  return `${ts}_${digest}`;
}

export function buildAuthHeaders(jar: CookieJar, authUser = "0"): Record<string, string> {
  const parts: string[] = [];
  const sapisid = jar.get("SAPISID");
  if (sapisid) parts.push(`SAPISIDHASH ${hash(sapisid, ORIGIN)}`);
  const p1 = jar.get("__Secure-1PAPISID");
  if (p1) parts.push(`SAPISID1PHASH ${hash(p1, ORIGIN)}`);
  const p3 = jar.get("__Secure-3PAPISID");
  if (p3) parts.push(`SAPISID3PHASH ${hash(p3, ORIGIN)}`);
  const headers: Record<string, string> = { "X-Goog-AuthUser": authUser, Origin: ORIGIN };
  if (parts.length) headers.Authorization = parts.join(" ");
  return headers;
}
