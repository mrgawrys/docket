import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { DenialGroup } from "./denials";
import type { HookEvent, HookRecord, Todo } from "./hooks";
import type { Logger } from "./log";
import { pidAlive } from "./proc";
import type { Summary } from "./summary";

export type Verdict = "approved" | "changes-requested" | "commented";
export type Status =
  | "reviewing"
  | "ready"
  | "failed"
  | "canceled"
  | "skipped"
  | "done"
  | "open"
  | "finished"
  | Verdict;

// Which world an entry belongs to: "review" — a PR awaiting the user's review
// (bare org/repo#N keys); "mine" — a PR the user authored ("mine:" prefix).
export type EntryKind = "review" | "mine";
// What a TUI tab lists: an entry kind, or merged mine entries with to-dos left.
export type View = EntryKind | "finished";
export type EndReason = "dismissed" | "merged" | "closed" | "finished";

export interface Entry {
  status: Status;
  // The user's own label for the row, shown in place of the key.
  name?: string;
  title?: string;
  url?: string;
  local_path?: string;
  session_id?: string;
  // The claude background session docket last put this row's work in, and
  // the live `docket attach` on it (a dead pid means nobody is attached).
  agent_session?: string;
  agent_attach_pid?: number;
  // The row's life is over but its agent was busy: the poll cycle finishes
  // the ending (worktree cleanup, done) once the agent stops.
  closing?: { reason: EndReason };
  pid?: number;
  error?: string;
  flags?: string[];
  done_reason?: "merged" | "closed";
  // The review event this entry last accounted for — review kind: the user's
  // own review of someone's PR; mine kind: someone else's review of the
  // user's PR. Sync only acts on reviews submitted after this cursor.
  review_at?: string;
  // Mine entries: the PR's head branch, captured at poll time so TUI
  // keypresses resolve checkouts without a gh round-trip.
  branch?: string;
  // Mine entries: the resolved working copy for the PR branch — the user's
  // clone, the user's worktree, or docket's own. Openers, enter, and the
  // receive runner's cwd all read it.
  checkout_path?: string;
  // Set when checkout_path is docket's own detached copy rather than the
  // user's checkout, with why the user's was passed over.
  checkout_fallback?: { reason: string };
  // The head each copy docket made was handed, by path — a detached fallback,
  // a tracking worktree, one a visit created. A HEAD past it means someone
  // committed work that lives nowhere else yet. Kept for as long as the copy
  // stands, whatever later runs resolve to.
  fallback_bases?: Record<string, string>;
  // docket created the branch itself (`worktree add -b`), so the ref is
  // docket's to delete at cleanup. Written once; never derived from where a
  // later run happened to land.
  branch_owned?: boolean;
  // Mine entries: who left the newest actionable review. The panel shows it,
  // and the TUI never fetches — so sync records it here.
  reviewer?: string;
  // Review threads on the user's own PR, as of the last sync: the unresolved
  // count is what the row shows where a review row shows its issue count.
  threads?: { unresolved: number; total: number };
  note?: string;
  // Absolute paths of git worktrees this review created, discovered after the
  // run wherever the agent put them; cleanupEntry removes exactly these.
  worktrees?: string[];
  // What the run reported (`docket report`), so the queue renders from state
  // alone instead of reading a run log per row.
  summary?: Summary;
  // Parsed once from the run log too, for the same reason; absent when the
  // run had no denials.
  denials?: DenialGroup[];
  // GitHub's last activity on the PR, refreshed by poll and sync. Distinct
  // from updated_at, which is docket's own bookkeeping.
  pr_updated_at?: string;
  // Mine entries: lifecycle hooks fired so far, one record per event.
  hooks?: Partial<Record<HookEvent, HookRecord>>;
  // Mine entries: follow-up work from the After-merge notes and hooks.
  todos?: Todo[];
  updated_at: string;
}

export type State = Record<string, Entry>;

