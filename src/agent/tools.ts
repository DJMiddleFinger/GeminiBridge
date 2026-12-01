// Tool executor for the agent loop. Every path is JAILED to the scratch-copy root.
import { execSync } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export type Action =
  | { tool: "read_file"; path: string; start_line?: number }
  | { tool: "write_file"; path: string; content: string; append?: boolean }
  | { tool: "edit_file"; path: string; edits: { old: string; new: string }[] }
  | { tool: "list_dir"; path?: string }
  | { tool: "run"; command: string }
  | { tool: "ask_claude"; question: string } // intercepted by the agent loop, not runAction
  | { tool: "finish"; summary: string };

export interface ActionResult {
  ok: boolean;
  output: string;
}

const MAX_OUT = 12000;
// read_file pages: big enough for most source files in one read, and every partial read says so
// loudly (a silent 12k cut made Gemini invent the unseen half of long files).
const READ_PAGE = 40000;

function jail(root: string, p: string): string {
  const abs = resolve(root, p);
  const rootResolved = resolve(root);
  if (abs !== rootResolved && !abs.startsWith(rootResolved + sep)) {
    throw new Error(`path escapes workspace: ${p}`);
  }
  return abs;
}

function clip(s: string): string {
  return s.length > MAX_OUT ? s.slice(0, MAX_OUT) + `\n…[truncated ${s.length - MAX_OUT} chars]` : s;
}

const lineCount = (t: string) => t.split("\n").length;

function readPage(abs: string, rel: string, startLine?: number): ActionResult {
  const lines = readFileSync(abs, "utf8").split("\n");
  const total = lines.length;
  const start = Math.max(1, Math.floor(startLine ?? 1));
  if (start > total) return { ok: false, output: `${rel} has only ${total} lines` };
  let end = start - 1;
  let size = 0;
  while (end < total && (end === start - 1 || size + lines[end].length + 1 <= READ_PAGE)) {
    size += lines[end].length + 1;
    end++;
  }
  const body = lines.slice(start - 1, end).join("\n");
  if (start === 1 && end === total) {
    return { ok: true, output: `[${rel}: whole file, ${total} lines]\n${body}` };
  }
  const more =
    end < total
      ? `PARTIAL - you have NOT seen lines ${end + 1}-${total}. Read them with ` +
        `{"tool":"read_file","path":${JSON.stringify(rel)},"start_line":${end + 1}} before writing ` +
        `anything that depends on them. Never guess unseen code.`
      : "end of file";
  return { ok: true, output: `[${rel}: lines ${start}-${end} of ${total}; ${more}]\n${body}` };
}

/** Exact search/replace edits. Matching ignores CRLF vs LF; the file keeps its own line endings.
 *  Every edit must match exactly once, or nothing is written. */
function editFile(abs: string, rel: string, edits: { old: string; new: string }[]): ActionResult {
  if (!edits.length) return { ok: false, output: "edit_file had no @@OLD/@@NEW pairs; nothing written" };
  const raw = readFileSync(abs, "utf8");
  const crlf = raw.includes("\r\n");
  const norm = (t: string) => t.replace(/\r\n/g, "\n");
  const trimBlank = (t: string) => t.replace(/^\n+|\n+$/g, "");
  let text = norm(raw);
  for (const [i, e] of edits.entries()) {
    const old = trimBlank(norm(e.old));
    if (!old) return { ok: false, output: `edit ${i + 1}: @@OLD is empty; nothing written` };
    const count = text.split(old).length - 1;
    if (count !== 1) {
      const hint = count === 0
        ? "read_file that region again and copy the lines exactly (same indentation)."
        : "add 1-2 more lines of surrounding context so it is unique.";
      return {
        ok: false,
        output: `edit ${i + 1}: the @@OLD text was found ${count} times in ${rel} (must be exactly once); nothing written. ${hint}`,
      };
    }
    const at = text.indexOf(old);
    text = text.slice(0, at) + trimBlank(norm(e.new)) + text.slice(at + old.length);
  }
  writeFileSync(abs, crlf ? text.replace(/\n/g, "\r\n") : text, "utf8");
  return { ok: true, output: `applied ${edits.length} edit(s) to ${rel} (file is now ${lineCount(text)} lines)` };
}

export function runAction(root: string, action: Action): ActionResult {
  try {
    switch (action.tool) {
      case "read_file":
        return readPage(jail(root, action.path), action.path, action.start_line);
      case "write_file": {
        const abs = jail(root, action.path);
        mkdirSync(dirname(abs), { recursive: true });
        if (action.append) appendFileSync(abs, action.content, "utf8");
        else writeFileSync(abs, action.content, "utf8");
        const verb = action.append ? "appended" : "wrote";
        const now = lineCount(readFileSync(abs, "utf8"));
        return { ok: true, output: `${verb} ${action.content.length} chars to ${action.path} (file is now ${now} lines)` };
      }
      case "edit_file":
        return editFile(jail(root, action.path), action.path, action.edits);
      case "list_dir": {
        const abs = jail(root, action.path ?? ".");
        const entries = readdirSync(abs, { withFileTypes: true })
          .map((e) => (e.isDirectory() ? e.name + "/" : e.name))
          .sort();
        return { ok: true, output: clip(entries.join("\n") || "(empty)") };
      }
      case "run": {
        let out: string;
        try {
          out = execSync(action.command, {
            cwd: root, encoding: "utf8", timeout: 120000, windowsHide: true,
            maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (e: any) {
          const stdout = e?.stdout?.toString?.() ?? "";
          const stderr = e?.stderr?.toString?.() ?? "";
          return { ok: false, output: clip(`exit ${e?.status ?? "?"}\n${stdout}\n${stderr}`) };
        }
        return { ok: true, output: clip(out || "(no output)") };
      }
      case "finish":
        return { ok: true, output: action.summary };
      default:
        return { ok: false, output: `unknown tool: ${(action as any).tool}` };
    }
  } catch (e: any) {
    return { ok: false, output: `error: ${e?.message ?? String(e)}` };
  }
}

export function initialListing(root: string): string {
  const lines: string[] = [];
  const walk = (dir: string, prefix: string, depth: number) => {
    if (depth > 3) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === ".git") continue;
      const rel = prefix + e.name;
      if (e.isDirectory()) {
        lines.push(rel + "/");
        walk(join(dir, e.name), rel + "/", depth + 1);
      } else {
        lines.push(rel);
      }
    }
  };
  walk(root, "", 0);
  return clip(lines.join("\n"));
}
