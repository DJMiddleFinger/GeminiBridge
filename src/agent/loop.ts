// Agent loop: Gemini is the brain; we execute one JSON action per turn in the workspace and feed
// the result back. The loop is RESUMABLE: when Gemini emits `ask_claude` it pauses, and the host
// resumes it with Claude's answer (connector B). In branch mode the agent edits real files on a
// git branch and can run the project's tests/build itself.
import type { GeminiClient } from "../gemini/client.js";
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

const TOOLS = `Tools (choose exactly one per reply):
{"tool":"list_dir","path":"."}
{"tool":"read_file","path":"relative/path"}
{"tool":"write_file","path":"relative/path","content":"ENTIRE new file content"}
{"tool":"run","command":"shell command; runs in the project root. Installed tools (npm, npx tsc, jest, pytest, etc.) are available — USE them to build and test your work."}
{"tool":"ask_claude","question":"ask Claude when you are blocked, need a decision, or lack context you cannot get from the files"}
{"tool":"finish","summary":"what you changed and anything you could not do or verify"}`;

const INSTRUCTIONS =
  `We are running a text protocol, not a normal chat. You do NOT run or execute anything yourself. ` +
  `You OUTPUT the next action as a JSON object; a separate execution engine (a program with full ` +
  `file and shell access to the project) performs it and returns the result. Never say you cannot ` +
  `run commands — just output the JSON and the engine does the work. Work autonomously: prefer ` +
  `reading files and running tests over asking, and only use ask_claude when you are genuinely ` +
  `blocked. Verify your work by running the project's build/tests before you finish.\n\n` +
  TOOLS +
  `\n\nProtocol rules: every reply is exactly ONE JSON object and nothing else (no prose, no ` +
  `markdown, no backticks). Paths are relative to the project root. write_file replaces the whole ` +
  `file, so read it first when you need current content. Finish only after the work is verified.\n\n` +
  `Example:\n` +
  `you> {"tool":"read_file","path":"src/app.js"}\n` +
  `engine> ok=true\\n<file contents>\n` +
  `you> {"tool":"write_file","path":"src/app.js","content":"<new full contents>"}\n` +
  `engine> ok=true\\nwrote 812 chars to src/app.js\n` +
  `you> {"tool":"run","command":"npm test"}\n` +
  `engine> ok=true\\nAll tests passed\n` +
  `you> {"tool":"finish","summary":"Fixed X in src/app.js; npm test passes."}`;

const REMINDER = `Reply with ONLY one JSON action object (no prose/backticks), e.g. {"tool":"read_file","path":"README.md"}`;

/** Find a JSON object with a string `tool` field anywhere in the text. */
export function extractAction(text: string): Action | null {
  const tryParse = (s: string): Action | null => {
    try {
      const o = JSON.parse(s.trim());
      if (o && typeof o === "object" && typeof (o as any).tool === "string") return o as Action;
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
      `${INSTRUCTIONS}\n\n${note}\n\nTASK:\n${task}\n\nProject files:\n` +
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
      const action = extractAction(reply.text);
      if (!action) {
        if (++this.parseFails >= 4) {
          this.summary = `(agent did not follow the action protocol) Last reply:\n${reply.text.slice(0, 1500)}`;
          break;
        }
        message = `No JSON action found in your reply. ${REMINDER}\n\n${TOOLS}`;
        continue;
      }
      this.parseFails = 0;
      this.iterations++;
      this.actions.push(action.tool + ("path" in action && action.path ? ` ${action.path}` : ""));
      if (action.tool === "finish") {
        this.summary = action.summary;
        break;
      }
      if (action.tool === "ask_claude") {
        this.pendingQuestion = (action as any).question || "(no question text)";
        this.status = "waiting_for_claude";
        return; // suspend; host surfaces the question and later calls resume()
      }
      const result = runAction(this.ws.copy, action);
      message =
        `Result of ${action.tool} (ok=${result.ok}):\n${result.output}\n\n` +
        `Continue the task, or finish if done and verified. ${REMINDER}`;
    }
    if (!this.summary) {
      this.summary = this.timedOut ? "(timed out before finishing)" : "(stopped at max iterations)";
    }
    this.status = "done";
  }

  resume(answer: string): Promise<void> {
    return this.run(
      `Claude answered your question:\n${answer}\n\nContinue the task. ${REMINDER}`,
    );
  }
}