export function timestamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function ensureState(statePath: string): void {
  mkdirSync(dirname(statePath), { recursive: true });
  // size check: self-heal for a truncated/empty state.json
  if (!existsSync(statePath) || statSync(statePath).size === 0)
    writeFileSync(statePath, "{}\n");
}

export function loadState(statePath: string): State {
  ensureState(statePath);
  const s = JSON.parse(readFileSync(statePath, "utf8")) as State;
  // review_at used to be called my_review_at; migrate on read, so the old
  // name dies on the next save.
  for (const e of Object.values(s)) {
    const legacy = e as Entry & { my_review_at?: string };
    if (legacy.my_review_at !== undefined) {
      e.review_at ??= legacy.my_review_at;
      delete legacy.my_review_at;
    }
  }
  return s;
}

export function saveState(statePath: string, s: State): void {
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  renameSync(tmp, statePath);
}

// Parallel background runners update state concurrently; a plain
// read-modify-write would lose whichever update lands first.
function withStateLock<T>(statePath: string, fn: () => T): T {
  const lockDir = `${statePath}.lock`;
  let deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch {
      if (Date.now() > deadline) {
        // holder died mid-write; the critical section is milliseconds
        rmSync(lockDir, { recursive: true, force: true });
        deadline = Date.now() + 5000;
        continue;
      }
      Bun.sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

export function updateEntry(
  statePath: string,
  key: string,
  fn: (e: Entry | undefined) => Entry,
): Entry {
  return withStateLock(statePath, () => {
    const s = loadState(statePath);
    s[key] = fn(s[key]);
    saveState(statePath, s);
    return s[key];
  });
}

// Merge a patch over the existing entry (or a fresh one) and stamp updated_at,
// so callers never hand-roll the missing-entry default or the timestamp.
export function patchEntry(
  statePath: string,
  key: string,
  patch: Partial<Entry>,
): Entry {
  return updateEntry(
    statePath,
    key,
    (e) =>
      ({
        ...(e ?? { updated_at: "" }),
        ...patch,
        updated_at: timestamp(),
      }) as Entry,
  );
}

// Not a patchEntry: activity on GitHub is not a docket change, and stamping
// updated_at would reset reconcileOrphans' grace period.
export function recordActivity(
  statePath: string,
  key: string,
  at: string | undefined,
): void {
  if (!at) return;
  const e = loadState(statePath)[key];
  if (!e || e.pr_updated_at === at) return;
  // a key removed since the read stays removed: JSON drops the undefined
  updateEntry(
    statePath,
    key,
    (cur) => (cur && { ...cur, pr_updated_at: at }) as Entry,
  );
}

// Not a patchEntry, for recordActivity's reason. A blank name clears it.
export function nameEntry(
  statePath: string,
  key: string,
  name: string,
): string {
  if (!loadState(statePath)[key]) return `${key}: gone`;
  const trimmed = name.trim();
  updateEntry(statePath, key, (cur) => {
    if (!cur) return cur as unknown as Entry;
    const { name: _, ...rest } = cur;
    return trimmed ? { ...rest, name: trimmed } : rest;
  });
  return trimmed ? `named ${bareKey(key)}: ${trimmed}` : `${key}: name cleared`;
}

export function setStatus(
  statePath: string,
  key: string,
  status: Status,
  error?: string,
): void {
  patchEntry(statePath, key, {
    status,
    ...(error !== undefined ? { error } : {}),
  });
}

export function markDone(
  statePath: string,
  key: string,
  reason: "merged" | "closed",
): void {
  patchEntry(statePath, key, { status: "done", done_reason: reason });
}

export function markReviewed(
  statePath: string,
  key: string,
  verdict: Verdict,
  reviewedAt: string,
  flags: string[],
): void {
  patchEntry(statePath, key, {
    status: verdict,
    review_at: reviewedAt,
    flags,
  });
}

// The one definition of "this review is running"; exceptPid lets the exec
// runner ignore its own pid when checking for a rival.
export function isLiveReview(e: Entry, exceptPid?: number): boolean {
  return (
    e.status === "reviewing" &&
    e.pid !== undefined &&
    e.pid !== exceptPid &&
    pidAlive(e.pid)
  );
}

export function liveRunners(s: State): string[] {
  return Object.entries(s)
    .filter(([, e]) => isLiveReview(e))
    .map(([k]) => k);
}

export function pendingEntries(s: State, view?: View): [string, Entry][] {
  return Object.entries(s)
    .filter(([, e]) => e.status !== "done")
    .filter(([k, e]) => {
      if (view === undefined) return true;
      if (view === "finished") return e.status === "finished";
      return entryKind(k) === view && e.status !== "finished";
    })
    .sort(([, a], [, b]) => a.updated_at.localeCompare(b.updated_at));
}

// The stored status is shared between the two kinds of entry; the word the
// user reads is not. A run on one of their own PRs addresses feedback — it
// never reviews — and its finished state is fixes waiting for their eyes.
const MINE_STATUS_LABEL: Partial<Record<Status, string>> = {
  reviewing: "addressing",
  ready: "fixes ready",
};

export function statusLabel(key: string, status: Status): string {
  return entryKind(key) === "mine"
    ? (MINE_STATUS_LABEL[status] ?? status)
    : status;
}

export function entryKind(key: string): EntryKind {
  return key.startsWith("mine:") ? "mine" : "review";
}

// The key without its kind prefix; identity for review keys. gh must never
// see the prefix — splitKey strips it too.
export function bareKey(key: string): string {
  return key.startsWith("mine:") ? key.slice("mine:".length) : key;
}

export const mineKey = (key: string): string => `mine:${bareKey(key)}`;

// Every newly tracked PR of the user's, however it arrived. The feedback
// cursor starts now: without it every review the PR ever got reads as new,
// and the next sync would re-address feedback already in the branch.
export function newMineEntry(pr: {
  title: string;
  url: string;
  local_path?: string;
  branch?: string;
  isDraft?: boolean;
  updatedAt?: string;
}): Entry {
  return {
    status: "open",
    title: pr.title,
    url: pr.url,
    ...(pr.local_path ? { local_path: pr.local_path } : {}),
    review_at: timestamp(),
    ...(pr.branch ? { branch: pr.branch } : {}),
    ...(pr.isDraft ? { flags: ["draft"] } : {}),
    ...(pr.updatedAt ? { pr_updated_at: pr.updatedAt } : {}),
    hooks: {},
    updated_at: timestamp(),
  };
}

export function normalizeKey(input: string): string {
  const prefix = input.startsWith("mine:") ? "mine:" : "";
  let key = input.slice(prefix.length);
  const url = key.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (url) key = `${url[1]}/${url[2]}#${url[3]}`;
  // No colon survives past the prefix: today "mine:org/repo#N" without this
  // would silently parse with "mine:org" as the org.
  if (key.includes(":") || !/^[^/#\s]+\/[^/#\s]+#\d+$/.test(key)) {
    throw new Error(
      `cannot parse '${input}' — expected ORG/REPO#NUM or a GitHub PR URL` +
        ` (optionally prefixed mine:)`,
    );
  }
  return prefix + key;
}

export function splitKey(key: string): { repo: string; number: string } {
  const bare = bareKey(key);
  const i = bare.lastIndexOf("#");
  return { repo: bare.slice(0, i), number: bare.slice(i + 1) };
}

export function reconcileOrphans(statePath: string, log: Logger): void {
  const s = loadState(statePath);
  for (const [key, e] of Object.entries(s)) {
    if (e.status !== "reviewing") continue;
    if (isLiveReview(e)) continue; // live background runner
    // a just-spawned runner records its pid within moments — give it a grace period
    if (
      e.pid === undefined &&
      Date.now() - Date.parse(e.updated_at) < 2 * 60_000
    )
      continue;
    setStatus(statePath, key, "failed", "previous run died mid-review");
    log(
      `ORPHAN ${key}: previous run died mid-review, marked failed — retry with: docket retry ${key}`,
    );
  }
}
