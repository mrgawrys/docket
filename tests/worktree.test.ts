import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inspectWorktree,
  landedShas,
  nothingToLose,
  parseWorktrees,
  pickReviewWorktrees,
} from "../src/worktree";

const PORCELAIN = `worktree /Users/x/Work/recruitee
HEAD aaaa
branch refs/heads/master

worktree /Users/x/Work/recruitee/.claude/worktrees/pr-19373
HEAD bbbb
detached

worktree /Users/x/Work/worktrees/recruitee-pr-42
HEAD cccc
branch refs/heads/some-feature
`;

test("parseWorktrees: reads path, head, and branch/detached from porcelain", () => {
  const w = parseWorktrees(PORCELAIN);
  expect(w).toHaveLength(3);
  expect(w[0]).toMatchObject({ path: "/Users/x/Work/recruitee", head: "aaaa" });
  expect(w[1]).toMatchObject({
    path: "/Users/x/Work/recruitee/.claude/worktrees/pr-19373",
    head: "bbbb",
    detached: true,
  });
  expect(w[2]).toMatchObject({
    path: "/Users/x/Work/worktrees/recruitee-pr-42",
    head: "cccc",
    branch: "refs/heads/some-feature",
  });
});

test("parseWorktrees: a registered worktree whose directory is gone is marked prunable", () => {
  const w = parseWorktrees(`${PORCELAIN}
worktree /Users/x/Work/worktrees/gone
HEAD dddd
detached
prunable gitdir file points to non-existent location
`);
  expect(w.map((x) => !!x.prunable)).toEqual([false, false, false, true]);
});

test("pickReviewWorktrees: only worktrees that are new AND at the PR head sha", () => {
  const before = ["/Users/x/Work/recruitee"];
  const after = parseWorktrees(PORCELAIN);
  // PR head is cccc → only the freshly-created recruitee-pr-42 is the review's
  expect(pickReviewWorktrees(before, after, "cccc")).toEqual([
    "/Users/x/Work/worktrees/recruitee-pr-42",
  ]);
});

test("pickReviewWorktrees: a pre-existing worktree at the sha is not claimed", () => {
  const after = parseWorktrees(PORCELAIN);
  const before = after.map((w) => w.path); // nothing is new
  expect(pickReviewWorktrees(before, after, "cccc")).toEqual([]);
});

test("pickReviewWorktrees: without a sha, records every newly-appeared worktree", () => {
  const before = ["/Users/x/Work/recruitee"];
  const after = parseWorktrees(PORCELAIN);
  expect(pickReviewWorktrees(before, after, undefined)).toEqual([
    "/Users/x/Work/recruitee/.claude/worktrees/pr-19373",
    "/Users/x/Work/worktrees/recruitee-pr-42",
  ]);
});

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(
    ["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (p.exitCode !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

// An origin with a lockfile on main, and a clone with a linked worktree on
// `feature`, pushed and tracking.
function repo() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "docket-wt-")));
  const origin = join(tmp, "origin");
  git(tmp, "init", "-q", "-b", "main", origin);
  writeFileSync(join(origin, "pnpm-lock.yaml"), "lock\n");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "init");
  const clone = join(tmp, "clone");
  git(tmp, "clone", "-q", origin, clone);
  const wt = join(tmp, "wt");
  git(clone, "worktree", "add", "-q", "-b", "feature", wt);
  git(wt, "push", "-q", "-u", "origin", "feature");
  return { tmp, origin, clone, wt };
}

const IGNORE = ["**/pnpm-lock.yaml", "docs/plans/**"];

test("inspectWorktree: changes under ignored paths don't count, anything else does", () => {
  const r = repo();
  writeFileSync(join(r.wt, "pnpm-lock.yaml"), "rewritten\n");
  mkdirSync(join(r.wt, "docs", "plans"), { recursive: true });
  writeFileSync(join(r.wt, "docs", "plans", "p.md"), "plan\n");
  expect(inspectWorktree(r.wt, IGNORE)).toEqual({ changes: [], unlanded: 0 });
  expect(nothingToLose(inspectWorktree(r.wt, IGNORE))).toBe(true);

  writeFileSync(join(r.wt, "scratch.md"), "mine\n");
  expect(inspectWorktree(r.wt, IGNORE)).toEqual({
    changes: ["?? scratch.md"],
    unlanded: 0,
  });
  expect(inspectWorktree(r.wt, []).changes).toEqual([
    " M pnpm-lock.yaml",
    "?? docs/",
    "?? scratch.md",
  ]);
});

test("inspectWorktree: commits on a remote ref or in a landed sha have landed; local-only ones haven't", () => {
  const r = repo();
  writeFileSync(join(r.wt, "a.txt"), "a\n");
  git(r.wt, "add", "a.txt");
  git(r.wt, "commit", "-qm", "pushed");
  git(r.wt, "push", "-q");
  expect(inspectWorktree(r.wt, IGNORE)).toEqual({ changes: [], unlanded: 0 });

  writeFileSync(join(r.wt, "b.txt"), "b\n");
  git(r.wt, "add", "b.txt");
  git(r.wt, "commit", "-qm", "local");
  expect(inspectWorktree(r.wt, IGNORE)).toEqual({ changes: [], unlanded: 1 });
  expect(nothingToLose(inspectWorktree(r.wt, IGNORE))).toBe(false);

  // squash-merged and the branch deleted: only the PR head says it landed
  const head = git(r.wt, "rev-parse", "HEAD");
  expect(inspectWorktree(r.wt, IGNORE, [head]).unlanded).toBe(0);
});

test("inspectWorktree: a git failure is an error, never nothing to lose", () => {
  const tmp = mkdtempSync(join(tmpdir(), "docket-nogit-"));
  const v = inspectWorktree(tmp, IGNORE);
  expect("error" in v).toBe(true);
  expect(nothingToLose(v)).toBe(false);
  expect("error" in inspectWorktree(join(tmp, "gone"), IGNORE)).toBe(true);
  const r = repo();
  expect("error" in inspectWorktree(r.wt, IGNORE, ["f".repeat(40)])).toBe(true);
});

test("landedShas: a head missing locally is fetched from the pull ref, else left out", () => {
  const r = repo();
  git(r.origin, "checkout", "-q", "--detach");
  writeFileSync(join(r.origin, "pr.txt"), "pr\n");
  git(r.origin, "add", "pr.txt");
  git(r.origin, "commit", "-qm", "pr head");
  const sha = git(r.origin, "rev-parse", "HEAD");
  git(r.origin, "update-ref", "refs/pull/7/head", sha);
  git(r.origin, "checkout", "-q", "main");

  expect(landedShas(r.clone, sha, "8")).toEqual([]);
  expect(landedShas(r.clone, sha, "7")).toEqual([sha]);
  expect(landedShas(r.clone, sha, "7")).toEqual([sha]);
});
