import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import {
  allowedToolsFor,
  claudeBin,
  claudeEnv,
  effectiveReviewPrompt,
  GH_API_WRITE_DENY,
  ghBin,
  ignoreDirtyPaths,
  permissionMode,
  reportAllowEntry,
  runLogPath,
  type Config,
  type Paths,
} from "./config";
import { prepareCheckout, receivePrompt } from "./receive";
import { denialGroups, type DenialGroup } from "./denials";
import type { GhCtx } from "./github";
import type { Logger } from "./log";
import { notify } from "./notify";
import { runGit } from "./openers";
import { selfArgs, selfCommand } from "./proc";
import { parseRunEvent, tailLines } from "./runlog";
import {
  entryKind,
  isLiveReview,
  loadState,
  patchEntry,
  setStatus,
  splitKey,
  timestamp,
  updateEntry,
  type Entry,
} from "./state";
import { summaryInstruction } from "./summary";
import {
  inspectWorktree,
  landedShas,
  parseWorktrees,
  pickReviewWorktrees,
  type WorktreeInfo,
  type WorktreeVerdict,
} from "./worktree";

// Fixed worktree hygiene wraps a configurable task body. The preamble (work in
// an isolated worktree, never touch the main copy) and the suffix (keep it
// afterwards) are NOT configurable; only the middle is. We deliberately do not
// dictate the worktree's path — the agent follows its own conventions — and
// discover where it landed afterwards (see recordWorktrees).
export function reviewPrompt(
  number: string,
  repo: string,
  cfg: Config,
  note?: string,
  self = selfCommand(),
): string {
  const body = effectiveReviewPrompt(cfg)
    .replaceAll("{number}", number)
    .replaceAll("{repo}", repo);
  let p =
    `Create a git worktree to review PR #${number} (fetch the PR branch ` +
    `first), following your usual worktree conventions. Do ALL branch ` +
    `checkouts and code inspection inside that worktree — never modify the ` +
    `main working copy.\n\n` +
    `${body}\n\n` +
    `Keep the worktree in place afterwards so follow-up questions can use it.` +
    `\n\n${summaryInstruction(self, `${repo}#${number}`)}`;
  if (note) p += `\n\nAdditional context from the reviewer: ${note}`;
  return p;
}

export interface Counters {
  started: number;
  failed: number;
  skipped: number;
  synced: number;
}

export interface Ctx {
  cfg: Config;
  paths: Paths;
  log: Logger;
  gh: GhCtx;
  counters: Counters;
  current: { key: string; child?: { kill(sig?: number | string): void } };
}

