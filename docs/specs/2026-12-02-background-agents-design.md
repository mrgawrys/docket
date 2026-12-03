# Work sessions keep running after you leave them — Design

> **To act on this design:** pick a mode — *vibe* (right now, no machinery),
> *review each task* (per-task diffs), *review at the end* (one subagent
> builds, one review at the end), or *plan first* (`writing-plans`, then how it gets built).
> Ask the user which; don't pick for them.

## Goal

Opening a work session from docket today suspends the TUI and runs
`claude --resume <sid>` in the terminal; quitting Claude ends the agent. The
user wants to open a session, leave it with **Ctrl+C**, and have the agent keep
working while the queue shows what it is doing. Talking to an agent is always
the user opening it — docket never sends an agent messages on its own.

## Facts this design stands on

Established by spikes on 2026-12-02 (Claude Code 2.1.334, Bun 1.4.2):

- Claude Code has background sessions: `claude --bg [--resume <sid>]` returns
  at once and prints a short id; `claude attach <id>` opens one in the terminal;
  `claude agents --json` lists the live ones (`id`, `sessionId`, `cwd`, `name`,
  `state`, `status`); `--all` adds exited sessions under their last state, so a
  stopped session can still say `done`. `claude stop` and `claude rm` both
  **keep the conversation**; `stop` returns once the session is stopped, and
  `rm` left a git worktree cwd in place.
- `--bg --resume <sid>` on a session that is not running continues it under the
  same id. On one that is running it starts a copy — and so does resuming a
  stopped background session with any extra flag (`-n`, a prompt).
- `--bg` manages the session id: it ignores `--session-id`. A new session's id
  is learned from `claude agents --json` by the short id `--bg` printed.
- States found in the binary: `starting working idle blocked waiting done
  stopped failed error exited`. Observed: `working` (`status: busy`), `done`
  (`idle`), and `blocked` for two things — a permission prompt (`status:
  waiting`) and a session with no message since it started (`status: idle`),
  which is what a resumed or prompt-less session reports. `done` means the turn
  finished and the session waits for its next message — it is still alive.
- Inside `attach`, Ctrl+C mid-turn interrupts the agent. Ctrl+C cannot be
  rebound in Claude Code, and there is no detach action.
- Wrapping `attach` in a PTY (`Bun.spawn({ terminal })`), swallowing Ctrl+C and
  sending SIGTERM to the attach client leaves the session running. Verified in
  tmux and by the user in zellij + fish.
- Claude enables the kitty keyboard protocol (`ESC[>5u`). In zellij Ctrl+C
  arrives as `ESC[99;5u`; in tmux as `0x03`. Both must match.
- Claude, killed, never undoes its terminal modes; docket must reset them.
- `claude rm` on sessions whose cwd was the user's own repo checkout left the
  checkout intact.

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
  hand-off path that already survived the SIGTTIN freezes stays untouched. Not
  listed in help.
- **The status column shows the agent.** `agent working` and `agent needs you`
  replace the status word. A `done` agent is a `◦` after the row's own status
  (`fixes ready ◦`): there is a live conversation, Enter continues it, `K`
  clears it. No notifications.
- **Cleanup: the row's lifetime, plus `K`.** A merged PR with open to-dos
  moves to finished and keeps its worktree and agent. A row gone for good —
  dismissed, merged or closed with no follow-ups, its last to-do ticked — ends
  through one function: no agent or a `done` one → stop and remove it, clean up
  the worktree, mark done. A working, needs-you or attached agent → the row is
  *closing*: it keeps its status, list, `agent_session` and worktree (the status
  cell shows the agent), and every poll cycle re-checks it; once the agent is
  not busy, the same cleanup. Agents unavailable → wait; never delete a worktree
  while we can't tell whether an agent works in it. `K` stops the agent now,
  busy or not (attached still untracks), and on a closing row completes the
  closing. Quitting docket leaves agents running.
- **docket never messages an agent.** New feedback on a mine row starts a
  headless receive run exactly as today.
- **A run starting on a row retires its agent from the row.** Any run start —
  the automatic receive trigger, `r`, `R`, `docket review`, `docket receive` —
  clears the row's agent. If that agent is `done` and nobody is attached, it is
  stopped and removed. If it is working, needs you, or the user is attached, it
  is left running and untracked (logged; still visible in Claude's own agent
  view) — no work is cut off. After the run, Enter opens the run's session.
