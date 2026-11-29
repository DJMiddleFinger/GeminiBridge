# Gemini desktop app — protocol notes

Reverse-engineering notes for the headless client. **Observed** = established by evidence;
**TODO/capture** = must be confirmed by a live network capture (Phase 1).

## App identity (observed, REA + filesystem)
- `C:\Users\stlaq\AppData\Local\Google\Gemini\app-1.21.1\Gemini.exe` — Electron app.
- JS shell `...\resources\app.asar`: 756 files, 16 JS modules, 144 IPC ops, ~65 contextBridge
  members, native addon `src/gemini_native.node`.
- Loads **`https://gemini.google.com/app`**; sign-in via `accounts.google.com`. Chat logic is the
  remote web app (only 1 static network call in the shell).
- Electron fuses on `Gemini.exe`: `RunAsNode`=off, `EnableNodeCliInspectArguments`=off (no
  main-process `--inspect`), `EnableCookieEncryption`=on, `OnlyLoadAppFromAsar`=on,
  `EnableEmbeddedAsarIntegrityValidation`=on. Shell references `remote-debugging-port` /
  `remote-debugging-pipe` (renderer CDP likely reachable for capture).

## Auth (observed: scheme; TODO: exact cookies)
- Google **SAPISIDHASH** scheme. Header shape:
  `Authorization: SAPISIDHASH <unix_seconds>_<sha1(<unix_seconds> + " " + <SAPISID> + " " + <origin>)>`
  with `origin = https://gemini.google.com`. Google variants also seen:
  `SAPISID1PHASH` (uses `__Secure-1PAPISID`) and `SAPISID3PHASH` (uses `__Secure-3PAPISID`) —
  confirm which the app sends.
- `X-Goog-AuthUser: <account index>` selects the signed-in account.
- Cookie store: `%APPDATA%\Gemini\Network\Cookies` (SQLite, values AES-256-GCM, `v10`/`v11`
  prefix). Key: `%APPDATA%\Gemini\Local State` → `os_crypt.encrypted_key` (base64, strip `DPAPI`
  prefix, then DPAPI `Unprotect`). **TODO/capture:** confirm plain DPAPI (not App-Bound
  Encryption). Key session cookies: `__Secure-1PSID`, `__Secure-1PSIDTS` (rotates — must refresh),
  `__Secure-1PSIDCC`, `SAPISID`, `__Secure-1PAPISID`.

## Chat RPC (TODO/capture — Phase 1)
Expected flow (confirm all specifics with a capture of one real prompt):
1. `GET https://gemini.google.com/app` with cookies → scrape `SNlM0e` (the `at` anti-CSRF token)
   and `cfb2h` (the `bl` build label) from the inlined `WIZ_global_data`.
2. `POST https://gemini.google.com/_/BardChatUi/data/batchexecute`
   - query: `rpcids=<StreamGenerate id>`, `bl=<cfb2h>`, `_reqid=<n>`, `rt=c`, `f.sid=...`
   - body (form): `f.req=<url-encoded nested JSON array with the prompt + continuity ids>`,
     `at=<SNlM0e>`
   - headers: cookies, `Authorization` (SAPISIDHASH), `X-Goog-AuthUser`,
     `Content-Type: application/x-www-form-urlencoded;charset=UTF-8`, `Origin`, `Referer`.
3. Response: chunked `)]}'`-guarded, length-prefixed JSON frames. Reply text + continuity ids
   `[conversation_id, response_id, choice_id]` are nested/escaped inside. **Capture real
   fixtures** → `docs/fixtures/` (scrub tokens) for `protocol.ts` unit tests.

### Open questions for capture
- Exact `rpcids` value and the `f.req` array layout (prompt position, model selector, image/file
  fields).
- How the model is chosen (query param vs. a field in `f.req`).
- Streaming framing details and where the final vs. partial text lives.
- `__Secure-1PSIDTS` refresh endpoint + cadence.

## Model selection (verified)
- The model is chosen by the `x-goog-ext-525001261-jspb` request header on StreamGenerate.
  Confirmed empirically: a malformed value (`["gemini-2.5-flash"]`) shortened the 200 response to
  an error-sized body, so the header is parsed; a plausible value kept a normal response.
- The correct per-model value is an opaque, version-specific token generated in the gstatic web
  bundle — it is NOT the model id string, is not present in `/app`, and the response does not echo
  the model, so values cannot be derived or verified blindly.
- Model ids present in `/app` (2026-11): gemini-2.0-flash, gemini-2.5-flash (+preview variants),
  gemini-3-flash-preview, gemini-3-pro-image*, gemini-3.1-flash-image*, gemini-4-argon, gemini-4-carbon.
- Practical selection: GemBridge inherits the model selected in the Gemini desktop app (account
  default). To wire explicit per-model override, capture the header value from DevTools → Network
  while that model is selected and add it to `MODEL_HEADERS` in `src/gemini/client.ts`.

### Wired (2026-11)
- MODEL_HEADERS now maps `argon`/`gemini-4-argon` → `[1,null,null,null,"OgIIBg"]` and
  `carbon`/`gemini-4-carbon` → `[1,null,null,null,"OgIICg"]`, the app's own per-model codes
  (decode to model indices 6 and 10) in the server-accepted header format.