// The PR's head commit, used to pin which freshly-created worktree is the
// review's. Best-effort: on any gh failure we return undefined and record every
// newly-appeared worktree instead (see pickReviewWorktrees).
function prHeadSha(
  ctx: Ctx,
  clone: string,
  number: string,
): string | undefined {
  const p = Bun.spawnSync(
    [ghBin(), "pr", "view", number, "--json", "headRefOid"],
    {
      cwd: clone,
      env: { ...process.env, ...ctx.gh.env } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (p.exitCode !== 0) return undefined;
  try {
    const sha = JSON.parse(p.stdout.toString()).headRefOid;
    return typeof sha === "string" && sha ? sha : undefined;
  } catch {
    return undefined;
  }
}

const listWorktrees = (clone: string): WorktreeInfo[] =>
  parseWorktrees(runGit(["worktree", "list", "--porcelain"], clone) ?? "");

// Legacy/orphan fallback for entries written before we recorded worktree paths:
// match any registered worktree named pr-<number> (the old convention, and the
// native `.claude/worktrees/pr-N` layout).
function legacyWorktrees(clone: string, number: string): string[] {
  return listWorktrees(clone)
    .map((w) => w.path)
    .filter((p) => basename(p) === `pr-${number}`);
}

// A worktree cleanup left standing, and why, in words the user reads.
export type Kept = { path: string; why: string };

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

// Why a worktree must stay, or null when removing it loses nothing.
function lossOf(
  v: WorktreeVerdict | { error: string },
  fetchError?: string,
): string | null {
  if ("error" in v) return `could not inspect it (${v.error})`;
  const why = [
    ...(v.unlanded
      ? [
          `${plural(v.unlanded, "commit")} never landed; cherry-pick or drop them` +
            (fetchError ? ` (${fetchError})` : ""),
        ]
      : []),
    ...(v.changes.length
      ? [
          `${plural(v.changes.length, "uncommitted change")}; commit or drop them`,
        ]
      : []),
  ];
  return why.length ? why.join("; ") : null;
}

// What decides whether a mine entry's worktrees hold anything to lose.
type Guard = { ignore: string[]; landed: string[]; fetchError?: string };

// Remove one worktree, or say what it left standing. Under a guard, one
// holding anything to lose is kept rather than removed.
function removeWorktree(
  ctx: Ctx,
  clone: string,
  wt: string,
  guard: Guard | undefined,
  key: string,
  logPrefix: string,
): Kept | null {
  if (!existsSync(wt)) return null; // already gone; prune will drop the admin record
  if (guard) {
    const why = lossOf(
      inspectWorktree(wt, guard.ignore, guard.landed),
      guard.fetchError,
    );
    if (why) {
      ctx.log(`${logPrefix} ${key}: kept worktree ${wt} — ${why}`);
      return { path: wt, why };
    }
  }
  const p = Bun.spawnSync(
    ["git", "-C", clone, "worktree", "remove", "--force", wt],
    { stderr: "pipe" },
  );
  const err = p.stderr.toString();
  appendFileSync(ctx.paths.logPath, err);
  ctx.log(
    p.exitCode === 0
      ? `${logPrefix} ${key}: removed worktree ${wt}`
      : `${logPrefix} ${key}: could not remove worktree ${wt}`,
  );
  if (p.exitCode === 0) return null;
  const last = err.trim().split("\n").at(-1);
  return { path: wt, why: `could not remove it${last ? ` (${last})` : ""}` };
}

function deleteBranch(
  ctx: Ctx,
  clone: string,
  branch: string,
  key: string,
  logPrefix: string,
): void {
  const d = Bun.spawnSync(["git", "-C", clone, "branch", "-D", branch], {
    stderr: "pipe",
  });
  if (d.exitCode === 0)
    ctx.log(`${logPrefix} ${key}: deleted branch ${branch}`);
}

// The user's own linked worktree of the PR branch — never the clone's main
// working tree — and its branch with it, once it holds nothing to lose.
function removeUserWorktree(
  ctx: Ctx,
  clone: string,
  entry: Entry,
  guard: Guard,
  key: string,
  logPrefix: string,
): Kept | null {
  const path = entry.checkout_path;
  if (!path || (entry.worktrees ?? []).includes(path) || !existsSync(path))
    return null;
  const real = realpathSync(path);
  const list = listWorktrees(clone);
  const i = list.findIndex(
    (w) => existsSync(w.path) && realpathSync(w.path) === real,
  );
  if (i <= 0) return null; // not a worktree of this clone, or its main one
  const kept = removeWorktree(ctx, clone, path, guard, key, logPrefix);
  if (kept) return kept;
  const branch = list[i]!.branch?.replace(/^refs\/heads\//, "");
  if (branch) deleteBranch(ctx, clone, branch, key, logPrefix);
  return null;
}

export type CleanupOpts = {
  // The PR is over: the user's own worktree of it goes too.
  userWorktree?: boolean;
  // The PR's final head, which counts as landed.
  head?: string;
};

// Retire an entry's on-disk artifacts: its run log and the worktree(s) the
// review created — by their recorded absolute paths, wherever the agent put
// them, falling back to the pr-<number> convention for legacy entries.
// Returns the worktrees still standing: the log records them, but only a
// caller can put them somewhere the user is actually looking.
export function cleanupEntry(
  ctx: Ctx,
  key: string,
  logPrefix: string,
  opts: CleanupOpts = {},
): Kept[] {
  rmSync(runLogPath(ctx.paths, key), { force: true });
  const { number } = splitKey(key);
  const entry = loadState(ctx.paths.statePath)[key];
  const clone = entry?.local_path;
  if (!entry || !clone || !existsSync(clone)) return [];
  const mine = entryKind(key) === "mine";

  const recorded = entry.worktrees ?? [];
  // The pr-<number> fallback exists for review entries written before paths
  // were recorded. A mine entry's checkout may be the user's own worktree —
  // only what worktrees[] records (docket-created) is removed without asking
  // whether it is the user's.
  const targets =
    recorded.length || mine ? recorded : legacyWorktrees(clone, number);
  // A review's worktree is the agent's scratch copy; a mine entry's copies
  // may hold a run's commits or the user's work.
  let guard: Guard | undefined;
  if (mine) {
    const landed = opts.head
      ? landedShas(clone, opts.head, number)
      : { shas: [] };
    guard = {
      ignore: ignoreDirtyPaths(ctx.cfg),
      landed: landed.shas,
      fetchError: landed.error,
    };
  }
  const kept = targets
    .map((wt) => removeWorktree(ctx, clone, wt, guard, key, logPrefix))
    .filter((k) => k !== null);

  // A checkout docket created also created its branch (`worktree add -b`), and
  // `worktree remove` leaves that ref behind — which sends every later receive
  // for the same PR to a fallback. A fallback is detached and created none.
  // Entries from before branch_owned was recorded: an owned checkout that is
  // not a fallback created its branch.
  const ownsBranch =
    entry.branch_owned ??
    (!!entry.checkout_path &&
      recorded.includes(entry.checkout_path) &&
      !entry.checkout_fallback);
  if (mine && entry.branch && ownsBranch && !kept.length)
    deleteBranch(ctx, clone, entry.branch, key, logPrefix);

  if (guard && opts.userWorktree) {
    const k = removeUserWorktree(ctx, clone, entry, guard, key, logPrefix);
    if (k) kept.push(k);
  }

  Bun.spawnSync(["git", "-C", clone, "worktree", "prune"], { stderr: "pipe" });
  return kept;
}

// Mark the PR as reviewing and hand it to a detached `docket exec` runner.
// Detached = own process group: ctrl+c on the caller and launchd's cleanup of
// an exiting poll can't kill an in-flight review, and N runners go in parallel.
export type StartResult =
  | "started"
  | "skipped"
  | "already-running"
  | "spawn-failed";

// The one no-local-clone skip policy, shared by spawner and runner.
async function skipNoClone(
  ctx: Ctx,
  key: string,
  extra: Partial<Entry>,
): Promise<void> {
  ctx.log(`SKIP ${key}: no local clone mapped`);
  patchEntry(ctx.paths.statePath, key, { status: "skipped", ...extra });
  await notify(ctx.cfg, "docket: no local clone", key);
  ctx.counters.skipped++;
}

export async function skipBlocked(
  ctx: Ctx,
  key: string,
  reason: string,
): Promise<void> {
  ctx.log(`SKIP ${key}: ${reason}`);
  patchEntry(ctx.paths.statePath, key, { status: "skipped", error: reason });
  await notify(ctx.cfg, "docket: receive blocked", reason);
  ctx.counters.skipped++;
}

export async function startReview(
  ctx: Ctx,
  key: string,
  repo: string,
  title: string,
  url: string,
  note?: string,
): Promise<StartResult> {
  const { statePath } = ctx.paths;
  const localPath = ctx.cfg.repos[repo];

  if (!localPath || !existsSync(localPath)) {
    await skipNoClone(ctx, key, { title, url });
    return "skipped";
  }

  const existing = loadState(statePath)[key];
  if (existing && isLiveReview(existing)) {
    ctx.log(`SKIP ${key}: already being reviewed (pid ${existing.pid})`);
    return "already-running";
  }

  updateEntry(statePath, key, (e) => ({
    ...withoutRun(e),
    status: "reviewing",
    title,
    url,
    local_path: localPath,
    ...(note !== undefined ? { note } : {}),
    updated_at: timestamp(),
  }));

  return spawnRunner(ctx, key);
}

// An entry minus what one run left behind, so the next run starts clean while
// the PR's own record (name, flags, cursor, checkouts) carries over. denials
// and note belong to the run: kept, a clean run would inherit the last one's.
function withoutRun(e: Entry | undefined): Partial<Entry> {
  if (!e) return {};
  const {
    error: _error,
    pid: _pid,
    session_id: _sid,
    summary: _summary,
    denials: _denials,
    note: _note,
    ...rest
  } = e;
  return rest;
}

// Detach a `docket exec <key>` runner for an entry already marked reviewing.
// Shared by review starts and the receive trigger — the run core is the same.
export function spawnRunner(ctx: Ctx, key: string): StartResult {
  const { statePath } = ctx.paths;
  const argv = selfArgs("exec", key);
  const fd = openSync(ctx.paths.logPath, "a");
  const child = spawn(argv[0]!, argv.slice(1), {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: process.env as Record<string, string>,
  });
  child.unref();
  closeSync(fd);

  if (child.pid === undefined) {
    setStatus(statePath, key, "failed", "could not spawn review runner");
    ctx.counters.failed++;
    return "spawn-failed";
  }
  const pid = child.pid;
  // guard: with a fast review the runner may already have written its result
  updateEntry(statePath, key, (e) =>
    e && e.status === "reviewing" ? { ...e, pid } : e!,
  );
  ctx.log(`STARTED ${key} — background runner pid ${pid}`);
  ctx.counters.started++;
  return "started";
}

// Everything that differs between a review run and a receive run; the spawn,
// tee, tail-parse, notify, and status writes are shared.
export type RunPlan = {
  prompt: string;
  allowedTools: string[];
  cwd: string;
  label: "review" | "receive";
  name: string;
};

const SESSION_NAME_MAX = 32;

// The session's display name in claude's prompt box, /resume picker and
// terminal title: the PR number, then as much of its title as fits.
export function sessionName(number: string, title = ""): string {
  const full = `#${number} ${title.trim()}`.trim();
  return full.length <= SESSION_NAME_MAX
    ? full
    : `${full.slice(0, SESSION_NAME_MAX - 1).trimEnd()}…`;
}

export function runPlan(ctx: Ctx, key: string, entry: Entry): RunPlan {
  const { repo, number } = splitKey(key);
  const allowedTools = [
    ...allowedToolsFor(ctx.cfg, entryKind(key)),
    reportAllowEntry(selfCommand()),
  ];
  if (entryKind(key) === "mine") {
    return {
      prompt: receivePrompt(ctx.cfg, key, entry, entry.note),
      allowedTools,
      cwd: entry.checkout_path ?? "",
      label: "receive",
      name: sessionName(number, entry.title),
    };
  }
  return {
    prompt: reviewPrompt(number, repo, ctx.cfg, entry.note),
    allowedTools,
    cwd: entry.local_path ?? ctx.cfg.repos[repo] ?? "",
    label: "review",
    name: sessionName(number, entry.title),
  };
}

// The body of one run — runs inside the detached `docket exec` process.
export async function execReview(ctx: Ctx, key: string): Promise<number> {
  const { statePath } = ctx.paths;
  let entry = loadState(statePath)[key];
  if (!entry) {
    console.error(`unknown key: ${key} — start it with: docket review ${key}`);
    return 1;
  }
  if (isLiveReview(entry, process.pid)) {
    ctx.log(`SKIP ${key}: already being reviewed (pid ${entry.pid})`);
    return 0;
  }
  const { repo, number } = splitKey(key);
  const localPath = entry.local_path ?? ctx.cfg.repos[repo];
  const title = entry.title ?? "";

  if (!localPath || !existsSync(localPath)) {
    await skipNoClone(ctx, key, {});
    return 1;
  }

  if (entryKind(key) === "mine") {
    // TOCTOU guard: the checkout can change between the trigger's resolve and
    // this spawn — a now-blocked checkout downgrades the run to skipped.
    const prep = prepareCheckout(ctx, key, entry);
    if (!prep.ok) {
      await skipBlocked(ctx, key, prep.reason);
      return 1;
    }
    entry = loadState(statePath)[key] ?? entry; // fresh checkout_path
  }

  const plan = runPlan(ctx, key, entry);
  // A run that never reports must not show the last run's headline.
  patchEntry(statePath, key, {
    status: "reviewing",
    local_path: localPath,
    pid: process.pid,
    summary: undefined,
  });
  ctx.current.key = key;
  ctx.log(
    `${plan.label.toUpperCase()} ${key} in ${plan.cwd} — headless run, this takes a few minutes`,
  );

  // A review agent makes its own worktree, so snapshot before it runs to tell
  // which one. A receive run works in the checkout docket already resolved.
  const discover = plan.label === "review";
  const sha = discover ? prHeadSha(ctx, localPath, number) : undefined;
  const worktreesBefore = discover
    ? listWorktrees(localPath).map((w) => w.path)
    : [];

  // gh.env carries GH_TOKEN when gh_account is pinned — claude runs gh itself
  // The DOCKET_* dirs make the agent's `report` land in this docket's state.
  const env = {
    ...ctx.gh.env,
    ...claudeEnv(ctx.cfg),
    DOCKET_CONFIG_DIR: ctx.paths.configDir,
    DOCKET_STATE_DIR: ctx.paths.stateDir,
  };
  const runLog = runLogPath(ctx.paths, key);
  mkdirSync(dirname(runLog), { recursive: true });
  const proc = Bun.spawn(
    [
      claudeBin(ctx.cfg),
      "-p",
      plan.prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      permissionMode(ctx.cfg),
      "--allowedTools",
      plan.allowedTools.join(","),
      "--disallowedTools",
      GH_API_WRITE_DENY.join(","),
      "--name",
      plan.name,
    ],
    { cwd: plan.cwd, env, stdout: "pipe", stderr: "pipe" },
  );
  // Exposed so a SIGINT/SIGTERM handler can kill the child promptly — spawnSync
  // would otherwise block the JS thread until claude exits on its own.
  ctx.current.child = proc;
  const stderrDone = new Response(proc.stderr).text();
  // tee progress into the run log as it happens — `docket` watches this file
  const fd = openSync(runLog, "w");
  try {
    for await (const chunk of proc.stdout) writeSync(fd, chunk);
  } finally {
    closeSync(fd);
  }
  const exitCode = await proc.exited;
  ctx.current.child = undefined;
  appendFileSync(ctx.paths.logPath, await stderrDone);

  const worktrees = discover
    ? pickReviewWorktrees(worktreesBefore, listWorktrees(localPath), sha)
    : [];

  // Best-effort: a denial is worth surfacing, but never at the cost of the
  // status write below, which must land whatever this does.
  let denials: DenialGroup[] | undefined;
  try {
    const groups = denialGroups(
      readFileSync(runLog, "utf8"),
      ctx.cfg,
      entryKind(key),
    );
    if (groups.length) denials = groups;
  } catch {}

  let sessionId = "";
  if (exitCode === 0) {
    // a well-formed run ends with a stream-json result event carrying the session
    const ev = parseRunEvent(tailLines(runLog, 1)[0] ?? "");
    if (ev?.type === "result") sessionId = ev.session_id ?? "";
  }

  const url = entry.url ?? "";
  const Label = plan.label[0]!.toUpperCase() + plan.label.slice(1);
  const outcome = sessionId
    ? { status: "ready" as const, session_id: sessionId }
    : {
        status: "failed" as const,
        error: "claude run failed, see docket.log",
      };
  updateEntry(statePath, key, (e) => ({
    ...withoutRun(e),
    ...outcome,
    title,
    url,
    local_path: localPath,
    updated_at: timestamp(),
    ...(worktrees.length ? { worktrees } : {}),
    // what the agent reported mid-run
    ...(e?.summary ? { summary: e.summary } : {}),
    ...(denials ? { denials } : {}),
  }));
  if (sessionId) {
    ctx.log(`READY ${key} session=${sessionId} — run \`docket\` to open it`);
    await notify(ctx.cfg, `${Label} ready: ${key}`, title);
  } else {
    ctx.log(
      `FAILED ${key} — retry with: docket retry ${key}, or check your setup: docket doctor`,
    );
    await notify(ctx.cfg, `${Label} FAILED: ${key}`, title);
    ctx.counters.failed++;
  }
  ctx.current.key = "";
  return 0;
}