- **Account and binary.** Every new `claude` call (`--bg`, `attach`, `agents`,
  `stop`, `rm`) goes through `claudeBin(cfg)` with the env headless runs use:
  `ctx.gh.env` (the pinned `GH_TOKEN`), `claudeEnv(cfg)` (`CLAUDE_CONFIG_DIR`),
  and `DOCKET_CONFIG_DIR` / `DOCKET_STATE_DIR` — so an agent's `docket report`
  or `gh` lands where a headless run's would.
- **No background sessions, no change.** If `claude agents --json` exits
  non-zero or prints unparseable JSON, Enter behaves as today (foreground
  resume, Ctrl+C interrupts). doctor warns; it does not fail.
- **Only docket's agents.** Background sessions docket did not start are never
  shown or touched.

## How it fits together

```
TUI ─enter─► suspend hand-off (unchanged) ─► docket attach <key>
                                               ├─ resolve: live agent? attach it
                                               │           else --bg --resume <session_id or agent_session>
                                               │           else --bg -n <name> -- <prompt>, session id read back by short id
                                               ├─ record agent_session + attach pid on the row
                                               ├─ PTY around `claude attach <id>`
                                               └─ Ctrl+C → SIGTERM attach, reset terminal, clear attach pid, exit 0
    ◄── TUI remounts; row shows "agent working"

TUI ─► claude agents --json ─► state per row ─► label / ◦ marker
       every 3s while any row's agent is working or needs you;
       otherwise on mount and after each hand-off; never when no row has an agent
```

### Units

