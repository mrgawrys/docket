# Worktree leaks — Design

> **To act on this design:** pick a mode — *vibe* (right now, no machinery),
> *review each task* (per-task diffs), *review at the end* (one subagent
> builds, one review at the end), or *plan first* (`writing-plans`, then how it gets built).
> Ask the user which; don't pick for them.

## Problem

Worktrees pile up. On one machine, 33 worktrees of merged or closed PRs sat
in the user's worktree folder and 14 docket copies under
`<stateDir>/checkouts` — about 50 GB. Three causes, all in how docket decides
whether a worktree holds anything worth keeping:

```
user's worktree for a mine PR
 ├─ "dirty" at receive → docket makes its own detached copy
 │     the dirt was almost always noise: untracked plan files (11 of 19)
 │     or a lockfile rewritten by an install (7 of 19)
 │     → at merge: the copy is "kept — it has commits" (HEAD moved),
 │       even when those commits were pushed and merged (9 of 14)
 │     → the user's worktree is never considered at all
 └─ clean → adopted as checkout_path, but not owned
       → at merge: never removed (only worktrees[] is ever deleted)
```

The remaining 5 kept copies were real: receive-run fixes nobody
cherry-picked. Docket sent one notification at merge, marked the entry done,
and the copies were forgotten.

The root cause is that "is there anything to lose here?" is answered twice,
differently: `resolveCheckout` calls any `git status` output dirty, and
`removeWorktree` calls any moved HEAD precious.

## Decisions

- **One check answers "anything to lose?"** for every caller: the receive
  checkout policy, the keep guard on docket's copies, and the new removal of
  the user's worktree.
- **Ignored paths don't count.** A new config key, `ignore_dirty_paths`,
  lists git-style globs. Changes under them — untracked or modified — count as
  neither dirt at receive time nor loss at cleanup. Anything else does,
  untracked scratch files included.
- **Default list is lockfiles**; setting the key replaces it.
- **Unlanded commits are commits no remote branch and no PR head contains** —
  not "HEAD moved since docket made the copy".
- **The user's own worktree is removed at merge/close** when the check finds
  nothing to lose. Ignored-path and gitignored files (`.env.local`, builds) go
  with it — accepted, they are rebuildable. Its local branch is deleted
  too, since the check has just shown every commit on it landed.
- **Never the main working tree.** Only a linked worktree is ever removed.
- **Anything kept becomes a to-do, not a notification.** The entry stays
  `finished` in the TUI until the to-do is ticked; ticking a worktree to-do
  removes that worktree there and then.

## Config: `ignore_dirty_paths`

```json
"ignore_dirty_paths": ["docs/plans/**", "**/pnpm-lock.yaml", "**/package-lock.json"]
```

Git pathspec globs (`:(glob)` magic), relative to the worktree root. Unset
means the default:

```
**/pnpm-lock.yaml  **/package-lock.json  **/yarn.lock
**/bun.lock  **/bun.lockb  **/mix.lock  **/Gemfile.lock
```

Set means exactly the given list; `[]` turns ignoring off. Config validation
rejects anything but an array of strings, in the same style as
`extra_receive_allowed_tools`. Per the repo rule for config keys: doctor
prints the effective list (tests included), and `docs/configuration.md` plus
the README document the key. No wizard question — the default is right for
most setups.

## The check

One function, alongside the worktree helpers:

```ts
type WorktreeVerdict = {
  changes: string[];   // porcelain lines outside ignore_dirty_paths
  unlanded: number;    // commits on HEAD that no remote ref or landed sha contains
};

inspectWorktree(path: string, ignore: string[], landed?: string[]): WorktreeVerdict | { error: string }
```

- `changes`: `git status --porcelain -- . ':(exclude,glob)<p>' …` — git does
  the matching; docket parses nothing but lines.
- `unlanded`: `git rev-list --count HEAD --not --remotes <landed…>`. `landed`
  is the PR's final head sha at cleanup. Squash merges delete the branch, and
  a pruned remote-tracking ref would otherwise make pushed work look
  unpushed. A landed sha missing locally is fetched via
  `refs/pull/<n>/head`; if that fails it is left out, which errs on the side
  of keeping.
