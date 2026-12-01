// Agent loop: Gemini is the brain; we execute one action per turn in the workspace and feed the
// result back. The loop is RESUMABLE: when Gemini emits `ask_claude` it pauses, and the host
// resumes it with Claude's answer. In branch mode the agent edits real files on a git branch and
// can run the project's tests/build itself.
//
// Reply format: one JSON action object, then (for write_file / edit_file) the file text as RAW
// marker blocks — never inside the JSON. Asking a chat model to JSON-escape a whole source file
// was the main reason it broke format or never managed to write.
import { type GeminiClient, isCannedFailure } from "../gemini/client.js";
import type { Conversation } from "../gemini/protocol.js";
import { type Action, initialListing, runAction } from "./tools.js";
import type { Workspace } from "./workspace.js";

export interface AgentOptions {
  model?: string;
  timeoutMin: number;
  maxIterations: number;
  branchMode: boolean;
}

export type AgentStatus = "running" | "waiting_for_claude" | "done";

const TOOLS = `ACTIONS (exactly one per reply):
{"tool":"list_dir","path":"."}
{"tool":"read_file","path":"relative/path"}   (add "start_line":N to read the next page of a long file)
{"tool":"edit_file","path":"relative/path"}   then @@OLD / @@NEW pairs and @@END (see below)
{"tool":"write_file","path":"relative/path"}  then @@CONTENT, the whole file, @@END (add "append":true to add to the end)
{"tool":"run","command":"shell command, run in the project root (npm, npx tsc, pytest... are installed)"}
{"tool":"ask_claude","question":"only when you are genuinely blocked or need a decision"}
{"tool":"finish","summary":"what you changed, and anything you could not do or verify"}`;

const FORMAT = `REPLY FORMAT. A program parses your reply; a human never reads it. Anything else is rejected.
1. The first line is the JSON action object. No greeting, no explanation, no markdown, no code fences.
2. File text NEVER goes inside the JSON. It follows the JSON as raw, unescaped text between marker lines:

{"tool":"edit_file","path":"src/app.js"}
@@OLD
const limit = 10;
@@NEW
const limit = 25;
@@END

{"tool":"write_file","path":"src/util.lua"}
@@CONTENT
local M = {}
return M
@@END

3. edit_file: each @@OLD is copied exactly from the file (same indentation), occurs exactly once,
   and holds only the lines that change plus 1-2 lines of context. Several @@OLD/@@NEW pairs may
   come before the one @@END. Use edit_file for existing files and write_file for new files.
4. Very long new files: write_file the first ~400 lines, then add the rest with "append":true.
5. Only use code you have actually read. If a read_file result says PARTIAL, read the rest first.`;

const INSTRUCTIONS =
  `We are running a text protocol, not a chat. You do NOT execute anything yourself: you output ` +
  `the next action, and a separate execution engine (a program with full file and shell access to ` +
  `the project) performs it and sends you the result. Never say you cannot run commands or access ` +
  `files; just output the action. Work autonomously: read files and run tests rather than asking. ` +
  `Verify your work with the project's build/tests before you finish.\n\n${TOOLS}\n\n${FORMAT}`;

const REMINDER =
  `Reply with ONE action: the JSON object on the first line, then @@ blocks only for edit_file / ` +
  `write_file. No prose, no code fences.`;

// Sent at the END of every turn, not just the first: in a long job the first message's protocol
// scrolls far back and Gemini drifts into chat style. The last thing it reads wins.
const RULES = `[PROTOCOL - applies to this reply and every reply]
- First line: exactly ONE JSON action object. No prose, no markdown, no code fences.
- File text never goes inside the JSON. write_file: @@CONTENT / whole file / @@END. edit_file: @@OLD / exact old lines / @@NEW / new lines (pairs may repeat) / @@END.
- @@OLD is copied exactly from the file and occurs once. Only use code you have actually read.
- Tools: list_dir, read_file ("start_line"), edit_file, write_file ("append"), run, ask_claude, finish.`;

