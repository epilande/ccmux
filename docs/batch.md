# `ccmux batch` and `ccmux wait`: fanning out to many sessions

`ccmux batch` spawns one session per combination of agents, issues, PRs and variables, each in its own git worktree. Every session it starts is an ordinary `ccmux spawn` session: it shows up in the picker, stays open after its turn, and is read with `ccmux last`. The command does not collect or merge results.

`ccmux wait` blocks until a session is in a given state, for scripts that act on one afterwards.

For one-shot turns whose output you want on stdout, fan out [`ccmux invoke`](invoke.md) from your shell instead.

## Quickstart

```bash
# One agent per issue, two working at a time
ccmux batch --issue 12,15,18 --max-concurrent 2

# The same task on two agents
ccmux batch claude,codex --worktree 'auth-{agent}' --prompt 'Fix the login redirect'

# Your own variables. Several of them multiply: this is 2 x 2 = 4 sessions
ccmux batch --var area=api,web --var try=1,2 \
  --worktree '{area}-{try}' --prompt 'Speed up the {area} tests'

# See what a command would do first
ccmux batch --issue 12,15 --dry-run
```

## CLI reference

```
ccmux batch [agents] [options]

Arguments:
  agents                 Agents to spawn, comma-separated (default: claude)

Options:
  --prompt <template>    Initial prompt
  --worktree [template]  Worktree name (derived from --prompt when omitted)
  --base <ref>           Branch new worktrees from this ref
  --issue <numbers>      One session per issue, comma-separated
  --pr <numbers>         One session per pull request, comma-separated
  --var <key=values>     One session per value, comma-separated; repeatable
  --max-concurrent <n>   Hold the next session back while n are working
  --wait                 Return once no session is working
  --dry-run              Check everything and print the plan
  --cwd <dir>            Repository to work in

Exit codes:
  0    every session was spawned
  1    nothing was spawned (the plan was refused), at least one spawn failed,
       or the daemon was lost
  130  cancelled (SIGINT); 143 for SIGTERM
```

