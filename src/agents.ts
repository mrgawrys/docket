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

export function liveAgentFor(entry: Entry, agents: Agent[]): Agent | undefined {
  const sid = entry.agent_session;
  if (!sid) return undefined;
  return agents.find((a) => a.sessionId === sid && viewOf(a) !== null);
}

export interface AgentsCli {
  bin: string;
  env: Record<string, string>;
}

export const agentsCli = (src: Ctx | Config): AgentsCli =>
  "cfg" in src
    ? { bin: claudeBin(src.cfg), env: runEnv(src) }
    : { bin: claudeBin(src), env: claudeEnv(src) };

export const LIST_TIMEOUT_MS = 5_000;
export const ACT_TIMEOUT_MS = 15_000;

async function run(
  cli: AgentsCli,
  args: string[],
  timeoutMs: number,
  cwd?: string,
): Promise<{ code: number; out: string; err: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const p = Bun.spawn([cli.bin, ...args], {
      ...(cwd ? { cwd } : {}),
      env: { ...process.env, ...cli.env } as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    // Raced rather than awaited after the kill: a grandchild can hold the
    // pipes open long after the child is gone.
    const expired = new Promise<{ code: number; out: string; err: string }>(
      (resolve) => {
        timer = setTimeout(() => {
          p.kill("SIGKILL");
          resolve({
            code: 124,
            out: "",
            err: `timed out after ${timeoutMs}ms`,
          });
        }, timeoutMs);
      },
    );
    const finished = Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]).then(([out, err, code]) => ({ code, out, err }));
    return await Promise.race([finished, expired]);
  } catch (e) {
    return { code: 127, out: "", err: String(e) };
  } finally {
    clearTimeout(timer);
  }
}

// Without --all: --all also lists exited sessions under their last state, and
// a stopped session that finished its turn still says `done`.
export async function listAgents(
  cli: AgentsCli,
  timeoutMs = LIST_TIMEOUT_MS,
): Promise<Agent[] | "unavailable"> {
  const r = await run(cli, ["agents", "--json"], timeoutMs);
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
  const r = await run(cli, args, ACT_TIMEOUT_MS, o.cwd);
  const text = `${r.out}\n${r.err}`;
  const id = parseBgId(text);
  if (r.code === 0 && id) return { id };
  return {
    error: `claude --bg exited ${r.code}: ${text.trim().split("\n").at(-1) ?? ""}`,
  };
}

export async function stopAgent(cli: AgentsCli, id: string): Promise<boolean> {
  return (await run(cli, ["stop", id], ACT_TIMEOUT_MS)).code === 0;
}

export async function removeAgent(cli: AgentsCli, id: string): Promise<void> {
  await run(cli, ["rm", id], ACT_TIMEOUT_MS);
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

export const isAttached = (e: Entry): boolean =>
  e.agent_attach_pid !== undefined && pidAlive(e.agent_attach_pid);

export type RetireResult = "stopped" | "untracked" | "none" | "unavailable";

export async function retireAgent(
  ctx: Ctx,
  key: string,
  o: { force?: boolean } = {},
): Promise<RetireResult> {
  const { statePath } = ctx.paths;
  const e = loadState(statePath)[key];
  if (!e || (!e.agent_session && e.agent_attach_pid === undefined))
    return "none";
  let result: RetireResult = "none";
  if (e.agent_session) {
    const cli = agentsCli(ctx);
    const agents = await listAgents(cli);
    if (agents === "unavailable") {
      ctx.log(
        `AGENT ${key}: couldn't reach claude — ${e.closing ? "still waiting on" : "forgot"} ${e.agent_session}`,
      );
      result = "unavailable";
    }
    const agent =
      agents === "unavailable" ? undefined : liveAgentFor(e, agents);
    const view = viewOf(agent);
    const attached = isAttached(e);
    const decision = retireDecision(view, attached, !!o.force);
    if (agent && decision === "stop") {
      if (await stopAgent(cli, agent.id)) {
        await removeAgent(cli, agent.id);
        ctx.log(`AGENT ${key}: stopped and removed ${agent.id}`);
        result = "stopped";
      } else {
        ctx.log(`AGENT ${key}: claude stop ${agent.id} failed`);
        result = "unavailable";
      }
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
    // a closing row must keep waiting on an agent we couldn't confirm stopped
    if (result === "unavailable" && cur.closing) return cur;
    const { agent_session: _s, agent_attach_pid: _p, ...rest } = cur;
    return rest;
  });
  return result;
}
