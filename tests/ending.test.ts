import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../src/config";
import { endDecision, endRow, finishClosing } from "../src/ending";
import { makeLogger } from "../src/log";
import type { Ctx } from "../src/reviewer";
import type { Entry } from "../src/state";
import { makeSandbox } from "./harness";

test("endDecision: an idle or absent agent ends the row; a busy or attached one keeps it closing", () => {
  expect(endDecision(null, false)).toBe("end");
  expect(endDecision("done", false)).toBe("stop");
  expect(endDecision("working", false)).toBe("working");
  expect(endDecision("needs-you", false)).toBe("needs-you");
  expect(endDecision("unavailable", false)).toBe("unavailable");
  for (const view of [null, "done", "working", "needs-you"] as const)
    expect(endDecision(view, true)).toBe("attached");
});

const KEY = "testorg/demo#7";

function setup(entry: Partial<Entry>, agentState?: string) {
  const sb = makeSandbox();
  sb.gitInitDemo();
  const wt = join(sb.demoRepo, ".worktrees", "pr-7");
  const p = paths({
    DOCKET_CONFIG_DIR: sb.configDir,
    DOCKET_STATE_DIR: sb.stateDir,
  } as NodeJS.ProcessEnv);
  sb.writeState({
    [KEY]: {
      status: "ready",
      local_path: sb.demoRepo,
      worktrees: [wt],
      updated_at: "",
      ...entry,
    },
  });
  const agents = agentState
    ? [
        {
          id: "abcd1234",
          sessionId: "bg",
          cwd: wt,
          name: "n",
          state: agentState,
        },
      ]
    : [];
  const env: Record<string, string> = {
    ...sb.env,
    CLAUDE_AGENTS_JSON: JSON.stringify(agents),
  };
  const log = makeLogger(p.logPath, () => {});
  const ctx: Ctx = {
    cfg: { orgs: [], repos: {}, claude_bin: sb.env.CLAUDE_BIN },
    paths: p,
    log,
    gh: { gh: "gh", log, logPath: p.logPath, env },
    counters: { started: 0, failed: 0, skipped: 0, synced: 0 },
    current: { key: "" },
  };
  return {
    sb,
    ctx,
    wt,
    env,
    entry: () => sb.state()[KEY],
    calls: () => sb.agentCalls().map((c) => c.argv.join(" ")),
  };
}

test("endRow: a row without an agent ends at once, without asking claude", async () => {
  const s = setup({});
  expect((await endRow(s.ctx, KEY, "dismissed")).kind).toBe("ended");
  expect(s.entry().status).toBe("done");
  expect(existsSync(s.wt)).toBe(false);
  expect(s.calls()).toEqual([]);
});

test("endRow: a done agent is stopped and removed, then the row ends", async () => {
  const s = setup({ agent_session: "bg" }, "done");
  expect((await endRow(s.ctx, KEY, "merged")).kind).toBe("ended");
  expect(s.calls()).toEqual(["agents --json", "stop abcd1234", "rm abcd1234"]);
  const e = s.entry();
  expect(e).toMatchObject({ status: "done", done_reason: "merged" });
  expect(e.agent_session).toBeUndefined();
  expect(existsSync(s.wt)).toBe(false);
});

test("endRow: an agent that is gone from the listing ends the row", async () => {
  const s = setup({ agent_session: "bg" });
  expect((await endRow(s.ctx, KEY, "dismissed")).kind).toBe("ended");
  expect(s.calls()).toEqual(["agents --json"]);
  expect(existsSync(s.wt)).toBe(false);
});

for (const [state, why] of [
  ["working", "working"],
  ["blocked", "needs-you"],
] as const)
  test(`endRow: a ${why} agent keeps the row closing, with its status, agent and worktree`, async () => {
    const s = setup({ agent_session: "bg" }, state);
    expect(await endRow(s.ctx, KEY, "closed")).toEqual({
      kind: "closing",
      why,
    });
    const e = s.entry();
    expect(e).toMatchObject({
      status: "ready",
      agent_session: "bg",
      closing: { reason: "closed" },
    });
    expect(e.done_reason).toBeUndefined();
    expect(existsSync(s.wt)).toBe(true);
    expect(s.calls()).toEqual(["agents --json"]);
  });

