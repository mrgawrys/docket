# Work sessions keep running after you leave them — Design

> **To act on this design:** pick a mode — *vibe* (right now, no machinery),
> *review each task* (per-task diffs), *review at the end* (one subagent
> builds, one review at the end), or *plan first* (`writing-plans`, then how it gets built).
> Ask the user which; don't pick for them.

## Goal

Opening a work session from docket today suspends the TUI and runs
`claude --resume <sid>` in the terminal; quitting Claude ends the agent. The
user wants to open a session, leave it with **Ctrl+C**, and have the agent keep
working while the queue shows what it is doing. When new feedback or commits
arrive for a row whose agent is still alive, docket sends them to that agent
instead of starting a fresh run.

## Facts this design stands on

Established by spikes on 2026-12-02 (Claude Code 2.1.334, Bun 1.4.2):

- Claude Code has background sessions: `claude --bg [--resume <sid>]` returns
  at once and prints a short id; `claude attach <id>` opens one in the terminal;
  `claude agents --json --all` lists them (`id`, `sessionId`, `cwd`, `name`,
  `state`); `claude stop` and `claude rm` both **keep the conversation**.
- `--bg --resume <sid>` on a session that is not running continues it under the
  same id. On one that is running it starts a copy. A stopped session resumed
  with a prompt answers it with its full prior context.
- States found in the binary: `starting working idle blocked waiting done
  stopped failed error exited`. Observed: `working`, `done`. `done` means the
  turn finished and the session waits for its next message — it is still alive.
- Inside `attach`, Ctrl+C mid-turn interrupts the agent. Ctrl+C cannot be
  rebound in Claude Code, and there is no detach action.
- Wrapping `attach` in a PTY (`Bun.spawn({ terminal })`), swallowing Ctrl+C and
  sending SIGTERM to the attach client leaves the session running. Verified in
  tmux and by the user in zellij + fish.
- Claude enables the kitty keyboard protocol (`ESC[>5u`). In zellij Ctrl+C
  arrives as `ESC[99;5u`; in tmux as `0x03`. Both must match.
- Claude, killed, never undoes its terminal modes. After a plain-letter round
  trip in fish the user's terminal was clean with the reset below.

## Decisions

- **Scope: the three work sessions only.** Enter on a review or receive row
  (resume), Enter on a mine row with no session (fresh chat in the checkout),
  and Claude on a finished row (follow-ups). The denials hand-off and `H`
  (hooks edit) stay foreground and unchanged — short, watched, and nothing in
  the queue would show them.
- **Ctrl+C leaves; the agent keeps working.** Esc interrupts it; `/exit` ends
  it. Leaving with ← is a candidate for later (see Deferred).
- **The catcher is a hidden subcommand, `docket attach <key>`,** launched
  through the existing suspend hand-off like `hooks edit` is. The PTY lives in
  its own process, so a fault there cannot freeze or crash the queue, and the
  hand-off path that already survived the SIGTTIN freezes stays untouched. It
  is not listed in help.
- **The status column shows the agent.** `agent working` / `agent needs you` /
  `agent done` replace the status word while the row has a live agent; the row
  falls back to its own status once the agent is gone. No notifications.
- **Cleanup: the row's lifetime, plus `K`.** Dismissing a row, or the PR
  merging or closing, stops and removes its agent. `K` on a row with a live
  agent stops and removes it, and the row returns to its own status. Quitting
  docket leaves agents running.
- **A live agent is the row's next run.** When docket would start a run on a
  row with a live agent — new feedback on a mine row, new commits on a review
  row — it holds while the agent is working or needs you, and once the agent
  is done it resumes that session with the run's prompt. No live agent: a
  headless run, as today.
- **Explicit run verbs mean a fresh run.** `r`, `R` and `docket review`/
  `docket receive` on a row with a live agent stop and remove it first (the
  conversation is kept), then run as today.
- **Account and binary.** Every new `claude` call (`--bg`, `attach`, `agents`,
  `stop`, `rm`) goes through `claudeBin(cfg)` with `claudeEnv(cfg)`, the same
  pinning reviews use.
- **No `--bg`, no change.** If `claude agents --json` fails, Enter behaves as
  today (foreground resume, Ctrl+C interrupts) and auto-runs start headless as
  today. doctor warns; it does not fail.
- **Only docket's agents.** Background sessions docket did not start are never
  shown or touched.

## How it fits together

```
TUI ─enter─► suspend hand-off (unchanged) ─► docket attach <key>
                                               ├─ agent for this row running?  no → claude --bg --resume <sid>
                                               │                                      (or --bg --session-id <new uuid> [prompt])
                                               ├─ PTY around `claude attach <id>`
                                               └─ Ctrl+C → SIGTERM attach, reset terminal, exit 0
    ◄── TUI remounts; row shows "agent working"

TUI, every ~3s while any row has an agent ─► claude agents --json ─► state per row ─► status word

poller, new feedback / commits on a row
   ├─ no live agent ────────────► headless run (today)
   ├─ agent working / needs you ─► hold: mark the row, skip; next cycle checks again
   └─ agent done ───────────────► claude stop <id>; claude --bg --resume <sid> -- <run prompt>
```

### Units

