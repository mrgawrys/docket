#!/usr/bin/env bun

import { ghBin, paths as resolvePaths } from "./config";
import { doctorCommand } from "./doctor";
import { ghAccountToken, prView } from "./github";
import { makeFeed, runLogged } from "./activity";
import { makeLogger, type Echo } from "./log";
import { selfArgs } from "./proc";
import { acquireLock } from "./lock";
import { killEntry } from "./list";
import { attachCommand } from "./attach";
import { agentsCli, isAttached, listAgents, retireAgent } from "./agents";
import { dismissKey, endMessage, endRow } from "./ending";
import { pollCycle } from "./poll";
import {
  execReview,
  startReview,
  type Ctx,
  type StartResult,
} from "./reviewer";
import { offCommand, onCommand } from "./scheduler";
import {
  bareKey,
  mineKey,
  newMineEntry,
  ensureState,
  entryKind,
  loadState,
  normalizeKey,
  reconcileOrphans,
  setStatus,
  splitKey,
  timestamp,
  updateEntry,
} from "./state";
import { logCommand, statusCommand, watchCommand } from "./status";
import { reconcile, startReceive } from "./sync";
import { visitEntry } from "./visit";
import { runTui, type ActionResult } from "./tui/app";
import { childOwnsTerminal } from "./tui/suspend";
import { handledKey, reportKey } from "./report";
import { hooksCommand } from "./hookscmd";
import { promptCommand } from "./wizard/prompt";
import { resolveConfig } from "./wizard/trigger";

const USAGE = `docket — pre-run Claude Code reviews for PRs awaiting you

Usage:
  docket                    review queue (enter resume, s shell, d diff,
                            D denials, w watch live, r retry, x dismiss,
                            K kill, p poll, S sync, ? help, q quit)
  docket poll [--dry-run]   one poll cycle (what launchd runs); reviews run
                            in parallel as detached background processes
  docket sync               reconcile state with GitHub
  docket review <pr> [note] force-review a PR (org/repo#N or a GitHub PR URL)
  docket receive <pr> [note] act on review feedback on your own PR (addresses
                            the feedback in the PR's checkout; edits +
                            local commits only, never pushes)
  docket retry <key>        re-run a failed review
  docket dismiss <key>      mark done + remove the PR worktree
  docket report <key> …     a run's summary for the queue (agents call this)
  docket handled <key>      your PR's review is dealt with: leave ready
  docket doctor             check setup: config, clones, gh, claude, code-review plugin
  docket prompt             set the review task (and the tools it needs)
  docket hooks [sub]        lifecycle hooks for your PRs: list, payload <pr>,
                            test <pr> [--event E], edit [pr]
  docket status             poller state, live poll, state counts
  docket log [n]            last n log lines (default 20)
  docket watch [pr]         follow the log live; with a PR (org/repo#N or
                            URL), follow that running review instead
  docket on | off           enable/disable the scheduled poller
`;

type Command = (args: string[]) => Promise<number>;

async function withCtx(
  fn: (ctx: Ctx) => Promise<number>,
  echo?: Echo,
): Promise<number> {
  const paths = resolvePaths();
  // Both streams, because the wizard both asks and prints: the launchd poller
  // has neither, and must never end up waiting on a prompt nobody can answer.
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const found = await resolveConfig(paths, interactive);
  if ("code" in found) return found.code;
  const cfg = found.cfg;
  ensureState(paths.statePath);
  const log = makeLogger(paths.logPath, echo);
  let ghEnv = process.env as Record<string, string>;
  if (cfg.gh_account) {
    // pin every gh call (and claude's gh calls) to one account — the poller
    // must not depend on whichever account `gh auth switch` left active
    const t = ghAccountToken(ghBin(), cfg.gh_account);
    if ("error" in t) {
      console.error(
        `cannot resolve a token for gh account '${cfg.gh_account}' — ` +
          `run: gh auth login (then gh auth status)\n${t.error}`,
      );
      return 1;
    }
    ghEnv = { ...ghEnv, GH_TOKEN: t.token };
  }
  const ctx: Ctx = {
    cfg,
    paths,
    log,
    gh: { gh: ghBin(), log, logPath: paths.logPath, env: ghEnv },
    counters: { started: 0, failed: 0, skipped: 0, synced: 0 },
    current: { key: "" },
  };
  return fn(ctx);
}

