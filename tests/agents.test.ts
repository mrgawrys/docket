import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materialize } from "../dev/sandbox";
import {
  listAgents,
  parseAgents,
  parseBgId,
  removeAgent,
  startAgent,
  stopAgent,
  viewOf,
  type AgentsCli,
} from "../src/agents";
import { readAgentCalls } from "./harness";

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

function fakeCli(extra: Record<string, string> = {}) {
  const dirs = materialize(mkdtempSync(join(tmpdir(), "docket-agents-")));
  const cli: AgentsCli = {
    bin: dirs.env.CLAUDE_BIN!,
    env: {
      ...dirs.env,
      CLAUDE_CONFIG_DIR: "/cfg/work",
      GH_TOKEN: "tok-work",
      ...extra,
    },
  };
  return { cli, calls: () => readAgentCalls(dirs.env), root: dirs.root };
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