- Not programmatically verified to switch models: the response omits a model marker and its
  metadata (e.g. sentiment scores) varies per request, so argon vs argon already differ. An
  unrecognized value falls back to the account default (argon). Verified only that each value
  yields a valid (non-error) response. For a verified value, capture the header from the app.

### Correction (entitlement)
- Earlier note wired argon/carbon from /app codes — WRONG: once the config is unescaped, both
  gemini-4-argon and gemini-4-carbon sit under `upsell_MODE_CATEGORY_ULTRA` (i.e. Ultra upsell,
  not entitled on this account). Upsell categories present: FAST, PRO, ULTRA.
- Entitled chat model ids seen (non-upsell): gemini-2.0-flash, gemini-2.5-flash (+preview variants),
  gemini-3-flash-preview. These do not expose a stable `["sc","<code>"]` selection code in /app.
- Decision: MODEL_HEADERS is empty; GemBridge uses the account default model (what the app uses).
  Explicit override remains a documented extension point requiring a captured, entitled header.

### Model selection — final finding (from app screenshot + probes)
- The user's entitled models are "Everyday help" = gemini-4 **Hydrogen** (fast) and "Deeper analysis"
  = gemini-4 **Neon** (thinking), each with a Thinking level (Low/Medium/High). argon/carbon are the
  Ultra tier above (upsell). Hydrogen/Neon are NOT in the static /app HTML (dynamic picker).
- Header code format decoded: `x-goog-ext-525001261-jspb` = `[1,null,null,null,"<code>"]`, where
  <code> = base64 of protobuf {7:{1:<index>}} i.e. bytes [0x3a,0x02,0x08,<index>] (argon=6, carbon=10).
- Probe result: constructing codes for indices 1–10 and sending them from this client did NOT switch
  behavior — all fell back to the app-selected model (Neon/thinking), and the response has no model
  marker to verify. So model choice is server-side per account, set by the APP picker.
- Conclusion: GemBridge sends no model header; it inherits the model + thinking level chosen in the
  Gemini desktop app. MODEL_HEADERS stays empty; the `model` arg is a documented no-op extension point.

### Model default + autonomy (2026-11-29)
- Captured the real model selector from the app's network log (chromium --log-net-log). The
  `x-goog-ext-525001261-jspb` value is `[1,null,null,null,"<modelCode>",null,"en",...,3,<level>,"<uuid>",["<bl>"],...]`.
  Field 5 = model code ("e6fa609c3fa255c0" = Neon). Field ~16 = thinking level (0/1/2 = Low/Med/High).
  GemBridge now defaults to Neon + High (level 2) — see NEON_HIGH in src/gemini/client.ts. Override
  with GEMBRIDGE_MODEL_HEADER, disable with GEMBRIDGE_NO_MODEL_HEADER=1.
- Agent gained mode:"branch" (git worktree + real branch gembridge/<id> + self-run tests) and an
  ask_claude callback (pause → gemini_agent_reply → resume). gemini_agent_result blocks <=55s and
  polls. gemini_ask prepends a format-compliance preamble.

### Cookie lock resilience (2026-11-29)
- The Gemini app can hold its Cookies DB (Roaming\Gemini\Network\Cookies) under an exclusive lock
  while running; node:sqlite readOnly, copyFileSync, shared-read, immutable URI, and esentutl /y all
  fail (JET_errFileAccessDenied) with no non-admin workaround at that moment.
- cookies.ts now: tries the live read twice (catches brief windows); on success caches the cookies
  DPAPI-encrypted at %LOCALAPPDATA%\gembridge\cookies.dpapi; when the DB is locked, falls back to the
  cache. GemBridge thus keeps working while the app is in use. The cache refreshes whenever the DB is
  readable (app idle/closed). Staleness risk: __Secure-1PSIDTS rotates; a very stale cache may need a
  fresh read (let the app idle once). Fallback read cost is one-time per server session.

### Model default fix (field 11) — 2026-11-29
- The earlier NEON_HIGH used a stripped header with field 11 = null, so the server treated the
  model as NOT explicitly selected and fell back to Auto (visible in the app's conversation list).
- Fix: send the full chat-send selector with field 7=0 and field 11=2 ("explicitly selected"),
  plus a live timestamp. Verified: a trivial prompt went from ~3s (Auto) to ~25-42s (Neon High
  deep reasoning), confirming the header now forces the model.
- Thinking level is field 15 (0=Low,1=Med,2=High), tunable via env GEMBRIDGE_THINKING (default 2).
  High reasoning is slow on every call; lower it for faster responses.

### Cookie auto-refresh + Medium default (2026-11-29)
- Default thinking level is now Medium (GEMBRIDGE_THINKING=1); High was ~25-42s/call (sometimes
  stale-retry inflated), Medium ~6-15s. Tunable 0/1/2.
- Staleness SOLVED: the cached __Secure-1PSIDTS expires (~hour) and /app does NOT refresh it (only
  __Secure-1PSIDCC). But POST https://accounts.google.com/RotateCookies with body
  '[000,"-0000000000000000000"]' and the current cookies returns a fresh __Secure-1PSIDTS via
  Set-Cookie (200). cookies.ts readCookies() now calls this on each session init, updating the jar
  + cache, so auth works even while the app holds the DB locked. Requires the long-lived
  __Secure-1PSID (months), which is in the cache.