Every unit needs a worktree of its own, so one of `--worktree`, `--issue` or `--pr` is required. `--issue` and `--pr` behave as they do on [`ccmux spawn`](../README.md#spawning-on-a-pr-or-an-issue): they name the worktree and seed the prompt with the title and URL, with your `--prompt` after it. They cannot be combined with each other or with `--worktree`.

### Templates

`--prompt` and `--worktree` are filled in for each session. `{agent}` is always available, `{issue}` and `{pr}` when their flag is used, and every `--var` by its key. Write `{{name}}` for a literal `{name}`. Braces around anything but a plain name, such as JSON, are left alone. A value cannot contain a comma, and is never itself expanded.

### What is checked first

The whole batch is checked before a worktree or session is created, and before the daemon is even started. Every problem found is listed, and any of them stops all of it:

- a variable neither template can fill in
- an agent that is unknown, not installed, or cannot start with a prompt
- an issue or PR that `gh` cannot find, or that is not open
- a base ref that does not exist
- a PR whose branch exists locally but is not set up to track it (a same-repo PR's branch that is already checked out is opened as it is)
- two units that would land in one worktree

The last one matters because ccmux would not refuse it later: a worktree that already exists is reopened, so the second agent would quietly join the first in the same checkout. Names are compared the way ccmux normalizes them, so `Fix A` and `fix-a` collide. A PR has one branch and an issue one worktree, so **neither can be crossed with several agents**. Give each agent its own worktree instead:

```bash
ccmux batch claude,codex --var n=12 --worktree '{agent}-{n}' --prompt 'Fix issue #{n}'
```

A bare `--worktree` is the exception. Its name is derived from the prompt, and a derived name that is taken gets `-2`, `-3`.

A worktree left over from an earlier run is reopened, as `ccmux spawn` does. `--dry-run` shows its path marked `(exists)`, and a real run prints `Reusing worktree <path>`. If an agent is still running there, the new one joins it.

### `--max-concurrent`

The limit is on sessions that are **working**. A session takes a slot when it is spawned and gives it up when it goes idle, ends, or **waits for you**. An unanswered permission prompt therefore never blocks the rest of the batch. If you answer it, the session counts again. That can put the batch over the limit for a while, and nothing new starts until it is back under.

Two time limits stop a session that never gets going from holding its slot:

- **60 seconds** for a session to appear in the new pane. One that does not is reported as `no session`. The usual cause is an agent asking whether to trust the folder.
- **20 seconds** for a session that has appeared to start working.

Without `--max-concurrent`, sessions are spawned one after another with no waiting in between.

### When it returns

`ccmux batch` returns once every session has **started**: it has been seen working, or it reached one of the limits above. So you can `ccmux wait` for `idle` right after it. The exception is a session the batch gave up on: it is `idle` without having begun. Pass `--wait` to stay until none is working.

It never switches your tmux view. New windows are added to the session you ran it from, named after their worktrees.

<kbd>Ctrl</kbd>+<kbd>C</kbd> stops starting new sessions, prints the summary and leaves the running ones alone. A spawn already in progress is finished first, so its pane is reported; press it again to quit at once.

If a spawn fails, the rest carry on. If the daemon restarts, the batch reconnects, and gives up after 30 seconds without one.

### Output

Progress and errors go to stderr. stdout has only the closing table, with the pane first because `ccmux wait`, `ccmux last` and `ccmux switch` all take one:

```
PANE  STATUS       #  UNIT             WORKTREE
%12   idle         1  claude issue=12  /repo/.claude/worktrees/issue-12-fix-login
%13   waiting      2  claude issue=15  /repo/.claude/worktrees/issue-15-slow-tests
-     not started  3  claude issue=18  -
```

`STATUS` is the session's state when the batch returned (`working`, `waiting`, `idle`), or:

| Status        | Meaning                                                   |
| :------------ | :-------------------------------------------------------- |
| `starting`    | Spawned, but the batch stopped before it was seen working |
| `no session`  | Spawned, but no agent session appeared in its pane        |
| `ended`       | The session was there and is gone                         |
| `failed`      | The spawn failed; the reason is on stderr                 |
| `not started` | The batch stopped before reaching it                      |

## `ccmux wait`

```
ccmux wait <session-ref> --status <states> [--timeout <ms>]

Exit codes:
  0    the session is in one of the states, which is printed to stdout
  1    bad or ambiguous reference, or the daemon was lost
  2    the session ended first
  124  timeout
```

`--status` takes one or more of `idle`, `working` and `waiting`, comma-separated. Without `--timeout` it waits forever. `<session-ref>` is any [session reference](handoff.md#session-references).

It checks the state as it is, so a session already in one of the states returns at once. The exception is `idle` with no turn on record, which has to last 3 seconds, or until `--timeout` if that is shorter: a daemon that has just started shows every session that way before it has read them. A session that was only just spawned looks the same, so `idle` can also mean that its first turn has not begun.

If the daemon starts while Claude is in a step that has written nothing for over 30 seconds, such as a long test run, that session reads as `idle` until it writes again, and `ccmux wait` and `ccmux batch --wait` report it that way.

```bash
ccmux batch --issue 12,15 > batch.txt
for pane in $(awk 'NR > 1 && $1 != "-" { print $1 }' batch.txt); do
  ccmux wait "$pane" --status idle,waiting --timeout 1800000 && ccmux last "$pane"
done
```

It uses `GET /sessions/:ref/resolve?callerPane=%N` to look up the reference (404 when unknown, 409 with `candidates` when ambiguous) and the daemon's event stream to follow it.

## Where to look in the code

| Concern                                            | Path                         |
| :------------------------------------------------- | :--------------------------- |
| Expansion, templates, checks, collisions           | `src/commands/batch-plan.ts` |
| Slots, start and end detection, reconnecting       | `src/commands/batch-pool.ts` |
| The `batch` command, spawn requests, tables        | `src/commands/batch.ts`      |
| The `wait` command                                 | `src/commands/wait.ts`       |
| Following the daemon's event stream from a command | `src/lib/session-stream.ts`  |
