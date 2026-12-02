import { existsSync } from "node:fs";
import {
  listAgents,
  startAgent,
  viewOf,
  type Agent,
  type AgentsCli,
} from "./agents";
import { claudeBin } from "./config";
import {
  buildFinishedChat,
  buildFreshChat,
  buildResume,
  finishedPrompt,
} from "./list";
import { runEnv, sessionName, type Ctx } from "./reviewer";
import {
  entryKind,
  loadState,
  patchEntry,
  splitKey,
  updateEntry,
  type Entry,
} from "./state";

export const ATTACH_BANNER =
  "Ctrl+C leaves — the agent keeps working · Esc interrupts it";

export const FRESH_CHAT_PROMPT = "Ready when you are.";

// Undoes the modes claude turns on and, killed, never turns off: kitty keys,
// modifyOtherKeys, bracketed paste, mouse reporting, the alternate screen.
export const TERMINAL_RESET =
  "\x1b[<u\x1b[>4;0m\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[?1049l\x1b[?25h\x1b[0m";

// tmux sends Ctrl+C as 0x03; with claude's kitty keyboard protocol on, zellij
// sends ESC[99;5u, optionally with a :<event> suffix.
const CTRL_C = /\x03|\x1b\[99;5(?::\d+)?u/;

export function isCtrlC(chunk: string): number {
  return chunk.search(CTRL_C);
}

const PARTIAL_CTRL_C = /\x1b(?:\[(?:9(?:9(?:;(?:5(?::\d*)?)?)?)?)?)?$/;

// One read's worth of input, with what an earlier read held back prepended:
// what to forward, whether to leave, and a tail that may be the start of a
// Ctrl+C split across reads (forward it if nothing follows soon — a lone Esc
// is the user interrupting the agent).
export function splitInput(input: string): {
  forward: string;
  leave: boolean;
  hold: string;
} {
  const i = isCtrlC(input);
  if (i !== -1) return { forward: input.slice(0, i), leave: true, hold: "" };
  const tail = input.match(PARTIAL_CTRL_C)?.[0] ?? "";
  return {
    forward: input.slice(0, input.length - tail.length),
    leave: false,
    hold: tail,
  };
}

export type SessionChoice =
  | { kind: "attach"; id: string; sessionId: string }
  | { kind: "resume"; sessionId: string }
  | { kind: "new"; prompt: string };

// A finished row's session_id is the last receive run's, stored under the
// checkout's directory — resumed from the clone it would find nothing.
export function chooseSession(
  entry: Entry,
  agents: Agent[],
  followUpsPrompt?: string,
): SessionChoice {
  const finished = entry.status === "finished";
  const sessionId = finished ? undefined : entry.session_id;
  const live = (sid: string | undefined) =>
    sid === undefined
      ? undefined
      : agents.find((a) => a.sessionId === sid && viewOf(a) !== null);
  const agent = live(entry.agent_session) ?? live(sessionId);
  if (agent)
    return { kind: "attach", id: agent.id, sessionId: agent.sessionId };
  if (sessionId) return { kind: "resume", sessionId };
  if (entry.agent_session)
    return { kind: "resume", sessionId: entry.agent_session };
  return {
    kind: "new",
    prompt: finished ? (followUpsPrompt ?? "") : FRESH_CHAT_PROMPT,
  };
}

// Today's directories, unchanged: claude stores sessions per directory.
function sessionCwd(
  key: string,
  entry: Entry,
  cwd?: string,
): string | undefined {
  if (cwd) return cwd;
  if (entry.status === "finished" || entryKind(key) !== "mine")
    return entry.local_path;
  return entry.checkout_path;
}

// Today's foreground session, for when background sessions are unavailable.
function foreground(
  ctx: Ctx,
  key: string,
  entry: Entry,
  cwd?: string,
): Resolution {
  const r =
    entry.status === "finished"
      ? buildFinishedChat(key, entry, ctx.cfg)
      : entry.session_id
        ? buildResume(entry, ctx.cfg, entryKind(key))
        : buildFreshChat(entry, ctx.cfg, cwd);
  if ("error" in r) return { kind: "error", message: `${key}: ${r.error}` };
  return { kind: "foreground", argv: r.argv, cwd: r.cwd, env: r.env ?? {} };
}

export type Resolution =
  | { kind: "agent"; id: string; cwd: string }
  | {
      kind: "foreground";
      argv: string[];
      cwd: string;
      env: Record<string, string>;
    }
  | { kind: "error"; message: string };

// Picks the row's session, starts it in the background when it is not
// running, and records it on the row. Marks the row attached first, so a run
// starting meanwhile leaves the session alone; the caller clears the mark.
export async function resolveAttach(
  ctx: Ctx,
  key: string,
  o: { cwd?: string } = {},
): Promise<Resolution> {
  const { statePath } = ctx.paths;
  const entry = loadState(statePath)[key];
  if (!entry) return { kind: "error", message: `unknown key: ${key}` };
  const cli: AgentsCli = { bin: claudeBin(ctx.cfg), env: runEnv(ctx) };
  const agents = await listAgents(cli);
  if (agents === "unavailable") return foreground(ctx, key, entry, o.cwd);

  const choice = chooseSession(entry, agents, finishedPrompt(key, entry));
  patchEntry(statePath, key, { agent_attach_pid: process.pid });
  if (choice.kind === "attach") {
    patchEntry(statePath, key, { agent_session: choice.sessionId });
    const a = agents.find((x) => x.id === choice.id);
    return { kind: "agent", id: choice.id, cwd: a?.cwd || process.cwd() };
  }

  const cwd = sessionCwd(key, entry, o.cwd);
  if (!cwd || !existsSync(cwd))
    return { kind: "error", message: `${key}: no working copy to open` };
  const { number } = splitKey(key);
  const started = await startAgent(
    cli,
    choice.kind === "resume"
      ? { cwd, resume: choice.sessionId }
      : { cwd, name: sessionName(number, entry.title), prompt: choice.prompt },
  );
  if ("error" in started) {
    ctx.log(`AGENT ${key}: ${started.error} — opening it in the foreground`);
    return foreground(ctx, key, entry, o.cwd);
  }

  const listed = await listAgents(cli);
  const found =
    listed === "unavailable"
      ? undefined
      : listed.find((a) => a.id === started.id)?.sessionId;
  const asked = choice.kind === "resume" ? choice.sessionId : undefined;
  const sessionId = found ?? asked;
  if (asked && found && found !== asked)
    ctx.log(
      `AGENT ${key}: ${asked} was running, so --bg started copy ${found}`,
    );
  if (sessionId) patchEntry(statePath, key, { agent_session: sessionId });
  else ctx.log(`AGENT ${key}: ${started.id} not listed — left untracked`);
  ctx.log(`AGENT ${key}: background session ${started.id} in ${cwd}`);
  return { kind: "agent", id: started.id, cwd };
}

// Only our own mark: another attach may have taken the row since.
function clearAttached(ctx: Ctx, key: string): void {
  updateEntry(ctx.paths.statePath, key, (cur) => {
    if (!cur || cur.agent_attach_pid !== process.pid) return cur as Entry;
    const { agent_attach_pid: _, ...rest } = cur;
    return rest;
  });
}

// claude attach inside a PTY, so Ctrl+C can end the client instead of
// interrupting the agent.
async function runPty(
  bin: string,
  id: string,
  cwd: string,
  env: Record<string, string>,
): Promise<void> {
  const stdin = process.stdin;
  const proc = Bun.spawn([bin, "attach", id], {
    cwd,
    env: { ...process.env, ...env } as Record<string, string>,
    terminal: {
      cols: process.stdout.columns || 80,
      rows: process.stdout.rows || 24,
      data: (_t, data) => process.stdout.write(data),
    },
  });
  const terminal = proc.terminal!;
  let leaving = false;
  let held = "";
  let flush: ReturnType<typeof setTimeout> | undefined;
  const send = (s: string) => {
    if (s) terminal.write(Buffer.from(s, "latin1"));
  };
  const onData = (buf: Buffer) => {
    if (leaving) return;
    clearTimeout(flush);
    const r = splitInput(held + buf.toString("latin1"));
    send(r.forward);
    held = r.hold;
    if (r.leave) {
      leaving = true;
      proc.kill("SIGTERM");
    } else if (held) {
      flush = setTimeout(() => {
        send(held);
        held = "";
      }, 30);
    }
  };
  const onResize = () =>
    terminal.resize(process.stdout.columns || 80, process.stdout.rows || 24);
  const onSignal = () => proc.kill("SIGTERM");
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.on("data", onData);
  stdin.resume();
  process.on("SIGWINCH", onResize);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  try {
    await proc.exited;
  } finally {
    clearTimeout(flush);
    process.off("SIGWINCH", onResize);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    stdin.off("data", onData);
    stdin.pause();
    if (stdin.isTTY) stdin.setRawMode(false);
    terminal.close();
    process.stdout.write(TERMINAL_RESET);
  }
}

async function runForeground(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<void> {
  // Ctrl+C is the session's to handle; it must not end us under it.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  try {
    const p = Bun.spawn(argv, {
      cwd,
      env: { ...process.env, ...env } as Record<string, string>,
      stdio: ["inherit", "inherit", "inherit"],
    });
    await p.exited;
  } finally {
    process.off("SIGINT", ignore);
  }
}

export async function attachCommand(
  ctx: Ctx,
  key: string,
  o: { cwd?: string } = {},
): Promise<number> {
  try {
    const r = await resolveAttach(ctx, key, o);
    if (r.kind === "error") {
      console.error(r.message);
      return 1;
    }
    if (r.kind === "foreground") {
      await runForeground(r.argv, r.cwd, r.env);
      return 0;
    }
    console.log(ATTACH_BANNER);
    await runPty(claudeBin(ctx.cfg), r.id, r.cwd, runEnv(ctx));
    return 0;
  } finally {
    clearAttached(ctx, key);
  }
}