test("endRow: a user attached to the agent keeps the row closing, even when it is done", async () => {
  const s = setup(
    { agent_session: "bg", agent_attach_pid: process.pid },
    "done",
  );
  expect(await endRow(s.ctx, KEY, "dismissed")).toEqual({
    kind: "closing",
    why: "attached",
  });
  expect(s.calls()).not.toContain("stop abcd1234");
  expect(existsSync(s.wt)).toBe(true);
});

test("endRow: agents unavailable never deletes the worktree", async () => {
  const s = setup({ agent_session: "bg" });
  s.env.CLAUDE_AGENTS_FAIL = "1";
  expect(await endRow(s.ctx, KEY, "dismissed")).toEqual({
    kind: "closing",
    why: "unavailable",
  });
  expect(existsSync(s.wt)).toBe(true);
});

test("endRow: a finished row whose to-do was reopened is kept", async () => {
  const s = setup({
    status: "finished",
    closing: { reason: "finished" },
    todos: [{ text: "deploy", source: "manual" }],
  });
  expect((await endRow(s.ctx, KEY, "finished")).kind).toBe("reopened");
  expect(s.entry().status).toBe("finished");
  expect(s.entry().closing).toBeUndefined();
  expect(existsSync(s.wt)).toBe(true);
});

test("finishClosing: an agent still busy waits for the next cycle", async () => {
  const s = setup(
    { agent_session: "bg", closing: { reason: "dismissed" } },
    "working",
  );
  await finishClosing(s.ctx);
  expect(s.entry().closing).toEqual({ reason: "dismissed" });
  expect(existsSync(s.wt)).toBe(true);
});

test("finishClosing: an agent that finished is stopped and the row ends", async () => {
  const s = setup(
    { agent_session: "bg", closing: { reason: "merged" } },
    "done",
  );
  await finishClosing(s.ctx);
  expect(s.calls()).toEqual(["agents --json", "stop abcd1234", "rm abcd1234"]);
  const e = s.entry();
  expect(e).toMatchObject({ status: "done", done_reason: "merged" });
  expect(e.closing).toBeUndefined();
  expect(existsSync(s.wt)).toBe(false);
});

test("finishClosing: agents unavailable leaves the row closing", async () => {
  const s = setup({ agent_session: "bg", closing: { reason: "dismissed" } });
  s.env.CLAUDE_AGENTS_FAIL = "1";
  await finishClosing(s.ctx);
  expect(s.entry().closing).toEqual({ reason: "dismissed" });
  expect(existsSync(s.wt)).toBe(true);
});

test("sync runs the closing pass, and never syncs a closing row with GitHub", () => {
  const s = setup(
    { agent_session: "bg", closing: { reason: "dismissed" } },
    "done",
  );
  const r = s.sb.run(["sync"], {
    CLAUDE_AGENTS_JSON: s.env.CLAUDE_AGENTS_JSON,
  });
  expect(r.code).toBe(0);
  expect(s.entry().status).toBe("done");
  expect(existsSync(s.wt)).toBe(false);
  expect(s.sb.ghCalls().some((c) => c.includes("pr view"))).toBe(false);
});

test("dismiss leaves a row with a working agent closing, and says so", () => {
  const s = setup({ agent_session: "bg" }, "working");
  const r = s.sb.run(["dismiss", KEY], {
    CLAUDE_AGENTS_JSON: s.env.CLAUDE_AGENTS_JSON,
  });
  expect(r.code).toBe(0);
  expect(r.out.trim()).toBe(
    `dismissed ${KEY} — its agent is working; docket cleans up once it stops (K stops it now)`,
  );
  expect(s.entry()).toMatchObject({
    status: "ready",
    closing: { reason: "dismissed" },
  });
  expect(existsSync(s.wt)).toBe(true);
});