const MARKER = /^@@(CONTENT|OLD|NEW|END)\s*$/;
const FENCE_LINE = /^\s*```[\w-]*\s*$/;

export interface ParsedReply {
  action?: Action;
  error?: string; // what to tell Gemini when the reply is unusable
}

function findJsonAction(text: string): Record<string, unknown> | null {
  const tryParse = (s: string) => {
    try {
      const o = JSON.parse(s.trim());
      if (o && typeof o === "object" && typeof (o as any).tool === "string") return o as Record<string, unknown>;
    } catch {
      /* ignore */
    }
    return null;
  };
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    const o = tryParse(m[1]);
    if (o) return o;
  }
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        const o = tryParse(text.slice(start, i + 1));
        if (o) return o;
        break;
      }
    }
  }
  return null;
}

/** Drop one code fence wrapped around a block's text (models like to add them). */
function unfence(lines: string[]): string[] {
  let a = 0, b = lines.length;
  while (a < b && !lines[a].trim()) a++;
  while (b > a && !lines[b - 1].trim()) b--;
  if (b - a >= 2 && FENCE_LINE.test(lines[a]) && /^\s*```\s*$/.test(lines[b - 1])) {
    return lines.slice(a + 1, b - 1);
  }
  return lines;
}

/** Parse one Gemini reply into an action, or explain exactly what was wrong with it. */
export function parseReply(text: string): ParsedReply {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const firstMarker = lines.findIndex((l) => MARKER.test(l));
  const header = (firstMarker < 0 ? lines : lines.slice(0, firstMarker)).join("\n");
  const obj = findJsonAction(header) ?? (firstMarker < 0 ? null : findJsonAction(text));
  if (!obj) return { error: "No JSON action object found in your reply." };
  const tool = obj.tool as string;
  const path = typeof obj.path === "string" ? obj.path : undefined;

  if (tool === "write_file") {
    if (!path) return { error: 'write_file needs a "path".' };
    if (typeof obj.content === "string") {
      return { action: { tool, path, content: obj.content, append: obj.append === true } };
    }
    const open = lines.findIndex((l) => /^@@CONTENT\s*$/.test(l));
    if (open < 0) return { error: "write_file must be followed by @@CONTENT, the file text, and @@END on its own line." };
    let close = -1;
    for (let i = lines.length - 1; i > open; i--) if (/^@@END\s*$/.test(lines[i])) { close = i; break; }
    if (close < 0) {
      return {
        error:
          "Your write_file had @@CONTENT but no closing @@END line, so the reply was probably cut off by " +
          "the output limit and nothing was written. Write the first ~400 lines with @@END, then add " +
          'the rest with {"tool":"write_file","path":...,"append":true}.',
      };
    }
    let content = unfence(lines.slice(open + 1, close)).join("\n");
    if (content && !content.endsWith("\n")) content += "\n";
    return { action: { tool, path, content, append: obj.append === true } };
  }

  if (tool === "edit_file") {
    if (!path) return { error: 'edit_file needs a "path".' };
    if (firstMarker < 0) return { error: "edit_file must be followed by @@OLD / @@NEW pairs and a final @@END." };
    const edits: { old: string; new: string }[] = [];
    let mode: "OLD" | "NEW" | null = null;
    let buf: string[] = [];
    let old: string | null = null;
    let ended = false;
    const flush = () => {
      const body = unfence(buf).join("\n");
      if (mode === "OLD") old = body;
      else if (mode === "NEW") {
        if (old !== null) edits.push({ old, new: body });
        old = null;
      }
      buf = [];
    };
    for (const l of lines.slice(firstMarker)) {
      const m = l.match(MARKER);
      if (!m) { if (mode) buf.push(l); continue; }
      flush();
      if (m[1] === "END") { ended = true; break; }
      if (m[1] === "CONTENT") return { error: "edit_file uses @@OLD/@@NEW blocks; @@CONTENT is only for write_file." };
      if (m[1] === "OLD" && mode === "OLD") return { error: "Two @@OLD blocks in a row; every @@OLD needs its @@NEW." };
      if (m[1] === "NEW" && mode !== "OLD") return { error: "@@NEW must come right after an @@OLD block." };
      mode = m[1] as "OLD" | "NEW";
    }
    if (!ended) return { error: "edit_file is missing its final @@END line (the reply may have been cut off); nothing was changed." };
    if (old !== null) return { error: "The last @@OLD has no @@NEW." };
    if (!edits.length) return { error: "edit_file had no complete @@OLD/@@NEW pair." };
    return { action: { tool, path, edits } };
  }

  if (tool === "read_file") {
    if (!path) return { error: 'read_file needs a "path".' };
    const sl = Number(obj.start_line);
    return { action: { tool, path, start_line: Number.isFinite(sl) && sl > 0 ? sl : undefined } };
  }
  if (tool === "list_dir") return { action: { tool, path } };
  if (tool === "run") {
    return typeof obj.command === "string" ? { action: { tool, command: obj.command } } : { error: 'run needs a "command".' };
  }
  if (tool === "ask_claude") return { action: { tool, question: String(obj.question ?? "") } };
  if (tool === "finish") return { action: { tool, summary: String(obj.summary ?? "") } };
  return { error: `Unknown tool "${tool}".` };
}