| Unit | Does | Depends on |
|---|---|---|
| **Agents client** (new module) | List (`claude agents --json`), start (`--bg --resume` / `--bg -n <name> -- <prompt>`), stop, remove. Reports `unavailable` on a non-zero exit or unparseable JSON. One env builder shared with headless runs. | `claudeBin`, `claudeEnv`, `ctx.gh.env` |
| **State mapping** (pure) | Claude state → row display: `starting`/`working` → `agent working`; `blocked`/`waiting` → `agent needs you`, except `blocked` with `status: idle` (nothing written to it yet) → `◦`; `idle`/`done` → `◦`; anything else or absent → no live agent. | — |
| **Session choice** (pure) | Which conversation Enter opens: the live agent recorded in `agent_session` > `session_id` > `agent_session` > a new one. A session is only ever matched as a row's agent through `agent_session` — a live session under `session_id` docket never recorded is not docket's. Which cwd it runs in (unchanged from today's three builders). | State mapping |
| **Retire rule** (pure) | Given a row's agent state and attach pid: `stop` or `untrack`. Used by run start and `K`. | State mapping |
| **End-of-life rule** (pure) | Given a row's agent state and attach pid: end now, stop then end, or stay closing. Used by dismiss, retire, the last to-do and the closing pass. | State mapping |
| **Ctrl+C detector** (pure) | `isCtrlC(bytes)`: `0x03`, `ESC[99;5u` or, with alternate keys on a non-Latin layout, `ESC[<key>::99;5u` (optional `:event` suffix), or xterm's modifyOtherKeys form `ESC[27;5;99~`, anywhere in the chunk. Caps Lock and Num Lock bits in the modifier are ignored. | — |
| **`docket attach <key>`** | Resolves and starts the session, records it, runs the PTY wrapper, resets the terminal. Prints its own banner (the suspend loop's banner prints before attach could choose the foreground fallback). | Agents client, Session choice, Ctrl+C detector |
| **Row fields** | `agent_session` — the session id docket put in the background; `agent_attach_pid` — the live `docket attach`, liveness checked as `isLiveReview` checks `pid`. Both cleared by every run start (`withoutRun`) and every retire. `closing: { reason }` — a row that ended while its agent was busy. | state.ts |

### Session ids per entry point

- **Resume (review/receive row):** `agent_session = session_id`; `--bg --resume`
  keeps the id, so a docket restart finds the agent by matching
  `agents[].sessionId`.
- **Fresh chat (mine row, no session):** `claude --bg -n <name> -- "Ready when
  you are."` in the checkout; `agent_session` is the `sessionId` that
  `claude agents --json` lists for the short id `--bg` printed. If the listing
  lacks it, attach by short id anyway and record nothing.
- **Follow-ups (finished row):** same, in the clone, with the follow-ups prompt.

### The PTY wrapper

From the spike, cleaned up:

- PTY sized from the terminal, `SIGWINCH` → `terminal.resize`.
- stdin raw; every chunk forwarded except a Ctrl+C match, which sends SIGTERM to
  the attach client.
- On exit write `ESC[<u ESC[>4;0m ESC[?2004l ESC[?1000l ESC[?1006l ESC[?1049l
  ESC[?25h ESC[0m` — Claude never gets to undo kitty keys, modifyOtherKeys,
  bracketed paste, mouse reporting or the alternate screen.
- Banner: `Ctrl+C leaves — the agent keeps working · Esc interrupts it`.

### Where the retire rule runs

- **Run start:** `startReview` and `startReceive` (the latter is shared by the
  automatic trigger, `R` and `docket receive`).
- **The end of a row** (sync's retire, dismiss, the last to-do) runs the
  end-of-life function in `src/ending.ts`, which stops a done agent before
  `cleanupEntry` removes the worktree it runs in. The closing pass runs first
  in `reconcile` (poll and sync, no TTY needed); closing rows skip the GitHub
  sync.
- **`K`** retires with force, then completes a closing row.
- Dismiss, `K` and the last to-do spawn `claude`, so the TUI runs them through
  the child-job path (`verbJob`: `dismiss`, `stop-agent`, the hidden `finish`),
  never in the Ink process. Only a row without an agent is pre-marked done.

## Error handling

- **Agents unavailable:** every path falls back to today's behaviour; doctor
  warns with the Claude Code version.
- **`--bg --resume` starts a copy** (the session was running after all): use the
  id it prints, record it, log it.
- **The checkout or worktree is gone:** the existing "checkout is gone" /
  "worktree is gone" footer errors, before any `claude` call.
- **Attach exits on its own** (session ended, `/exit`): back to the queue; the
  next refresh shows the row's own status.
- **`docket attach` dies without clearing its pid:** the liveness check treats
  a dead pid as not attached.

## Testing

Mocked as the suite already is — no network, no tokens, `claude` through
`CLAUDE_BIN`.

- **Pure units:** Ctrl+C detector (both encodings, embedded in a larger chunk,
  near-misses), state mapping (every known state, an unknown one), session
  choice (each precedence step), retire rule (each state × attached), parsing
  `claude agents --json`.
- **Agents client and `docket attach`'s resolve step:** against a fake `claude`
  that records argv — which session, which cwd, what gets recorded; the
  unavailable fallback; every call carries the shared env.
- **Retire wiring:** a run start clears `agent_session` and stops a done agent
  but leaves a working one.
- **End of life:** the decision for no agent / done / working / needs-you /
  attached / unavailable; the closing pass (busy waits, done cleans,
  unavailable waits); finished keeps its worktree; `K` on a closing row
  completes it; the TUI's last to-do fires `finish` for that row only.
- **doctor:** a third, non-counting `warn` outcome; warns without background
  sessions, passes with them.
- **Not tested:** the PTY loop and the status column.

### Demo and frames

The sandbox's fake `claude` (dev/sandbox.ts) gains `agents --json` (canned
states per scenario), `--bg`, `stop` and `rm`, all answered above the line that
counts a call as a review run. A new demo scenario seeds rows in each agent
state, so `bun run frames` shows the labels and the `◦`. PTY QA uses real
`claude` with pinned `DOCKET_*` scratch dirs, in zellij: Ctrl+C mid-turn,
resize, re-attach, a clean fish prompt afterwards.

## Docs and release

- README: Requirements gains the Claude Code version with background sessions;
  the keys section says Ctrl+C leaves an agent running and `K` clears it.
- doctor: the new warning check, with tests.
- A minor release — a user meets new row states and changed Enter behaviour.

## Verified during the build

The four open questions — a prompt-less `--bg` session, the permission-prompt
state, `rm` on a worktree cwd, `stop` returning only once stopped — are
answered in the facts above.

## Deferred

- **Messaging a live agent** when new feedback arrives. Needs: a held-run pass
  (the sync cursor moves before the trigger), a row-state lifecycle for
  delivered runs, a prompt variant, the attached-user check, and a spike on
  whether a session started from the launchd poll job survives it.
- **A receive run in the same checkout as a working agent.** Left untracked and
  running by the retire rule; same exposure as a foreground session today.
- **Leave with ←.** ← at an empty prompt opens Claude's agent view and moves the
  cursor mid-message, so docket could only take it in some states.
- Notifications when an agent finishes or needs you.
- Background sessions for the denials hand-off and hooks edit.
- Showing background sessions docket did not start.