| Unit | Does | Depends on |
|---|---|---|
| **Agents client** (new module) | List docket's agents (`claude agents --json --all`), start (`--bg --resume` / `--bg --session-id`), stop, remove, send (stop + resume with prompt). Reports `unavailable` when the list call fails. | `claudeBin`, `claudeEnv` |
| **State mapping** (pure) | Claude state → row label: `starting`/`working` → `agent working`; `blocked`/`waiting` → `agent needs you`; `idle`/`done` → `agent done`; anything else or absent → no live agent. | — |
| **Routing** (pure) | `(entry, agent state, trigger) → run | hold | message | fresh` — the decision table above, including "explicit verb → fresh". | State mapping |
| **Ctrl+C detector** (pure) | `isCtrlC(bytes)`: `0x03` or `ESC[99;5u` (with optional `:event` suffix). | — |
| **`docket attach <key>`** | Resolves the row's agent (starting one if needed and recording its session id), runs the PTY wrapper, resets the terminal on exit. | Agents client, Ctrl+C detector |
| **Row fields** | `agent_session` — the session id docket put in the background; `agent_held` — a run waiting for the agent to finish (`review` or `receive`). | state.ts |

### Session ids per entry point

- **Resume (review/receive row):** `agent_session = session_id`; `--bg --resume`
  keeps the id, so a docket restart finds the agent by matching
  `agents[].sessionId`.
- **Fresh chat (mine row, no session):** docket generates a uuid and starts
  `claude --bg --session-id <uuid>` in the checkout.
- **Follow-ups (finished row):** same, with the follow-ups prompt.

Enter on a row whose `agent_session` is set but whose agent is gone resumes
that session in the background and attaches.

### Delivering a held run

The message is the prompt the run would have used:

- **Mine row:** `receivePrompt(...)` with the new feedback — the same text a
  headless receive run gets, including the `docket report` instruction.
- **Review row:** a follow-up prompt naming the old and new head shas, asking
  the agent to move its worktree to the new head, re-check its findings and
  report with `docket report`. docket skips its own worktree replacement for
  this run.

It runs with the session's own permissions, not docket's allowlist. Anything
needing approval surfaces as `agent needs you`.

### Ordering with cleanup

Retiring a row (merge, close, dismiss) stops and removes its agent **before**
`cleanupEntry` removes the worktree the agent runs in. A finished row's
follow-ups agent lives until that row is dismissed or done.

### The PTY wrapper

From the spike, cleaned up:

- PTY sized from the terminal, `SIGWINCH` → `terminal.resize`.
- stdin raw; every chunk forwarded except a Ctrl+C match, which sends SIGTERM to
  the attach client.
- On exit write `ESC[<u ESC[>4;0m ESC[?2004l ESC[?1000l ESC[?1006l ESC[?1049l
  ESC[?25h ESC[0m` — Claude never gets to undo kitty keys, modifyOtherKeys,
  bracketed paste, mouse reporting or the alternate screen.
- The hand-off banner says: `Ctrl+C leaves — the agent keeps working · Esc interrupts it`.

## Error handling

- **`claude agents` fails or `--bg` is missing:** agents client reports
  unavailable; every path falls back to today's behaviour; doctor warns with
  the Claude Code version.
- **`--bg --resume` starts a copy** (the session was running after all): use the
  id it prints and record it; log the surprise.
- **The checkout or worktree is gone:** the existing "checkout is gone" /
  "worktree is gone" footer errors, before any `claude` call.
- **Attach exits on its own** (session ended, `/exit`): return to the queue; the
  next status refresh shows the row's own status.
- **A held run whose agent disappears** (crash, `claude stop` by hand): the next
  poll cycle sees no live agent and starts the headless run.

## Testing

Mocked as the suite already is — no network, no tokens, `claude` through
`CLAUDE_BIN`.

- **Pure units, normal tests:** Ctrl+C detector (both encodings, embedded in a
  larger chunk, near-misses), state mapping (every known state and an unknown
  one), routing table (every row), parsing of `claude agents --json`.
- **Agents client:** against a fake `claude` that records argv — start, stop,
  remove, send, and the unavailable fallback; every call carries
  `CLAUDE_CONFIG_DIR` from config.
- **Poller:** a held run is not started while the agent works, is delivered as
  stop + resume once it is done, and becomes a headless run if the agent is
  gone. Retire stops the agent before worktree cleanup.
- **doctor:** warns without `--bg`, passes with it.
- **Not tested:** the PTY wrapper and the status column. Checked by hand with
  `bun run demo` in zellij (Ctrl+C mid-turn, resize, re-attach, terminal clean
  afterwards at the fish prompt).

## Docs and release

- README: Requirements gains the Claude Code version with background sessions;
  the keys section says Ctrl+C leaves an agent running.
- doctor: the new warning check, with tests.
- A minor release — a user meets new row states and changed Enter behaviour.

## To verify during the build

- Whether `claude --bg --session-id <uuid>` with no prompt starts an idle
  session (the fresh-chat path). If not, start it with a short opening prompt.
- That `blocked`/`waiting` really mean "needs you" — trigger a permission
  prompt in a background session and read its state.
- That `claude rm` never touches a directory it did not create — docket's
  sessions run in docket's worktrees, not ones `claude -w` made.

## Deferred

- **Leave with ←.** ← at an empty prompt opens Claude's agent view and moves the
  cursor mid-message, so docket could only take it in some states.
- Notifications when an agent finishes or needs you.
- Background sessions for the denials hand-off and hooks edit.
- Showing background sessions docket did not start.