/** Back-compat helper: the action in a reply, or null. */
export function extractAction(text: string): Action | null {
  return parseReply(text).action ?? null;
}

/** A resumable agent run. Call run(firstMessage); if status becomes "waiting_for_claude", read
 *  pendingQuestion and later call resume(answer). */
export class AgentSession {
  conversation?: Conversation;
  iterations = 0;
  actions: string[] = [];
  summary = "";
  timedOut = false;
  status: AgentStatus = "running";
  pendingQuestion?: string;
  private parseFails = 0;
  private cannedFails = 0;
  private readonly deadline: number;

  constructor(
    private readonly client: GeminiClient,
    private readonly ws: Workspace,
    private readonly opts: AgentOptions,
  ) {
    this.deadline = Date.now() + opts.timeoutMin * 60_000;
  }

  firstMessage(task: string): string {
    const note = this.opts.branchMode
      ? "You are editing the REAL project files on a dedicated git branch; your changes are kept and committed. Run the project's tests/build to verify before finishing."
      : "You are editing a disposable copy; your changes are returned to Claude as a diff for review. You may still run tests/builds here to verify your work.";
    return (
      `${INSTRUCTIONS}\n\n${note}\n\nTASK (from Claude):\n${task}\n\nProject files:\n` +
      `${initialListing(this.ws.copy)}\n\nBegin. ${REMINDER}`
    );
  }

  async run(message: string): Promise<void> {
    this.status = "running";
    this.pendingQuestion = undefined;
    while (this.iterations < this.opts.maxIterations) {
      if (Date.now() > this.deadline) {
        this.timedOut = true;
        break;
      }
      const reply = await this.client.ask(message, this.conversation, this.opts.model);
      this.conversation = reply.conversation;

      // Normally caught (and retried) inside client.ask; kept as a second line of defence.
      if (isCannedFailure(reply.text)) {
        if (++this.cannedFails > 3) {
          this.summary = `(Gemini kept replying with an error message) Last reply:\n${reply.text.slice(0, 500)}`;
          break;
        }
        await new Promise((r) => setTimeout(r, 4000 * this.cannedFails));
        continue; // resend the same message
      }
      this.cannedFails = 0;

      const parsed = parseReply(reply.text);
      if (!parsed.action) {
        if (++this.parseFails >= 5) {
          this.summary = `(agent did not follow the action protocol) Last reply:\n${reply.text.slice(0, 1500)}`;
          break;
        }
        message =
          `FORMAT ERROR, nothing was executed: ${parsed.error}\n\n${FORMAT}\n\n` +
          `Send the action again in this format. ${REMINDER}`;
        continue;
      }
      this.parseFails = 0;
      const action = parsed.action;
      this.iterations++;
      this.actions.push(action.tool + ("path" in action && action.path ? ` ${action.path}` : ""));
      if (action.tool === "finish") {
        this.summary = action.summary;
        break;
      }
      if (action.tool === "ask_claude") {
        this.pendingQuestion = action.question || "(no question text)";
        this.status = "waiting_for_claude";
        return; // suspend; host surfaces the question and later calls resume()
      }
      const result = runAction(this.ws.copy, action);
      message =
        `Result of ${action.tool} (ok=${result.ok}):\n${result.output}\n\n` +
        `Continue the task, or finish if done and verified.\n\n${RULES}`;
    }
    if (!this.summary) {
      this.summary = this.timedOut ? "(timed out before finishing)" : "(stopped at max iterations)";
    }
    this.status = "done";
  }

  resume(answer: string): Promise<void> {
    return this.run(`Claude answered your question:\n${answer}\n\nContinue the task.\n\n${RULES}`);
  }
}
