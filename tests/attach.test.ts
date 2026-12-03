import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "../src/agents";
import {
  chooseSession,
  FRESH_CHAT_PROMPT,
  isCtrlC,
  splitInput,
} from "../src/attach";
import { finishedPrompt } from "../src/list";
import type { Entry } from "../src/state";
import { makeSandbox } from "./harness";

test("isCtrlC: both encodings, anywhere in the chunk", () => {
  expect(isCtrlC("\x03")).toBe(0);
  expect(isCtrlC("\x1b[99;5u")).toBe(0);
  expect(isCtrlC("\x1b[99;5:1u")).toBe(0);
  expect(isCtrlC("hello\x03world")).toBe(5);
  expect(isCtrlC("ab\x1b[99;5u")).toBe(2);
});

test("isCtrlC: a non-Latin layout's alternate-key report is a Ctrl+C", () => {
  expect(isCtrlC("\x1b[1089::99;5u")).toBe(0);
  expect(isCtrlC("x\x1b[1089::99;5:1u")).toBe(1);
  expect(isCtrlC("\x1b[1089::99;6u")).toBe(-1);
});

test("splitInput: an alternate-key Ctrl+C split across reads still leaves", () => {
  const first = splitInput("ab\x1b[1089::");
  expect(first).toEqual({ forward: "ab", leave: false, hold: "\x1b[1089::" });
  expect(splitInput(`${first.hold}99;5u`).leave).toBe(true);
});

test("isCtrlC: Caps Lock or Num Lock held does not hide a Ctrl+C", () => {
  expect(isCtrlC("\x1b[99;69u")).toBe(0);
  expect(isCtrlC("\x1b[99;133u")).toBe(0);
  expect(isCtrlC("ab\x1b[99;197:1u")).toBe(2);
  expect(isCtrlC("\x1b[99;70u")).toBe(-1);
});

test("isCtrlC: xterm's modifyOtherKeys form is a Ctrl+C", () => {
  expect(isCtrlC("\x1b[27;5;99~")).toBe(0);
  expect(isCtrlC("x\x1b[27;69;99~")).toBe(1);
  expect(isCtrlC("\x1b[27;6;99~")).toBe(-1);
  expect(isCtrlC("\x1b[27;5;100~")).toBe(-1);
});

test("isCtrlC: a near-miss ahead of a real Ctrl+C does not hide it", () => {
  expect(isCtrlC("\x1b[99;6u\x1b[99;5u")).toBe(7);
});

test("splitInput: a modifyOtherKeys Ctrl+C split across reads still leaves", () => {
  const first = splitInput("ab\x1b[27;5;");
  expect(first).toEqual({ forward: "ab", leave: false, hold: "\x1b[27;5;" });
  expect(splitInput(`${first.hold}99~`).leave).toBe(true);
});

test("isCtrlC: near-misses are not a Ctrl+C", () => {
  expect(isCtrlC("\x1b[99;6u")).toBe(-1);
  expect(isCtrlC("c")).toBe(-1);
  expect(isCtrlC("\x1b[99u")).toBe(-1);
  expect(isCtrlC("\x1b[98;5u")).toBe(-1);
});

test("splitInput: a paste ending in Ctrl+C forwards everything before it", () => {
  expect(splitInput("git status\x03")).toEqual({
    forward: "git status",
    leave: true,
    hold: "",
  });
  expect(splitInput("typed\x1b[99;5utrailing")).toEqual({
    forward: "typed",
    leave: true,
    hold: "",
  });
});

test("splitInput: a Ctrl+C split across reads still leaves", () => {
  const first = splitInput("abc\x1b[99;");
  expect(first).toEqual({ forward: "abc", leave: false, hold: "\x1b[99;" });
  expect(splitInput(`${first.hold}5u`)).toEqual({
    forward: "",
    leave: true,
    hold: "",
  });
});

test("splitInput: other escapes pass straight through", () => {
  expect(splitInput("\x1b[A")).toEqual({
    forward: "\x1b[A",
    leave: false,
    hold: "",
  });
  // a lone Esc is held only until the caller's flush
  expect(splitInput("\x1b")).toEqual({
    forward: "",
    leave: false,
    hold: "\x1b",
  });
});

const entry = (e: Partial<Entry>): Entry => ({
  status: "ready",
  updated_at: "",
  ...e,
});
const agent = (sessionId: string, state: string, id = "abcd1234"): Agent => ({
  id,
  sessionId,
  cwd: "/r",
  name: "n",
  state,
});