async function withSignals(
  onSignal: () => void,
  fn: () => Promise<number>,
): Promise<number> {
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    return await fn();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

// Reviews themselves run detached, so lock holders are always short-lived:
// the lock only stops overlapping poll/sync cycles from double-starting work.
async function runLocked(ctx: Ctx, fn: () => Promise<number>): Promise<number> {
  const release = acquireLock(ctx.paths.lockDir, ctx.log);
  if (!release) return 0; // another live run holds the lock
  const onSignal = () => {
    // A poll started with `p` outlives the keystroke, so a suspended child may
    // hold the terminal by now — that Ctrl+C is the child's, not our cancel.
    if (childOwnsTerminal()) return;
    ctx.log("canceled (interrupted)");
    release();
    process.exit(130);
  };
  try {
    return await withSignals(onSignal, async () => {
      reconcileOrphans(ctx.paths.statePath, ctx.log);
      return fn();
    });
  } finally {
    release();
  }
}

// review/retry don't take the poll lock: they only mark state and spawn a
// runner, and double-starts are stopped by the live-pid checks. Holding the
// lock would make them silently no-op whenever a poll cycle is in flight.
async function runUnlocked(
  ctx: Ctx,
  fn: () => Promise<number>,
): Promise<number> {
  reconcileOrphans(ctx.paths.statePath, ctx.log);
  return fn();
}

// Normalize a PR argument, printing the usage/parse error itself; null = bail.
function keyArg(raw: string | undefined, usage: string): string | null {
  if (!raw) {
    console.error(usage);
    return null;
  }
  try {
    return normalizeKey(raw);
  } catch (e) {
    console.error((e as Error).message);
    return null;
  }
}

// Where a verb's user-facing lines go. The CLI prints them; the TUI hands in
// a collector instead, because Ink owns the terminal — a console.log there
// lands in the middle of the rendered frame and the user never sees it as a
// message.
export interface Out {
  ok: (line: string) => void;
  err: (line: string) => void;
}
const CONSOLE: Out = {
  ok: (line) => console.log(line),
  err: (line) => console.error(line),
};

const startedMsg = (key: string, result: StartResult, out: Out): number => {
  if (result === "started") {
    out.ok(
      `${key}: run started in the background — you'll get a notification; follow with: docket watch`,
    );
  } else if (result === "already-running") {
    out.ok(`${key}: a run is already in flight`);
  }
  return result === "spawn-failed" ? 1 : 0;
};

// startedMsg for receive runs: a skip carries a reason (blocked checkout,
// unmapped repo) just written to the entry — report it and fail, whichever
// door (receive, retry, the TUI's r) the run came through.
const receiveStartedMsg = (
  ctx: Ctx,
  key: string,
  result: StartResult,
  out: Out,
): number => {
  if (result === "skipped") {
    const e = loadState(ctx.paths.statePath)[key];
    out.err(`${key}: not started — ${e?.error ?? "skipped"}`);
    return 1;
  }
  return startedMsg(key, result, out);
};

const pollLocked = (ctx: Ctx, dry: boolean): Promise<number> =>
  runLocked(ctx, async () => {
    await pollCycle(ctx, dry);
    return 0;
  });

const syncLocked = (ctx: Ctx): Promise<number> =>
  runLocked(ctx, async () => {
    await reconcile(ctx);
    ctx.log(`sync complete: ${ctx.counters.synced} updated`);
    return 0;
  });

function fetchTitleUrl(
  ctx: Ctx,
  key: string,
  out: Out,
): { title?: string; url?: string } | null {
  const { repo, number } = splitKey(key);
  const info = prView<{ title?: string; url?: string }>(
    ctx.gh,
    repo,
    number,
    "title,url",
  );
  if (!info) out.err(`cannot fetch ${key} from GitHub (does the PR exist?)`);
  return info;
}

const retryKey = (
  ctx: Ctx,
  key: string,
  note?: string,
  out: Out = CONSOLE,
): Promise<number> =>
  runUnlocked(ctx, async () => {
    const entry = loadState(ctx.paths.statePath)[key];
    if (!entry) {
      out.err(`unknown key: ${key}`);
      return 1;
    }
    if (entryKind(key) === "mine") {
      return receiveStartedMsg(
        ctx,
        key,
        await startReceive(ctx, key, entry, note),
        out,
      );
    }
    const { repo } = splitKey(key);
    const result = await startReview(
      ctx,
      key,
      repo,
      entry.title ?? "",
      entry.url ?? "",
      note,
    );
    return startedMsg(key, result, out);
  });

// Start a receive run for one of the user's own PRs — the mirror of `docket
// review`. The key is stored under the mine: prefix whatever shape came in.
const receiveKey = (
  ctx: Ctx,
  rawKey: string,
  note: string | undefined,
  out: Out = CONSOLE,
): Promise<number> =>
  runUnlocked(ctx, async () => {
    const key = mineKey(rawKey);
    const { repo } = splitKey(key);
    // Refuse before anything is written: a typo'd repo must not leave a
    // permanent skipped row in the mine view. An already-tracked entry may
    // carry its own local_path, so only new keys are gated on the mapping.
    if (!(repo in ctx.cfg.repos) && !loadState(ctx.paths.statePath)[key]) {
      out.err(`${repo} is not mapped in "repos" — add its clone path`);
      return 1;
    }
    const info = fetchTitleUrl(ctx, key, out);
    if (!info) return 1;
    updateEntry(ctx.paths.statePath, key, (e) =>
      e
        ? {
            ...e,
            title: info.title ?? e.title ?? "",
            url: info.url ?? e.url ?? "",
            updated_at: timestamp(),
          }
        : newMineEntry({
            title: info.title ?? "",
            url: info.url ?? "",
            local_path: ctx.cfg.repos[repo],
          }),
    );
    const entry = loadState(ctx.paths.statePath)[key]!;
    return receiveStartedMsg(
      ctx,
      key,
      await startReceive(ctx, key, entry, note),
      out,
    );
  });

const help: Command = async () => {
  console.log(USAGE);
  return 0;
};

// Force-review a PR by key — `docket review` and the TUI's `n` (queue view).
const reviewKey = (
  ctx: Ctx,
  key: string,
  note: string | undefined,
  out: Out = CONSOLE,
): Promise<number> =>
  runUnlocked(ctx, async () => {
    const { repo } = splitKey(key);
    const info = fetchTitleUrl(ctx, key, out);
    if (!info) return 1;
    const result = await startReview(
      ctx,
      key,
      repo,
      info.title ?? "",
      info.url ?? "",
      note,
    );
    return startedMsg(key, result, out);
  });

const keyed =
  (
    usage: string,
    run: (ctx: Ctx, key: string, note?: string) => Promise<number>,
  ): Command =>
  (args) =>
    withCtx(async (ctx) => {
      const key = keyArg(args[0], `usage: docket ${usage}`);
      return key ? run(ctx, key, args[1]) : 1;
    });

const review = keyed("review ORG/REPO#NUM|URL [note]", (ctx, key, note) =>
  reviewKey(ctx, bareKey(key), note),
);
const retry = keyed("retry ORG/REPO#NUM [note]", retryKey);
const receive = keyed("receive ORG/REPO#NUM|URL [note]", receiveKey);

// internal: the detached runner `startReview` spawns — one foreground review
const exec: Command = (args) =>
  withCtx((ctx) => {
    const key = args[0];
    if (!key) {
      console.error("usage: docket exec ORG/REPO#NUM");
      return Promise.resolve(1);
    }
    const onSignal = () => {
      ctx.current.child?.kill("SIGTERM");
      if (ctx.current.key) {
        setStatus(
          ctx.paths.statePath,
          ctx.current.key,
          "canceled",
          "run interrupted",
        );
        ctx.log(
          `CANCELED ${ctx.current.key} (interrupted) — retry with: docket retry ${ctx.current.key}`,
        );
      }
      process.exit(130);
    };
    return withSignals(onSignal, () => execReview(ctx, key));
  });

// internal: the TUI's work sessions. Logs go to the file only — the terminal
// is about to be the session's.
const attach: Command = (args) =>
  withCtx(
    (ctx) => {
      const key = args[0];
      if (!key) {
        console.error("usage: docket attach KEY [--cwd PATH]");
        return Promise.resolve(1);
      }
      const i = args.indexOf("--cwd");
      const cwd = i > 0 ? args[i + 1] : undefined;
      return attachCommand(ctx, key, cwd ? { cwd } : {});
    },
    () => {},
  );

const sync: Command = () => withCtx(syncLocked);

const poll: Command = (args) =>
  withCtx((ctx) => pollLocked(ctx, args.includes("--dry-run")));

const dismiss: Command = (args) =>
  withCtx(async (ctx) => {
    const key = keyArg(args[0], "usage: docket dismiss ORG/REPO#NUM");
    if (!key) return 1;
    if (!loadState(ctx.paths.statePath)[key]) {
      console.error(`unknown key: ${key}`);
      return 1;
    }
    console.log(await dismissKey(ctx, key));
    return 0;
  });

// internal: the TUI's last to-do ticked on a finished row.
const finish: Command = (args) =>
  withCtx(async (ctx) => {
    const key = args[0];
    if (!key) {
      console.error("usage: docket finish KEY");
      return 1;
    }
    const r = await endRow(ctx, key, "finished");
    console.log(endMessage(`${key}: all done`, r));
    return 0;
  });

const STOP_AGENT_MESSAGE = {
  stopped: "agent stopped",
  untracked: "attached in another terminal — left it running",
  none: "no agent to stop",
  unavailable:
    "couldn't reach claude — forgot the agent, it may still be running",
} as const;

const STILL_CLOSING_MESSAGE =
  "couldn't reach claude — still waiting on its agent, the row stays closing";

// internal: K on a row with an agent. The user asked, so a busy one stops too,
// and a closing row ends.
const stopAgent: Command = (args) =>
  withCtx(async (ctx) => {
    const key = args[0];
    if (!key) {
      console.error("usage: docket stop-agent KEY");
      return 1;
    }
    const before = loadState(ctx.paths.statePath)[key];
    if (before?.closing && isAttached(before)) {
      console.log(
        `${key}: you are attached to its agent in another terminal — leave it there first`,
      );
      return 0;
    }
    const r = await retireAgent(ctx, key, { force: true });
    const closing = loadState(ctx.paths.statePath)[key]?.closing;
    if (closing && r === "unavailable") {
      console.log(`${key}: ${STILL_CLOSING_MESSAGE}`);
      return 0;
    }
    const head = `${key}: ${STOP_AGENT_MESSAGE[r]}`;
    console.log(
      closing ? endMessage(head, await endRow(ctx, key, closing.reason)) : head,
    );
    return 0;
  });

// Agent-facing: the key comes verbatim from the run's prompt, mine: prefix
// and all, so it is taken as given rather than normalized.
const report: Command = (args) =>
  withCtx(async (ctx) => {
    if (!args[0]) {
      console.error("usage: docket report KEY --headline TEXT [--issues N] …");
      return 1;
    }
    const r = reportKey(ctx, args[0], args.slice(1));
    (r.code ? console.error : console.log)(r.message);
    return r.code;
  });

const handled: Command = (args) =>
  withCtx(async (ctx) => {
    if (!args[0]) {
      console.error("usage: docket handled mine:ORG/REPO#NUM");
      return 1;
    }
    const r = await handledKey(ctx, args[0]);
    (r.code ? console.error : console.log)(r.message);
    return r.code;
  });

const doctor: Command = () => doctorCommand();
const prompt: Command = () => promptCommand();
const status: Command = () => withCtx((ctx) => statusCommand(ctx));
const log: Command = (args) => {
  const n = Number(args[0] ?? 20);
  return withCtx((ctx) =>
    logCommand(ctx, Number.isFinite(n) && n >= 1 ? n : 20),
  );
};
const watch: Command = (args) =>
  withCtx(async (ctx) => {
    if (args[0] === undefined) return watchCommand(ctx);
    const key = keyArg(args[0], "usage: docket watch [ORG/REPO#NUM|URL]");
    if (!key) return 1;
    return watchCommand(ctx, key);
  });
const hooks: Command = (args) => withCtx((ctx) => hooksCommand(ctx, args));
const on: Command = () => withCtx((ctx) => onCommand(ctx));
const off: Command = async () => offCommand();

const commands: Record<string, Command> = {
  help,
  review,
  receive,
  retry,
  exec,
  attach,
  "stop-agent": stopAgent,
  finish,
  sync,
  poll,
  dismiss,
  report,
  handled,
  doctor,
  prompt,
  hooks,
  status,
  log,
  watch,
  on,
  off,
};

// The row leaves the TUI's list at once — unless it has an agent, which may
// keep the row closing; then the verb decides.
function preEnd(ctx: Ctx, key: string): void {
  const e = loadState(ctx.paths.statePath)[key];
  if (e && !e.agent_session && e.agent_attach_pid === undefined)
    setStatus(ctx.paths.statePath, key, "done");
}

async function main(): Promise<number> {
  const [cmd, ...rest] = Bun.argv.slice(2);
  if (cmd === undefined) {
    // Every log line of this process lands in the feed, never on stderr,
    // where it would print over Ink's frame.
    const feed = makeFeed();
    // poll and sync run as children: their gh calls are synchronous, and in
    // this process they would freeze the queue for the whole cycle.
    const job = async (name: "poll" | "sync"): Promise<ActionResult> => {
      const code = await runLogged(selfArgs(name), feed.push, {
        DOCKET_LOG_ECHO: "1",
      });
      return {
        code,
        message: code === 0 ? undefined : `${name} exited ${code}`,
      };
    };
    // A verb in a child, reporting its last line: removing a worktree, a PR
    // lookup and a checkout are all synchronous git or gh.
    const verbJob = async (
      verb: string,
      key: string,
      note?: string,
    ): Promise<ActionResult> => {
      const lines: string[] = [];
      const argv = selfArgs(verb, key, ...(note === undefined ? [] : [note]));
      const code = await runLogged(argv, (l) => lines.push(l));
      return { code, message: lines.at(-1) ?? `${verb} ${key} exited ${code}` };
    };
    // Each chained: two quick dismisses would race on one clone's worktree
    // lock, and two quick starts both pass the live-run check before either
    // records its run.
    const chain = () => {
      let tail: Promise<unknown> = Promise.resolve();
      return (fn: () => Promise<ActionResult>): Promise<ActionResult> => {
        const done = tail.then(fn);
        tail = done.catch(() => {});
        return done;
      };
    };
    const dismissing = chain();
    const starting = chain();
    return withCtx(
      (ctx) =>
        runTui(
          ctx,
          {
            retry: (key) => starting(() => verbJob("retry", key)),
            review: (key, note) =>
              starting(() => verbJob("review", bareKey(key), note)),
            receive: (key, note) =>
              starting(() => verbJob("receive", key, note)),
            poll: () => job("poll"),
            sync: () => job("sync"),
            // Synchronous git, awaited by the caller: it is local work, and a
            // freshly cloned worktree is the slowest it gets.
            visit: async (key) => {
              const entry = loadState(ctx.paths.statePath)[key];
              if (!entry) return { reason: "no such entry" };
              const r = visitEntry(ctx, key, entry);
              return r.ok ? { path: r.path } : { reason: r.reason };
            },
            dismiss: (key) => {
              preEnd(ctx, key);
              return dismissing(() => verbJob("dismiss", key));
            },
            finish: (key) => {
              preEnd(ctx, key);
              return dismissing(() => verbJob("finish", key));
            },
            kill: (key) => killEntry(ctx, key).message,
            agents: () => listAgents(agentsCli(ctx)),
            stopAgent: (key) => dismissing(() => verbJob("stop-agent", key)),
          },
          feed,
        ),
      feed.push,
    );
  }
  if (cmd === "-h" || cmd === "--help") return help([]);
  const fn = commands[cmd];
  if (!fn) {
    console.error(`unknown subcommand: ${cmd} (try: docket help)`);
    return 1;
  }
  return fn(rest);
}

process.exit(await main());
