// Scratch-copy + diff workspace. The real folder is NEVER modified.
import { execFileSync } from "node:child_process";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { randomBytes } from "node:crypto";

const SCRATCH_ROOT = process.env.GEMBRIDGE_SCRATCH || join(tmpdir(), "gembridge");
// Link the source's node_modules into the scratch copy (as a junction) so the agent's `run` step
// can use project-installed tools (tsc, jest, ...). Default on; set GEMBRIDGE_LINK_NODE_MODULES=0
// to disable. NOTE: a junction is shared with the real node_modules, so shell commands that WRITE
// to node_modules (e.g. `npm install`) affect the real one. The link is excluded from the diff.
const LINK_DEPS = process.env.GEMBRIDGE_LINK_NODE_MODULES !== "0";
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".venv", "venv", "__pycache__", "dist", "build", ".next",
  "target", ".gemini", ".mypy_cache", ".pytest_cache", ".tox", ".cache",
]);
const SECRET_GLOBS = [
  ".env", ".env.*", "*.pem", "*.key", "*.pfx", "*.p12", "id_rsa*", "id_ed25519*",
  "credentials*", "*secret*", "oauth*", ".npmrc", ".pypirc", ".netrc",
  "*.keystore", "token*.json", "settings.local.json",
];
const OUT_FILES = ["gemini.stdout", "gemini.stderr", "gemini.diff", "gembridge-task.txt"];

export interface Workspace {
  jobId: string;
  original: string;
  copy: string; // working directory: a scratch copy ("diff" mode) or a git worktree ("branch" mode)
  filesCopied: number;
  mode: "diff" | "branch";
  branch?: string; // branch mode only
  baseRef?: string; // branch mode only: the commit the branch was cut from
}

function isSecret(name: string): boolean {
  const n = name.toLowerCase();
  return SECRET_GLOBS.some((g) => {
    const re = new RegExp("^" + g.toLowerCase().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
    return re.test(n);
  });
}

function git(cwd: string, args: string[], check = true): string {
  try {
    return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
      cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"], // capture stderr instead of inheriting it
    });
  } catch (e: any) {
    if (check) throw e;
    return e?.stdout?.toString?.() ?? "";
  }
}

function isGitRepo(dir: string): boolean {
  try {
    return git(dir, ["rev-parse", "--is-inside-work-tree"], false).trim() === "true";
  } catch {
    return false;
  }
}

function sourceFiles(src: string): string[] {
  let rels: string[];
  if (isGitRepo(src)) {
    const out = git(src, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    rels = out.split("\0").filter(Boolean);
  } else {
    rels = [];
    const walk = (dir: string) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          if (!SKIP_DIRS.has(ent.name)) walk(join(dir, ent.name));
        } else if (ent.isFile()) {
          rels.push(relative(src, join(dir, ent.name)));
        }
      }
    };
    walk(src);
  }
  return rels.filter((rel) => {
    const parts = rel.split(/[\\/]/);
    if (parts.slice(0, -1).some((p) => SKIP_DIRS.has(p))) return false;
    if (isSecret(parts[parts.length - 1])) return false;
    try {
      return statSync(join(src, rel)).size <= MAX_FILE_BYTES;
    } catch {
      return false;
    }
  });
}

export function makeWorkspace(folder: string, task: string): Workspace {
  const src = folder;
  statSync(src); // throws if missing
  const jobId = randomBytes(4).toString("hex");
  const name = src.split(/[\\/]/).filter(Boolean).pop() || "project";
  const copy = join(SCRATCH_ROOT, `${name}-${jobId}`);
  const files = sourceFiles(src);
  for (const rel of files) {
    const dest = join(copy, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(src, rel), dest);
  }
  mkdirSync(copy, { recursive: true });
  git(copy, ["init", "-q"]);
  git(copy, ["config", "user.email", "gembridge@localhost"]);
  git(copy, ["config", "user.name", "gembridge"]);
  git(copy, ["config", "core.autocrlf", "false"]);
  writeFileSync(
    join(copy, ".git", "info", "exclude"),
    OUT_FILES.join("\n") + "\n.gemini/\nnode_modules/\n",
  );
  git(copy, ["add", "-A"]);
  git(copy, ["commit", "-q", "--allow-empty", "-m", "baseline"]);
  writeFileSync(join(copy, "gembridge-task.txt"), task, "utf8");
  if (LINK_DEPS) linkNodeModules(src, copy);
  return { jobId, original: src, copy, filesCopied: files.length, mode: "diff" };
}

