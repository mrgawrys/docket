import { expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import {
  listAgents,
  liveAgentFor,
  parseAgents,
  parseBgId,
  removeAgent,
  retireAgent,
  retireDecision,
  startAgent,
  stopAgent,
  viewOf,
  type Agent,
  type AgentsCli,
} from "../src/agents";
import { paths } from "../src/config";
import { makeLogger } from "../src/log";
import type { Ctx } from "../src/reviewer";
import type { Entry } from "../src/state";
import { makeSandbox } from "./harness";

test("viewOf: every known state, and an unknown one", () => {
  expect(viewOf({ state: "starting" })).toBe("working");
  expect(viewOf({ state: "working", status: "busy" })).toBe("working");
  expect(viewOf({ state: "blocked", status: "waiting" })).toBe("needs-you");
  expect(viewOf({ state: "blocked" })).toBe("needs-you");
  expect(viewOf({ state: "waiting" })).toBe("needs-you");
  expect(viewOf({ state: "idle" })).toBe("done");
  expect(viewOf({ state: "done", status: "idle" })).toBe("done");
  for (const s of ["stopped", "failed", "error", "exited", "zombie", ""])
    expect(viewOf({ state: s })).toBeNull();
  expect(viewOf(undefined)).toBeNull();
});

test("viewOf: a session nobody has written to since it started is done, not waiting on you", () => {
  expect(viewOf({ state: "blocked", status: "idle" })).toBe("done");
});

test("parseAgents: background entries kept, interactive ones dropped", () => {
  const json = JSON.stringify([
    {
      id: "0e9938f6",
      cwd: "/repo",
      kind: "background",
      sessionId: "0e9938f6-7e57-43f2-b5a1-d56135bf79f3",
      name: "#7 Demo",
      state: "blocked",
      status: "waiting",
      pid: 1,
    },
    {
      pid: 2,
      cwd: "/elsewhere",
      kind: "interactive",
      sessionId: "aaaa",
      name: "x",
      status: "busy",
    },
  ]);
  expect(parseAgents(json)).toEqual([
    {
      id: "0e9938f6",
      sessionId: "0e9938f6-7e57-43f2-b5a1-d56135bf79f3",
      cwd: "/repo",
      name: "#7 Demo",
      state: "blocked",
      status: "waiting",
    },
  ]);
});

test("parseAgents: unparseable or non-array JSON is null", () => {
  expect(parseAgents("not json")).toBeNull();
  expect(parseAgents('{"id":"x"}')).toBeNull();
  expect(parseAgents("[]")).toEqual([]);
});

test("parseBgId: finds the id past the service line and the woke note", () => {
  const out = [
    "Starting background service…",
    "note: woke session 91b264d3 with its saved options (-n, --model).",
    "backgrounded · 91b264d3 · #7 Demo (idle — send a prompt to start)",
    "  claude attach 91b264d3    open in this terminal",
  ].join("\n");
  expect(parseBgId(out)).toBe("91b264d3");
  expect(
    parseBgId("backgrounded · e61aec33 (idle — send a prompt to start)"),
  ).toBe("e61aec33");
  expect(parseBgId("Starting background service…\nerror: nope")).toBeNull();
});

test("liveAgentFor: only the agent docket recorded, never one on session_id", () => {
  const a = (sessionId: string, state: string): Agent => ({
    id: sessionId,
    sessionId,
    cwd: "/r",
    name: "n",
    state,
  });
  const e: Entry = {
    status: "ready",
    updated_at: "",
    session_id: "run",
    agent_session: "bg",
  };
  expect(liveAgentFor(e, [a("run", "working"), a("bg", "done")])?.id).toBe(
    "bg",
  );
  expect(
    liveAgentFor(e, [a("run", "working"), a("bg", "stopped")]),
  ).toBeUndefined();
});

function fakeCli(extra: Record<string, string> = {}) {
  const sb = makeSandbox();
  const cli: AgentsCli = {
    bin: sb.env.CLAUDE_BIN!,
    env: {
      ...sb.env,
      CLAUDE_CONFIG_DIR: "/cfg/work",
      GH_TOKEN: "tok-work",
      ...extra,
    },
  };
  return { cli, calls: sb.agentCalls, root: sb.tmp };
}

test("listAgents: lists live sessions through the configured env", async () => {
  const agents = [
    { id: "abcd1234", sessionId: "s-1", cwd: "/r", name: "n", state: "done" },
  ];
  const { cli, calls } = fakeCli({
    CLAUDE_AGENTS_JSON: JSON.stringify(agents),
  });
  expect(await listAgents(cli)).toEqual(agents);
  const [c] = calls();
  expect(c!.argv).toEqual(["agents", "--json"]);
  expect(c!.cfgdir).toBe("/cfg/work");
  expect(c!.token).toBe("tok-work");
});

test("listAgents: a failing agents command is unavailable", async () => {
  const { cli } = fakeCli({ CLAUDE_AGENTS_FAIL: "1" });
  expect(await listAgents(cli)).toBe("unavailable");
});

test("listAgents: unparseable output is unavailable", async () => {
  const { cli } = fakeCli({ CLAUDE_AGENTS_JSON: "Usage: claude [options]" });
  expect(await listAgents(cli)).toBe("unavailable");
});

test("listAgents: a claude that hangs is killed at the deadline and unavailable", async () => {
  const { cli } = fakeCli({ CLAUDE_AGENTS_SLEEP: "5" });
  const t0 = Date.now();
  expect(await listAgents(cli, 300)).toBe("unavailable");
  expect(Date.now() - t0).toBeLessThan(2000);
});

test("listAgents: a missing binary is unavailable", async () => {
  expect(await listAgents({ bin: "/nonexistent/claude", env: {} })).toBe(
    "unavailable",
  );
});

test("startAgent: a resume passes the session and nothing else", async () => {
  const { cli, calls, root } = fakeCli({ CLAUDE_BG_ID: "91b264d3" });
  expect(await startAgent(cli, { cwd: root, resume: "sess-1" })).toEqual({
    id: "91b264d3",
  });
  const [c] = calls();
  expect(c!.argv).toEqual(["--bg", "--resume", "sess-1"]);
  expect(c!.cwd).toBe(realpathSync(root));
  expect(c!.cfgdir).toBe("/cfg/work");
  expect(c!.token).toBe("tok-work");
});

test("startAgent: a new session gets its name, and its prompt after --", async () => {
  const { cli, calls, root } = fakeCli();
  expect(
    await startAgent(cli, {
      cwd: root,
      name: "#7 Demo",
      prompt: "Ready when you are.",
    }),
  ).toEqual({ id: "0a1b2c3d" });
  expect(calls()[0]!.argv).toEqual([
    "--bg",
    "-n",
    "#7 Demo",
    "--",
    "Ready when you are.",
  ]);
});

test("startAgent: a failing --bg is an error, not an id", async () => {
  const { cli, root } = fakeCli({ CLAUDE_BG_FAIL: "1" });
  const r = await startAgent(cli, { cwd: root, resume: "s" });
  expect("error" in r && r.error).toContain("background sessions unavailable");
});

test("stopAgent and removeAgent carry the env", async () => {
  const { cli, calls } = fakeCli();
  await stopAgent(cli, "abcd1234");
  await removeAgent(cli, "abcd1234");
  expect(calls().map((c) => c.argv)).toEqual([
    ["stop", "abcd1234"],
    ["rm", "abcd1234"],
  ]);
  for (const c of calls()) {
    expect(c.cfgdir).toBe("/cfg/work");
    expect(c.token).toBe("tok-work");
  }
});

test("retireDecision: each view × attached × force", () => {
  for (const attached of [false, true])
    for (const force of [false, true])
      expect(retireDecision(null, attached, force)).toBe("none");
  expect(retireDecision("done", false, false)).toBe("stop");
  expect(retireDecision("working", false, false)).toBe("untrack");
  expect(retireDecision("needs-you", false, false)).toBe("untrack");
  expect(retireDecision("working", false, true)).toBe("stop");
  expect(retireDecision("needs-you", false, true)).toBe("stop");
  for (const view of ["done", "working", "needs-you"] as const)
    for (const force of [false, true])
      expect(retireDecision(view, true, force)).toBe("untrack");
});

const KEY = "testorg/demo#7";

function retireSetup(entry: Partial<Entry>, agentState?: string) {
  const sb = makeSandbox();
  const p = paths({
    DOCKET_CONFIG_DIR: sb.configDir,
    DOCKET_STATE_DIR: sb.stateDir,
  } as NodeJS.ProcessEnv);
  sb.writeState({ [KEY]: { status: "ready", updated_at: "", ...entry } });
  const agents = agentState
    ? [
        {
          id: "abcd1234",
          sessionId: "bg",
          cwd: "/r",
          name: "n",
          state: agentState,
        },
      ]
    : [];
  const log = makeLogger(p.logPath, () => {});
  const ctx: Ctx = {
    cfg: { orgs: [], repos: {}, claude_bin: sb.env.CLAUDE_BIN },
    paths: p,
    log,
    gh: {
      gh: "gh",
      log,
      logPath: p.logPath,
      env: { ...sb.env, CLAUDE_AGENTS_JSON: JSON.stringify(agents) },
    },
    counters: { started: 0, failed: 0, skipped: 0, synced: 0 },
    current: { key: "" },
  };
  return {
    ctx,
    calls: () => sb.agentCalls().map((c) => c.argv.join(" ")),
    entry: () => sb.state()[KEY],
    log: () => readFileSync(p.logPath, "utf8"),
  };
}

test("retireAgent: a done agent is stopped and removed, the row forgets it", async () => {
  const s = retireSetup({ agent_session: "bg" }, "done");
  expect(await retireAgent(s.ctx, KEY)).toBe("stopped");
  expect(s.calls()).toEqual(["agents --json", "stop abcd1234", "rm abcd1234"]);
  expect(s.entry().agent_session).toBeUndefined();
});

test("retireAgent: a working agent is left running untracked", async () => {
  const s = retireSetup({ agent_session: "bg" }, "working");
  expect(await retireAgent(s.ctx, KEY)).toBe("untracked");
  expect(s.calls()).toEqual(["agents --json"]);
  expect(s.log()).toContain(
    `AGENT ${KEY}: left abcd1234 running untracked (it is working)`,
  );
  expect(s.entry().agent_session).toBeUndefined();
});

test("retireAgent: force stops a busy agent", async () => {
  const s = retireSetup({ agent_session: "bg" }, "blocked");
  expect(await retireAgent(s.ctx, KEY, { force: true })).toBe("stopped");
  expect(s.calls()).toContain("stop abcd1234");
});

test("retireAgent: an attached agent is never stopped, even forced", async () => {
  const s = retireSetup(
    { agent_session: "bg", agent_attach_pid: process.pid },
    "done",
  );
  expect(await retireAgent(s.ctx, KEY, { force: true })).toBe("untracked");
  expect(s.calls()).toEqual(["agents --json"]);
  expect(s.entry().agent_attach_pid).toBeUndefined();
});

test("retireAgent: a dead attach pid does not count as attached", async () => {
  const s = retireSetup(
    { agent_session: "bg", agent_attach_pid: 2 ** 22 + 12345 },
    "done",
  );
  expect(await retireAgent(s.ctx, KEY)).toBe("stopped");
});

test("retireAgent: agents unavailable still clears the row, and says it could not check", async () => {
  const s = retireSetup({ agent_session: "bg", agent_attach_pid: 1 });
  s.ctx.gh.env.CLAUDE_AGENTS_FAIL = "1";
  expect(await retireAgent(s.ctx, KEY)).toBe("unavailable");
  expect(s.entry().agent_session).toBeUndefined();
  expect(s.entry().agent_attach_pid).toBeUndefined();
});

test("retireAgent: a row without an agent never calls claude", async () => {
  const s = retireSetup({});
  expect(await retireAgent(s.ctx, KEY)).toBe("none");
  expect(s.calls()).toEqual([]);
});