test("chooseSession: a live agent on agent_session comes first", () => {
  const e = entry({ session_id: "run", agent_session: "bg" });
  const agents = [agent("run", "done", "11111111"), agent("bg", "working")];
  expect(chooseSession(e, agents)).toEqual({
    kind: "attach",
    id: "abcd1234",
    sessionId: "bg",
  });
});

test("chooseSession: a live agent on session_id that docket never recorded is not attached to", () => {
  const e = entry({ session_id: "run" });
  expect(chooseSession(e, [agent("run", "blocked")])).toEqual({
    kind: "resume",
    sessionId: "run",
  });
});

test("chooseSession: a dead agent is not attached to", () => {
  const e = entry({ session_id: "run" });
  expect(chooseSession(e, [agent("run", "stopped")])).toEqual({
    kind: "resume",
    sessionId: "run",
  });
});

test("chooseSession: then session_id, then agent_session, resumed", () => {
  expect(
    chooseSession(entry({ session_id: "run", agent_session: "bg" }), []),
  ).toEqual({ kind: "resume", sessionId: "run" });
  expect(chooseSession(entry({ agent_session: "bg" }), [])).toEqual({
    kind: "resume",
    sessionId: "bg",
  });
});

test("chooseSession: nothing to continue starts a fresh chat with an opener", () => {
  expect(chooseSession(entry({ status: "open" }), [])).toEqual({
    kind: "new",
    prompt: FRESH_CHAT_PROMPT,
  });
});

test("chooseSession: a finished row starts on its follow-ups, never the old run's session", () => {
  const e = entry({ status: "finished", session_id: "receive-run" });
  expect(chooseSession(e, [agent("receive-run", "done")], "follow up")).toEqual(
    {
      kind: "new",
      prompt: "follow up",
    },
  );
  expect(
    chooseSession({ ...e, agent_session: "bg" }, [agent("bg", "done")], "f"),
  ).toEqual({ kind: "attach", id: "abcd1234", sessionId: "bg" });
});

// The resolve step, end to end through `docket attach` against the fake
// claude. Its `attach` exits at once, so the PTY returns immediately.
function setup(state: Record<string, unknown>) {
  const sb = makeSandbox();
  sb.writeConfig({
    orgs: ["testorg"],
    repos: { "testorg/demo": sb.demoRepo },
    gh_account: "work",
    claude_config_dir: "/cfg/work",
  });
  sb.writeState(state);
  return sb;
}

test("attach: a review row resumes its run's session in the clone, records it, then attaches", () => {
  const key = "testorg/demo#7";
  const sb = setup({});
  sb.writeState({
    [key]: {
      status: "ready",
      session_id: "sess-1",
      local_path: sb.demoRepo,
      updated_at: "",
    },
  });
  const r = sb.run(["attach", key], { CLAUDE_BG_ID: "5e551000" });
  expect(r.code).toBe(0);
  const calls = sb.agentCalls();
  expect(calls.map((c) => c.argv)).toEqual([
    ["agents", "--json"],
    ["--bg", "--resume", "sess-1"],
    ["agents", "--json"],
    ["attach", "5e551000"],
  ]);
  expect(calls[1]!.cwd).toBe(realpathSync(sb.demoRepo));
  for (const c of calls) {
    expect(c.cfgdir).toBe("/cfg/work");
    expect(c.token).toBe("tok-work");
    expect(c.stateDir).toBe(sb.stateDir);
    expect(c.configDir).toBe(sb.configDir);
  }
  const e = sb.state()[key];
  expect(e.agent_session).toBe("sess-1");
  expect(e.agent_attach_pid).toBeUndefined();
  expect(r.out).toContain(
    "Ctrl+C leaves — the agent keeps working · Esc interrupts it",
  );
  expect(sb.claudeCalls()).toBe(0);
});

test("attach: a running agent is attached to, nothing started", () => {
  const key = "testorg/demo#7";
  const sb = setup({});
  sb.writeState({
    [key]: {
      status: "ready",
      session_id: "sess-1",
      agent_session: "sess-1",
      local_path: sb.demoRepo,
      updated_at: "",
    },
  });
  const agents = [
    {
      id: "5e551000",
      sessionId: "sess-1",
      cwd: sb.demoRepo,
      name: "#7",
      state: "working",
    },
  ];
  const r = sb.run(["attach", key], {
    CLAUDE_AGENTS_JSON: JSON.stringify(agents),
  });
  expect(r.code).toBe(0);
  expect(sb.agentCalls().map((c) => c.argv)).toEqual([
    ["agents", "--json"],
    ["attach", "5e551000"],
  ]);
});

