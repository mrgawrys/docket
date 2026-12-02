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

const git = (cwd: string, args: string[]) => {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: p.exitCode === 0,
    out: p.stdout.toString().trimEnd(),
    err: p.stderr.toString().trim(),
  };
};

export type WorktreeVerdict = {
  // porcelain lines outside the ignored paths
  changes: string[];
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
  const status = git(path, [
    "status",
    "--porcelain",
    "--",
    ".",
    ...ignore.map((p) => `:(exclude,glob)${p}`),
  ]);
  if (!status.ok) return { error: status.err || "git status failed" };
  const count = git(path, [
    "rev-list",
    "--count",
    "HEAD",
    "--not",
    "--remotes",
    ...landed,
  ]);
  if (!count.ok) return { error: count.err || "git rev-list failed" };
  return {
    changes: status.out ? status.out.split("\n") : [],
    unlanded: Number(count.out),
  };
}

// The PR's head sha as a landed commit, fetched from GitHub's pull ref when
// the clone lacks it. Squash merges delete the branch, so without it pushed
// work reads as unpushed. Unreachable → left out, which errs toward keeping.
export function landedShas(
  clone: string,
  sha: string,
  number: string,
): { shas: string[]; error?: string } {
  const has = () => git(clone, ["cat-file", "-e", `${sha}^{commit}`]).ok;
  if (has()) return { shas: [sha] };
  const f = git(clone, ["fetch", "origin", `refs/pull/${number}/head`]);
  if (has()) return { shas: [sha] };
  return {
    shas: [],
    error: `could not fetch the PR head: ${f.err.split("\n").at(-1) || "not on GitHub's pull ref"}`,
  };
}
