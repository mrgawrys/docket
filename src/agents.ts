import { claudeBin, claudeEnv, type Config } from "./config";
import { pidAlive } from "./proc";
import { runEnv, type Ctx } from "./reviewer";
import { loadState, updateEntry, type Entry } from "./state";

export interface Agent {
  id: string;
  sessionId: string;
  cwd: string;
  name: string;
  state: string;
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

// A finished row's session_id is a receive run's, stored under the checkout.
export function agentSessionIds(entry: Entry): string[] {
  const ids = [entry.agent_session];
  if (entry.status !== "finished") ids.push(entry.session_id);
  return ids.filter((id): id is string => !!id);
}

export function liveAgentFor(entry: Entry, agents: Agent[]): Agent | undefined {
  for (const sid of agentSessionIds(entry)) {
    const a = agents.find((x) => x.sessionId === sid && viewOf(x) !== null);
    if (a) return a;
  }
  return undefined;
}

export interface AgentsCli {
  bin: string;
  env: Record<string, string>;
}

export const agentsCli = (src: Ctx | Config): AgentsCli =>
  "cfg" in src
    ? { bin: claudeBin(src.cfg), env: runEnv(src) }
    : { bin: claudeBin(src), env: claudeEnv(src) };

async function run(
  cli: AgentsCli,
  args: string[],
  cwd?: string,
): Promise<{ code: number; out: string; err: string }> {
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
    return { code, out, err };
  } catch (e) {
    return { code: 127, out: "", err: String(e) };
  }
}

// Without --all: --all also lists exited sessions under their last state, and
// a stopped session that finished its turn still says `done`.
export async function listAgents(
  cli: AgentsCli,
): Promise<Agent[] | "unavailable"> {
  const r = await run(cli, ["agents", "--json"]);
  if (r.code !== 0) return "unavailable";
  return parseAgents(r.out) ?? "unavailable";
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
  const text = `${r.out}\n${r.err}`;
  const id = parseBgId(text);
  if (r.code === 0 && id) return { id };
  return {
    error: `claude --bg exited ${r.code}: ${text.trim().split("\n").at(-1) ?? ""}`,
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
    const cli = agentsCli(ctx);
    const agents = await listAgents(cli);
    const agent =
      agents === "unavailable" ? undefined : liveAgentFor(e, agents);
    const view = viewOf(agent);
    const attached =
      e.agent_attach_pid !== undefined && pidAlive(e.agent_attach_pid);
    const decision = retireDecision(view, attached, !!o.force);
    if (agent && decision === "stop") {
      await stopAgent(cli, agent.id);
      await removeAgent(cli, agent.id);
      ctx.log(`AGENT ${key}: stopped and removed ${agent.id}`);
      result = "stopped";
    } else if (agent && decision === "untrack") {
      const reason = attached
        ? "you are attached"
        : view === "working"
          ? "it is working"
          : "it needs you";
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
