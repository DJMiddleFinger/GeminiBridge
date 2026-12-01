// GemBridge MCP server (stdio). Exposes Gemini as a subagent to Claude Code.
// IMPORTANT: stdout is the MCP channel — never write to it. Logs go to stderr only.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GeminiClient } from "./gemini/client.js";
import { AgentSession } from "./agent/loop.js";
import {
  cleanupWorkspace, diffWorkspace, finalizeBranch, makeBranchWorkspace, makeWorkspace,
  type Workspace,
} from "./agent/workspace.js";

const MAX_DIFF_CHARS = 60000;
const client = new GeminiClient();

// "Skill" preamble: makes Gemini understand it is answering Claude through an automated bridge and
// reply in the exact requested format. Prepended to gemini_ask prompts.
const GEMINI_PREAMBLE =
  "[System: You are Gemini, answering through an automated bridge for Claude, an AI coding " +
  "assistant. A PROGRAM parses your reply, not a human. Obey the requested output format EXACTLY: " +
  "if asked for a single word, a number, JSON, or code, return ONLY that — no preamble, no " +
  "explanation, no pleasantries, and no markdown code fences unless they were requested. Do not ask " +
  "clarifying questions; if something is ambiguous, make a sensible assumption and answer directly.]\n\n";
// Repeated at the END too: on long prompts (pasted files) the opening instruction gets lost and
// Gemini drifts back to chat style. The last thing it reads wins.
const GEMINI_CLOSER =
  "\n\n[End of Claude's request. Reply now in exactly the format it asked for, and nothing else.]";

interface Job {
  id: string;
  task: string;
  folder: string;
  ws: Workspace;
  session: AgentSession;
  started: number;
  ended?: number;
  error?: string;
  running: boolean; // true while a run/resume segment is executing
  promise: Promise<void>; // resolves when the current segment ends (paused or done)
}
const jobs = new Map<string, Job>();

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });

/** Run one segment of an agent session (initial run or a resume) in the background. */
function runSegment(job: Job, exec: () => Promise<void>): void {
  job.running = true;
  job.promise = (async () => {
    try {
      await exec();
    } catch (e: any) {
      job.error = e?.message ?? String(e);
      job.session.status = "done";
    } finally {
      job.running = false;
      if (job.session.status === "done") job.ended = Date.now();
    }
  })();
}

const server = new McpServer({ name: "gembridge", version: "0.1.0" });

server.registerTool(
  "gemini_ask",
  {
    description:
      "Ask Google Gemini a question headlessly and return its answer. Read-only: Gemini only " +
      "sees what is in `prompt`, so include all needed context. Great for second opinions, " +
      "reviewing pasted code, explanations, or its very large context window. Never include secrets.",
    inputSchema: {
      prompt: z.string(),
      model: z.string().optional().describe("Optional model override; omit to use the Neon-High default."),
    },
  },
  async ({ prompt, model }) => {
    try {
      const reply = await client.ask(GEMINI_PREAMBLE + prompt + GEMINI_CLOSER, undefined, model);
      return text(reply.text);
    } catch (e: any) {
      return text(`Error: ${e?.message ?? String(e)}`);
    }
  },
);

server.registerTool(
  "gemini_agent_start",
  {
    description:
      "Start Gemini as an autonomous coding agent on a task. mode 'diff' (default) works in a " +
      "SCRATCH COPY and returns a reviewable diff (your files are untouched). mode 'branch' works " +
      "on a real git branch gembridge/<id> (via a worktree, so your current branch is untouched), " +
      "applies and commits its changes, and can run the project's tests/build itself (node_modules " +
      "is linked in) — use it for autonomous work you'll review as a branch. The agent can also call " +
      "back with a question (see gemini_agent_result → gemini_agent_reply). Returns a job_id; then " +
      "poll gemini_agent_result. Secret-looking files (.env, keys) are excluded in diff mode. Give a " +
      "complete, self-contained brief; never put secrets in `task`.",
    inputSchema: {
      task: z.string(),
      folder: z.string(),
      mode: z.enum(["diff", "branch"]).optional().describe("'diff' (scratch copy, default) or 'branch' (real git branch + self-test)."),
      model: z.string().optional().describe("Optional model override; omit to use the Neon-High default."),
      timeout_min: z.number().int().positive().max(120).optional(),
      max_iterations: z.number().int().positive().max(100).optional(),
    },
  },
  async ({ task, folder, mode, model, timeout_min, max_iterations }) => {
    const branchMode = mode === "branch";
    let ws: Workspace;
    try {
      ws = branchMode ? makeBranchWorkspace(folder, task) : makeWorkspace(folder, task);
    } catch (e: any) {
      return text(`Error: could not create ${branchMode ? "branch worktree" : "scratch copy"} (${e?.message ?? e})`);
    }
    const session = new AgentSession(client, ws, {
      model,
      timeoutMin: timeout_min ?? 30,
      maxIterations: max_iterations ?? 40,
      branchMode,
    });
    const job: Job = {
      id: ws.jobId, task, folder: ws.original, ws, session,
      started: Date.now(), running: false, promise: Promise.resolve(),
    };
    jobs.set(job.id, job);
    runSegment(job, () => session.run(session.firstMessage(task)));
    const where = branchMode
      ? `branch: ${ws.branch}\nworktree: ${ws.copy}`
      : `files copied: ${ws.filesCopied}\nscratch copy: ${ws.copy}`;
    return text(
      `job_id: ${job.id}\nmode: ${ws.mode}\nmodel: ${model ?? "(Neon-High default)"}\n${where}\n` +
        `Call gemini_agent_result("${job.id}") to wait for it.`,
    );
  },
);