/**
 * Branch mode: create a git worktree on a new `gembridge/<id>` branch cut from HEAD, with the
 * real node_modules junctioned in. The agent edits real files on that branch and can run tests;
 * the user's current branch and working tree are untouched. Requires a git repo with a commit.
 */
export function makeBranchWorkspace(folder: string, task: string): Workspace {
  const src = folder;
  statSync(src);
  if (!isGitRepo(src)) throw new Error("branch mode requires a git repository (this folder is not one)");
  const jobId = randomBytes(4).toString("hex");
  const branch = `gembridge/${jobId}`;
  const baseRef = git(src, ["rev-parse", "HEAD"]).trim();
  if (!baseRef) throw new Error("branch mode requires at least one commit (HEAD is unborn)");
  const name = src.split(/[\\/]/).filter(Boolean).pop() || "project";
  const wt = join(SCRATCH_ROOT, `${name}-${jobId}-wt`);
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  git(src, ["worktree", "add", "-b", branch, wt, "HEAD"]);
  if (LINK_DEPS) linkNodeModules(src, wt);
  writeFileSync(join(wt, "gembridge-task.txt"), task, "utf8");
  return { jobId, original: src, copy: wt, filesCopied: 0, mode: "branch", branch, baseRef };
}

/** Commit the agent's work on the branch and return the diff vs the base commit. */
export function finalizeBranch(ws: Workspace): { names: string[]; diff: string } {
  removeNmLink(ws.copy); // so `git add -A` can never follow the junction into node_modules
  rmIfExists(join(ws.copy, "gembridge-task.txt"));
  for (const f of OUT_FILES) rmIfExists(join(ws.copy, f));
  git(ws.copy, ["add", "-A"]);
  if (git(ws.copy, ["status", "--porcelain"], false).trim()) {
    git(ws.copy, ["commit", "-q", "-m", `gembridge agent: job ${ws.jobId}`]);
  }
  const range = `${ws.baseRef}..HEAD`;
  const names = git(ws.copy, ["diff", "--name-status", range], false).trim();
  const diff = git(ws.copy, ["diff", "--binary", range], false);
  return { names: names ? names.split("\n") : [], diff };
}

function rmIfExists(p: string): void {
  try {
    rmSync(p, { force: true });
  } catch {
    /* ignore */
  }
}

/** Remove a node_modules junction LINK only (never recurse into the real node_modules). */
function removeNmLink(dir: string): void {
  const nm = join(dir, "node_modules");
  try {
    if (lstatSync(nm).isSymbolicLink()) {
      execFileSync("cmd", ["/c", "rmdir", nm.split("/").join(sep)], { windowsHide: true });
    }
  } catch {
    /* no link present */
  }
}

/** Junction the source's node_modules into the copy so build/test tools resolve. Best-effort. */
function linkNodeModules(src: string, copy: string): void {
  const srcNm = join(src, "node_modules");
  const destNm = join(copy, "node_modules");
  if (!existsSync(srcNm) || existsSync(destNm)) return;
  try {
    execFileSync("cmd", ["/c", "mklink", "/J", destNm.split("/").join(sep), srcNm.split("/").join(sep)], {
      windowsHide: true, stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {
    /* non-fatal: agent just won't have installed deps */
  }
}

export function diffWorkspace(ws: Workspace): { names: string[]; diff: string } {
  git(ws.copy, ["add", "-A"]);
  const names = git(ws.copy, ["diff", "--cached", "--name-status", "HEAD"], false).trim();
  const diff = git(ws.copy, ["diff", "--cached", "--binary", "HEAD"], false);
  writeFileSync(join(ws.copy, "gemini.diff"), diff, "utf8");
  return { names: names ? names.split("\n") : [], diff };
}

export function cleanupWorkspace(ws: Workspace): void {
  // CRITICAL: remove the node_modules junction LINK first, so no recursive deletion below can
  // follow it into (and destroy) the real node_modules.
  removeNmLink(ws.copy);
  if (ws.mode === "branch") {
    // Remove the worktree but KEEP the gembridge/<id> branch for the user to review/merge.
    try {
      git(ws.original, ["worktree", "remove", "--force", ws.copy]);
      git(ws.original, ["worktree", "prune"], false);
      return;
    } catch {
      /* fall through to raw removal + prune */
    }
  }
  // git pack files are read-only on Windows; force removal.
  try {
    rmSync(ws.copy, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    execFileSync("cmd", ["/c", "rmdir", "/s", "/q", ws.copy.split("/").join(sep)], {
      windowsHide: true,
    });
  }
  if (ws.mode === "branch") git(ws.original, ["worktree", "prune"], false);
}
