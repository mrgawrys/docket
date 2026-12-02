import {
  agentsCli,
  isAttached,
  listAgents,
  liveAgentFor,
  removeAgent,
  stopAgent,
  viewOf,
  type Agent,
  type AgentView,
} from "./agents";
import { openTodos } from "./hooks";
import { notify } from "./notify";
import { cleanupEntry, type Ctx, type Kept } from "./reviewer";
import {
  bareKey,
  isLiveReview,
  loadState,
  timestamp,
  updateEntry,
  type EndReason,
  type Entry,
} from "./state";

export type EndDecision =
  | "end"
  | "stop"
  | "working"
  | "needs-you"
  | "attached"
  | "unavailable";

// "end" and "stop" end the row now; anything else leaves it closing.
export function endDecision(
  view: AgentView | "unavailable",
  attached: boolean,
): EndDecision {
  if (attached) return "attached";
  if (view === "unavailable") return "unavailable";
  if (view === "working" || view === "needs-you") return view;
  return view === "done" ? "stop" : "end";
}

export type EndResult =
  | { kind: "ended"; kept: Kept[] }
  | { kind: "closing"; why: Exclude<EndDecision, "end" | "stop"> }
  // A finished row whose to-dos were reopened before the ending ran.
  | { kind: "reopened" }
  | { kind: "gone" };

const LOG_TAG: Record<EndReason, string> = {
  dismissed: "DISMISS",
  merged: "SYNC",
  closed: "SYNC",
  finished: "FINISH",
};

// The one end of a row's life. A busy agent, or a user attached to it, keeps
// the row and its worktree until a later poll cycle finds the agent idle.
// `agents`: a listing the caller already holds.
export async function endRow(
  ctx: Ctx,
  key: string,
  reason: EndReason,
  agents?: Agent[] | "unavailable",
): Promise<EndResult> {
  const { statePath } = ctx.paths;
  const e = loadState(statePath)[key];
  if (!e) return { kind: "gone" };
  if (reason === "finished" && e.status === "finished" && openTodos(e).length) {
    updateEntry(statePath, key, (cur) => withoutClosing(cur));
    return { kind: "reopened" };
  }
  const cli = agentsCli(ctx);
  let agent: Agent | undefined;
  let view: AgentView | "unavailable" = null;
  if (e.agent_session) {
    const listed = agents ?? (await listAgents(cli));
    if (listed === "unavailable") view = "unavailable";
    else {
      agent = liveAgentFor(e, listed);
      view = viewOf(agent);
    }
  }
  const d = endDecision(view, isAttached(e));
  if (d !== "end" && d !== "stop") {
    if (e.closing?.reason !== reason) {
      updateEntry(statePath, key, (cur) => ({ ...cur!, closing: { reason } }));
      ctx.log(`${LOG_TAG[reason]} ${key}: ${reason} — closing (${d})`);
    }
    return { kind: "closing", why: d };
  }
  if (d === "stop" && agent) {
    if (!(await stopAgent(cli, agent.id))) {
      updateEntry(statePath, key, (cur) => ({ ...cur!, closing: { reason } }));
      ctx.log(`AGENT ${key}: claude stop ${agent.id} failed — closing`);
      return { kind: "closing", why: "unavailable" };
    }
    await removeAgent(cli, agent.id);
    ctx.log(`AGENT ${key}: stopped and removed ${agent.id}`);
  }
  updateEntry(statePath, key, (cur) => {
    const {
      agent_session: _s,
      agent_attach_pid: _p,
      ...rest
    } = withoutClosing(cur);
    return {
      ...rest,
      status: "done",
      ...(reason === "merged" || reason === "closed"
        ? { done_reason: reason }
        : {}),
      updated_at: timestamp(),
    };
  });
  return { kind: "ended", kept: cleanupEntry(ctx, key, LOG_TAG[reason]) };
}

function withoutClosing(cur: Entry | undefined): Entry {
  const { closing: _, ...rest } = cur!;
  return rest;
}

const CLOSING_WHY: Record<
  Extract<EndResult, { kind: "closing" }>["why"],
  string
> = {
  working: "its agent is working",
  "needs-you": "its agent needs you",
  attached: "you are attached to its agent",
  unavailable: "couldn't reach claude to check its agent",
};

export const heldPaths = (kept: Kept[]): string[] =>
  kept.filter((k) => k.reason === "has-commits").map((k) => k.path);

// The line a verb prints, starting from what the user did ("dismissed KEY").
export function endMessage(head: string, r: EndResult): string {
  if (r.kind === "gone") return `${head} — no such entry`;
  if (r.kind === "reopened") return `${head} — a to-do is open again, kept`;
  if (r.kind === "closing")
    return `${head} — ${CLOSING_WHY[r.why]}; docket cleans up once it stops (K stops it now)`;
  const held = heldPaths(r.kept);
  const failed = r.kept.filter((k) => k.reason === "failed").map((k) => k.path);
  const notes = [
    ...(held.length ? [`kept ${held.join(", ")} (has commits)`] : []),
    ...(failed.length ? [`could not remove ${failed.join(", ")}`] : []),
  ];
  return notes.length ? `${head} — ${notes.join("; ")}` : head;
}

export async function dismissKey(ctx: Ctx, key: string): Promise<string> {
  return endMessage(`dismissed ${key}`, await endRow(ctx, key, "dismissed"));
}

// The poll cycle's pass: closing rows whose agent has stopped working are
// ended. Agents unavailable leaves every one for the next cycle.
export async function finishClosing(ctx: Ctx): Promise<void> {
  const closing = Object.entries(loadState(ctx.paths.statePath)).filter(
    ([, e]) => e.closing && e.status !== "done" && !isLiveReview(e),
  );
  if (!closing.length) return;
  const agents = closing.some(([, e]) => e.agent_session)
    ? await listAgents(agentsCli(ctx))
    : [];
  for (const [key, e] of closing) {
    const reason = e.closing!.reason;
    const r = await endRow(ctx, key, reason, agents);
    if (r.kind !== "ended") continue;
    ctx.log(
      `CLOSE ${key}: its agent is no longer busy — ${reason}, cleaned up`,
    );
    ctx.counters.synced++;
    const held = heldPaths(r.kept);
    if (held.length)
      await notify(
        ctx.cfg,
        `docket: ${bareKey(key)} ${reason}`,
        `kept ${held.join(", ")} — it has commits to cherry-pick`,
      );
  }
}