server.registerTool(
  "gemini_agent_result",
  {
    description:
      "Wait up to wait_sec for a Gemini agent job, then return its status and result. If the agent " +
      "asked Claude a question, this returns the question — answer it with gemini_agent_reply. When " +
      "done: diff mode returns a unified diff to review/apply; branch mode reports the committed " +
      "branch and its diff. If still running, call again.",
    inputSchema: { job_id: z.string(), wait_sec: z.number().int().min(0).max(1200).optional() },
  },
  async ({ job_id, wait_sec }) => {
    const job = jobs.get(job_id);
    if (!job) return text(`Error: unknown job_id ${job_id}`);
    if (job.running) {
      // Cap the block well under typical MCP client timeouts (~60s): if it is not done in time,
      // return "running" and let the caller poll again.
      const waitMs = Math.min(wait_sec ?? 45, 55) * 1000;
      const timer = new Promise<void>((r) => setTimeout(r, waitMs));
      await Promise.race([job.promise, timer]);
    }
    const elapsed = Math.round(((job.ended ?? Date.now()) - job.started) / 1000);
    if (job.running) return text(`status: running (${elapsed}s so far). Call gemini_agent_result again.`);

    const s = job.session;
    if (s.status === "waiting_for_claude") {
      return text(
        `status: waiting for Claude (${s.iterations} actions so far)\n\n` +
          `## Gemini is asking you:\n${s.pendingQuestion}\n\n` +
          `Answer it with: gemini_agent_reply("${job_id}", "<your answer>")`,
      );
    }
    // done
    const head = [
      `status: ${s.timedOut ? "timed out" : "done"} after ${elapsed}s`,
      `mode: ${job.ws.mode}`,
      `iterations: ${s.iterations}`,
      `original folder: ${job.folder}`,
    ];
    if (job.ws.mode === "branch") head.push(`branch: ${job.ws.branch}`, `worktree: ${job.ws.copy}`);
    else head.push(`scratch copy: ${job.ws.copy}`);
    if (job.error) head.push(`error: ${job.error}`);

    const { names, diff } = job.ws.mode === "branch" ? finalizeBranch(job.ws) : diffWorkspace(job.ws);
    let body = head.join("\n") + `\n\n## Gemini's summary\n${s.summary || "(none)"}\n`;
    body += `\n## Actions taken (${s.actions.length})\n` + (s.actions.join("\n") || "(none)") + "\n";
    body += `\n## Files changed (${names.length})\n` + (names.join("\n") || "(none)") + "\n";
    if (job.ws.mode === "branch") {
      body += `\nThe work is committed on branch ${job.ws.branch}. Review it, then merge (e.g. ` +
        `\`git merge ${job.ws.branch}\`) and run gemini_agent_cleanup to remove the worktree.\n`;
    }
    if (diff) {
      const shown = diff.length <= MAX_DIFF_CHARS
        ? diff
        : diff.slice(0, MAX_DIFF_CHARS) + `\n…[truncated; full diff is in the ${job.ws.mode === "branch" ? "branch" : "scratch copy"}]`;
      body += `\n## Diff\n${shown}`;
    }
    return text(body);
  },
);

server.registerTool(
  "gemini_agent_reply",
  {
    description:
      "Answer a question the agent raised (when gemini_agent_result reported 'waiting for Claude') " +
      "and resume the job. Then poll gemini_agent_result again.",
    inputSchema: { job_id: z.string(), answer: z.string() },
  },
  async ({ job_id, answer }) => {
    const job = jobs.get(job_id);
    if (!job) return text(`Error: unknown job_id ${job_id}`);
    if (job.running) return text(`Job ${job_id} is still running; wait and try again.`);
    if (job.session.status !== "waiting_for_claude") {
      return text(`Job ${job_id} is not waiting for input (status: ${job.session.status}).`);
    }
    runSegment(job, () => job.session.resume(answer));
    return text(`Resumed job ${job_id} with your answer. Call gemini_agent_result("${job_id}") to continue.`);
  },
);

server.registerTool(
  "gemini_agent_list",
  { description: "List Gemini agent jobs started this session and their status.", inputSchema: {} },
  async () => {
    if (!jobs.size) return text("(no jobs)");
    return text(
      [...jobs.values()]
        .map((j) => {
          const st = j.running ? "running" : j.session.status;
          return `${j.id}  ${st}  ${j.ws.mode}  ${j.folder}  ${JSON.stringify(j.task.slice(0, 50))}`;
        })
        .join("\n"),
    );
  },
);

server.registerTool(
  "gemini_agent_cleanup",
  {
    description:
      "Remove a job's workspace. diff mode deletes the scratch copy; branch mode removes the worktree " +
      "but KEEPS the gembridge/<id> branch for you to merge or delete.",
    inputSchema: { job_id: z.string() },
  },
  async ({ job_id }) => {
    const job = jobs.get(job_id);
    if (!job) return text(`Error: unknown job_id ${job_id}`);
    try {
      cleanupWorkspace(job.ws);
    } catch (e: any) {
      return text(`removed job ${job_id}; workspace may remain (${e?.message ?? e})`);
    }
    jobs.delete(job_id);
    const kept = job.ws.mode === "branch" ? ` (branch ${job.ws.branch} kept)` : "";
    return text(`removed ${job.ws.copy}${kept}`);
  },
);

async function main() {
  await server.connect(new StdioServerTransport());
  process.stderr.write("gembridge MCP server ready\n");
}

main().catch((err) => {
  process.stderr.write(`gembridge fatal: ${err?.stack ?? err}\n`);
  process.exit(1);
});