test("K on a closing row stops the busy agent and completes the closing", () => {
  const s = setup(
    { agent_session: "bg", closing: { reason: "dismissed" } },
    "working",
  );
  const r = s.sb.run(["stop-agent", KEY], {
    CLAUDE_AGENTS_JSON: s.env.CLAUDE_AGENTS_JSON,
  });
  expect(r.code).toBe(0);
  expect(r.out.trim()).toBe(`${KEY}: agent stopped`);
  expect(s.calls()).toContain("stop abcd1234");
  expect(s.entry().status).toBe("done");
  expect(s.entry().closing).toBeUndefined();
  expect(existsSync(s.wt)).toBe(false);
});

test("K on a closing row you are attached to elsewhere leaves the agent and its worktree alone", () => {
  const s = setup(
    {
      agent_session: "bg",
      agent_attach_pid: process.pid,
      closing: { reason: "dismissed" },
    },
    "working",
  );
  const r = s.sb.run(["stop-agent", KEY], {
    CLAUDE_AGENTS_JSON: s.env.CLAUDE_AGENTS_JSON,
  });
  expect(r.code).toBe(0);
  expect(r.out).toContain("attached to its agent in another terminal");
  expect(s.calls()).not.toContain("stop abcd1234");
  expect(s.entry()).toMatchObject({
    agent_session: "bg",
    closing: { reason: "dismissed" },
  });
  expect(existsSync(s.wt)).toBe(true);
});

test("K on a closing row keeps waiting when claude can't be reached", () => {
  const s = setup(
    { agent_session: "bg", closing: { reason: "dismissed" } },
    "working",
  );
  const r = s.sb.run(["stop-agent", KEY], {
    CLAUDE_AGENTS_JSON: s.env.CLAUDE_AGENTS_JSON,
    CLAUDE_AGENTS_FAIL: "1",
  });
  expect(r.code).toBe(0);
  expect(r.out).toContain("still waiting on its agent");
  expect(r.out).not.toContain("forgot");
  expect(s.entry()).toMatchObject({
    agent_session: "bg",
    closing: { reason: "dismissed" },
  });
  expect(existsSync(s.wt)).toBe(true);
});

test("finish: the last to-do ends a finished row and cleans up the worktree it kept", () => {
  const key = "mine:testorg/demo#7";
  const s = setup({});
  s.sb.writeState({
    [key]: {
      status: "finished",
      done_reason: "merged",
      local_path: s.sb.demoRepo,
      worktrees: [s.wt],
      todos: [{ text: "deploy", source: "manual", done: true }],
      updated_at: "",
    },
  });
  const r = s.sb.run(["finish", key]);
  expect(r.code).toBe(0);
  expect(r.out.trim()).toBe(`${key}: all done`);
  expect(s.sb.state()[key]).toMatchObject({
    status: "done",
    done_reason: "merged",
  });
  expect(existsSync(s.wt)).toBe(false);
});

test("sync: a PR merged with follow-ups moves to finished and keeps its worktree and agent", () => {
  const key = "mine:testorg/demo#7";
  const s = setup({});
  s.sb.writeState({
    [key]: {
      status: "open",
      hooks: {},
      agent_session: "bg",
      local_path: s.sb.demoRepo,
      worktrees: [s.wt],
      updated_at: "",
    },
  });
  const r = s.sb.run(["sync"], {
    GH_PR_MINE_JSON: JSON.stringify({ state: "MERGED", reviews: [] }),
    GH_PR_HOOK_JSON: JSON.stringify({
      number: 7,
      body: "### After merge\n- [ ] deploy",
    }),
  });
  expect(r.code).toBe(0);
  const e = s.sb.state()[key];
  expect(e).toMatchObject({ status: "finished", agent_session: "bg" });
  expect(existsSync(s.wt)).toBe(true);
  expect(s.calls()).toEqual([]);
});