test("attach: a claude attach that fails on its own exits non-zero and says why", () => {
  const key = "testorg/demo#7";
  const sb = setup({
    [key]: {
      status: "ready",
      agent_session: "sess-1",
      updated_at: "",
    },
  });
  const agents = [
    {
      id: "5e551000",
      sessionId: "sess-1",
      cwd: "/r",
      name: "#7",
      state: "done",
    },
  ];
  const r = sb.run(["attach", key], {
    CLAUDE_AGENTS_JSON: JSON.stringify(agents),
    CLAUDE_ATTACH_EXIT: "3",
  });
  expect(r.code).toBe(1);
  expect(r.err.trim()).toBe("claude attach 5e551000 exited 3");
  expect(readFileSync(sb.logPath, "utf8")).toContain(
    `ATTACH ${key}: claude attach 5e551000 exited 3`,
  );
});

test("attach: a fresh chat starts named, with its opener, in the path the TUI resolved", () => {
  const key = "mine:testorg/demo#7";
  const sb = setup({});
  const checkout = join(sb.tmp, "checkout");
  mkdirSync(checkout);
  sb.writeState({
    [key]: {
      status: "open",
      title: "Demo PR",
      local_path: sb.demoRepo,
      updated_at: "",
    },
  });
  const agents = [
    {
      id: "0a1b2c3d",
      sessionId: "new-sess",
      cwd: checkout,
      name: "#7 Demo PR",
      state: "working",
    },
  ];
  sb.run(["attach", key, "--cwd", checkout], {
    CLAUDE_AGENTS_JSON: JSON.stringify(agents),
  });
  const calls = sb.agentCalls();
  expect(calls[1]!.argv).toEqual([
    "--bg",
    "-n",
    "#7 Demo PR",
    "--",
    "Ready when you are.",
  ]);
  expect(calls[1]!.cwd).toBe(realpathSync(checkout));
  expect(sb.state()[key].agent_session).toBe("new-sess");
});

test("attach: a finished row starts in the clone primed with its follow-ups", () => {
  const key = "mine:testorg/demo#7";
  const sb = setup({});
  const e = {
    status: "finished",
    title: "Demo PR",
    local_path: sb.demoRepo,
    todos: [{ text: "deploy", done: false, source: "manual" }],
    updated_at: "",
  };
  sb.writeState({ [key]: e });
  sb.run(["attach", key]);
  const start = sb.agentCalls()[1]!;
  expect(start.argv.slice(0, 4)).toEqual(["--bg", "-n", "#7 Demo PR", "--"]);
  expect(start.argv[4]).toBe(finishedPrompt(key, e as Entry));
  expect(start.cwd).toBe(realpathSync(sb.demoRepo));
  // not listed after the start: tracked by nothing, never by a guessed id
  expect(sb.state()[key].agent_session).toBeUndefined();
});

test("attach: without background sessions, the old foreground resume runs", () => {
  const key = "testorg/demo#7";
  const sb = setup({});
  sb.writeState({
    [key]: {
      status: "ready",
      session_id: "sess-1",
      local_path: sb.demoRepo,
      updated_at: "",
    },
  });
  const r = sb.run(["attach", key], { CLAUDE_AGENTS_FAIL: "1" });
  expect(r.code).toBe(0);
  expect(sb.agentCalls().map((c) => c.argv)).toEqual([["agents", "--json"]]);
  expect(sb.claudeCalls()).toBe(1);
  expect(sb.cwdCapture()).toBe(realpathSync(sb.demoRepo));
  expect(r.out).not.toContain("Ctrl+C leaves");
  expect(sb.state()[key].agent_attach_pid).toBeUndefined();
});

test("attach: a failing start clears the attach mark and falls back to the foreground", () => {
  const key = "testorg/demo#7";
  const sb = setup({});
  sb.writeState({
    [key]: {
      status: "ready",
      session_id: "sess-1",
      local_path: sb.demoRepo,
      updated_at: "",
    },
  });
  const r = sb.run(["attach", key], { CLAUDE_BG_FAIL: "1" });
  expect(r.code).toBe(0);
  const e = sb.state()[key];
  expect(e.agent_attach_pid).toBeUndefined();
  expect(e.agent_session).toBeUndefined();
  expect(sb.claudeCalls()).toBe(1);
});

test("attach: a foreground session that cannot start is an error line, not a crash", () => {
  const key = "testorg/demo#7";
  const sb = setup({});
  sb.writeState({
    [key]: {
      status: "ready",
      session_id: "sess-1",
      local_path: sb.demoRepo,
      updated_at: "",
    },
  });
  const r = sb.run(["attach", key], { CLAUDE_BIN: "/nonexistent/claude" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("/nonexistent/claude");
  expect(r.err).not.toContain("    at ");
});
