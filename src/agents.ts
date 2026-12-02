import { claudeBin } from "./config";
import { pidAlive } from "./proc";
import { runEnv, type Ctx } from "./reviewer";
import { loadState, updateEntry, type Entry } from "./state";

export type AgentState =
  | "starting"
  | "working"
  | "idle"
  | "blocked"
  | "waiting"
  | "done"
  | "stopped"
  | "failed"
  | "error"
  | "exited"
  | (string & {});

export interface Agent {
  id: string;
  sessionId: string;
  cwd: string;
  name: string;
  state: AgentState;
  status?: string;
}

// null = no live agent
export type AgentView = "working" | "needs-you" | "done" | null;

// null = unparseable. Interactive sessions carry no id or state: not ours.
export function parseAgents(json: string): Agent[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  return raw
    .filter(
      (a): a is Record<string, unknown> =>
        !!a &&
        typeof a === "object" &&
        typeof a.id === "string" &&
        typeof a.sessionId === "string",
    )
    .map((a) => ({
      id: a.id as string,
      sessionId: a.sessionId as string,
      cwd: typeof a.cwd === "string" ? a.cwd : "",
      name: typeof a.name === "string" ? a.name : "",
      state: typeof a.state === "string" ? a.state : "",
      ...(typeof a.status === "string" ? { status: a.status } : {}),
    }));
}

export function viewOf(
  a: Pick<Agent, "state" | "status"> | undefined,
): AgentView {
  switch (a?.state) {
    case "starting":
    case "working":
      return "working";
    // A session with no message since it started reports blocked too.
    case "blocked":
      return a.status === "idle" ? "done" : "needs-you";
    case "waiting":
      return "needs-you";
    case "idle":
    case "done":
      return "done";
    default:
      return null;
  }
}

// The first line is often `Starting background service…`, so scan it all.
export function parseBgId(output: string): string | null {
  return output.match(/backgrounded · ([0-9a-f]{8})\b/)?.[1] ?? null;
}

export interface AgentsCli {
  bin: string;
  env: Record<string, string>;
}

async function run(
  cli: AgentsCli,
  args: string[],
  cwd?: string,
): Promise<{ code: number; out: string }> {
  try {
    const p = Bun.spawn([cli.bin, ...args], {
      ...(cwd ? { cwd } : {}),
      env: { ...process.env, ...cli.env } as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { code, out: `${out}\n${err}` };
  } catch (e) {
    return { code: 127, out: String(e) };
  }
}

// Without --all: --all also lists exited sessions under their last state, and
// a stopped session that finished its turn still says `done`.
export async function listAgents(
  cli: AgentsCli,
): Promise<Agent[] | "unavailable"> {
  try {
    const p = Bun.spawn([cli.bin, "agents", "--json"], {
      env: { ...process.env, ...cli.env } as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [out, code] = await Promise.all([
      new Response(p.stdout).text(),
      p.exited,
    ]);
    if (code !== 0) return "unavailable";
    return parseAgents(out) ?? "unavailable";
  } catch {
    return "unavailable";
  }
}

export async function startAgent(
  cli: AgentsCli,
  o: { cwd: string; resume?: string; name?: string; prompt?: string },
): Promise<{ id: string } | { error: string }> {
  // `--` keeps a prompt from being read as a list-valued flag's value.
  const args = [
    "--bg",
    ...(o.resume ? ["--resume", o.resume] : []),
    ...(o.name ? ["-n", o.name] : []),
    ...(o.prompt ? ["--", o.prompt] : []),
  ];
  const r = await run(cli, args, o.cwd);
  const id = parseBgId(r.out);
  if (r.code === 0 && id) return { id };
  return {
    error: `claude --bg exited ${r.code}: ${r.out.trim().split("\n").at(-1) ?? ""}`,
  };
}

export async function stopAgent(cli: AgentsCli, id: string): Promise<void> {
  await run(cli, ["stop", id]);
}

export async function removeAgent(cli: AgentsCli, id: string): Promise<void> {
  await run(cli, ["rm", id]);
}

// A user attached in another terminal is never cut off; a busy agent only
// when the user asked for it (K).
export function retireDecision(
  view: AgentView,
  attached: boolean,
  force: boolean,
): "stop" | "untrack" | "none" {
  if (view === null) return "none";
  if (attached) return "untrack";
  if (view === "done" || force) return "stop";
  return "untrack";
}

const UNTRACK_REASON = {
  working: "it is working",
  "needs-you": "it needs you",
  done: "",
} as const;

// The row lets go of its agent: stopped and removed when nothing is lost,
// otherwise left running untracked. The row forgets it either way.
export async function retireAgent(
  ctx: Ctx,
  key: string,
  o: { force?: boolean } = {},
): Promise<"stopped" | "untracked" | "none"> {
  const { statePath } = ctx.paths;
  const e = loadState(statePath)[key];
  if (!e || (!e.agent_session && e.agent_attach_pid === undefined))
    return "none";
  let result: "stopped" | "untracked" | "none" = "none";
  if (e.agent_session) {
    const cli: AgentsCli = { bin: claudeBin(ctx.cfg), env: runEnv(ctx) };
    const agents = await listAgents(cli);
    const agent =
      agents === "unavailable"
        ? undefined
        : agents.find((a) => a.sessionId === e.agent_session);
    const view = viewOf(agent);
    const attached =
      e.agent_attach_pid !== undefined && pidAlive(e.agent_attach_pid);
    const decision = retireDecision(view, attached, !!o.force);
    if (agent && decision === "stop") {
      await stopAgent(cli, agent.id);
      await removeAgent(cli, agent.id);
      ctx.log(`AGENT ${key}: stopped and removed ${agent.id}`);
      result = "stopped";
    } else if (agent && view && decision === "untrack") {
      const reason = attached ? "you are attached" : UNTRACK_REASON[view];
      ctx.log(`AGENT ${key}: left ${agent.id} running untracked (${reason})`);
      result = "untracked";
    }
  }
  updateEntry(statePath, key, (cur) => {
    if (!cur) return cur as unknown as Entry;
    const { agent_session: _s, agent_attach_pid: _p, ...rest } = cur;
    return rest;
  });
  return result;
}
