import {
  agentsCli,
  listAgents,
  liveAgentFor,
  startAgent,
  type Agent,
} from "./agents";
import {
  buildFinishedChat,
  buildFreshChat,
  buildResume,
  finishedPrompt,
} from "./list";
import { sessionName, type Ctx } from "./reviewer";
import {
  entryKind,
  loadState,
  patchEntry,
  splitKey,
  updateEntry,
  type Entry,
} from "./state";
import { spawnInherit } from "./tui/suspend";

export const ATTACH_BANNER =
  "Ctrl+C leaves — the agent keeps working · Esc interrupts it";

export const FRESH_CHAT_PROMPT = "Ready when you are.";

// Undoes the modes claude turns on and, killed, never turns off: kitty keys,
// modifyOtherKeys, bracketed paste, mouse reporting, the alternate screen.
export const TERMINAL_RESET =
  "\x1b[<u\x1b[>4;0m\x1b[?2004l\x1b[?1000l\x1b[?1006l\x1b[?1049l\x1b[?25h\x1b[0m";

// tmux sends Ctrl+C as 0x03; with claude's kitty keyboard protocol on, zellij
// sends ESC[99;5u, optionally with a :<event> suffix — and on a non-Latin
// layout, with alternate keys reported, ESC[<layout key>::99;5u. xterm's
// modifyOtherKeys sends ESC[27;5;99~.
const CTRL_C =
  /\x03|\x1b\[(?:(?:99|\d+::99)(?::\d+)?;(\d+)(?::\d+)?u|27;(\d+);99~)/g;

// Caps Lock and Num Lock ride along in the modifier field.
const LOCK_BITS = 64 | 128;
const CTRL_BIT = 4;

export function isCtrlC(chunk: string): number {
  for (const m of chunk.matchAll(CTRL_C)) {
    const mods = m[1] ?? m[2];
    if (mods === undefined || ((Number(mods) - 1) & ~LOCK_BITS) === CTRL_BIT)
      return m.index;
  }
  return -1;
}

const PARTIAL_CTRL_C = /\x1b(?:\[[\d:;]*)?$/;

// hold: a tail that may start a Ctrl+C split across reads — a lone Esc must
// still reach the agent, so the caller forwards it if nothing follows.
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

export function chooseSession(
  entry: Entry,
  agents: Agent[],
  followUpsPrompt?: string,
): SessionChoice {
  const finished = entry.status === "finished";
  const agent = liveAgentFor(entry, agents);
  if (agent)
    return { kind: "attach", id: agent.id, sessionId: agent.sessionId };
  const sessionId = finished ? undefined : entry.session_id;
  if (sessionId) return { kind: "resume", sessionId };
  if (entry.agent_session)
    return { kind: "resume", sessionId: entry.agent_session };
  return {
    kind: "new",
    prompt: finished ? (followUpsPrompt ?? "") : FRESH_CHAT_PROMPT,
  };
}

// Also where a background session starts: claude stores sessions per directory.
function sessionRequest(
  ctx: Ctx,
  key: string,
  entry: Entry,
  cwd?: string,
): Exclude<Resolution, { kind: "agent" }> {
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
  | { kind: "agent"; id: string }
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
  const cli = agentsCli(ctx);
  const agents = await listAgents(cli);
  if (agents === "unavailable") return sessionRequest(ctx, key, entry, o.cwd);

  const choice = chooseSession(entry, agents, finishedPrompt(key, entry));
  if (choice.kind === "attach") {
    patchEntry(statePath, key, {
      agent_attach_pid: process.pid,
      agent_session: choice.sessionId,
    });
    return { kind: "agent", id: choice.id };
  }

  const req = sessionRequest(ctx, key, entry, o.cwd);
  if (req.kind === "error") return req;
  const { cwd } = req;
  patchEntry(statePath, key, { agent_attach_pid: process.pid });
  const { number } = splitKey(key);
  const started = await startAgent(
    cli,
    choice.kind === "resume"
      ? { cwd, resume: choice.sessionId }
      : { cwd, name: sessionName(number, entry.title), prompt: choice.prompt },
  );
  if ("error" in started) {
    ctx.log(`AGENT ${key}: ${started.error} — opening it in the foreground`);
    return req;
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
  if (sessionId)
    // A run that started on the row meanwhile owns it now.
    updateEntry(statePath, key, (cur) =>
      cur?.agent_attach_pid === process.pid
        ? { ...cur, agent_session: sessionId }
        : (cur as Entry),
    );
  else ctx.log(`AGENT ${key}: ${started.id} not listed — left untracked`);
  ctx.log(`AGENT ${key}: background session ${started.id} in ${cwd}`);
  return { kind: "agent", id: started.id };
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
// interrupting the agent. Resolves to attach's exit code when it ended on its
// own, null when docket ended it. Throws when it cannot start.
async function runPty(
  bin: string,
  id: string,
  env: Record<string, string>,
): Promise<number | null> {
  const stdin = process.stdin;
  const proc = Bun.spawn([bin, "attach", id], {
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
  const onSignal = () => {
    leaving = true;
    proc.kill("SIGTERM");
  };
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.on("data", onData);
  stdin.resume();
  process.on("SIGWINCH", onResize);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  try {
    const code = await proc.exited;
    return leaving ? null : code;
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

export async function attachCommand(
  ctx: Ctx,
  key: string,
  o: { cwd?: string } = {},
): Promise<number> {
  // A Ctrl+C before the PTY is up would kill us between starting the session
  // and recording it.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  try {
    let r: Resolution;
    try {
      r = await resolveAttach(ctx, key, o);
    } finally {
      process.off("SIGINT", ignore);
    }
    if (r.kind === "error") return fail(ctx, key, r.message);
    if (r.kind === "foreground") {
      const run = await spawnInherit(r);
      return run.error ? fail(ctx, key, run.error) : 0;
    }
    console.log(ATTACH_BANNER);
    const cli = agentsCli(ctx);
    const code = await runPty(cli.bin, r.id, cli.env);
    if (code === null || code === 0) return 0;
    return fail(ctx, key, `claude attach ${r.id} exited ${code}`);
  } catch (e) {
    return fail(ctx, key, `${key}: ${(e as Error).message}`);
  } finally {
    clearAttached(ctx, key);
  }
}

function fail(ctx: Ctx, key: string, message: string): number {
  console.error(message);
  ctx.log(`ATTACH ${key}: ${message}`);
  return 1;
}
