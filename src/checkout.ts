// The working copy for a PR branch, under one of two policies.
//
// resolveCheckout is the *run* policy: an agent is about to edit here, so the
// tree must be clean — changes under the ignored paths aside — and at the PR
// head. The user's clone or worktree is used
// when it qualifies; one that does not — dirty, diverged, or checked out
// nowhere — gets a detached copy of docket's own at the PR head.
//
// visitCheckout is the *visit* policy: a human is about to walk in, so their
// work wins however it looks. It never inspects, mutates or bypasses their
// checkout, and creates one only when nothing local holds the branch — which
// is also why it needs no PR head sha, and so no network.

import { existsSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import type { Paths } from "./config";
import { inspectWorktree, parseWorktrees, type WorktreeInfo } from "./worktree";

// Where docket-created checkouts for one repo live. Per-repo, so equal branch
// names in different repos never collide.
export const checkoutsDirFor = (paths: Paths, repo: string): string =>
  join(paths.stateDir, "checkouts", repo.replace(/\//g, "-"));

export type CheckoutResult =
  | {
      ok: true;
      path: string;
      owned: boolean; // created by docket (this call, or previously under checkoutsDir)
      // the one path that creates the branch (`worktree add -b`) — that ref
      // is docket's to delete at cleanup, wherever later runs end up
      ownsBranch?: boolean;
      // the head a freshly created copy stands at, for the keep guard: a HEAD
      // past it means someone committed work that lives nowhere else
      created?: string;
      // set when path is docket's copy instead of the user's checkout: the PR
      // head it stands for, and why the user's was passed over
      fallback?: { base: string; reason: string };
      // used in place with changes only under the ignored paths: the run must
      // commit what it changed, never everything it finds
      noise?: true;
    }
  | { ok: false; reason: string };

interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

function git(cwd: string, args: string[]): GitResult {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: p.exitCode === 0,
    out: p.stdout.toString().trim(),
    err: p.stderr.toString().trim(),
  };
}

type Fail = { ok: false; reason: string };

// Narrower than either result union, so both policies can return it.
const fail = (what: string, r: GitResult): Fail => ({
  ok: false,
  reason: `${what}: ${r.err || r.out || "git failed"}`,
});

// How the checkout at cwd relates to the PR head: commits of headSha it is
// missing, and commits of its own that headSha lacks.
function compare(
  cwd: string,
  headSha: string,
): { missing: number; ahead: number } | { err: GitResult } {
  const r = git(cwd, [
    "rev-list",
    "--left-right",
    "--count",
    `${headSha}...HEAD`,
  ]);
  if (!r.ok) return { err: r };
  const [missing = 0, ahead = 0] = r.out.split(/\s+/).map(Number);
  return { missing, ahead };
}

// tmpdirs and home directories are routinely symlinked (macOS /tmp) while git
// reports real paths — compare like with like.
const real = (p: string): string => (existsSync(p) ? realpathSync(p) : p);

const under = (path: string, dir: string): boolean => {
  const d = real(dir);
  return real(path) === d || real(path).startsWith(d + sep);
};

const slugPath = (checkoutsDir: string, branch: string): string =>
  join(checkoutsDir, branch.replace(/[^A-Za-z0-9._-]/g, "-"));

// docket's own copy of the PR head, for when the user's checkout cannot be
// used. Detached on purpose: a branch here would collide with the author's ref
// and hand cleanup one of theirs to delete.
function fallbackWorktree(
  clone: string,
  branch: string,
  headSha: string,
  checkoutsDir: string,
  worktrees: WorktreeInfo[],
  reason: string,
): CheckoutResult {
  const path = slugPath(checkoutsDir, branch);
  const missing = ensureCommit(clone, clone, branch, headSha);
  if (missing) return missing;
  const done = (): CheckoutResult => ({
    ok: true,
    path: real(path),
    owned: true,
    fallback: { base: headSha, reason },
  });

  const leftover = worktrees.find((w) => real(w.path) === real(path));
  if (leftover) {
    // slugPath folds `feat/x` and `feat-x` into one directory: a worktree
    // here on a branch is another PR's tracking checkout, not a copy to reuse.
    if (!leftover.detached)
      return {
        ok: false,
        reason: `${path} holds ${leftover.branch ?? "another branch"}, not a copy for ${branch}`,
      };
    const status = git(path, ["status", "--porcelain"]);
    if (!status.ok) return fail("git status", status);
    const c = compare(path, headSha);
    if ("err" in c) return fail("git rev-list", c.err);
    // Reset only a copy holding nothing the PR is missing. One holding an
    // earlier run's unpicked work is reused as it stands while it still
    // contains the PR head — and refused once it doesn't, since the agent and
    // the keep guard would be told it stands at a head it never reached.
    const held = !!status.out || c.ahead > 0;
    if (held && c.missing > 0)
      return {
        ok: false,
        reason: `${path} holds unpicked work from an earlier run and is behind the PR head — cherry-pick its commits, then remove the worktree`,
      };
    if (!held) {
      const co = git(path, ["checkout", "--detach", headSha]);
      if (!co.ok) return fail("git checkout --detach", co);
    }
    return done();
  }

  const add = addWorktree(clone, ["--detach", path, headSha]);
  if (!add.ok) return fail("git worktree add", add);
  return done();
}

const headAt = (wt: string): string | undefined => {
  const r = git(wt, ["rev-parse", "HEAD"]);
  return r.ok ? r.out : undefined;
};

function liveWorktrees(clone: string): WorktreeInfo[] | Fail {
  const list = git(clone, ["worktree", "list", "--porcelain"]);
  return list.ok
    ? parseWorktrees(list.out).filter((w) => !w.prunable)
    : fail("git worktree list", list);
}

// The PR head may be newer than anything fetched yet.
function ensureCommit(
  cwd: string,
  clone: string,
  branch: string,
  sha: string,
): Fail | undefined {
  if (git(cwd, ["cat-file", "-e", `${sha}^{commit}`]).ok) return undefined;
  const fetch = git(clone, ["fetch", "origin", branch]);
  return fetch.ok ? undefined : fail("git fetch", fetch);
}

const hasLocalBranch = (clone: string, branch: string): boolean =>
  git(clone, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).ok;

const addTracking = (clone: string, branch: string, path: string): GitResult =>
  addWorktree(clone, ["--track", "-b", branch, path, `origin/${branch}`]);

// A worktree whose directory is gone stays registered until pruned, and
// `worktree add` refuses its path — prune first.
function addWorktree(clone: string, args: string[]): GitResult {
  git(clone, ["worktree", "prune"]);
  return git(clone, ["worktree", "add", ...args]);
}

export function resolveCheckout(
  clone: string,
  branch: string,
  headSha: string,
  checkoutsDir: string,
  ignore: string[],
): CheckoutResult {
  const worktrees = liveWorktrees(clone);
  if (!Array.isArray(worktrees)) return worktrees;
  const found = worktrees.find((w) => w.branch === `refs/heads/${branch}`);
  // A copy docket already owns is docket's own tracking worktree, and its
  // path is where the fallback would go: nothing to fall back to, so the
  // verdict is reported instead of a run on whatever it holds.
  const fallback = (reason: string): CheckoutResult =>
    found && under(found.path, checkoutsDir)
      ? { ok: false, reason }
      : fallbackWorktree(
          clone,
          branch,
          headSha,
          checkoutsDir,
          worktrees,
          reason,
        );

  if (found) {
    const path = found.path;
    const v = inspectWorktree(path, ignore);
    if ("error" in v) return { ok: false, reason: `git: ${v.error}` };
    if (v.changes.length) return fallback(`checkout dirty: ${path}`);

    // Without the head's object the comparison below can only error out.
    const missing = ensureCommit(path, clone, branch, headSha);
    if (missing) return missing;

    // Unpushed commits on top of the PR head are usable, and so is a checkout
    // behind it — only a history the PR head is missing from entirely is not.
    const c = compare(path, headSha);
    if ("err" in c) return fail("git rev-list", c.err);
    if (c.missing > 0 && c.ahead > 0)
      return fallback(`checkout diverged from PR head: ${path}`);

    if (found.head !== headSha) {
      const ff = git(path, ["merge", "--ff-only", headSha]);
      if (!ff.ok) return fail("git merge --ff-only", ff);
    }
    const noisy = !!git(path, ["status", "--porcelain"]).out;
    return {
      ok: true,
      path,
      owned: under(path, checkoutsDir),
      ...(noisy ? { noise: true as const } : {}),
    };
  }

  // A local branch that is checked out nowhere is still the user's work —
  // `worktree add -b` would refuse it anyway, and taking it over would put
  // docket's cleanup in charge of a branch the author owns.
  if (hasLocalBranch(clone, branch))
    return fallback(`branch ${branch} exists locally but isn't checked out`);

  // The branch exists nowhere locally: fetch it and give it a worktree of
  // docket's own, tracking the remote branch. Only this path is owned — the
  // caller records it in worktrees[], the set of paths docket may delete.
  const fetch = git(clone, ["fetch", "origin", branch]);
  if (!fetch.ok) return fail("git fetch", fetch);
  const path = slugPath(checkoutsDir, branch);
  // A leftover detached copy sits where the tracking worktree would go, and
  // `worktree add` only reports "already exists" — reuse it instead.
  if (worktrees.some((w) => real(w.path) === real(path)))
    return fallback(`branch ${branch} exists nowhere locally`);
  const add = addTracking(clone, branch, path);
  if (!add.ok) return fail("git worktree add", add);
  // realpath, to match what `git worktree list` will report on the next call —
  // otherwise the same checkout gets recorded twice under two spellings.
  return {
    ok: true,
    path: real(path),
    owned: true,
    ownsBranch: true,
    created: headAt(path),
  };
}

export type VisitResult =
  | {
      ok: true;
      path: string;
      // set when this call made the worktree: the head it stands at, and
      // whether its branch is docket's to delete
      created?: { base?: string; ownsBranch: boolean };
    }
  | { ok: false; reason: string };

// The visit policy: take the user to this PR's work. Their checkout of the
// branch wins whatever state it is in — dirty, diverged, behind — because a
// keypress that inspected it would only ever refuse, and one that moved its
// HEAD would rewrite work nobody asked it to touch.
export function visitCheckout(
  clone: string,
  branch: string,
  checkoutsDir: string,
): VisitResult {
  const worktrees = liveWorktrees(clone);
  if (!Array.isArray(worktrees)) return worktrees;

  const found = worktrees.find((w) => w.branch === `refs/heads/${branch}`);
  if (found) return { ok: true, path: found.path };

  const path = slugPath(checkoutsDir, branch);
  const leftover = worktrees.find((w) => real(w.path) === real(path));
  if (leftover) {
    // A detached copy an earlier receive run left here still holds this PR's
    // work. A branch here is another PR's — slugPath folds `feat/x` and
    // `feat-x` together — and walking the user into it would be a lie.
    if (leftover.detached) return { ok: true, path: real(leftover.path) };
    return {
      ok: false,
      reason: `${path} holds ${leftover.branch ?? "another branch"}, not a checkout of ${branch}`,
    };
  }

  // The branch is the user's, checked out nowhere: give it a worktree rather
  // than a detached copy of what GitHub has. Their commits are the point.
  if (hasLocalBranch(clone, branch)) {
    const add = addWorktree(clone, [path, branch]);
    if (!add.ok) return fail("git worktree add", add);
    return {
      ok: true,
      path: real(path),
      created: { base: headAt(path), ownsBranch: false },
    };
  }

  const fetch = git(clone, ["fetch", "origin", branch]);
  if (!fetch.ok) return fail("git fetch", fetch);
  const add = addTracking(clone, branch, path);
  if (!add.ok) return fail("git worktree add", add);
  return {
    ok: true,
    path: real(path),
    created: { base: headAt(path), ownsBranch: true },
  };
}
