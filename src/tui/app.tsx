import { Box, render, Text, useApp, useInput, useWindowSize } from "ink";
import { openSync, watch } from "node:fs";
import { dirname } from "node:path";
import { ReadStream } from "node:tty";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Feed, windowLines } from "../activity";
import { type Agent, type AgentView, viewOf } from "../agents";
import { readAssessment } from "../assessment";
import { loginWarning } from "../auth";
import {
  editConfigText,
  readConfigSync,
  runLogPath,
  type Config,
  type Paths,
} from "../config";
import { applySuggestion, type DenialGroup } from "../denials";
import { addable, denialTitle, denialView, TEASER_HEIGHT } from "../denialview";
import {
  buildFinishedChat,
  buildFreshChat,
  buildHandoff,
  buildResume,
  NO_CLONE_REASON,
  parsePrInput,
  printPending,
} from "../list";
import {
  buildOpener,
  launchDetached,
  NO_URL_REASON,
  noOpenerReason,
  openerContext,
  resolveOpeners,
  resolveEntryWorktree,
  type Worktree,
  type ResolvedOpeners,
} from "../openers";
import { selfArgs } from "../proc";
import type { Ctx } from "../reviewer";
import {
  bareKey,
  entryKind,
  isLiveReview,
  loadState,
  mineKey,
  nameEntry,
  pendingEntries,
  splitKey,
  type Entry,
  type EntryKind,
} from "../state";
import { nextSortMode, orderRows, type SortMode } from "../order";
import { addTodo, firstOpenLink, listHooks, tickTodo } from "../hooks";
import {
  finishedLines,
  PANEL_HEIGHT,
  panelLines,
  standingAssessment,
} from "../panel";
import { plural } from "../summary";
import { Help, Legend } from "./legend";
import { Panel } from "./panel";
import { Queue, type Row } from "./queue";
import { suspendLoop, type SuspendRequest } from "./suspend";

// What a background verb did: its exit code, and the line it would have
// printed. Ink owns the terminal, so nothing a verb has to say may reach the
// user any other way.
export interface ActionResult {
  code: number;
  message?: string;
}

export interface TuiActions {
  retry(key: string): Promise<ActionResult>;
  // The two `n` submits: force-review a PR, or receive feedback on one of the
  // user's own (the latter also behind R). Keys may arrive bare or prefixed.
  review(key: string, note?: string): Promise<ActionResult>;
  receive(key: string, note?: string): Promise<ActionResult>;
  poll(): Promise<ActionResult>;
  sync(): Promise<ActionResult>;
  // Mine rows only: where this PR's work lives. Resolves the user's checkout
  // of the branch whatever state it is in, and creates one when nothing local
  // holds the branch — so a PR with nothing to receive yet still has a shell,
  // a diff and a claude to walk into.
  visit(key: string): Promise<{ path: string } | { reason: string }>;
  // Both end the row. One without an agent is marked done before the first
  // await, so a reload right after the call drops it; the worktree removal
  // finishes in the background. One with an agent may stay, closing.
  dismiss(key: string): Promise<ActionResult>;
  finish(key: string): Promise<ActionResult>;
  // Returns what to tell the user: its own output goes to the console, which
  // Ink displaces above the frame where nobody is looking.
  kill(key: string): string;
  // claude's background sessions, for the rows' agent states.
  agents(): Promise<Agent[] | "unavailable">;
  // Stops and removes a row's agent, even a busy one; never one the user is
  // attached to in another terminal.
  stopAgent(key: string): Promise<ActionResult>;
}

const SORT_LABEL: Record<SortMode, string> = {
  triage: "by need",
  updated: "by last activity",
  repo: "by repo",
};

export interface AppProps {
  cfg: Config;
  paths: Paths;
  actions: TuiActions;
  resolved: ResolvedOpeners;
  request: (r: SuspendRequest) => void;
  // Carried across a suspend so the cursor comes back where it was.
  initialKey?: string;
  onSelect?: (key: string) => void;
  initialSort?: SortMode;
  onSort?: (mode: SortMode) => void;
  notice?: string;
  // Broken setup, not a broken review: it belongs to no row, and a logged-out
  // poller writes no entries at all — so without this the queue looks exactly
  // like a morning with no new PRs.
  authWarning?: string;
  // The session log and the running poll/sync job, held outside React so
  // both survive a suspend's remount. Absent in tests and frames.
  feed?: Feed;
}

function Bar({
  label,
  right,
  width,
}: {
  label?: string;
  right?: string;
  width: number;
}) {
  const head = label ? `─ ${label} ` : "──";
  const tail = right ? ` ${right} ─` : "─";
  const fill = Math.max(0, width - head.length - tail.length);
  return (
    <Text dimColor>
      {label ? (
        <>
          ─ <Text dimColor={false}>{label}</Text>{" "}
        </>
      ) : (
        head
      )}
      {"─".repeat(fill)}
      {tail}
    </Text>
  );
}

const INPUT_HINT = {
  name: "(enter saves, empty clears, esc cancels)",
  todo: "(enter adds, esc cancels)",
  pr: "(URL or ORG/REPO#N, then a note · enter runs, esc cancels)",
} as const;
type InputKind = keyof typeof INPUT_HINT;

