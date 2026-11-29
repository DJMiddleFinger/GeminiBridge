// Tool executor for the agent loop. Every path is JAILED to the scratch-copy root.
import { execSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export type Action =
  | { tool: "read_file"; path: string }
  | { tool: "write_file"; path: string; content: string }
  | { tool: "list_dir"; path?: string }
  | { tool: "run"; command: string }
  | { tool: "ask_claude"; question: string } // intercepted by the agent loop, not runAction
  | { tool: "finish"; summary: string };

export interface ActionResult {
  ok: boolean;
  output: string;
}

const MAX_OUT = 12000;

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

export function runAction(root: string, action: Action): ActionResult {
  try {
    switch (action.tool) {
      case "read_file": {
        const abs = jail(root, action.path);
        return { ok: true, output: clip(readFileSync(abs, "utf8")) };
      }
      case "write_file": {
        const abs = jail(root, action.path);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, action.content, "utf8");
        return { ok: true, output: `wrote ${action.content.length} chars to ${action.path}` };
      }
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
