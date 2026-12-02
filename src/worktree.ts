import { existsSync, realpathSync } from "node:fs";
import { entryKind, type Entry } from "./state";

// Worktree bookkeeping for reviews. The review agent creates the worktree
// wherever its own conventions dictate (we no longer dictate a path), so we
// identify the one it made by diffing `git worktree list` around the run and
// matching the PR's head sha. Cleanup then removes it by its recorded path,
// wherever it landed.

export interface WorktreeInfo {
  path: string;
  head?: string;
  branch?: string;
  detached?: boolean;
  prunable?: boolean; // registered, but its directory is gone
}

// Parse `git worktree list --porcelain`: records separated by blank lines,
// each a set of "key value" (or bare "detached") lines.
export function parseWorktrees(porcelain: string): WorktreeInfo[] {
  const out: WorktreeInfo[] = [];
  let cur: WorktreeInfo | null = null;
  for (const line of porcelain.split("\n")) {
    if (line === "") {
      if (cur) out.push(cur);
      cur = null;
      continue;
    }
    const sp = line.indexOf(" ");
    const key = sp === -1 ? line : line.slice(0, sp);
    const val = sp === -1 ? "" : line.slice(sp + 1);
    if (key === "worktree") cur = { path: val };
    else if (!cur) continue;
    else if (key === "HEAD") cur.head = val;
    else if (key === "branch") cur.branch = val;
    else if (key === "detached") cur.detached = true;
    else if (key === "prunable") cur.prunable = true;
  }
  if (cur) out.push(cur);
  return out;
}

// The worktree(s) this review created: present after but not before, and — when
// we know the PR head sha — checked out at it. Without a sha (gh unavailable),
// every freshly-appeared worktree is recorded; better to over-record than leak,
// since removal is idempotent.
export function pickReviewWorktrees(
  before: string[],
  after: WorktreeInfo[],
  sha?: string,
): string[] {
  const seen = new Set(before);
  const fresh = after.filter((w) => !seen.has(w.path));
  const picked = sha ? fresh.filter((w) => w.head === sha) : fresh;
  return picked.map((w) => w.path);
}

export interface GitResult {
  ok: boolean;
  // trimEnd, not trim: a porcelain status line starts with a significant space
  out: string;
  err: string;
}

export function git(
  cwd: string,
  args: string[],
  opts: { timeout?: number } = {},
): GitResult {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeout,
  });
  return {
    ok: p.exitCode === 0,
    out: p.stdout.toString().trimEnd(),
    err: p.exitedDueToTimeout
      ? `git ${args[0]} timed out`
      : p.stderr.toString().trim(),
  };
}

const lastLine = (s: string): string => s.split("\n").at(-1) ?? "";

// tmpdirs and home directories are routinely symlinked (macOS /tmp) while git
// reports real paths — compare like with like.
export const real = (p: string): string =>
  existsSync(p) ? realpathSync(p) : p;

export const hasCommit = (cwd: string, sha: string): boolean =>
  git(cwd, ["cat-file", "-e", `${sha}^{commit}`]).ok;

export const listWorktrees = (clone: string): WorktreeInfo[] => {
  const r = git(clone, ["worktree", "list", "--porcelain"]);
  return r.ok ? parseWorktrees(r.out) : [];
};

const lines = (out: string): string[] => (out ? out.split("\n") : []);

export type WorktreeChanges = {
  // porcelain lines outside the ignored paths
  changes: string[];
  // whether anything under the ignored paths changed too
  noise: boolean;
};

export function worktreeChanges(
  path: string,
  ignore: string[],
): WorktreeChanges | { error: string } {
  const all = git(path, ["status", "--porcelain"]);
  if (!all.ok) return { error: all.err || "git status failed" };
  if (!all.out || !ignore.length)
    return { changes: lines(all.out), noise: false };
  const counted = git(path, [
    "status",
    "--porcelain",
    "--",
    ".",
    ...ignore.map((p) => `:(exclude,glob)${p}`),
  ]);
  if (!counted.ok) return { error: counted.err || "git status failed" };
  const changes = lines(counted.out);
  return {
    changes,
    noise: lines(all.out).some((l) => !changes.includes(l)),
  };
}

export type WorktreeVerdict = WorktreeChanges & {
  // commits on HEAD that no remote ref and no landed sha contains
  unlanded: number;
};

// What removing the worktree at path would lose. Any git failure is an error,
// which every caller treats as "something to lose".
export function inspectWorktree(
  path: string,
  ignore: string[],
  landed: string[] = [],
): WorktreeVerdict | { error: string } {
  const c = worktreeChanges(path, ignore);
  if ("error" in c) return c;
  const count = git(path, [
    "rev-list",
    "--count",
    "HEAD",
    "--not",
    "--remotes",
    ...landed,
  ]);
  if (!count.ok) return { error: count.err || "git rev-list failed" };
  return { ...c, unlanded: Number(count.out) };
}

const FETCH_TIMEOUT_MS = 30_000;

// The PR's head sha as a landed commit, fetched from GitHub's pull ref when
// the clone lacks it. Squash merges delete the branch, so without it pushed
// work reads as unpushed. Unreachable → left out, which errs toward keeping.
export function landedShas(
  clone: string,
  sha: string,
  number: string,
): { shas: string[]; error?: string } {
  if (hasCommit(clone, sha)) return { shas: [sha] };
  const f = git(clone, ["fetch", "origin", `refs/pull/${number}/head`], {
    timeout: FETCH_TIMEOUT_MS,
  });
  if (hasCommit(clone, sha)) return { shas: [sha] };
  return {
    shas: [],
    error: `could not fetch the PR head: ${lastLine(f.err) || "not on GitHub's pull ref"}`,
  };
}

// Remove a worktree, then the branch it carried when one is given. Returns
// why the worktree is still standing, or null.
export function retireWorktree(
  clone: string,
  path: string,
  branch?: string,
): string | null {
  if (existsSync(path)) {
    const r = git(clone, ["worktree", "remove", "--force", path]);
    if (!r.ok) return lastLine(r.err) || "git worktree remove failed";
  }
  // before branch -D: git refuses a branch a stale worktree record still holds
  git(clone, ["worktree", "prune"]);
  if (branch) git(clone, ["branch", "-D", branch]);
  return null;
}

// docket created this branch (`worktree add -b`), so it is docket's to delete.
// Entries from before branch_owned was recorded: an owned checkout that is
// not a fallback created its branch.
export function ownedBranch(entry: Entry): string | undefined {
  const owns =
    entry.branch_owned ??
    (!!entry.checkout_path &&
      (entry.worktrees ?? []).includes(entry.checkout_path) &&
      !entry.checkout_fallback);
  return owns ? entry.branch : undefined;
}

// The branch retiring a mine entry's worktree at path takes with it: the one
// docket created, or whatever the user's own worktree (never in worktrees[])
// had checked out.
export function retiredBranch(
  key: string,
  entry: Entry,
  path: string,
  list: WorktreeInfo[],
): string | undefined {
  if (entryKind(key) !== "mine") return undefined;
  const carried = list
    .find((w) => real(w.path) === real(path))
    ?.branch?.replace(/^refs\/heads\//, "");
  if (!carried) return undefined;
  const users = !(entry.worktrees ?? []).includes(path);
  return users || carried === ownedBranch(entry) ? carried : undefined;
}