// Every list named, with their counts, the open one filled in. This is where
// `tab` lives: the key is shown next to what it switches, not in the verb list.
type ListName = "queue" | "mine" | "finished";
const LISTS: ListName[] = ["queue", "mine", "finished"];

function Tabs({
  list,
  counts,
}: {
  list: ListName;
  counts: Record<ListName, number>;
}) {
  const tab = (name: ListName, label: string) =>
    list === name ? (
      <Text backgroundColor="cyan" color="black" bold>
        {` ${label} ${counts[name]} `}
      </Text>
    ) : (
      <Text dimColor>{` ${label} ${counts[name]} `}</Text>
    );
  return (
    <Box>
      <Text> </Text>
      {tab("queue", "queue")}
      <Text> </Text>
      {tab("mine", "my PRs")}
      <Text> </Text>
      {tab("finished", "finished")}
      <Text dimColor> tab switches</Text>
    </Box>
  );
}

export function App({
  cfg,
  paths,
  actions,
  resolved,
  request,
  initialKey,
  onSelect,
  initialSort = "triage",
  onSort,
  notice,
  authWarning,
  feed,
}: AppProps) {
  const { exit } = useApp();
  const size = useWindowSize();
  const width = size.columns || 80;
  const height = size.rows || 24;
  useRepaintOnResize(width, height);

  // Which of the two entry worlds is on screen. A mine initialKey (the cursor
  // riding across a suspend) means the suspend happened in the mine view.
  const [list, setList] = useState<ListName>(() => {
    if (!initialKey || entryKind(initialKey) !== "mine") return "queue";
    const e = loadState(paths.statePath)[initialKey];
    return e?.status === "finished" ? "finished" : "mine";
  });
  const kind: EntryKind = list === "queue" ? "review" : "mine";
  // Rows are derived, not held: switching views must swap the rows in the
  // same render, or the old world's rows flash under the new view's legend.
  const [generation, setGeneration] = useState(0);
  const reload = useCallback(() => setGeneration((g) => g + 1), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: generation re-reads after H
  const hookCount = useMemo(() => listHooks(paths).length, [paths, generation]);
  // The other list's count is read in the same pass: the tab strip shows both.
  const [sort, setSort] = useState<SortMode>(initialSort);
  const { rows, counts, agentIds } = useMemo(() => {
    const state = loadState(paths.statePath);
    const of = (l: ListName) =>
      pendingEntries(state, l === "queue" ? "review" : l);
    const rows = orderRows<Row>(
      of(list).map(([key, entry]) => ({ key, entry })),
      sort,
    );
    return {
      rows,
      counts: {
        queue: of("queue").length,
        mine: of("mine").length,
        finished: of("finished").length,
      },
      agentIds: [
        ...new Set(
          pendingEntries(state).flatMap(([, e]) =>
            e.agent_session ? [e.agent_session] : [],
          ),
        ),
      ]
        .sort()
        .join(" "),
    };
    // generation is the invalidation signal for the state file's content
  }, [paths.statePath, list, sort, generation]);
  const { agentOf, relistAgents } = useAgentViews(agentIds, actions.agents);
  // Per-view cursors, so tabbing away and back lands where the user left.
  const [cursorKeys, setCursorKeys] = useState<
    Partial<Record<ListName, string>>
  >(initialKey ? { [list]: initialKey } : {});
  const cursorKey = cursorKeys[list];
  const setCursorKey = useCallback(
    (key: string | undefined) =>
      setCursorKeys((c) => (c[list] === key ? c : { ...c, [list]: key })),
    [list],
  );
  const [view, setView] = useState<"list" | "help" | "denials" | "log">("list");
  // Finished view: the to-do the cursor is on while walking them; undefined
  // while j/k move between rows.
  const [todoFocus, setTodoFocus] = useState<number | undefined>();
  // Help is a detour, not a destination: esc goes back where it was opened.
  const [helpFrom, setHelpFrom] = useState<"list" | "denials" | "log">("list");
  // A counter, not a copy: the feed owns the lines, this only re-renders.
  const [feedTick, setFeedTick] = useState(0);
  useEffect(() => feed?.subscribe(() => setFeedTick((t) => t + 1)), [feed]);
  const job = feed?.job;
  const [status, setStatus] = useState<string | undefined>();
  // The footer input, which owns the keyboard while open; undefined = closed.
  const [footerInput, setFooterInput] = useState<
    { kind: InputKind; text: string } | undefined
  >();
  // The PR the denials view is reading, pinned when D opened it. Its verbs act
  // on this key and never on the queue cursor, which a finishing poll can move.
  const [denialKey, setDenialKey] = useState<string | undefined>();
  const [scroll, setScroll] = useState(0);
  // `cfg` is the startup snapshot, and every suspend verb remounts App with it
  // — seeding from it would drop the rules `a` wrote before the suspend. Read
  // the file instead; the prop is only the fallback.
  const [liveCfg, setLiveCfg] = useState(() =>
    readConfigSync(paths.configPath, cfg),
  );

  // saveState renames a temp file over state.json, which breaks a watch bound
  // to the file's inode — watch the directory instead.
  useEffect(() => {
    try {
      const w = watch(dirname(paths.statePath), (_ev, file) => {
        if (file === "state.json") reload();
      });
      return () => w.close();
    } catch {
      return; // no watch is survivable: every action reloads anyway
    }
  }, [paths.statePath, reload]);

  // A row can vanish under the cursor: x and K drop it, and so does a poll
  // that marks it done while the watcher reloads. Hold the position when the
  // key is gone — snapping to row 0 would aim the next x at another PR.
  const lastIndex = useRef(0);
  const found = rows.findIndex((r) => r.key === cursorKey);
  const cursor =
    found >= 0 ? found : Math.min(lastIndex.current, rows.length - 1);
  lastIndex.current = Math.max(0, cursor);
  const current = rows[cursor];
  // A walk belongs to one row: a reload or tab that moves the cursor ends it.
  const currentKey = current?.key;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on change
  useEffect(() => setTodoFocus(undefined), [currentKey, list]);
  useEffect(() => {
    if (!current) return;
    setCursorKey(current.key); // re-anchor after the row it named disappeared
    onSelect?.(current.key);
  }, [current, onSelect, setCursorKey]);
  const summary = current?.entry.summary;
  // Only read when the panel would actually fall back to it: with a headline
  // recorded on the entry, the run log has nothing left to tell this view.
  // A mine entry with no run yet shows what sync recorded instead: their
  // verdict and who left it.
  const assessment = useMemo(() => {
    if (!current || summary?.headline)
      return { kind: "none", reason: "" } as const;
    const a = readAssessment(runLogPath(paths, current.key));
    return kind === "mine" ? standingAssessment(current.entry, a) : a;
  }, [current, summary, paths, kind]);

  // A failed run has no session to resume, which is exactly where the denials
  // are: enter was dead on the one row that most needed it. There it resolves
  // them instead.
  const enterResolves = useMemo(() => {
    if (!current?.entry.denials?.length || !current.entry.local_path)
      return false;
    return "error" in buildResume(current.entry, cfg, kind);
  }, [current, cfg, kind]);

  // Computed per row, never per keypress: a verb the machine cannot run is
  // greyed in the legend with its reason in the preview, not a dead key.
  const unavailable = useMemo(() => {
    const u: Record<string, string> = {};
    if (!current) return u;
    const { repo } = splitKey(current.key);
    // A mine row has no checkout until a key asks for one, so a missing one
    // greys nothing there: only a clone that was never mapped leaves the verb
    // with nowhere to go. A review row still depends on what its run made.
    const noClone = !current.entry.local_path && !(repo in liveCfg.repos);
    const wt = resolveEntryWorktree(current.key, current.entry);
    const noCopy =
      kind === "mine"
        ? noClone
          ? NO_CLONE_REASON
          : undefined
        : "missing" in wt
          ? wt.missing
          : undefined;
    const resume = buildResume(current.entry, cfg, kind);
    // Not greyed when enter resolves: it still opens claude, just on the
    // denials rather than on a session that was never written. In the mine
    // view a fresh chat in the row's working copy is the second fallback.
    if ("error" in resume && !enterResolves) {
      if (kind !== "mine" || isLiveReview(current.entry)) {
        u.claude = resume.error;
      } else if (noCopy) {
        u.claude = noCopy;
      }
    }
    for (const verb of ["shell", "diff"]) {
      if (!resolved[verb]) u[verb] = noOpenerReason(verb);
      else if (noCopy) u[verb] = noCopy;
    }
    // browse wants no worktree — only the url the entry was tracked with.
    if (!resolved.browse) u.browse = noOpenerReason("browse");
    else if (!current.entry.url) u.browse = NO_URL_REASON;
    if (kind === "mine") {
      // Only the statically known reasons grey R: a dirty/ahead checkout is
      // found out by the trigger flow (probing git per row per render is too
      // heavy) and lands in the panel as skipped + reason.
      if (noClone) {
        u.receive = NO_CLONE_REASON;
      } else if (isLiveReview(current.entry)) {
        u.receive = "a run is already in flight — w watches it";
      }
    }
    if (!current.entry.denials?.length) u.denials = "no denials recorded";
    if (!current.entry.local_path) {
      u.handoff = NO_CLONE_REASON;
    } else if (!current.entry.denials?.length) {
      u.handoff = "no denials recorded";
    }
    return u;
  }, [current, cfg, resolved, enterResolves, kind, liveCfg]);

  // Last in line: action feedback is what the user just asked for, so it takes
  // the line while it lasts. The warning is still there when it clears. An
  // open `n` input takes the same row.
  // A job running out of sight says so, and where to look.
  const jobHint =
    job?.running && view !== "log"
      ? `${job.verb}… · l shows the log`
      : undefined;
  const footer = status ?? jobHint ?? notice ?? authWarning;
  const inputLabel: Record<InputKind, string> = {
    name: `name ${current ? bareKey(current.key) : ""}`,
    todo: "add to-do",
    pr: `${list === "mine" ? "receive" : "review"} PR`,
  };
  const footerColor =
    notice !== undefined && footer === notice ? "red" : "yellow";
  // The frame is as tall as its content, never the terminal: the queue takes
  // its rows, the panel its lines down to a floor, and the keys follow right
  // under. Fixed rows: the tab strip, four bars, the legend, the footer row,
  // and the row Ink must leave spare.
  const fixedRows = 8;
  // A tall terminal gives the list everything but the panel's floor; a short
  // one still shows ten rows before the panel starts to give way.
  const queueHeight = Math.max(
    1,
    Math.min(
      rows.length || 1,
      Math.max(10, height - fixedRows - PANEL_HEIGHT - 1),
      height - fixedRows - 1,
    ),
  );
  const denials = current?.entry.denials;
  // Bounded, and it shrinks with the terminal — the panel never takes the
  // screen away from the queue the way the old scrolling pane did. A run with
  // denials asks for the teaser's rows on top of the summary's. It is padded
  // to PANEL_HEIGHT, so a one-line headline does not pull the legend up.
  const panelHeight = Math.max(
    1,
    Math.min(
      PANEL_HEIGHT + (denials?.length ? TEASER_HEIGHT + 1 : 0),
      height - fixedRows - queueHeight,
    ),
  );
  const panel = useMemo(
    () =>
      list === "finished" && current
        ? [
            ...finishedLines(current.entry, todoFocus),
            ...(hookCount
              ? []
              : [
                  {
                    text: "no hooks set up yet — H writes them with claude",
                    color: "yellow",
                  },
                ]),
          ]
        : panelLines({
            summary,
            assessment,
            denials,
            cfg: liveCfg,
            kind,
            enterResolves,
            width: width - 2,
            height: panelHeight,
          }),
    [
      list,
      current,
      todoFocus,
      hookCount,
      summary,
      assessment,
      denials,
      liveCfg,
      kind,
      enterResolves,
      width,
      panelHeight,
    ],
  );

  // The view reads the PR D was pressed on, not whatever the queue cursor has
  // drifted to since — retrying the wrong row bills a second review. Its kind
  // rides with the key, so the rules aim at the right allowlist.
  const denialRow = rows.find((r) => r.key === denialKey);
  const denialKind: EntryKind = denialKey ? entryKind(denialKey) : kind;
  const viewGroups = denialRow?.entry.denials ?? [];
  // The denials view takes the whole region between the bars and the legend.
  const denialPanel = useMemo(
    () =>
      denialView({
        groups: viewGroups,
        kind: denialKind,
        cfg: liveCfg,
        scroll,
        width: width - 2,
        height: Math.max(1, height - fixedRows),
      }),
    [viewGroups, denialKind, liveCfg, scroll, width, height],
  );

  // The log pane's window: scroll counts up from the bottom, so the newest
  // line is on screen unless the user has scrolled away from it.
  const logPane = useMemo(
    () =>
      windowLines(feed?.lines ?? [], Math.max(1, height - fixedRows), scroll),
    // biome-ignore lint/correctness/useExhaustiveDependencies: feedTick is the invalidation signal for the feed's lines
    [feed, feedTick, height, scroll],
  );

  // p and S: start the child and open the pane on it; a second press while it
  // runs just reopens the pane. The job's own messages are in the feed, so the
  // footer carries only the outcome.
  const startJob = (
    name: "poll" | "sync",
    verb: string,
    fn: () => Promise<ActionResult>,
  ) => {
    setScroll(0);
    setView("log");
    if (!feed) return run(verb, fn);
    if (feed.job?.running) return;
    feed.setJob({ name, verb, running: true });
    fn()
      .then((r) => {
        feed.setJob({ name, verb, running: false, code: r.code });
        setStatus(r.message ?? (r.code === 0 ? `${name} done` : undefined));
      })
      .catch((e: unknown) => {
        feed.setJob({ name, verb, running: false, code: 1 });
        setStatus(`${name} failed: ${e}`);
      })
      .finally(reload);
  };

  const move = (delta: number) => {
    if (rows.length === 0) return;
    const next = Math.min(rows.length - 1, Math.max(0, cursor + delta));
    setCursorKey(rows[next]?.key);
  };

  const run = (label: string, fn: () => Promise<ActionResult>) => {
    setStatus(`${label}…`);
    fn()
      .then((r) =>
        setStatus(r.message ?? (r.code === 0 ? undefined : `${label} failed`)),
      )
      .catch((e: unknown) => setStatus(`${label} failed: ${e}`))
      .finally(reload);
  };

  const dismiss = (key: string) => {
    run(`dismissing ${key}`, () => actions.dismiss(key).finally(relistAgents));
    reload();
  };

  const stopAgent = (key: string) =>
    run(`stopping ${key}'s agent`, () =>
      actions.stopAgent(key).finally(relistAgents),
    );

  const tick = (row: Row, i: number) => {
    const { message, ended } = tickTodo(paths.statePath, row.key, i);
    if (ended)
      run(`finishing ${row.key}`, () =>
        actions.finish(row.key).finally(relistAgents),
      );
    else setStatus(message);
    reload();
  };

  // Reached from the queue and from the denials view, on the same terms.
  const handOff = (key: string, entry: Entry, groups: DenialGroup[]) => {
    const r = buildHandoff(entry, liveCfg, paths, key, groups, entryKind(key));
    if ("error" in r) return setStatus(`hand off: ${r.error}`);
    request({
      ...r,
      banner: `hand off: ${key}`,
      // an interactive claude session's exit status is whatever the user last
      // ran in it, not a verdict on the hand-off
      interactive: true,
    });
  };

  // The working copy a terminal verb should open. A review row carries the
  // worktree its run made; a mine row may have none yet — a draft nobody has
  // reviewed never triggered a receive — so the keypress resolves one, and
  // creates it when nothing local holds the branch. git work runs one at a
  // time: a second press would race a `worktree add` against itself.
  const visiting = useRef(false);
  const workingCopy = async (row: Row): Promise<Worktree | null> => {
    if (entryKind(row.key) !== "mine")
      return resolveEntryWorktree(row.key, row.entry);
    if (visiting.current) return null;
    visiting.current = true;
    setStatus(`${row.key}: finding your checkout…`);
    try {
      const r = await actions.visit(row.key);
      if ("reason" in r) {
        setStatus(`${row.key}: ${r.reason}`);
        return null;
      }
      setStatus(undefined);
      return { path: r.path };
    } finally {
      visiting.current = false;
    }
  };

  const open = async (verb: "shell" | "diff") => {
    if (!current) return;
    // Pinned: the await below is long enough for a reload to move the cursor,
    // and a shell must open on the row the key was pressed on.
    const row = current;
    const worktree = await workingCopy(row);
    if (!worktree) return;
    const r = buildOpener(
      verb,
      resolved,
      openerContext(row.key, row.entry, { worktree }),
    );
    if ("unavailable" in r) return setStatus(`${verb}: ${r.unavailable}`);
    request({
      ...r,
      banner: `${verb}: ${row.key} in ${r.cwd}`,
      interactive: verb === "shell",
    });
  };

  // The browser gets the url off the entry, so this works on a row that has no
  // checkout yet — and never suspends: the queue stays on screen.
  const browse = () => {
    if (!current) return;
    // A finished row's next step is usually its ticket, not the merged PR.
    const url =
      (list === "finished" &&
        (todoFocus !== undefined
          ? current.entry.todos?.[todoFocus]?.link
          : firstOpenLink(current.entry))) ||
      current.entry.url;
    const r = buildOpener(
      "browse",
      resolved,
      openerContext(current.key, { ...current.entry, url }),
    );
    if ("unavailable" in r) return setStatus(`browse: ${r.unavailable}`);
    const err = launchDetached(r.argv, r.cwd);
    setStatus(err ?? `opening ${url} in your browser`);
  };

  // The `n` submit: parse, then hand to the view's verb — review a PR from
  // the queue, receive feedback on one of the user's own from the mine view.
  const submitPr = (text: string) => {
    const r = parsePrInput(text, liveCfg);
    if ("error" in r) return setStatus(r.error);
    if (list === "mine") {
      setCursorKey(mineKey(r.key));
      return run(`receiving ${r.key}`, () => actions.receive(r.key, r.note));
    }
    setCursorKey(r.key);
    run(`reviewing ${r.key}`, () => actions.review(r.key, r.note));
  };
  const submitName = (name: string) => {
    if (!current) return;
    setStatus(nameEntry(paths.statePath, current.key, name));
    reload();
  };
  const submitTodo = (raw: string) => {
    const text = raw.trim();
    if (!text || !current) return;
    setStatus(addTodo(paths.statePath, current.key, text));
    if (todoFocus !== undefined) setTodoFocus(current.entry.todos?.length ?? 0);
    reload();
  };
  const submitInput = { pr: submitPr, name: submitName, todo: submitTodo };

  useInput((input, key) => {
    if (footerInput) {
      const { kind, text } = footerInput;
      if (key.escape) return setFooterInput(undefined);
      if (key.return) {
        setFooterInput(undefined);
        return submitInput[kind](text);
      }
      if (key.backspace || key.delete)
        return setFooterInput({ kind, text: text.slice(0, -1) });
      if (input && !key.ctrl && !key.meta)
        return setFooterInput({ kind, text: text + input });
      return;
    }
    if (input === "q") return exit(); // quits from any view, help included
    if (view === "help") {
      if (input === "?" || key.escape) setView(helpFrom);
      return;
    }
    if (view === "log") {
      if (input === "l" || key.escape) return setView("list");
      if (input === "?") {
        setHelpFrom("log");
        return setView("help");
      }
      if (input === "j" || key.downArrow)
        return setScroll(Math.max(0, scroll - 1));
      if (input === "k" || key.upArrow)
        return setScroll(Math.min(logPane.maxScroll, scroll + 1));
      return;
    }
    if (view === "denials") {
      if (input === "D" || key.escape) return setView("list");
      if (input === "?") {
        setHelpFrom("denials");
        return setView("help");
      }
      if (input === "j" || key.downArrow)
        return setScroll(Math.min(denialPanel.maxScroll, scroll + 1));
      if (input === "k" || key.upArrow)
        return setScroll(Math.max(0, scroll - 1));
      if (input === "a") {
        // One write for N rules: the selector decides which, so what the action
        // line promised and what reaches the config are the same set.
        const { add } = addable(viewGroups, liveCfg, denialKind);
        if (!add.length) return setStatus("nothing to add");
        try {
          setLiveCfg(
            editConfigText(paths.configPath, (text) =>
              add.reduce(
                (t, g) => applySuggestion(t, g.suggestion, denialKind),
                text,
              ),
            ),
          );
          setStatus(`added ${plural(add.length, "rule")}`);
        } catch (e) {
          setStatus(`add failed: ${e}`);
        }
        return;
      }
      if (input === "r" && denialRow) {
        const target = denialRow.key;
        return run(`retrying ${target}`, () => actions.retry(target));
      }
      if (key.return) {
        if (!denialRow) return;
        return handOff(denialRow.key, denialRow.entry, viewGroups);
      }
      return;
    }
    if (input === "?") {
      setHelpFrom("list");
      return setView("help");
    }
    if (list === "finished" && todoFocus !== undefined && current) {
      const n = current.entry.todos?.length ?? 0;
      if (key.escape || key.leftArrow) return setTodoFocus(undefined);
      if (input === "j" || key.downArrow)
        return setTodoFocus(Math.min(n - 1, todoFocus + 1));
      if (input === "k" || key.upArrow)
        return setTodoFocus(Math.max(0, todoFocus - 1));
      if (key.return) return tick(current, todoFocus);
      if (input === "o") return browse();
      if (input === "a") return setFooterInput({ kind: "todo", text: "" });
      return;
    }
    if (input === "H" && list !== "queue") {
      request({
        argv: selfArgs(
          "hooks",
          "edit",
          ...(current ? [bareKey(current.key)] : []),
        ),
        cwd: process.cwd(),
        banner: "editing your hooks with claude",
        interactive: true,
      });
      return;
    }
    if (key.tab)
      return setList(LISTS[(LISTS.indexOf(list) + 1) % LISTS.length]!);
    if (input === "N" && current)
      return setFooterInput({ kind: "name", text: current.entry.name ?? "" });
    if (list === "finished") {
      if (input === "j" || key.downArrow) return move(1);
      if (input === "k" || key.upArrow) return move(-1);
      if (input === "l") {
        setScroll(0);
        return setView("log");
      }
      if (!current) return;
      if (key.return) {
        const r = buildFinishedChat(current.key, current.entry, cfg);
        if ("error" in r) return setStatus(`${current.key}: ${r.error}`);
        return request(attachRequest(current.key, r.cwd));
      }
      if ((input === "t" || key.rightArrow) && current.entry.todos?.length) {
        const firstOpen = current.entry.todos.findIndex((t) => !t.done);
        return setTodoFocus(Math.max(0, firstOpen));
      }
      if (input === "a") return setFooterInput({ kind: "todo", text: "" });
      if (/^[1-9]$/.test(input)) return tick(current, Number(input) - 1);
      if (input === "o") return browse();
      if (input === "x") return dismiss(current.key);
      if (input === "K") {
        if (!current.entry.agent_session)
          return setStatus(`${current.key}: no agent to stop`);
        return stopAgent(current.key);
      }
      return;
    }
    if (input === "n") return setFooterInput({ kind: "pr", text: "" });
    if (input === "O") {
      const next = nextSortMode(sort);
      setSort(next);
      onSort?.(next);
      return setStatus(`sorted ${SORT_LABEL[next]}`);
    }
    if (input === "j" || key.downArrow) return move(1);
    if (input === "k" || key.upArrow) return move(-1);
    if (input === "p") return startJob("poll", "polling", actions.poll);
    if (input === "S") return startJob("sync", "syncing", actions.sync);
    if (input === "l") {
      setScroll(0);
      return setView("log");
    }
    if (!current) return;
    if (key.return) {
      // enter opens claude either way: the review's own session when there is
      // one, and otherwise the denials of a run that failed before it made one.
      if (enterResolves)
        return handOff(current.key, current.entry, current.entry.denials ?? []);
      const r = buildResume(current.entry, cfg, kind);
      if ("error" in r) {
        // Mine view: no session yet, but the checkout is there — a fresh chat
        // in it beats a dead key. Not while a run is in flight, though: it is
        // about to produce the session, and an empty claude in the same
        // checkout only looks like it.
        if (kind === "mine" && !isLiveReview(current.entry)) {
          const row = current;
          void (async () => {
            const worktree = await workingCopy(row);
            if (!worktree || "missing" in worktree) return;
            const fresh = buildFreshChat(row.entry, cfg, worktree.path);
            if ("error" in fresh) return setStatus(`${row.key} ${fresh.error}`);
            request(attachRequest(row.key, fresh.cwd, worktree.path));
          })();
          return;
        }
        return setStatus(`${current.key} ${r.error}`);
      }
      request(attachRequest(current.key, r.cwd));
      return;
    }
    if (input === "R" && kind === "mine") {
      if (unavailable.receive)
        return setStatus(`${current.key}: ${unavailable.receive}`);
      const target = current.key;
      return run(`receiving ${target}`, () => actions.receive(target));
    }
    if (input === "D") {
      if (!denials?.length) return setStatus(`${current.key}: no denials`);
      setDenialKey(current.key);
      setScroll(0);
      return setView("denials");
    }
    if (input === "o") return browse();
    if (input === "s") return void open("shell");
    // ink reports ctrl+letter as the bare letter, and Ctrl+D is muscle memory
    // for EOF — it must not hand the terminal to the diff opener.
    if (input === "d" && !key.ctrl) return void open("diff");
    if (input === "w") {
      request({
        argv: selfArgs("watch", current.key),
        cwd: process.cwd(),
        banner: `watching ${current.key} — Ctrl+C stops watching, the review keeps running`,
      });
      return;
    }
    if (input === "r") {
      const target = current.key;
      return run(`retrying ${target}`, () => actions.retry(target));
    }
    if (input === "x") return dismiss(current.key);
    if (input === "K") {
      if (!isLiveReview(current.entry) && current.entry.agent_session)
        return stopAgent(current.key);
      setStatus(actions.kill(current.key));
      return reload();
    }
  });

  return (
    // A line wider than the terminal is soft-wrapped by the terminal, and Ink
    // erases the one line it laid out — the leftover row survives into the next
    // frame. Clipping here is what keeps a row one row.
    <Box flexDirection="column" width={width} overflowX="hidden">
      {/* the tabs are the title: the bar under them carries only the position */}
      <Tabs list={list} counts={counts} />
      <Bar
        right={
          rows.length
            ? `${SORT_LABEL[sort]} (O) · ${cursor + 1}/${rows.length}`
            : "empty"
        }
        width={width}
      />
      {view === "help" ? (
        <Help
          view={
            helpFrom !== "list"
              ? helpFrom
              : todoFocus !== undefined
                ? "todos"
                : list
          }
          unavailable={unavailable}
        />
      ) : view === "log" ? (
        <>
          <Bar
            label={job ? job.name : "log"}
            right={
              job?.running
                ? "running"
                : job
                  ? job.code === 0
                    ? "done"
                    : `exited ${job.code}`
                  : undefined
            }
            width={width}
          />
          <Box flexDirection="column" paddingX={1} minHeight={PANEL_HEIGHT}>
            {logPane.lines.length === 0 ? (
              <Text dimColor>nothing logged yet — p polls, S syncs</Text>
            ) : (
              logPane.lines.map((l, i) => (
                <Text key={`${i}:${l}`} wrap="truncate-end">
                  {l}
                </Text>
              ))
            )}
          </Box>
        </>
      ) : view === "denials" ? (
        <>
          <Bar
            label={`denials: ${denialKey ?? ""}`}
            right={viewGroups.length ? denialTitle(viewGroups) : undefined}
            width={width}
          />
          <Panel lines={denialPanel.lines} />
        </>
      ) : (
        <>
          <Queue
            rows={rows}
            agentOf={agentOf}
            cursor={cursor}
            height={queueHeight}
            empty={
              list !== "finished"
                ? undefined
                : hookCount
                  ? "Nothing to follow up — merged PRs with to-dos land here. H changes your hooks."
                  : "No hooks yet — H sets up what happens when your PRs open or merge, with claude."
            }
          />
          {/* the bar names the row the panel belongs to, so the two regions
              read as queue-then-detail rather than one column of text */}
          <Bar label={current?.key ?? "no selection"} width={width} />
          <Panel
            lines={panel}
            minHeight={Math.min(PANEL_HEIGHT, panelHeight)}
          />
        </>
      )}
      {/* the keys are a zone like the other two: a rule of their own, not a
          blank row, is what sets them off from the panel's prose */}
      <Bar label="keys" width={width} />
      <Legend
        view={
          view === "denials" || view === "log"
            ? view
            : todoFocus !== undefined
              ? "todos"
              : list
        }
        unavailable={unavailable}
      />
      {footerInput ? (
        <Text color="cyan" wrap="truncate-end">
          {inputLabel[footerInput.kind]} ▸ {footerInput.text}█{" "}
          <Text dimColor>{INPUT_HINT[footerInput.kind]}</Text>
        </Text>
      ) : (
        // always a row, empty or not: a message arriving must not shift the
        // legend
        <Text color={footerColor} wrap="truncate-end">
          {footer ?? " "}
        </Text>
      )}
      <Bar width={width} />
    </Box>
  );
}

// Openers are resolved once here, not per frame; the selected key rides across
// a suspend so the cursor comes back to the PR the user acted on.
export function runTui(
  ctx: Ctx,
  actions: TuiActions,
  feed?: Feed,
): Promise<number> {
  // useInput needs raw mode, and Ink throws without a tty. The readline menu
  // this replaced read a closed stdin as "quit", so a script or a cron wrapper
  // that runs bare `docket` still gets the queue instead of a stack trace.
  if (!process.stdin.isTTY) return Promise.resolve(printPending(ctx));
  const resolved = resolveOpeners(ctx.cfg);
  // Probed once, like the openers — it costs a subprocess, and the answer
  // cannot change while the queue is on screen. `unknown` stays quiet, the
  // same way the poller carries on rather than blocking on a broken probe.
  const authWarning = loginWarning(ctx.cfg);
  let selected: string | undefined;
  let sort: SortMode | undefined;
  // The frame is sized to the terminal, so it starts at the top of a cleared
  // screen rather than wherever the shell prompt left the cursor.
  if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
  return suspendLoop((request, notice) => {
    const reader = mountReader();
    const ink = render(
      <App
        cfg={ctx.cfg}
        paths={ctx.paths}
        actions={actions}
        resolved={resolved}
        request={request}
        notice={notice}
        authWarning={authWarning}
        feed={feed}
        initialKey={selected}
        onSelect={(key) => {
          selected = key;
        }}
        initialSort={sort}
        onSort={(mode) => {
          sort = mode;
        }}
      />,
      { stdin: reader.stream },
    );
    return {
      waitUntilExit: () => ink.waitUntilExit(),
      unmount: () => ink.unmount(),
      clear: () => ink.clear(),
      release: reader.release,
    };
  });
}

const AGENT_REFRESH_MS = 3000;

const sameViews = (
  a: Map<string, AgentView>,
  b: Map<string, AgentView>,
): boolean => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

// Each row's background agent, by its session id. Listed on mount — which
// every hand-off remounts — whenever the rows' session ids change, then every
// few seconds while one is busy; never while no row has a session.
function useAgentViews(
  agentIds: string,
  list: () => Promise<Agent[] | "unavailable">,
): { agentOf: (e: Entry) => AgentView; relistAgents: () => void } {
  const [views, setViews] = useState<Map<string, AgentView>>(() => new Map());
  const [tick, setTick] = useState(0);
  const inFlight = useRef(false);
  const again = useRef(false);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick asks for another listing
  useEffect(() => {
    if (!agentIds) return;
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    list()
      .then((agents) => {
        if (!mounted.current) return;
        const m = new Map<string, AgentView>();
        if (agents !== "unavailable")
          for (const a of agents) {
            const v = viewOf(a);
            if (v) m.set(a.sessionId, v);
          }
        setViews((prev) => (sameViews(prev, m) ? prev : m));
      })
      .catch(() => {})
      .finally(() => {
        inFlight.current = false;
        if (again.current && mounted.current) {
          again.current = false;
          setTick((n) => n + 1);
        }
      });
  }, [agentIds, tick, list]);
  const agentOf = useCallback(
    (e: Entry): AgentView =>
      (e.agent_session && views.get(e.agent_session)) || null,
    [views],
  );
  const busy = agentIds.split(" ").some((id) => {
    const v = views.get(id);
    return v === "working" || v === "needs-you";
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: every listing re-arms the timer
  useEffect(() => {
    if (!busy) return;
    const t = setTimeout(() => setTick((n) => n + 1), AGENT_REFRESH_MS);
    return () => clearTimeout(t);
  }, [busy, tick]);
  const relistAgents = useCallback(() => setTick((n) => n + 1), []);
  return { agentOf, relistAgents };
}

// A work session opens through `docket attach`, which prints its own banner:
// only it knows whether it fell back to a foreground session. Not
// interactive: attach exits 0 however the user leaves, so non-zero is a
// failure the footer must show.
const attachRequest = (
  key: string,
  cwd: string,
  freshCwd?: string,
): SuspendRequest => ({
  argv: selfArgs("attach", key, ...(freshCwd ? ["--cwd", freshCwd] : [])),
  cwd,
});

// Ink's erase undercounts after the terminal rewraps a frame, so stale frames
// pile up; suspend/resume is the only public way to force a full repaint.
function useRepaintOnResize(width: number, height: number): void {
  const { suspendTerminal } = useApp();
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const t = setTimeout(() => {
      void suspendTerminal(() => {
        process.stdout.write("\x1b[2J\x1b[H");
      });
    }, 80);
    return () => clearTimeout(t);
  }, [width, height, suspendTerminal]);
}

// Ink reads the keyboard through a stream this mount owns rather than
// process.stdin, because a hand-off to a shell destroys whichever reader was
// armed at the time (see spawnInherit) — and a reader the next mount opens
// fresh is one nothing else misses. /dev/tty is the same terminal by another
// file descriptor, so closing it leaves stdin itself untouched.
function mountReader(): { stream: NodeJS.ReadStream; release: () => void } {
  try {
    const stream = new ReadStream(
      openSync("/dev/tty", "r"),
    ) as unknown as NodeJS.ReadStream;
    if (!stream.isTTY) throw new Error("/dev/tty is not a tty");
    return { stream, release: () => stream.destroy() };
  } catch {
    // A tty on stdin with no controlling terminal to open by name: keep the
    // old best effort, which at least stops a read not yet armed.
    return { stream: process.stdin, release: () => process.stdin.pause() };
  }
}