- Any git failure returns `error`. Callers treat an error as "something to
  lose": keep, never remove.

"Nothing to lose" means `changes.length === 0 && unlanded === 0`.

## Callers

**Receive checkout policy** (`resolveCheckout`). The dirty test becomes
`changes.length > 0`. The diverged test is unchanged. A worktree with only
ignored-path noise is used in place, so no copy is made.

The receive prompt gains one line for this case: the working copy may hold
uncommitted changes the author left; commit only files you changed, staged
by path — never `git add -A` or `commit -a`.

**Keep guard on docket's copies** (`removeWorktree`). Replace
`HEAD !== fallback_bases[wt]` with the check: a copy is kept when it has
unlanded commits or counted changes. `fallback_bases` stays in state but is
no longer the deciding test.

**User's worktree at merge/close** (new, in `cleanupEntry`, mine entries
only). The target is `checkout_path` when it is not in `worktrees[]`, exists,
is a linked worktree of the clone, not its main working tree, and still has
the entry's branch checked out. A worktree the user has switched to another
branch, or detached, is no longer the PR's: skipped, no to-do. If the check
finds nothing to lose, docket runs `git worktree remove --force`, then
`git branch -D <entry.branch>` on success. Otherwise it is kept.

**Kept → to-do.** `cleanupEntry` already returns what it kept; `retire` and
the dismiss path turn each kept worktree into a to-do instead of a
notification:

```
kept /…/checkouts/Recruitee-tellent-ai/record-model-calls — 3 commits never
landed; cherry-pick or drop them. Tick to remove the worktree.
```

When ticking will also delete a branch, the text says "Tick to remove the
worktree and its branch." A worktree git could not inspect says "Remove it by
hand, then tick." — ticking once the path is gone just marks it done.

`Todo` gains `worktree?: string`, `branch?: string` and a new source
`"cleanup"`. An entry with open to-dos retires as `finished` (existing
behavior), so it stays visible. `tickTodo` on a to-do carrying `worktree`
removes that worktree (`worktree remove --force` from the entry's clone),
and its `branch` while the worktree still has it checked out, before marking
it done; unticking does nothing to disk. If removal fails, the to-do stays
open and the status line says why. The TUI's background tick only ever
ticks — a repeated press never reopens the to-do.

Dismissing never drops an open worktree to-do: the entry stays `finished`
and the status line says so.

## Error handling

- Inspection or fetch fails → keep and to-do; the to-do text names the error.
- Removal fails → logged as today (`could not remove worktree`), kept, to-do.
- `branch -D` fails → logged (`could not delete branch`); the worktree is gone.
- A `checkout_path` that is the clone itself, gone, or not a worktree → skipped
  silently. Nothing to clean.

## Testing

Real temporary git repos, as `tests/checkout.test.ts` already does:

- `inspectWorktree`: ignored untracked and modified files don't count;
  unignored untracked files do; a commit on a remote ref and one contained in
  a landed sha both count as landed; a local-only commit doesn't; git failure
  → error.
- `resolveCheckout`: a worktree dirty only under ignored paths is used in
  place; one with a scratch file still falls back.
- `cleanupEntry`: a pushed fallback copy is removed; one with unlanded commits
  is kept and returned; the user's clean worktree is removed with its branch;
  one with counted changes is kept; the main working tree is never touched.
- `retire`/dismiss: kept worktrees become `cleanup` to-dos and the entry is
  `finished`.
- `tickTodo`: ticking a worktree to-do removes the directory; a failed
  removal leaves the to-do open.
- Config validation and the doctor line for `ignore_dirty_paths`.

## Out of scope

- Worktrees with no docket entry (local experiments, review checkouts made by
  hand). Docket only cleans what a PR entry points at.
- A one-off sweep of existing leftovers — done by hand on 2026-12-02.
- Making worktree setup stop rewriting lockfiles (its own fix, elsewhere).

Ships as a minor release: users will see a new config key and changed
cleanup behavior.
