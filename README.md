<div align="center">
  <h1>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
      <img alt="ccmux logo" src="assets/logo.svg" width="120">
    </picture>
    <br>ccmux
  </h1>
</div>

<p align="center">
  <strong>Run all your AI coding agents (Claude Code, Codex, Cursor, ...) in tmux: jump to the one that needs you, spawn them into worktrees, and hand work between them</strong>
</p>

<p align="center">
  <img alt="ccmux picker showing live agent sessions grouped by project" src="https://github.com/user-attachments/assets/e4c41e9c-9221-47e2-86d4-362dd799651a" width="900">
</p>

<p align="center">
  <a href="https://ccmux.dev">Website</a> ·
  <a href="https://ccmux.dev/docs/">Documentation</a>
</p>

## ❓ Why?

When running multiple AI coding agent sessions across tmux panes, it's hard to keep track of which session is idle, which is waiting for permission, and which pane to switch to. `ccmux` solves this with a background daemon that monitors session activity and an interactive TUI that shows live session states at a glance.

It works with your existing tmux workflow. You don't change how you launch or run your agents; ccmux discovers what's already running in your panes, so as long as you're in tmux with a supported agent, it just works.

**Built-in support for:** Claude Code, Codex, Cursor, OpenCode, Pi, Antigravity, Copilot, Gemini CLI, plus [custom agent definitions](#-custom-agents) via config.

## ✨ Features

- 🎯 **Live Session States**: Every agent tracked as idle, working, or waiting (permission / plan approval / question), flagged the moment one needs you
- 🧩 **Multi-Agent**: Claude Code, Codex, Cursor, OpenCode, Pi, Antigravity, Copilot, Gemini CLI, plus custom agents via config
- 🔄 **Real-Time**: Background daemon streams state changes instantly over SSE, no polling, no refresh
- 👁️ **Live Preview**: Split-pane view of the selected session's pane content
- ⚡ **Act in Place**: Tab into the preview to approve, answer, or type, keys go straight to that pane
- 🔔 **Actionable Notifications**: Approve, deny, or reply to a waiting agent straight from the desktop notification
- 🪟 **Sidebar Mode**: Compact always-visible session rail docked beside your working panes
- 🔍 **Fuzzy Search**: Fuzzy-match sessions by project, branch, or path; substring-match any recent prompt, captured pane content, and on-demand live transcripts
- 📂 **Session Grouping**: Collapsible project groups with reordering, pinning, renaming, and merging
- 🌿 **Git & PR Aware**: Branch and worktree detection, open PRs with live CI and review status
- 🌱 **Worktree Workflow**: Spawn or fork sessions into fresh git worktrees, move uncommitted changes out of a dirty checkout, and prune leftovers from the Worktrees panel
- 📝 **Diff Review**: Press <kbd>d</kbd> to review a session's working-tree diff with [hunk](https://github.com/modem-dev/hunk), right in the pane, or <kbd>D</kbd> for everything the branch changed since it forked
- 🤖 **Background Agents & Subagents**: Claude Code background agents get rows too; running subagents show as `agents` with a live list in the preview
- 🎛️ **Session Control**: Spawn, fork, kill, and restart sessions from the TUI; `ccmux invoke` for scripted one-shot agent turns
- 🤝 **Session Handoff**: Send a session's last response to another agent, from the CLI, the row menu, or agent-to-agent via the bundled relay skill
- ⌨️ **Keyboard-First, Mouse-Friendly**: Vim keys and number jumps, plus click-to-switch and right-click context actions

## 📦 Installation

### Prerequisites

- [tmux](https://github.com/tmux/tmux) with active sessions running AI coding agents
- git 2.31 or newer (for branch and worktree detection; ccmux still works without it, just without that info)
- [jq](https://jqlang.org) for the Claude Code, Codex, Cursor, Copilot, and Antigravity hooks (preinstalled on macOS 15 and later). `ccmux setup` refuses to install those hooks without it, since they would write no session state.

### Homebrew

```sh
brew install ccmux
ccmux setup
```

### From Source

Requires [Bun](https://bun.sh) 1.3.14 or later.

```bash
git clone https://github.com/epilande/ccmux.git
cd ccmux
bun install
bun link
ccmux setup
```

`ccmux setup` installs agent hooks for authoritative session matching. ccmux works without it, but it's recommended; see [Session Matching with Hooks](#-session-matching-with-hooks). Bare `ccmux setup` only configures agents whose executable is found on PATH; use `ccmux setup --agent <name>` to install for a specific agent even if it isn't detected.

### Shell Completions

`ccmux completion <shell>` prints a completion script for zsh, bash, or fish. It completes commands and flags, and asks the running daemon for live values: session ids and `%pane` ids wherever a command takes one, agent names, invocation ids, config keys and their values. Directory flags such as `--cwd` fall through to the shell's own path completion.

```sh
# zsh (~/.zshrc, after compinit)
eval "$(ccmux completion zsh)"

# bash (~/.bashrc)
eval "$(ccmux completion bash)"

# fish
ccmux completion fish > ~/.config/fish/completions/ccmux.fish
```

The zsh `eval` has to come after `compinit`, since the script registers itself with `compdef`. A file in `fpath` sidesteps that and avoids running ccmux at every shell start: `ccmux completion zsh > ~/.zfunc/_ccmux` with `fpath=(~/.zfunc $fpath)` before `compinit`. The Homebrew formula installs completions for all three shells.

## 🚀 Quick Start

1. Start your AI coding sessions in tmux panes as usual
2. Launch the picker:
   ```bash
   ccmux
   ```
3. Navigate with <kbd>j</kbd>/<kbd>k</kbd>, press <kbd>Enter</kbd> to switch to a session

> [!TIP]
> Bind a tmux key so you can pop ccmux open from anywhere (add to `~/.tmux.conf`):
>
> ```tmux
> # Prefix + C-p: open ccmux in a centered popup
> bind-key C-p display-popup -E -w 80% -h 75% "ccmux"
>
> # Or skip the prefix entirely (Alt+p from any pane)
> bind-key -n M-p display-popup -E -w 80% -h 75% "ccmux"
> ```
>
> With the binding above, ccmux works out on its own which terminal opened the popup, so picking a session switches that terminal and leaves any other attached client where it was. The picker exits after selection, so the popup closes itself and drops you straight into that pane. (`display-popup` needs tmux 3.2+.)
>
> Hand ccmux the client explicitly if you attach two terminals to the SAME tmux session, since nothing inside the popup can tell them apart, or if your binding opens the popup on a session other than the one the pressing terminal is looking at:
>
> ```tmux
> bind-key C-p run-shell -C 'display-popup -E -w 80% -h 75% "ccmux --client-tty #{client_tty}"'
> ```
>
> The `run-shell -C` wrapper is what makes `#{client_tty}` expand, since `display-popup` never expands its own command. The `-e "CCMUX_CLIENT_TTY=#{client_tty}"` form documented previously still works, on tmux 3.3+.

## 🎮 Usage

### CLI Commands

| Command                                     | Description                                                                                                                      |
| :------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------- |
| `ccmux`                                     | Launch interactive TUI picker (default)                                                                                          |
| `ccmux picker`                              | Launch TUI with options (`--preview`, `--icons <style>`)                                                                         |
| `ccmux picker --persistent`                 | Dashboard mode (stay open after switching sessions)                                                                              |
| `ccmux spawn [agent]`                       | Spawn a new agent session in a tmux pane                                                                                         |
| `ccmux batch [agents]`                      | Spawn one session per agent, issue, PR or variable, each in its own worktree ([docs](docs/batch.md))                             |
| `ccmux wait <session-ref> --status <s>`     | Wait until a session is `idle`, `working` or `waiting` (comma-separated; `--timeout <ms>`) ([docs](docs/batch.md#ccmux-wait))    |
| `ccmux invoke [agent] "prompt"`             | Run a single agent turn and write the response to stdout ([docs](docs/invoke.md))                                                |
| `ccmux invoke list`                         | List active and recently-finished invocations (`-j` for JSON)                                                                    |
| `ccmux invoke cancel <id>`                  | Cancel a running invocation by id (idempotent)                                                                                   |
| `ccmux invoke result <id>`                  | Print an invocation's full captured output (subprocess agents only)                                                              |
| `ccmux show`                                | List all active sessions                                                                                                         |
| `ccmux show --json`                         | Output sessions as JSON                                                                                                          |
| `ccmux status`                              | Show daemon and session overview                                                                                                 |
| `ccmux switch <id>`                         | Switch tmux client to a session's pane                                                                                           |
| `ccmux review [id]`                         | Review a session's diff with [hunk](https://github.com/modem-dev/hunk) (defaults to cwd)                                         |
| `ccmux kill <id>`                           | Kill a session's process                                                                                                         |
| `ccmux restart <id>`                        | Kill and resume a session                                                                                                        |
| `ccmux last <session-ref>`                  | Print a session's last response (`--turns <n>`, `--json`) ([docs](docs/handoff.md))                                              |
| `ccmux handoff <from> [to]`                 | Hand a session's last response to another session (`--turns`, `--note`, `--spawn`, `--agent`, `--cwd`) ([docs](docs/handoff.md)) |
| `ccmux send <id> <text>`                    | Send text to a session's tmux pane (multiline pastes as one message; `--no-enter` skips submit)                                  |
| `ccmux send <id> --stdin`                   | Same, reading the text from stdin instead of argv                                                                                |
| `ccmux screen [id]`                         | Capture pane content                                                                                                             |
| `ccmux screen --grep <pattern>`             | Search across all session panes                                                                                                  |
| `ccmux dismiss <id>`                        | Remove a session from tracking                                                                                                   |
| `ccmux worktree list`                       | List every worktree of the repos ccmux knows about, plus the one you are in (`--repo <path>`)                                    |
| `ccmux worktree prune`                      | Remove worktrees whose work is finished (`--dry-run`, `--state`, `--end-idle`, `--repo <path>`)                                  |
| `ccmux daemon start\|stop\|restart\|status` | Manage the background daemon                                                                                                     |
| `ccmux config set <key> <value>`            | Set a preference                                                                                                                 |
| `ccmux config get <key>`                    | Get a single preference value                                                                                                    |
| `ccmux config list`                         | List all preferences                                                                                                             |
| `ccmux config themes`                       | List built-in themes (marks the active one)                                                                                      |
| `ccmux setup`                               | Install hooks for every supported agent found on PATH (Claude + Codex + Cursor + OpenCode + Pi + omp + Antigravity + Copilot)    |
| `ccmux setup --agent <name>`                | Limit install/uninstall/status to specific agent(s); forces install even if not found on PATH                                    |
| `ccmux setup --status`                      | Report install state without writing anything                                                                                    |
| `ccmux setup --uninstall`                   | Remove hooks (preserves user-owned hook entries)                                                                                 |
| `ccmux debug`                               | Diagnose session tracking discrepancies                                                                                          |
| `ccmux completion <shell>`                  | Print the completion script for zsh, bash, or fish ([install](#shell-completions))                                               |
| `ccmux notify [message]`                    | Send a notification via the configured backend (bare: test message + diagnostics)                                                |
| `ccmux sidebar`                             | Launch narrow sidebar TUI (no preview/footer)                                                                                    |
| `ccmux sidebar --toggle`                    | Smart toggle: spawn/kill sidebars in every window across all tmux sessions                                                       |
| `ccmux sidebar --restart`                   | Restart every open sidebar in place, without opening or closing any                                                              |

The daemon starts automatically the first time you run a ccmux command (picker, show, invoke, etc.). It runs on `127.0.0.1:2269` and provides both a REST API and SSE event stream.

### Preview Pane

Press <kbd>P</kbd> to split the picker and preview the highlighted row side by side. The preview opens on its own when the terminal is at least 140 columns wide at launch; `--preview`, a saved <kbd>P</kbd> toggle, or the `showPreview` preference override that either way. <kbd>Alt+H</kbd>/<kbd>Alt+L</kbd> resize it, and the size is shared by every view.

Every view has one:

- **Sessions** shows the selected session's live pane content. Press <kbd>Tab</kbd> to focus it and act in place: your keystrokes go straight to that agent's pane, so you can approve a permission, answer a question, or type a follow-up without ever leaving ccmux.
- **Worktrees** shows the worktree's branch, upstream, PR and removal reason, then its uncommitted changes, last commits, and the sessions running in it.
- **PRs & issues** shows the PR or issue's author, age, review, labels and checkout, then its checks (failing first), base and size, and its description.

In Worktrees and PRs & issues, <kbd>Tab</kbd> focuses the preview to scroll it (<kbd>j</kbd>/<kbd>k</kbd>, <kbd>Ctrl+D</kbd>/<kbd>Ctrl+U</kbd>, <kbd>g</kbd>/<kbd>G</kbd>), since there is nothing to type into. Details load once the cursor rests on a row, so holding <kbd>j</kbd> through a list does not run a `gh` call per row; <kbd>R</kbd> re-reads them along with the list.

The session preview header names the session in bold (`<repo>/<worktree>` for a worktree, otherwise the repo or directory), then the agent's own summary of the session on agents that publish one (Claude Code, Codex, OpenCode, Cursor, oh-my-pi, and Copilot do; on the rest the line is omitted), then the working directory and a metadata line: `project:branch · PR #206 ✓ · 2 agents · version · target · age`. The PR badge and agent count come right after the branch, so a narrow preview cuts the tail first. A project group's preview adds a **Repository** block (`main + 3 worktrees`, open PR and issue counts) and lists every checkout the repo has, idle ones included.

When the session has agents running, an **Agents** section lists each one with its runtime. Finished agents drop off the list.

### Command Palette

Press <kbd>:</kbd> for a fuzzy list of everything the current view can do. Type to filter, <kbd>↑</kbd>/<kbd>↓</kbd> (or <kbd>Ctrl+N</kbd>/<kbd>Ctrl+P</kbd>) to move, <kbd>Enter</kbd> to run, <kbd>Esc</kbd> to close. Each row shows the key it stands for, and running a keyed row presses that key, so the palette is also a way to learn them.

A few actions have no key and live only here: **Group by** a specific mode (project, directory, tmux session, tmux window, or none), **Reset group name** (see [Renaming and merging groups](#renaming-and-merging-groups)), **Copy session id** (the agent's own id, what `claude --resume` takes), and **Open transcript**, which shows the selected session's last turns in `$PAGER` (or `less`). The transcript is piped to the pager, never written to a file.

The footer keeps to the everyday keys and ends in `: more`; <kbd>N</kbd>, <kbd>W</kbd>, <kbd>R</kbd>, <kbd>d</kbd>/<kbd>D</kbd> and <kbd>P</kbd> still work, and are in <kbd>?</kbd> and <kbd>:</kbd>. The sidebar has no palette.

https://github.com/user-attachments/assets/7e0d42b3-4e7b-43b8-8d06-72a2d69dd694

### Diff Review with Hunk

[hunk](https://github.com/modem-dev/hunk) is a terminal diff reviewer. With `hunk` on your `PATH`, press <kbd>d</kbd> in the picker to review the selected session's working-tree diff without leaving ccmux: the picker suspends, `hunk diff --watch` takes over the pane in the session's repository root, and the picker resumes when hunk exits. The same action is available from the row menu (<kbd>m</kbd>, or right-click). If the working tree has no changes, ccmux reports that instead of opening an empty review.

<kbd>Shift+D</kbd> reviews the other diff: everything the checkout has changed **since it forked**, not just what is uncommitted. That is the question worth asking about an agent working in a worktree, which commits as it goes and often has an empty working tree while the branch is the whole point. The base it compares against is whatever `ccmux spawn --worktree` recorded when it cut the branch, falling back to the merge-base with the repo's default branch for checkouts ccmux did not create. A checkout carrying no commits of its own beyond that base has no fork point to compare against, so <kbd>D</kbd> there shows the working tree, the same as <kbd>d</kbd>; a main checkout with unpushed commits does have one, and <kbd>D</kbd> shows those too.

To send review feedback back to the agent:

1. Press <kbd>c</kbd> in hunk to annotate a line, then <kbd>Ctrl+S</kbd> to save the note.
2. Add any other review notes and quit hunk.
3. Confirm **Send review comments** when the picker resumes. ccmux sends all captured notes, including short source snippets, to the agent as one prompt and stays in the picker so you can watch its status.

https://github.com/user-attachments/assets/4b729700-4903-44ff-8f1c-df4bc16b6f67

The offer relies on hunk's session JSON commands (`hunk session list` / `session comment list`). With an older hunk the review itself still works; the offer just doesn't appear.

The `reviewHandback` preference controls what happens when hunk exits:

- `confirm` (default) asks before sending the prompt.
- `auto` sends and submits the prompt immediately without a dialog.
- `fill` pastes the prompt into the agent's composer without submitting it. The text remains there until you jump to the session and submit or edit it; a later send or invoke may find it prepended.

The review also runs from the CLI:

```bash
ccmux review          # Review the current directory's repository
ccmux review <id>     # Review a session's repository by id
```

Install hunk with `brew install hunk`. The <kbd>d</kbd> help entry and its palette rows appear only when hunk is detected on `PATH` at launch.

### Sidebar Mode

A compact, always-visible session list that lives alongside your working panes. No preview panel, no footer, just status icons and project names.

<p align="center">
  <img alt="ccmux sidebar alongside working panes" src="https://github.com/user-attachments/assets/742642cf-b90b-445d-bc9a-38b6cfa0ab79" width="900">
</p>

```bash
ccmux sidebar --toggle                  # Toggle sidebars in all tmux windows
ccmux sidebar --toggle --width 40       # Custom width (default: 30)
ccmux sidebar --toggle --position right # Right side (default: left)
ccmux sidebar --restart                 # Restart the open sidebars in place
ccmux sidebar --restart --socket <path> # Same, on another tmux server
ccmux sidebar --resize --width 30       # Snap every existing sidebar pane to <width>
```

The smart toggle fills gaps when some windows are missing sidebars, and kills all sidebars when every window already has one. New windows, including the first window in a new tmux session, automatically get a sidebar. Sidebars snap back to their configured width when a window is resized.

The toggle only closes panes running a ccmux sidebar, whatever they are titled: renaming a sidebar does not hide it, and a pane of yours titled `ccmux-sidebar` is left alone. On tmux 3.0a or later that includes a sidebar you started by typing `ccmux sidebar` into a shell, and closing it closes that pane.

After an upgrade, open sidebars restart themselves: the command that replaces the old daemon (see [Non-default tmux Server](#-non-default-tmux-server)) also runs `ccmux sidebar --restart`. It touches only windows that already have a sidebar, and each keeps its pane, width, zoom and focus. Run it yourself if the daemon was already stopped when you upgraded, for sidebars on another tmux server, or to pick up a config change other than `sidebar.width` or `sidebar.position`. A sidebar you started by typing `ccmux sidebar` into a shell is left running, since restarting its pane would kill the shell.

`--restart` refuses `--width` and `--position`. To change those, run `ccmux sidebar --toggle` to close the sidebars, then again with the new values.

It acts on one tmux server: the one you are in, or outside tmux the [configured](#-non-default-tmux-server) or default one. For any other, pass its socket path with `--socket`, which works from inside or outside tmux. This restarts the sidebars on `tmux -L work`:

```bash
ccmux sidebar --restart --socket "$(tmux -L work display-message -p '#{socket_path}')"
```

Only the sidebars on that server restart. A running daemon keeps tracking the server it was on, even if it is outdated and gets replaced.

Sidebars start without changing the active pane, so you can keep typing while a new window's sidebar initializes.
Inside tmux, the sidebar renderer assumes truecolor to avoid legacy palette queries whose replies could otherwise reach the working pane.

Configure defaults so `--toggle` uses your preferred layout:

```bash
ccmux config set sidebar.width 40
ccmux config set sidebar.position right
```

**Suggested tmux keybinding** (add to `~/.tmux.conf`):

```tmux
bind-key S run-shell "ccmux sidebar --toggle"
```

### Tmux status line

The daemon publishes session counts and window attention marks automatically. Nothing changes visibly until you reference the options in your own `~/.tmux.conf` formats (ccmux never edits them):

```tmux
set -g status-right '#{@ccmux_status} %H:%M'
set -g window-status-format '#I:#W#{@ccmux_mark}'
set -g window-status-current-format '#I:#W#{@ccmux_mark}'
```

Reload with `tmux source-file ~/.tmux.conf`. To disable publishing entirely, set `ccmux config set statusBar.enabled false` and restart the daemon. Publishing pauses while no tmux server is available and resumes when the daemon detects one.

`@ccmux_status` shows waiting and unread counts, for example `■ 2 ● 1`, and is empty when neither needs attention. The global options `@ccmux_waiting`, `@ccmux_unread`, and `@ccmux_working` expose raw counts for custom formats. Each window's `@ccmux_mark` shows its most urgent state: waiting (`■`) before unread (`●`). The mark includes its leading space and is unset on quiet windows, so place it directly after `#W`. Each colored icon ends by resetting the foreground to your status bar's base color, so put `#{@ccmux_mark}` last in a styled segment, right before the next `#[fg=...]`. With catppuccin, for example, add it after the zoom flag in `@catppuccin_window_default_text` and `@catppuccin_window_current_text`: `#W#{?window_zoomed_flag,(),}#{@ccmux_mark}`. Background sessions count globally but have no window mark. Focusing a pane clears unread through the existing attention tracking.

Icons follow the existing `iconStyle` preference (`dot`, `emoji`, `nerdfont`, or `none`), using the shared generic waiting and unread icons. The default `dot` style uses ordinary Unicode symbols and does not require a Nerd Font. Only choose `nerdfont` if your terminal uses a Nerd Font; unsupported glyphs may appear as boxes. For plain ASCII, use overrides such as `!` and `*` below. With `none`, counts remain visible and window marks are hidden. Explicit icon overrides take precedence, including over `none`. Icons and foreground colors apply to both the segment and window marks:

```bash
ccmux config set statusBar.waitingIcon '!'
ccmux config set statusBar.unreadIcon '*'
ccmux config set statusBar.waitingColor yellow
ccmux config set statusBar.unreadColor '#a6e3a1'
ccmux daemon restart
```

Colors default to `red` for waiting and `green` for unread, matching the picker; ANSI names follow your terminal's palette. Set a color to empty (`ccmux config set statusBar.waitingColor ''`) to inherit the surrounding tmux style instead. Accepted colors are ANSI names such as `yellow` or `brightred`, `colour0`–`colour255`, `#rrggbb`, and `default`. Icons are plain text. All `statusBar` settings, and changes to `iconStyle` for this daemon-owned surface, require a daemon restart. Updates follow session changes, write only changed values, and use the configured tmux socket. A normal daemon stop unsets the options and marks; pane moves are picked up on the next daemon scan.

Choose one window mark: keep `@ccmux_mark` for attention only, or replace it with `@ccmux_state_mark` to also show working and idle agents. Do not display both marks together. To choose the full-state mark, replace the two window format lines above with:

```tmux
set -g window-status-format '#I:#W#{@ccmux_state_mark}'
set -g window-status-current-format '#I:#W#{@ccmux_state_mark}'
```

If you customize these formats or use a theme, replace each `#{@ccmux_mark}` reference with `#{@ccmux_state_mark}` instead of appending another mark. Reload your tmux configuration after the change. The daemon publishes both options but never changes your formats or window names.

Both marks share the same per-window aggregation. `@ccmux_state_mark` shows the highest-priority state across all agent panes, in the order `waiting > unread > working > idle`. With `dot` icons, these are red `■`, green `●`, yellow `◐`, and brightblack `○`. Working and idle use static icons by default. Other icon styles use the shared working and idle glyphs. With `iconStyle none`, marks are hidden unless a waiting or unread icon is explicitly overridden. Existing waiting and unread icon/color overrides apply to either mark, and `@ccmux_mark` keeps its existing attention-only behavior.

The state mark includes its leading space and foreground reset, like the attention mark. An idle agent still has a mark. When the last agent leaves the window or exits, the option is unset. Pane moves follow the next daemon scan. Paneless background sessions do not contribute to window marks. `statusBar.enabled false` disables all publishing, and a normal daemon stop clears both marks.

To animate working agents on tmux 3.8 or later, opt in with:

```bash
ccmux config set statusBar.animateWorking true
ccmux daemon restart
```

Replace the state-mark reference in both tmux formats with `#{E:@ccmux_state_mark}` so tmux evaluates the animation expression stored in the option:

```tmux
set -g window-status-format '#I:#W#{E:@ccmux_state_mark}'
set -g window-status-current-format '#I:#W#{E:@ccmux_state_mark}'
```

Use this instead of either previous pair of window formats, not alongside them. With a theme or the mouse binding below, make the same replacement inside the existing text or clickable range. Reload your tmux configuration. Without `E:`, the animation expression appears as literal text when animation is enabled on a supported server. Existing formats remain valid while animation is disabled, and `E:` also works for static marks.

The daemon checks the connected server's version through the configured tmux socket, not `tmux -V`. On servers older than 3.8, or if the version cannot be determined, working remains static even when the setting is true. Capability is cached until the daemon detects that the server has gone away. A failed version query falls back to static output and can be retried by the next normal update.

Dot and Nerd Font working marks reuse the shared spinner frames through tmux's native `A/2` modifier, with 200 ms per frame. Emoji remains static, and `none` still hides icons. Waiting, unread, and idle never animate. tmux redraws the status line every 100 ms while an animation expression is present, independently of `status-interval`; ccmux adds no animation timer or per-frame tmux commands. See the [tmux 3.8 changelog](https://raw.githubusercontent.com/tmux/tmux/master/CHANGES).

To return to static working marks, set `ccmux config set statusBar.animateWorking false` and restart the daemon. This is the default. The `E:` formats can remain in place. Changes to `statusBar` settings require a daemon restart; the daemon does not rewrite your tmux configuration.

**Click to open the picker (tmux 3.4+).** Use these formats and binding in `~/.tmux.conf` to make the attention segment and individual window marks open a picker popup. Window names still select their windows, and the clock keeps its normal status-right behavior:

```tmux
set -g mouse on
set -g status-right '#[range=user|ccmux]#{@ccmux_status}#[range=right] %H:%M'
set -g window-status-format '#I:#W#[range=user|ccmux]#{@ccmux_mark}#[range=window|#{window_index}]'
set -g window-status-current-format '#I:#W#[range=user|ccmux]#{@ccmux_mark}#[range=window|#{window_index}]'

bind-key -n MouseDown1Status if-shell -F '#{==:#{mouse_status_range},ccmux}' {
  display-popup -E -w 80% -h 75% 'ccmux picker'
} {
  select-window -t =
}
```

Reload with `tmux source-file ~/.tmux.conf`. If you already customize `MouseDown1Status`, keep your existing action in the final branch instead of `select-window -t =`. These mouse bindings belong to your tmux configuration; the daemon only publishes the option values.
For full-state tabs with this mouse binding, replace `#{@ccmux_mark}` with `#{@ccmux_state_mark}` in both formats. Use only the chosen mark inside each clickable range.

### Notifications

Desktop notifications on `waiting`/`finished` transitions, disabled by default. When a session needs permission, or has a plan waiting for approval, the banner carries **Approve** / **Deny** buttons; permission, plan, question, and "finished" notifications also carry an inline **Reply** field, so you can answer, redirect, or send the next instruction without switching to its pane. Focusing a session's pane clears its notification.

|                                                                               **Permission → Approve / Deny**                                                                                |                                                                        **Question → inline Reply**                                                                         |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| <img alt="ccmux notification with Approve / Deny / Reply buttons for a permission prompt" src="https://github.com/user-attachments/assets/339571a3-52bf-44e0-8c19-e346841591a7" width="380"> | <img alt="ccmux notification with an inline Reply field for a question" src="https://github.com/user-attachments/assets/1a3aa376-51f4-4a0c-8983-810e46d826fe" width="380"> |

```bash
ccmux config set notifications.enabled true
ccmux notify   # sends a test notification and prints setup diagnostics
```

Actionable Approve/Deny buttons work for **Claude Code**, **OpenCode** (1.x only), **Codex**, **Cursor**, **Gemini CLI**, **Antigravity**, **Copilot**, and **oh-my-pi**; Pi has no tool-approval pause, but its ccmux extension raises informational waiting notifications for `ask_user_question` and `ask_question`. OpenCode's buttons are withheld on OpenCode 2, whose permission row turns the 1.x Deny keys into an approval, and on any OpenCode session whose version ccmux could not read, including preview builds that report `0.0.0-*`. Inline **Reply** on waiting-state notifications (permission, plan, question) is Claude Code only; Reply on **finished** notifications works for every built-in agent. A reply the agent's composer would misread as a command (e.g. leading `!` or `/`) is refused instead of typed, and the text comes back in a follow-up notification so it isn't lost. Approve/Deny work on macOS and Linux; inline reply needs a notification server that advertises it (always on macOS, varies on Linux).

For OpenCode, one server can host several sessions folded into a single row, so when more than one is waiting at once the buttons are withheld (the keystroke could land on the wrong session's dialog) and the notification is delivered informational-only.

**macOS:** the buttons, ccmux's own name and icon, per-session grouping, and retraction come from a helper app Homebrew installs alongside ccmux, so `brew install epilande/tap/ccmux` for the full experience. Source installs fall back to `osascript` (posts as Script Editor, silenced by Focus / Do Not Disturb, no buttons or reply). macOS never shows a permission dialog for a CLI-launched app, so grant it once by hand: run `ccmux notify` and follow the printed steps (open the settings deep link, find **ccmux**, enable **Allow notifications**, set **Alert Style** to **Persistent**), then re-run `ccmux notify` to confirm.

**Linux:** `dbus` grouping, click-to-jump, and Approve/Deny are native (no extra binary); inline reply appears only when the server advertises it. A headless daemon (SSH, systemd) needs `DBUS_SESSION_BUS_ADDRESS`, plus `DISPLAY` for the `notify-send` fallback.

Configure further with `ccmux config set notifications.<key> <value>`, or edit `~/.config/ccmux/ccmux.json` directly:

```jsonc
{
  "notifications": {
    "enabled": true, // default false (opt-in)
    "events": ["waiting", "finished"], // default both
    "sound": "Glass", // false (default) | true (platform default sound) | macOS sound name
    "delayMs": 1000, // debounce for "finished" only; "waiting" always fires immediately
    "backend": "auto", // "auto" | "ccmux-notifier" | "osascript" | "notify-send" | "dbus" | "osc" | "command"
    "command": "ntfy publish agents \"$CCMUX_TITLE: $CCMUX_BODY\"", // used when backend = "command"
  },
}
```

`backend: "auto"` picks `ccmux-notifier` (else `osascript`) on macOS, and D-Bus (else `notify-send`) on Linux. `command` runs your own shell command with `CCMUX_*` env set (`EVENT`, `SESSION_ID`, `AGENT`, `PROJECT`, `BRANCH`, `TITLE`, `SUBTITLE`, `BODY`, `PANE`), for ntfy, Pushover, and the like. `CCMUX_BODY` is the complete text (the event line plus any context), so a script reading only it still gets something meaningful; `CCMUX_SUBTITLE` is the bare event line on its own for structured consumers.

The `osc` backend delivers notifications through the terminal stream instead of a desktop API, for daemons running on a remote box; see [Remote / SSH](#-remote--ssh).

> [!NOTE]
> **Approve/Deny only send the mapped keystroke** to that session's pane (for Claude, the same key you'd press yourself). **Approve on a plan** picks "manually approve edits" (edits stay gated), never Claude's auto-accept mode. **Reply on a permission or plan notification denies the pending tool/plan** and sends your text as the next message (it cancels the prompt first, then types). If the session moved on since the notification fired, the press sends nothing and you get a fresh "state changed" notification instead; dismissing a notification never approves anything.

The keystrokes behind the buttons come from a per-agent `notificationActions` map, overridable per [Custom Agents](#-custom-agents).

### Search Mode

Press <kbd>/</kbd> in any view to filter its list as you type. While the input is open every letter goes into it, <kbd>↑</kbd>/<kbd>↓</kbd> (or <kbd>Ctrl+N</kbd>/<kbd>Ctrl+P</kbd>) move, <kbd>Enter</kbd> goes to the row and <kbd>Esc</kbd> clears the search and closes it. Worktrees and PRs & issues match what identifies a row (see [Views and Worktrees](#views-and-worktrees)). In Sessions, ccmux searches several sources at once and highlights why each row matched:

- **Metadata** (project, branch, path) matches fuzzily, so `ccmx` still finds `ccmux`.
- **Recent prompts, captured pane content, and live transcripts** match by substring, so a content word matches only where it actually appears.
- **The `other tmux` section** (while <kbd>t</kbd> shows it) matches fuzzily by name only.

Prompts come from the daemon's in-memory index, which keeps the most recent prompts per session and is tail-bounded after a daemon restart (only recent prompts are re-read from disk). Transcript search closes that gap: it reads each session's transcript file on demand and covers the full session history, including assistant replies (Claude and Codex).

Three toggles control what gets scanned: `searchPaneContent`, `searchPaneLines`, and `searchTranscript` (see [Configuration](#-configuration)).

### Spawning Sessions

<img width="460" alt="ccmux new-session dialog" src="https://github.com/user-attachments/assets/bc564279-ce90-4b77-8683-dbaf29f145a3" />

Launch new agent sessions directly from the CLI:

```bash
ccmux spawn                                                        # Spawn claude (default) in a new tmux window
ccmux spawn codex                                                  # Spawn a specific agent
ccmux spawn --split                                                # Split current pane instead of new window
ccmux spawn --split h                                              # Split left/right ('v' is the stacked default)
ccmux spawn --target %12                                           # Split (or place the window next to) a specific pane
ccmux spawn --detach                                               # Don't switch to the new pane
ccmux spawn --cwd ~/proj                                           # Set working directory
ccmux spawn --resume <id>                                          # Resume an existing session
ccmux spawn --fork <id>                                            # Branch an existing session into a new one
ccmux spawn --prompt "fix the tests"                               # Send an initial prompt
ccmux spawn --model opus                                           # Start the agent on a model (its own flag, e.g. claude --model)
ccmux spawn --worktree --prompt "fix flicker"                      # Spawn into a git worktree (name derived from the prompt)
ccmux spawn --worktree fix-flicker                                 # Spawn into a named worktree, creating it if needed
ccmux spawn --worktree --base develop --prompt "fix flicker"       # Branch the new worktree from develop
ccmux spawn --worktree fix-flicker --with-changes                  # Move this checkout's uncommitted work into it
ccmux spawn --worktree fix-flicker --with-changes --untracked copy # Untracked files land in both
ccmux spawn --fork <id> --worktree                                 # Fork into a fresh worktree off the source's branch
ccmux spawn --pr 154                                               # Check that PR out in a worktree, on its own branch
ccmux spawn --issue 150                                            # New worktree named after the issue, prompt seeded
```

Split directions use tmux's own vocabulary: `h` puts the new pane beside the
old one, `v` stacks it below. Run inside tmux, `ccmux spawn` uses the pane you
ran it from, so the new pane or window lands in your session rather than
wherever the daemon happens to consider "current". A new window is appended at
the end of your session, which leaves every existing window index alone; pass
`--target <pane-id>` to insert one directly after that pane's window instead
(tmux renumbers the windows after it), or `--target none` to let tmux place it.

`--target` accepts any pane on the server, including one in a _different_ tmux
session: ccmux creates the pane there and moves your client over to it, the
same jump `ccmux switch` makes. Pass `--detach` to leave your view where it is.
That jump needs a client of its own to move, so it only happens when you run
`ccmux spawn` from inside the session you are attached to; run from outside
tmux, or from a detached session, it creates the pane without switching (use
`ccmux switch` afterwards).

`--prompt` starts the agent interactively with the prompt already submitted.
It is supported for the agents whose interactive-with-prompt invocation ccmux
has verified; for anything else (including custom agents) ccmux refuses the
spawn rather than guessing a flag, and you can teach it the right shape with
`promptCommand` in your agent config.

`--model <name>` starts the agent on that model, passed through as the agent's
own flag (`--model` for every built-in, read from each CLI's `--help`). An
agent with no known flag, including a custom one, refuses the spawn; declare
`modelFlag` in its config to teach it. OpenCode 2's TUI has no model flag and
exits on `--model`, so pick its model with `/models` inside OpenCode. A new
window is named after the worktree when the spawn has one (`fix-flicker`,
`issue-150-...`, `pr-154-...`) and after the agent otherwise, so a batch of
spawns is tellable apart; the name pins tmux's `automatic-rename` off for that
window.

`--worktree [name]` spawns the agent into a git worktree at the configured
`worktree.path` (default: `<main>/.claude/worktrees/<name>`), creating it first
if it does not exist yet. [Worktree paths and names](#worktree-paths-and-names)
explains the path template, safety rules, and exclusion behavior.
An explicit name is create-or-open: spawning into the same branch again reuses
its registered worktree, including one created under an earlier path layout.
Without a name, ccmux derives one from `--prompt`'s opening words; a derived
name that collides with an existing worktree gets a numeric suffix (`-2`,
`-3`, ...) instead of reusing it, since two different prompts landing in the
same worktree would silently merge unrelated work. `--base <ref>` sets what
the new branch is cut from, defaulting to the main checkout's current branch.

An explicit name whose branch is checked out in the main checkout is refused:
use `--cwd` to start an agent there, or switch the main checkout to another
branch first. PR and issue reuse may still open the main checkout when it
already holds that source.

When the resolved worktree parent is inside the main checkout, ccmux adds an
exclude for that parent to the hosting repo's `.git/info/exclude` (the same
file Claude Code writes, local to your clone, never `.gitignore`). The default
path keeps the exact `**/.claude/worktrees/` pattern. Paths outside the main
checkout need no exclusion and leave the file untouched.

### Spawning on a PR or an Issue

`--pr <n>` resolves the pull request with `gh`, fetches `pull/<n>/head`, and
spawns the agent into a worktree checked out on the PR's **own branch**, set
up to track it the way `gh pr checkout` would, including a fork PR, whose
branch is pointed at the fork's clone URL so `git push` updates the PR instead
of failing. By default its logical name is `pr-<n>-<head-ref>`, which
deliberately never collides with the `pr-<n>` directories Claude Code creates
for its own fetch-only PR checkouts. `worktree.path` controls only the
directory; it does not change the PR branch, and the tmux window uses the
logical worktree name rather than a path-derived basename. `--base` is
refused here: the PR's head is the start point. ccmux records `origin/<base>`
as the branch's review base, so <kbd>d</kbd> in the picker shows the PR's
actual diff.

`--issue <n>` is an ordinary spawn-from-base worktree whose default logical
name is `issue-<n>-<title>`; `--base` works as usual. The configured path
affects only the directory. Issue discovery matches the `issue-<n>` branch
family rather than relying on that configurable path.

Both seed the agent's opening prompt with the title and URL, and your own
`--prompt` is appended after it. A PR whose branch is already checked out is
opened rather than duplicated; a second `--issue` of the same number opens the
existing worktree for that issue branch. Both refuse rather than guess: a
PR that is not open, an issue that is closed, and, for a PR from the same
repository, a local branch of that name that is not that PR and is not checked
out (a branch counts as the PR's only when its `merge` _and_ `remote` config
both already point at it, so a fork PR cannot ride in on a name collision with
one of your origin-tracking branches). The remote is compared as a repository,
not as text, so a branch you set up yourself with `git remote add fork <url>`
and `git checkout -b <branch> fork/<branch>` is recognized as the PR's. A fork
PR is refused, with nothing changed, when its head name is your default branch
or the branch the PR targets, starts with a remote's name (`origin/main`), or
is held by a local branch that is not the PR's, checked out or not, all in any
case. Check such a PR out by hand with `gh pr checkout <n> --branch <name>`.
A same-repo PR's branch that is already checked out is opened either way, but its tracking
config is left alone unless it already points at the PR. A local branch that
_is_ the PR is fast-forwarded, never force-updated. If it has
diverged, ccmux leaves it alone and says so.

ccmux fetches the PR from `origin`, while `gh` resolves the number through its
own repo selection (`gh repo set-default`, `GH_REPO`, a fork clone's upstream).
If those name different repositories, ccmux refuses and names both rather than
checking out a same-numbered PR from the wrong repo.

### Fanning Out

`ccmux batch` spawns one session per combination of agents, issues, PRs and your own variables, each in its own worktree:

```bash
ccmux batch --issue 12,15,18 --max-concurrent 2                           # One agent per issue, two working at a time
ccmux batch claude,codex --worktree 'auth-{agent}' --prompt 'Fix auth'    # The same task on two agents
ccmux batch --var area=api,web --worktree '{area}' --prompt 'Test {area}' # One session per value
ccmux batch --issue 12,15 --dry-run                                       # Print the plan, create nothing
```

Everything is checked before anything is created: unknown variables, issues or PRs `gh` cannot find, and units that would share a worktree. `--max-concurrent` counts only sessions that are working, so one waiting for your answer does not hold up the rest. `ccmux wait <session-ref> --status idle,waiting` blocks until a session gets there. See [`docs/batch.md`](docs/batch.md) for the full reference.

### Moving Uncommitted Changes

`--with-changes` relocates the checkout's uncommitted work into the worktree
it creates, so the new agent starts on top of it and the checkout you left is
clean:

```bash
ccmux spawn --worktree fix-flicker --with-changes
```

**Move changes** in a session's context menu does the same thing from the
picker. It only appears for a row whose checkout is actually dirty, and it
opens the new-session dialog already set to move: the destination is locked to
a new worktree, an **Untracked** row appears, and the name and prompt stay
editable.

<img width="460" alt="ccmux Move changes to worktree dialog" src="https://github.com/user-attachments/assets/bcea4d0d-6a19-4c7f-80c0-78528d1b57ee" />

The picker holds any outcome that needs your attention until a keypress: a
failure that parked your work in a stash (with the command to get it back), a
move that completed but could not drop its own backup entry, a staged/unstaged
split it could not preserve, or a spawn that failed after the changes had
already moved (naming the worktree they moved into). Only refusals that
changed nothing (a name already taken, nothing to move) are a passing toast,
since the fields to fix them are still in front of you. The sidebar toasts
what a clean move did; the picker jumps straight into the new pane, as it does
for every other spawn.

Untracked files move by default (leaving them behind would strand the work
you are relocating). `--untracked copy` puts them in both places,
`--untracked leave` keeps them where they are. Gitignored files are never
moved or copied in any mode; `worktree.symlinkDirectories` and
`.worktreeinclude` cover those.

The move is stash-first: your changes are stashed out of the checkout, the
worktree is created, the entry is applied into it, and only then is the entry
dropped. If anything fails before the entry is dropped, your checkout is put
back as it was, and the stash entry holding your work is reported by sha
whether or not the restore succeeded.

Staged and unstaged changes arrive as you left them where git allows it; if
the split cannot be preserved, everything still moves and you are told to
re-run `git add`.

ccmux refuses to run at all while a merge, rebase, cherry-pick, revert, or
bisect is in progress, and refuses a worktree name that already exists — a
move needs a fresh worktree, because rolling one back would take a checkout
it did not create.

### Forking Sessions

Fork starts a second session that continues an existing conversation's
history, in a pane beside the original, and leaves the original running and
untouched. (A source with no pane of its own gets a new window instead.)

<kbd>F</kbd> in the picker, or **Fork** in a session's context menu, opens the
new-session dialog over the row; Enter on it forks straight away, into a pane
beside the source's own. `ccmux spawn --fork <session-id>` forks the same way
but places the result like every other `ccmux spawn`, relative to the pane you
run it from. Either way the new pane is tracked like any other session, with
its own row, state and id.

<img width="460" alt="ccmux Fork session dialog" src="https://github.com/user-attachments/assets/3b98af76-a599-4928-bc40-0f97506a92df" />

The fork starts in the source's directory by default. `--cwd` elsewhere is
honored, since the fork resumes the source's transcript by path rather than by
looking a session id up under the current directory.

`--worktree` goes one further and creates the destination, so the two sessions
edit their own checkouts instead of one. The worktree is named after the branch
the source is on (`<branch>-fork`, numbered `-2`, `-3` if that name is taken)
and cut from it, so the fork continues on the history its conversation was
written against. Name it yourself with `--worktree <name>` or pick the ref with
`--base`. `--with-changes` is refused on a fork: the original session is still
running in the checkout those changes would be moved out of.

The picker's version of that is the **Where** row in the dialog <kbd>F</kbd>
opens. It starts on **This checkout**, so an untouched dialog is the plain fork
beside the original; move it to **New worktree** and a **Name** row appears,
previewing the `<branch>-fork` the daemon would derive and taking one of your
own instead. A **Source** row names the conversation being continued;
everything else comes off the row. Where the source is not in a git repository
the choice is locked to its own checkout, since there is nowhere for a linked
one to go.

Fork needs two things, and the picker hides the action when either is missing:
the agent has to declare how it forks (`forkCommand`), and ccmux has to know
which conversation the pane holds. For most agents that knowledge comes from
hooks, so run `ccmux setup` if the action isn't offered.
Today **Claude Code** is the only agent that ships a fork command, because it
is the only one whose behavior when resuming a still-running session has been
verified. Adding another is one config line once you have checked it yourself
(see [docs/agent-adapters.md](docs/agent-adapters.md#forking-a-session)).

### Views and Worktrees

The picker's first line is a titled rule naming the three views: Sessions, Worktrees, and PRs & issues (`Sessions (15) ── Worktrees (18) ── PRs & issues (24) ───`). The active view's name and count are bold in the theme's text color, the others dimmer and plain, and switching views never moves the line. Each view's count rides after its name, `(N)` like the group headers, with a `~` when it could not be confirmed (`Worktrees (2~)`).

Sessions always lists every session. Worktrees and PRs & issues share one repo filter:

- <kbd>W</kbd> and <kbd>N</kbd> open Worktrees or PRs & issues on the cursor row's repo, from any view. On a row with no repo they open all repos and say so.
- <kbd>h</kbd>/<kbd>l</kbd> and clicking a tab open the next view on all repos from Sessions, and keep the filter between the other two.
- <kbd>s</kbd> flips between the cursor row's repo and all repos.
- Going back to Sessions ends the filter.

While narrowed, the line ends with `scope: <repo>`, the counts read `(4/18)`, the repo's header reads `orbit-web (4 of 18)` (4 here, 18 across all repos), and the footer says what <kbd>s</kbd> does next (`s all repos` or `s this repo`). In Sessions a count reads `(n/total)` while <kbd>f</kbd> or a search hides rows. The sidebar has no such line: its <kbd>W</kbd> and <kbd>N</kbd> overlays follow the same rules and carry the repo in their title (`Worktrees · orbit-web`).

A few signals join the right end only when something needs noticing: `● reconnecting` when the daemon connection drops, `▲ degraded` when daemon scans keep failing, `N waiting` while sessions in any repo wait for your input (in all three views), `N invoking` while `ccmux invoke` workers run, `active` while <kbd>f</kbd> hides idle sessions, and `N marked` while session rows are marked. A narrow terminal first drops the `scope:` prefix, then `N invoking` and `active`, then shortens the rest (`✓N`, `■N` for waiting, `●`, `▲`, which always stay), then drops the counts, then cuts the repo's name. The view names stay whole down to 40 columns, where one of those signals still fits beside them and `PRs & issues` becomes `PRs` only to make room for more.

For a picker that only shows sessions, turn the tabs off:

```bash
ccmux config set showTabs false
```

The list then gets the first line, and <kbd>h</kbd>/<kbd>l</kbd> do nothing. <kbd>W</kbd>, <kbd>N</kbd> and the <kbd>:</kbd> palette still open Worktrees and PRs & issues, whose first line then names the view and its repo the way the sidebar does (`Worktrees · orbit-web`), and <kbd>q</kbd> goes back to Sessions. On Sessions the line comes back only while one of the signals above has something to say, with `n/total shown` standing in for the count while <kbd>f</kbd> or a search hides rows. It takes effect the next time the picker opens; the sidebar has no tabs and is unchanged.

Worktrees shows one line per checkout: its name and branch, PR or removal reason, dirty counts, and attached agents. A list too narrow for that (the sidebar, a 40-column terminal, or an 80-column one with its preview open) puts the name and branch on one line and the rest on a second. <kbd>Enter</kbd> goes to its agent, or opens a new-session dialog there. <kbd>d</kbd> reviews uncommitted work; <kbd>D</kbd> reviews the branch against its base. <kbd>y</kbd> copies the path; <kbd>o</kbd> opens its PR on GitHub. <kbd>/</kbd> searches by worktree or branch name, repo, and PR number or title, inside the repo filter when one is on and in collapsed repos too.

PRs & issues combines open PRs and issues in one list grouped by repo. It loads up to 50 of each per repo; where a repo has more, its header says how many are open (`orbit-web (100 of 1193)`), narrowed or not. In the sidebar, or with `showTabs` off, it says so only while narrowed, since open counts are not fetched otherwise. Rows stay one line, with compact checks, review, draft, labels and branch metadata; author and age appear where space permits. <kbd>/</kbd> filters both kinds. <kbd>Enter</kbd> starts work from the source or goes to its existing checkout, shown as `→ name`. <kbd>n</kbd> creates a new session here; <kbd>N</kbd> opens PRs & issues from any view.

Strip counts and group-header facts come from a daemon cache refreshed on a timer and with <kbd>R</kbd>. The daemon asks GitHub for open PR and issue counts only while a picker or sidebar shows them, and refreshes issue lists only while PRs & issues is open. Missing `gh`, login or remote produces no badge or marker. A `~` after a count means it could not be confirmed: a previously successful lookup that later fails keeps its value with `~`, and across all repos a strip total sums the repos that answered and is marked `~` while any repo has not. A repo with no remote, or none on a host `gh` knows (GitLab, say), has no PRs or issues to show, so it adds nothing and never causes a `~`; narrow PRs & issues to it and the view says it has no GitHub remote. A GitHub Enterprise host counts as unknown until you run `gh auth login --hostname <host>`. Any other `gh` failure in one repo shows in the PRs & issues footer with that repo's name. A daemon restart marks nothing by itself: the last counts stay up, unmarked, while the new daemon recomputes them, and only a count it has still not confirmed 10 seconds later gets its `~`. `ccmux config set headerFacts.pr false` disables header/session PR badges and background GitHub polling. PRs & issues can still load sources when opened.

The local worktree list paints first and removal classification arrives after it. Each repo's removable worktrees then move below its others, under a line with their count (`─ removable (4) ───`), and the footer offers `a mark removable` where it fits. The cursor and marks stay on their worktrees when rows move, and nothing is grouped while classification is pending or after it fails. <kbd>Space</kbd> marks a row (or a header's group), <kbd>a</kbd> marks every removable row, and <kbd>A</kbd> clears marks. A mark replaces the row number with `✓`. Marks a search hides are kept: closing the search shows them again before <kbd>x</kbd> can act on them. <kbd>x</kbd> removes marked worktrees or the cursor's worktree, after checking eligibility and confirming the consequences. A selection containing a non-removable row is refused. Dirty files get a separate Y/N question during confirmation, never on the row. When something could not be removed, or git refused to delete a branch, the result shows one line per worktree with the reason, and <kbd>d</kbd> opens the full log. See the [key migration note](docs/tui-views-migration.md).

`ccmux worktree prune` uses the same classification:

| Reason           | Meaning                                                                |
| :--------------- | :--------------------------------------------------------------------- |
| `PR merged`      | GitHub says the branch's PR was merged (survives squash/rebase merges) |
| `merged locally` | The branch tip is an ancestor of the default branch                    |
| `upstream gone`  | The branch had an upstream and it's gone after a `fetch --prune`       |
| `PR closed`      | The PR was closed without merging; the branch is kept                  |

A worktree an agent is **working** or **waiting** in is never offered. One whose only occupant is an **idle** agent is offered when GitHub reports its branch's PR merged, as an explicit opt-in: the confirmation discloses the sessions that will end, and the CLI needs `--end-idle`. Removing a worktree stops its agent (SIGTERM, escalating to SIGKILL if it does not exit) and closes its pane before the directory goes; the agent's transcript is its own file and survives the removal, though agents that resume by directory rather than by session id (`opencode --continue`, `pi -c`, `omp -c`) lose the way back to it once the worktree is gone. Removal then deletes the directory, attempts to delete the local branch, prunes git's metadata, and drops the directory's entry from `~/.claude.json`. A worktree whose agent still won't die even after SIGKILL is refused rather than deleted, so nothing is removed out from under a process that may still be writing to it. Branch deletion follows the evidence rather than the reason: a merged PR is force-deleted (`git branch -D`, since a squash merge leaves the tip unmerged by git's definition), `merged locally` and `upstream gone` use the safe `git branch -d` and report a refusal if git says the branch still holds unmerged work, and `PR closed` keeps the branch entirely.

Safety rules, in short: a worktree with a working or waiting agent is never offered and an idle one is offered only on a merged PR and only behind an explicit opt-in (`--end-idle` in the CLI, the confirmation in Worktrees), a branch still sitting on a base's tip is never classified as merged, a worktree whose PR state cannot be established (`gh` missing, logged out, offline, or pointed at a host it does not recognize) is skipped with the reason shown rather than treated as having no PR, nothing is pre-selected, dirty worktrees (uncommitted or untracked changes) need their own Y/N opt-in during confirmation and are re-checked immediately before deletion, a pane still working inside the worktree when the removal runs blocks that one removal (an editor counts as work; a bare shell left sitting there does not, and neither does a ccmux picker or sidebar), a `worktree.symlinkDirectories` symlink does not count as dirty (it is setup, not your work), gitignored files that would be deleted are surfaced before you confirm (the CLI lists them, the picker shows a count in confirmation), and the main checkout is never a candidate.

Each directory is renamed to a `.ccmux-trash-<name>-<timestamp>` sibling before being deleted, so the path frees immediately and the contents survive for the length of the run. If ccmux is interrupted mid-run, look for that directory next to where the worktree was: `mv .ccmux-trash-<name>-<timestamp> <name>` restores it, and `git worktree repair <name>` re-links it to the repo.

```bash
ccmux worktree prune             # Interactive confirm list
ccmux worktree prune --dry-run   # Show what would go, change nothing
ccmux worktree prune --state     # Also drop agent state entries (see below)
ccmux worktree prune --end-idle  # Also offer worktrees whose only agent is idle
ccmux worktree prune --repo ~/p  # Limit to one repository
```

`--state` removes `~/.claude.json` entries for **any** recorded directory that does not exist right now, not only former worktrees, so an ordinary repo you have not checked out will be dropped too. Entries whose parent directory is also missing are skipped, which keeps an unmounted external drive or a disconnected network share from taking every project on it with them. The removed paths are printed, and the file is copied to `~/.claude.json.ccmux-backup-<timestamp>-<pid>` first (the newest three are kept).

There is no `--yes` and no automatic mode; removals are always confirmed interactively. `--dry-run` changes nothing on disk, though it still runs `git fetch --prune` per repo, which is what makes the `upstream gone` signal visible and does update remote-tracking refs.

### Programmatic Invocation

`ccmux invoke` runs a single agent turn and writes the response to stdout, so you can use real agents in shell pipelines and scripts. See [`docs/invoke.md`](docs/invoke.md) for the full reference.

```bash
ccmux invoke claude "say hi in one word"
echo "what is 2 + 2" | ccmux invoke claude
git diff main | ccmux invoke claude "Review this diff"
```

Claude runs interactively in a dedicated tmux session and returns clean text parsed from the transcript JSONL. Codex, Cursor, OpenCode, Pi, oh-my-pi, Antigravity, Copilot, and Gemini run as non-interactive subprocesses (`codex exec -o`, `cursor-agent --print`, `opencode run --format json`, `pi -p`, `omp -p`, `agy -p`, `copilot -p --allow-all-tools`, `gemini -p`) and return the agent's clean response text.

For orchestration, name an invocation with `--id <id>`, then use `ccmux invoke list`, `ccmux invoke cancel <id>`, and `ccmux invoke result <id>` to watch, cancel, or read its full captured output by that id. See [`docs/invoke.md`](docs/invoke.md#fire-and-poll---id-list-cancel-result) for the fire-and-poll reference.

### Reading and Handing Off Between Sessions

`ccmux last` prints a session's last response; `ccmux handoff` moves it into another session without the text passing through whoever ran the command. See [`docs/handoff.md`](docs/handoff.md) for the full reference.

```bash
ccmux last codex                       # print the last response, pipeable
ccmux last codex --turns 3             # widen to the last three exchanges
ccmux last <id> | pbcopy

ccmux handoff codex claude --note "this is the failing test, take it from here"
ccmux handoff self codex               # an agent handing off its own conclusion
ccmux handoff self --spawn             # ...into a session that does not exist yet
```

Both take a **session reference**, not just an id: a session id, `%pane`, `session:window.pane`, `self`, an agent type, or a project name. Fuzzy references are scoped by where you are sitting (same window, then same tmux session, then everything), and an ambiguous one is refused with the candidate list rather than guessed at.

https://github.com/user-attachments/assets/9d73a646-a3cf-4da8-9c8c-2cdb2798e9e2

A handoff arrives with a provenance header naming the source session, agent, directory, branch, and time, and is **only ever typed into an idle composer**: a target that is mid-turn gets it queued and delivered when the turn ends, and a target with a pending prompt is refused.

In the picker, the row menu's **Copy** opens a small dialog asking how much to take: it starts on the last response, so <kbd>Enter</kbd> copies that straight to your clipboard, while <kbd>j</kbd>/<kbd>k</kbd> or a digit counts up to 20 turns (which brings your own prompts along, formatted exactly as `ccmux last` prints them). **Hand off** starts a pick-target mode: the session list itself becomes the target picker, <kbd>j</kbd>/<kbd>k</kbd> move, and <kbd>Enter</kbd> (or a click) opens a dialog asking how many turns to send and offering a one-line note for the receiving agent. <kbd>Enter</kbd> there sends and <kbd>Esc</kbd> cancels the whole handoff. A queued handoff shows a **⇄** badge on the target row until it lands.

### Agent Skills

This repo ships two [Agent Skills](https://agentskills.io) for your coding agent: `dispatch` teaches it to orchestrate other agents through `ccmux invoke` (firing, fan-out, joining, cancelling, and reading worker output), and `relay` teaches it to read a peer session's output with `ccmux last` and move it into another session with `ccmux handoff`. For Claude Code they install together as one plugin (this repo doubles as a plugin marketplace):

```
/plugin marketplace add epilande/ccmux
/plugin install ccmux@ccmux
```

Other skills-capable agents (Codex, Cursor, OpenCode, and others) can use the same skills by copying them into their skills directory. Both are additive glue for the ccmux CLI, which must be installed and on your `PATH`. See [`plugins/ccmux/README.md`](plugins/ccmux/README.md) for details.

## ⌨️ Keyboard Controls

| Action                | Key                                                                                | Description                                                                                                            |
| :-------------------- | :--------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------- |
| Navigate              | <kbd>j</kbd> / <kbd>k</kbd> or <kbd>↑</kbd> / <kbd>↓</kbd>                         | Move through session list                                                                                              |
| Jump to first/last    | <kbd>g</kbd><kbd>g</kbd> / <kbd>G</kbd>                                            | Go to top / bottom                                                                                                     |
| Jump to session       | <kbd>1</kbd>–<kbd>9</kbd>                                                          | Switch directly to session N                                                                                           |
| Switch to session     | <kbd>Enter</kbd>                                                                   | Switch tmux to the selected pane                                                                                       |
| Row menu              | <kbd>m</kbd>                                                                       | Open the selected row's (or group header's) context menu; <kbd>j</kbd>/<kbd>k</kbd> to move, <kbd>Enter</kbd> to run   |
| Copy last response    | <kbd>y</kbd>                                                                       | Open the Copy dialog for the selected row: last response, or up to 20 turns                                            |
| New session           | <kbd>n</kbd>                                                                       | Open the new-session dialog (agent, placement, prompt, worktree + name; directory derived from the selected row)       |
| Search                | <kbd>/</kbd>                                                                       | Enter fuzzy search mode                                                                                                |
| Toggle preview        | <kbd>P</kbd>                                                                       | Show/hide the preview panel                                                                                            |
| Scroll preview        | <kbd>Ctrl+D</kbd> / <kbd>Ctrl+U</kbd>                                              | Half-page scroll in preview                                                                                            |
| Resize preview        | <kbd>Alt+H</kbd> / <kbd>Alt+L</kbd>                                                | Increase/decrease preview width                                                                                        |
| Focus preview         | <kbd>Tab</kbd>                                                                     | Sessions: send keys directly to the tmux pane. Worktrees, PRs & issues: scroll the preview                             |
| Restart session       | <kbd>r</kbd>                                                                       | Kill and resume marked rows, otherwise the selected session                                                            |
| Interrupt turn        | <kbd>i</kbd>                                                                       | Stop the running turn of marked rows, otherwise the selected session; rows not working are skipped                     |
| Refresh               | <kbd>R</kbd>                                                                       | Refresh cached facts and reconnect to the daemon                                                                       |
| Kill / remove         | <kbd>x</kbd>                                                                       | Act on marked rows, otherwise the cursor row / header's group                                                          |
| Kill displayed        | <kbd>X</kbd>                                                                       | Kill the sessions the current view shows (on Sessions, every repo), excluding collapsed groups, after confirmation                                                                                 |
| Fork session          | <kbd>F</kbd>                                                                       | Branch the conversation into a pane of its own, leaving the original running                                           |
| Worktrees             | <kbd>W</kbd>                                                                       | Jump to Worktrees narrowed to the cursor's repo                                                                        |
| PRs & issues          | <kbd>N</kbd>                                                                       | Open PRs & issues on the cursor's repo                                                                                 |
| Review and hand back  | <kbd>d</kbd> / <kbd>D</kbd>                                                        | Review with [hunk](https://github.com/modem-dev/hunk), then offer to send notes to the agent (requires `hunk` on PATH) |
| Open on GitHub        | <kbd>o</kbd>                                                                       | Open the row's PR or issue in the browser                                                                              |
| Change view           | <kbd>h</kbd> / <kbd>l</kbd>                                                        | Previous / next view (nothing with `showTabs` off)                                                                     |
| Scope                 | <kbd>s</kbd>                                                                       | Worktrees, PRs & issues: all repos / cursor's repo                                                                     |
| Collapse/expand       | <kbd>Enter</kbd> on a header                                                       | Toggle that group                                                                                                      |
| Mark                  | <kbd>Space</kbd>                                                                   | Mark row / header's group                                                                                              |
| Mark all / clear      | <kbd>a</kbd> / <kbd>A</kbd>                                                        | All visible rows (removable ones in Worktrees) / clear marks                                                           |
| Mark a range          | <kbd>Shift+V</kbd>                                                                 | Mark from the cursor row; <kbd>j</kbd>/<kbd>k</kbd> stretch it, <kbd>V</kbd>/<kbd>Esc</kbd> end it and keep the marks   |
| Move group            | <kbd>J</kbd> / <kbd>K</kbd>                                                        | Reorder group down / up (persisted)                                                                                    |
| Move group top/bottom | <kbd><</kbd> / <kbd>></kbd>                                                        | Pin group to top / bottom                                                                                              |
| Rename group          | <kbd>e</kbd>                                                                       | Rename the header's (or the row's) group; a name another group has merges them                                        |
| Collapse/expand all   | <kbd>z</kbd><kbd>m</kbd> / <kbd>z</kbd><kbd>r</kbd> or <kbd>-</kbd> / <kbd>=</kbd> | Collapse or expand all groups                                                                                          |
| Hide idle             | <kbd>f</kbd>                                                                       | Toggle hiding idle sessions (the first line shows `n/total` and `active`); the `needs attention` band stays visible               |
| Other tmux            | <kbd>t</kbd>                                                                       | Sessions: list the tmux sessions with no agent in them under `other tmux`, last (persisted, off by default)            |
| Cycle prompt          | <kbd>p</kbd>                                                                       | Prompt display for the `summary`/`prompt` cell: inline → own row → off                                                 |
| Cycle group-by        | <kbd>b</kbd>                                                                       | Cycle through group-by modes                                                                                           |
| Command palette       | <kbd>:</kbd>                                                                       | Fuzzy-find any action in the current view, including the ones with no key                                              |
| Help                  | <kbd>?</kbd>                                                                       | Scroll the action registry's keyboard reference                                                                        |
| Back / quit           | <kbd>q</kbd> / <kbd>Esc</kbd>                                                      | Worktrees and PRs & issues go back to Sessions; Sessions exits the picker                                              |

<details>
<summary><strong>New session dialog keys</strong></summary>

Opened with <kbd>n</kbd>, or from the row menu (<kbd>m</kbd>, or right-click) on a session row or a group header. Every field has a default, so <kbd>n</kbd> <kbd>Enter</kbd> spawns straight away.

| Action              | Key                                                        |
| :------------------ | :--------------------------------------------------------- |
| Next / prev field   | <kbd>Tab</kbd> / <kbd>Shift+Tab</kbd>                      |
| Move within a field | <kbd>j</kbd> / <kbd>k</kbd> or <kbd>↑</kbd> / <kbd>↓</kbd> |
| Pick by number      | <kbd>1</kbd>–<kbd>9</kbd>                                  |
| Where it runs       | <kbd>1</kbd> This checkout / <kbd>2</kbd> New worktree     |
| Name the worktree   | Type on the **Name** row (worktree destinations only)      |
| Spawn               | <kbd>Enter</kbd>                                           |
| Cancel              | <kbd>Esc</kbd>                                             |

Movement and number keys apply to the focused field, so <kbd>2</kbd> picks the second agent on the Agent field and the second placement on the Placement field. In the Prompt and Name fields every key is text, so <kbd>↑</kbd> / <kbd>↓</kbd> (or <kbd>Ctrl</kbd>+<kbd>P</kbd> / <kbd>Ctrl</kbd>+<kbd>N</kbd>) move between fields there instead.

**Where** picks between this checkout and a new git worktree, whose branch is cut from the main checkout's current branch. Choosing a different base ref is CLI-only (`ccmux spawn --worktree --base <ref>`). Moving changes is the one exception: its worktree is cut from the HEAD of the checkout the changes came out of, so the work lands on the history it was written against rather than on whatever the main checkout happens to be on.

Choosing the worktree adds a **Name** row showing the name it would create, derived from the prompt and updated as you type. Type over it to name the worktree yourself; clear the field to hand the name back to the prompt. The two are not the same request: a derived name that collides with an existing worktree is numbered (`-2`), which is what the row's `auto · -2 if taken` note means, while a name you typed opens that worktree if it is already there. Names are slugified the way `ccmux spawn --worktree <name>` slugifies them, so `Fix Sidebar Flicker` becomes `fix-sidebar-flicker`, and a name is enough on its own — a worktree no longer needs a prompt to be spawnable. A name with nothing to slugify (punctuation, a non-Latin script) is refused when you confirm rather than quietly replaced by the derived one.

Opened from **Move changes**, the same dialog runs in move mode: the title says so, **Where** is locked to the new worktree (there is nowhere else the changes can go), the same editable **Name** row is there, and an **Untracked** field appears — <kbd>1</kbd> move, <kbd>2</kbd> copy to both, <kbd>3</kbd> leave here. <kbd>Tab</kbd> skips the locked field. See [Moving Uncommitted Changes](#moving-uncommitted-changes).

Opened with <kbd>F</kbd> or from **Fork** it runs in fork mode: the title says so, a **Source** row names the conversation being continued, and the **Agent** and **Prompt** rows are gone — a fork continues the source's agent and its history, so there is nothing to pick and no first message to write. **Where** starts on this checkout and **Placement** on a split, so <kbd>F</kbd> <kbd>Enter</kbd> forks straight into a pane beside the original. Choose the new worktree instead and the **Name** row appears, previewing `<branch>-fork`; where no name can be derived (the source is on a detached HEAD, or on a branch with nothing in it to slugify) the row asks you to type one rather than promising an automatic name. A source outside a git repository has the choice locked to its own checkout. See [Forking Sessions](#forking-sessions).

In a pane too short for every row, the dialog drops what it can spare before anything you act on — the mode note (a move's, or a fork's **Source** row), then the blank line, then the option lists become scrolling windows, and the directory row last; below the height its fields need, it says how many rows it wants instead of drawing over itself, and the number keys go quiet while it does.

The working directory is derived, not typed: a session row uses that session's directory, a group header uses the group's, and no selection falls back to where the picker was launched. The picker jumps to the new pane, and a one-shot picker then closes while a `--persistent` board stays open; the sidebar spawns into the window's main area without stealing focus.

</details>

<details>
<summary><strong>Search mode keys</strong></summary>

| Action           | Key                                                                  |
| :--------------- | :------------------------------------------------------------------- |
| Navigate results | <kbd>↑</kbd> / <kbd>↓</kbd> or <kbd>Ctrl+N</kbd> / <kbd>Ctrl+P</kbd> |
| Select           | <kbd>Enter</kbd>                                                     |
| Cancel           | <kbd>Esc</kbd>                                                       |

</details>

<details>
<summary><strong>Preview focus mode</strong></summary>

In Sessions, when the preview is focused (<kbd>Tab</kbd>), keystrokes are forwarded to the tmux pane with case and modifiers intact, <kbd>Shift+Tab</kbd> included. These keys still work:

| Action            | Key                                   |
| :---------------- | :------------------------------------ |
| Navigate sessions | <kbd>Ctrl+N</kbd> / <kbd>Ctrl+P</kbd> |
| Resize preview    | <kbd>Alt+H</kbd> / <kbd>Alt+L</kbd>   |
| Scroll preview    | <kbd>Ctrl+D</kbd> / <kbd>Ctrl+U</kbd> |
| Exit focus        | <kbd>Tab</kbd> / <kbd>Esc</kbd>       |

In Worktrees and PRs & issues, focus only scrolls: <kbd>j</kbd>/<kbd>k</kbd> a line, <kbd>Ctrl+D</kbd>/<kbd>Ctrl+U</kbd> half a page, <kbd>g</kbd>/<kbd>G</kbd> top and bottom, <kbd>Tab</kbd>/<kbd>Esc</kbd> to leave.

</details>

## ⚙️ Configuration

Preferences are stored in `~/.config/ccmux/ccmux.json` and can be managed with:

```bash
ccmux config set <key> <value>
ccmux config get <key>
ccmux config list
```

| Key                          | Values                                                                       | Default            | Description                                                                                                                        |
| :--------------------------- | :--------------------------------------------------------------------------- | :----------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| `iconStyle`                  | `dot`, `emoji`, `nerdfont`, `none`                                           | `dot`              | Icon style for status badges                                                                                                                  |
| `ageFade.after` | Nonnegative hours (`0` disables) | `24` | Dim task text after this many hours continuously idle |
| `attentionBand`              | `true`, `false`                                                              | `true`             | Pin waiting sessions in a `needs attention` band at the top of the list                                                            |
| `theme`                      | `catppuccin-*`, `tokyo-night*`, `dracula`, `gruvbox-*`, `nord`, `rose-pine*` | `catppuccin-mocha` | TUI color theme (resolved at launch; see [Theme](#-theme))                                                                         |
| `showPreview`                | `true`, `false`                                                              | auto               | Show preview panel on launch; unset, it opens at 140+ columns                                                                      |
| `showTabs`                   | `true`, `false`                                                              | `true`             | Show the picker's row of view tabs; <kbd>W</kbd> and <kbd>N</kbd> work either way (see [Views and Worktrees](#views-and-worktrees)) |
| `headerFacts.pr`             | `true`, `false`                                                              | `true`             | Show PR badges on session rows and group headers; `false` also stops background GitHub polling (PRs & issues still loads when opened) |
| `previewWidth`               | `20`–`80`                                                                    | `40`               | Preview panel width (percentage)                                                                                                   |
| `command`                    | any non-blank string                                                         | `claude`           | CLI command used for session restart                                                                                               |
| `groupBy`                    | `project`, `cwd`, `session`, `window`, `none`                                | `project`          | How sessions are grouped in the TUI                                                                                                |
| `columnHeader`               | `auto`, `always`, `never`                                                    | `auto`             | Column-header line above the picker list (`auto` shows it in every grouping; see [Column header](#column-header))                  |
| `promptDisplay`              | `inline`, `row2`, `off`                                                      | `inline`           | Prompt display: inline on row 1, its own row, or hidden                                                                            |
| `backgroundAgents`           | `true`, `false`                                                              | `true`             | Show Claude background agents as rows (daemon restart required)                                                                    |
| `additionalClaudeConfigDirs` | array of paths                                                               | `[]`               | Additional Claude config dirs to watch (daemon restart required; see [Multiple Claude Config Dirs](#-multiple-claude-config-dirs)) |
| `github.exclude`             | array of paths or globs                                                      | `[]`               | Repos ccmux never asks GitHub about in the background (see [Excluding Repos from GitHub](#-excluding-repos-from-github))           |
| `searchPaneContent`          | `true`, `false`                                                              | `true`             | Include captured pane content in TUI search                                                                                        |
| `searchPaneLines`            | `10`–`500`                                                                   | `100`              | Lines of pane content scanned in TUI search                                                                                        |
| `searchTranscript`           | `true`, `false`                                                              | `true`             | Search live Claude/Codex transcripts (full history + assistant text) via the daemon                                                |
| `persistent`                 | `true`, `false`                                                              | `false`            | Keep picker open after switching sessions (dashboard mode)                                                                         |
| `reviewHandback`             | `confirm`, `auto`, `fill`                                                    | `confirm`          | After a hunk review, confirm delivery, send immediately, or fill the agent composer without submitting                             |
| `tmuxSocket`                 | socket path (`/...`) or label                                                | unset              | tmux server to track (daemon restart required; see [Non-default tmux Server](#-non-default-tmux-server))                           |
| `sidebar.width`              | `10`–`80`                                                                    | `30`               | Sidebar pane width in columns                                                                                                      |
| `sidebar.position`           | `left`, `right`                                                              | `left`             | Which side of the window to place the sidebar                                                                                      |
| `worktree.path`              | Path template with `{name}` and optional `{repo}`                                 | `.claude/worktrees/{name}` | Worktree directory template; relative to main checkout, `~/` to home, or absolute |

For how these search knobs interact, see [Search Mode](#search-mode).

### Worktree paths and names

`worktree.path` defaults to `.claude/worktrees/{name}`. Relative templates
resolve from the main checkout; a leading `~/` expands from the user's home
directory, and absolute paths are allowed. `{repo}` expands to the sanitized
basename of the main checkout (the same safe-component rule used by ccmux's
worktree directory naming); `{name}` is the logical worktree name. The template
must contain exactly one `{name}`, in the final path segment. `{repo}` is
optional and may be repeated.

```bash
ccmux config set worktree.path '.claude/worktrees/{name}'    # default, inside the repo
ccmux config set worktree.path '../{repo}.{name}'            # beside the repo
ccmux config set worktree.path '../{repo}.worktrees/{name}'  # beside the repo, grouped
ccmux config set worktree.path '~/worktrees/{repo}/{name}'   # one central directory
```

With the main checkout at `/code/app` and the name `fix-sidebar`, the first
four templates resolve to `/code/app/.claude/worktrees/fix-sidebar`,
`/code/app.fix-sidebar`, `/code/app.worktrees/fix-sidebar`, and
`~/worktrees/app/fix-sidebar`, respectively (`~` stands for the user's home
directory).

Templates with missing or repeated `{name}`, `{name}` outside the final path
segment, unknown or unmatched placeholders, control characters, or unsupported
`~user` expansion are refused. A resolved worktree may not be the main
checkout, be inside `.git`, or have the main checkout itself as its parent;
the last case would make the exclusion cover the whole repository. A custom
parent inside the main checkout must also be a dedicated directory: one that
already holds tracked files (`src/{name}`, `.claude/{name}`) is refused at
spawn, because excluding it would hide new files there from git. For
example, `../{repo}` has no `{name}`, `{name}/src` puts it outside the final
segment, `{name}` has the main checkout as its parent, `.git/wt/{name}` is
inside git metadata, and `../{branch}` uses an unknown placeholder. The target
is also refused if it resolves to the main checkout, such as `../{name}` with
name `app`.

The configured path controls directory placement only: branches and tmux
window names keep the logical worktree name, not a `{repo}`-decorated basename.
Collision numbers are added to `{name}` (`../{repo}-wt-{name}-task` becomes
`app-wt-fix-2-task`, not `app-wt-fix-task-2`). On reopen, ccmux strips the
current template's literal prefix and suffix from the directory name when they
match; otherwise it falls back to the directory basename. Changing the
template never relocates or renames an existing worktree, and a branch already
checked out in a registered worktree is reused across path layouts. Issue
worktrees are identified from their `issue-<n>` / `issue-<n>-...` branch; branch
identity also decides between issue candidates, with directory name used only
as the fallback for a branchless legacy checkout.
Name extraction compares the directory basename, not its parent path: changing
only the parent keeps the logical name when the basename pattern still matches.

These settings apply to regular, fork, PR and issue spawns, and **Move changes**.
If a resolved worktree parent is inside the main checkout, ccmux adds an
exclusion for that parent to the hosting repo's `.git/info/exclude`; the
default still writes exactly `**/.claude/worktrees/`. A parent outside the main
checkout needs no exclusion. Neither case edits `.gitignore`.

### 📊 Column Configuration

Each session item has up to two rows (`row1`, `row2`), and each row has a `left` and `right` side. Each side is a comma-separated list of field entries. An entry is either `<field>` (use the field's default mode) or `<field>:<mode>` (override the mode).

```bash
ccmux config set columns.row1.left  "index,status:icon,project"
ccmux config set columns.row1.right "agent:short,pane,time"
ccmux config set columns.row2.left  "summary"
ccmux config set columns.row2.right "branch"
```

Pass an empty string to clear a side: `ccmux config set columns.row2.left ""`.

| Field     | Modes                 | Default mode | Description                                                                              |
| :-------- | :-------------------- | :----------- | :--------------------------------------------------------------------------------------- |
| `index`   | —                     | —            | Row number (1–9)                                                                         |
| `status`  | `icon`/`short`/`full` | Responsive | Status badge, including completion and invoke outcomes; icon only on narrow screens |
| `project` | `dirname`/`full`      | `dirname`    | Checkout path and branch in every grouping; `+` marks linked worktrees |
| `agent`   | `short`/`full`        | `full`       | Agent name (2-char code or full label)                                                   |
| `version` | —                     | —            | Agent version                                                                            |
| `pane`    | —                     | —            | Tmux pane target (session:window.pane)                                                   |
| `window`  | —                     | —            | Tmux window index from the pane target, shown dimmed as `:3`                             |
| `time`    | —                     | —            | Relative time since last input                                                           |
| `prompt`  | —                     | —            | Last user prompt (truncated)                                                             |
| `cwd`     | —                     | —            | Working directory                                                                        |
| `branch`  | —                     | —            | Git branch, suffixed `+` in a worktree                                                   |
| `pr`      | `short`/`full`        | `full`       | Open PRs for the branch (`#25`/`PR #25`)                                                 |
| `summary` | —                     | —            | The agent's own summary of the session, falling back to the last prompt (truncated)      |

`summary` is the default subtitle cell, and shows what the agent says it is doing. Claude Code, Codex, Copilot, Cursor, OpenCode and oh-my-pi each keep a generated summary in their tmux pane title; the column reads that through a per-agent rule that drops the status glyph, the spinner frame and the app name, so what lands on the row is the summary alone. Every other agent writes its cwd, its own state or a static app name there, and for those the cell falls back to the last prompt. A pane title equal to the machine's own hostname is never shown either: that is the seed tmux gives a pane whose agent never set a title. Never both on one line.

`prompt` is unchanged and still shows the raw last prompt. To keep it as the subtitle, name it in the column config:

```bash
ccmux config set columns.row2.left prompt
ccmux config set sidebar.columns.row2.left prompt
```

Both cells flex to fill their row, so they share one budget — put at most one of them on a row.

The `project` cell keeps the checkout path and branch in every grouping, including `<repo>/<worktree>` for linked checkouts. Pressing `b` changes the headers and ordering while preserving row identity. Shared branches stay on the rows. Pane targets omit the tmux session name only under tmux session/window grouping, where the header already names it.

Status badges keep completion, invoke success/failure/cancellation, background agents, and subagent activity distinct. `iconStyle` and the `status` column's `icon`, `short`, and `full` modes remain supported; defaults expand with the available width. Attention reasons sit beside the task text, so a pending permission does not replace the summary or search match.

Waiting sessions move into a pinned `needs attention` band above the groups, oldest wait first. They appear once, retain repo and tmux session identity, and return to their group when the wait ends. The band disappears when empty and stays expanded through collapse-all. With grouping off, a `sessions` header ends the band so the rows below it do not read as waiting. Search still filters sessions; `f` never removes a waiting row. Each header counts its own remaining rows. To keep waiting sessions in their own groups instead, run `ccmux config set attentionBand false`. It applies the next time the picker or sidebar opens; ones already open keep the setting they started with.

Project headers that unambiguously identify one repo show `main + N worktrees`, based only on the local worktree list; a repo with only its main checkout shows nothing. Facts are omitted when the complete phrase cannot fit. Cwd/tmux groups, mixed-repo headers, and the attention band have no repo facts. Collapsed activity counts take priority over optional facts when space is tight. These read-only counts come from the same daemon cache as the strip counts, refreshed on a timer and with <kbd>R</kbd>. A count that could not be confirmed keeps its previous value, marked `~`: one whose refresh failed, or one a restarted daemon has still not recomputed 10 seconds after it came back (until then the previous count shows unmarked).

#### Renaming and merging groups

Press <kbd>e</kbd> on a group header (or on a row, for its group) to rename it. The prompt opens with the current name; <kbd>Enter</kbd> saves, and <kbd>Esc</kbd> or an empty name cancels. The same prompt is behind **Rename group…** in the <kbd>:</kbd> palette and **Rename group** in the group's row menu, and it works in the sidebar too. When the typed name belongs to another group, the prompt says `merges into <group>` before you press <kbd>Enter</kbd>. Near the 64-column cap it counts columns (`58/64`), and past it shows `70/64 · cut`, unless the name merges into an existing group, which is never cut.

A rename maps the group's derived key (its project, directory, or tmux session or window) to the new name. It is not a label painted over the header. So the group sorts by its new name, and every future session from that place lands in it. Giving a group a name another group already has merges the two. The name can be what the other header shows or its full key, so in directory grouping `~/Code/beta` and `/home/you/Code/beta` both merge into that group. For a product spread across `px-web`, `px-api`, and `px-infra`, rename all three to `ProjectX` and they show as one group from then on. A merged group pins and collapses as one, and the group whose name you typed keeps its pin and collapse. Renaming a merged group renames every part of it. A renamed or merged header carries a marker after its count, dimmed in dark themes and drawn at full contrast in light ones (`from px-api`, `3 sources`, or just `*` where the row is too narrow), so the list says which groups have custom names even with the preview closed. The group preview lists the keys behind it, dimmed under its name (`renamed from px-api`, `3 sources: px-api · px-infra · px-web`). A merge's toast says how to undo it (`Merged into ProjectX · Reset to undo`).

**Reset name** (row menu) and **Reset group name** (palette) undo a rename, splitting a merged group back into its original groups. Each group that comes back gets its own pin and collapse from before the merge, and the group it was merged into keeps its own, including changes made while merged. That state is kept in `state.json`, so it survives restarts and other instances. The toast names what came back (`Reset: px-api, px-web`). Renaming a merged group to one of its original keys does not split it: every part follows the new name, so use Reset name to take a group apart. Names are trimmed, stripped of control characters, and capped at 64 columns. The synthetic `needs attention` and `sessions` headers can't be renamed. Paneless buckets like `(no tmux)`, `(invoke)`, and `(background)` can.

Names are kept per group-by mode in `~/.config/ccmux/state.json` (`groupAliases`), since a `dev` project and a `dev` tmux session are different groups. They survive <kbd>b</kbd> and restarts, and a name whose sessions have all ended is kept, so the next session in that place lands back in its renamed group. Every open picker and sidebar re-reads `state.json` when another one changes it, so a rename, pin, collapse, or group-by change in one shows up in the rest.

#### Column header

The picker can draw one line of column labels above the session list. It is derived from the resolved `columns` layout at the current width, so it follows your reorders, dropped fields, and breakpoint mode changes. Only cells with a fixed position get a label: the fixed-width cells on the right (`pr`, `agent`, `version`, `pane`, `time` as `age`), the fixed-width cells at the start of the left side (`status`), and the first flexible cell (`project`) at its fixed start. In the picker, a `pr` cell on the right of row 1 is sized once for the whole list, to the widest badge any row shows, so it lines up as a column; with no PR on any row it takes no room. A flexible field placed on the right, and anything to its left, is unlabeled because its position changes per row. A right-side label wider than its cell (the two-column short agent code) borrows the unused width of the cell after it, so it still starts on its own column; a label with no room to borrow is left blank rather than cut. The pending-tool cell (`Bash`, `Plan`, `2 Agent`) is labeled `tool` while some row shows one. The line is picker-only, hidden on a terminal below the `md` breakpoint, and never drawn in the sidebar. With the preview open, the narrower list keeps whichever labels still fit.

`columnHeader` defaults to `auto`, which shows the header in every grouping, `needs attention` band included. `always` currently behaves the same and pins that choice; `ccmux config set columnHeader never` turns it off.

#### Age fade

Task text on rows idle longer than 24 hours uses the dim text color; identity, status, agent, PR, and handoff colors retain their meaning. Set `ccmux config set ageFade.after 48` to change the threshold in hours, or `0` to disable fading. Active subagents keep their row bright.

### Wrapped prompt block

`promptLines` renders the last prompt as a wrapped block of up to N lines, below the row's other lines — the same text the one-line `prompt` column shows, given room to actually be read.

```bash
ccmux config set promptLines 3          # picker and sidebar
ccmux config set sidebar.promptLines 4  # sidebar only
```

`0` (the default) disables it; the cap is 10. Turning it on removes the `prompt` cell from both rows rather than printing the same text twice, and `promptDisplay: "off"` (the <kbd>p</kbd> key) still hides it. The `summary` cell yields the same way, but per session: a row whose agent wrote a real summary keeps it on the identity line with the block below, which is the one way to see both at once, while a row whose cell would fall back to the prompt drops it. While a search is active the block yields to the one-line `prompt` cell, so the match highlights and the `[pane]`/`[transcript]`/`[cwd]` source tag stay visible (plus `[summary]`, which appears only when a summary-only match has nowhere to show itself, the `prompt` opt-out layout); a rail too narrow for a readable wrap keeps the cell for the same reason. A session with no prompt gets no extra lines. The preview pane already shows the selected row's full last prompt, so the block earns its keep mostly in the sidebar. The block is wrapped and measured before layout, so a row's reported height and its drawn lines are always the same number — the scroll and row-menu geometry stay exact at any height.

Defaults: `row1.left` is `index, status, project` (status grows from an icon to `short` at `sm` and `full` at `md`, and respects configured modes). `row1.right` cascades by breakpoint: just `pane` below `xs`, then `agent:short, pane` at `xs`, `agent:short, pane, time` at `sm`, and `agent:full, version, pane, time` at `md`+. The `summary` and `pr` cells are configured on `row2`, but `promptDisplay` (default `inline`, cycled live by <kbd>p</kbd>) controls how they render: `inline` flattens them onto `row1` so each session stays a single line (the summary fills the middle and `pr` becomes a column ahead of `agent`), `row2` gives the subtitle its own line with `pr` at the right edge, and `off` hides both. Sessions with no prompt stay single-line in `inline` mode; in `row2` mode the second line still appears when another row-2 field (such as an open PR) has data.

Sidebar defaults differ to fit the narrow rail: `row1` is `index, status, project` with `pr:short, agent:short` on the right (PR stays visible even with the prompt hidden), and `row2` is `summary` / `time` (a lone `time` never earns the row; it rides along when some other field has data). The `window` column is opt-in, not a default: it renders dimmed as `:3`, like tmux's `#I`, which keeps it from reading as a second row number, and on the 30-col rail it takes 3 columns plus a gap (4 once a 3-digit index shows up, including in a collapsed group, and wider past window 999), so prompts and branch names that otherwise fit get clipped; add it to `row1.right` under `sidebar.columns` if you want it (e.g. `"sidebar": { "columns": { "row1": { "right": ["pr:short", "agent:short", "window"] } } }`, which keeps the PR and agent cells; keep `window` last, because the sidebar sizes the `pr` cell to each row's badge, so a cell placed before it shifts between rows with and without a PR). Rows sort by window index inside tmux session groups whether or not the column shows; during search they keep relevance order instead, and other grouping modes keep their prior order. The 30-col rail has no room to inline, so the sidebar always uses the two-row layout (`inline` behaves like `row2`). A waiting row also gets a fitted tmux target line, so its session name survives at 30 columns. Override these under the `sidebar.columns` key in `~/.config/ccmux/ccmux.json` (e.g. `"sidebar": { "columns": { "row2": { "left": ["pane"] } } }` to bring the pane target back).

The CLI's comma-separated form sets one mode per entry. To vary the layout by terminal width (responsive cascade), edit `~/.config/ccmux/ccmux.json` directly and use the `default`/`xs`/`sm`/`md`/`lg` keys on either a row side (whole array) or an entry's `mode`.

### 📐 Breakpoints

Named breakpoints control when responsive column layouts activate. A breakpoint value applies from that terminal width upward until a larger breakpoint overrides it.

| Name | Default width |
| :--- | :------------ |
| `xs` | 40            |
| `sm` | 60            |
| `md` | 80            |
| `lg` | 100           |

```bash
ccmux config set breakpoints.sm 55
ccmux config set breakpoints.lg 120
```

### 🎨 Theme

The TUI ships 14 built-in palettes across six families, resolved once at launch (no in-TUI toggle).

```bash
ccmux config themes                       # list built-ins, mark the active one
ccmux config set theme tokyo-night        # switch theme
```

| Theme                  | Background     |
| :--------------------- | :------------- |
| `catppuccin-mocha`     | dark (default) |
| `catppuccin-macchiato` | dark           |
| `catppuccin-frappe`    | dark           |
| `catppuccin-latte`     | light          |
| `tokyo-night`          | dark           |
| `tokyo-night-storm`    | dark           |
| `tokyo-night-day`      | light          |
| `dracula`              | dark           |
| `gruvbox-dark`         | dark           |
| `gruvbox-light`        | light          |
| `nord`                 | dark           |
| `rose-pine`            | dark           |
| `rose-pine-moon`       | dark           |
| `rose-pine-dawn`       | light          |

For per-key tweaks, set `theme` to an object in `~/.config/ccmux/ccmux.json`: a built-in `base` plus `colors` (the 14 semantic keys) and/or `ansi` (the 16 terminal colors used to render the preview), deep-merged over the base.

```json
{
  "theme": {
    "base": "catppuccin-mocha",
    "colors": { "red": "#ff5555" },
    "ansi": { "brightBlack": "#585b70" }
  }
}
```

An unknown base name falls back to the default theme; an invalid hex value or unknown override key is dropped and the base value is kept. Each emits a warning. Run `ccmux config themes` to inspect any problems with the current config.

> [!NOTE]
> ccmux paints no background fill, so theme colors sit on your terminal's own background. The light palettes (`catppuccin-latte`, `tokyo-night-day`, `gruvbox-light`, `rose-pine-dawn`) assume a light terminal; pair them with a light background. Every other palette assumes a dark one.

### 🗂️ Multiple Claude Config Dirs

Claude Code writes session transcripts to `$CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`), so sessions from a second account (e.g. a personal login launched with `CLAUDE_CONFIG_DIR=~/.claude-personal`) land in a tree ccmux doesn't watch by default. List those dirs in `additionalClaudeConfigDirs` and a single daemon watches every `<dir>/projects` tree:

```bash
ccmux config set additionalClaudeConfigDirs '["~/.claude-personal"]'
ccmux setup --agent claude   # installs hooks into every configured dir
ccmux daemon restart
```

`~/.claude` is always watched; entries are additional config dirs (`~` paths supported), and a set `CLAUDE_CONFIG_DIR` environment variable is picked up automatically. Sessions are keyed by their globally unique session ID, so the same project opened under two accounts coexists without collision.

> [!NOTE]
> If you add a dir later, re-run `ccmux setup --agent claude`. The daemon warns at startup about any configured dir still missing hooks.

### 🚫 Excluding Repos from GitHub

ccmux asks `gh` about every repo your sessions are in: PR badges, the open PR and issue lists, and their counts. For a repo where the answer is noise or an error (a GitLab or Gitea remote, a GitHub Enterprise host `gh` is not logged in to, a mirror, an archive), list it in `github.exclude`:

```bash
ccmux config set github.exclude '["~/work/gitlab-*", "~/mirrors/**"]'
```

Each entry is a path or a glob, matched against the repo's main checkout, so one entry covers the repo and every worktree of it. `*` stays inside one directory level and `**` crosses them, so `~/work/*` is the repos directly in `~/work` and `~/work/**` is every repo below it. A plain path is that one repo, not everything under it. An entry must be absolute or start with `~/` or `**/`; there is no matching by `owner/repo`. Glob matching is case-sensitive, even on a Mac: `~/code/gitlab-*` misses `~/Code/GitLab-api`. Set `'[]'` to exclude nothing again.

For an excluded repo:

- **Sessions** still shows its sessions, without PR badges.
- **Worktrees** still lists its worktrees, which is local git. Opening the view, or running `ccmux worktree prune`, can still call `gh`: checking what is safe to remove means asking whether a branch's PR is still open.
- **PRs & issues** lists nothing for it, and an edit clears its rows from a view that is already open. It adds nothing to the counts and never causes a `~`; narrow the view to it and it says the repo is excluded.

A running daemon picks the change up by itself: at once while a picker or sidebar is open, within a couple of minutes otherwise. `ccmux config set` refuses a value it cannot use. In a hand-edited `ccmux.json`, an unusable entry is skipped and named in the daemon log (`~/.config/ccmux/ccmux.log`), and the rest still apply. If the whole file cannot be parsed (a stray comma), the error goes to the same log and a running daemon keeps the last valid list.

## 🔗 Session Matching with Hooks

For reliable session-to-pane mapping (especially with multiple sessions of the same agent in the same project), install hooks:

```bash
ccmux setup                    # Install hooks for every supported agent found on PATH
ccmux setup --agent codex      # Limit to a single agent (installs even if not on PATH)
ccmux setup --status           # Report install state without writing
ccmux setup --uninstall        # Remove hooks
```

Hooks write PID marker files under `~/.config/ccmux/session-pids/` whenever a session starts or begins its first invocation, a turn completes, or the agent asks the user to approve a tool. The daemon picks up the markers in real time via a filesystem watcher. See [`docs/architecture.md#hook-lifecycle`](./docs/architecture.md#hook-lifecycle) for the full flow (marker writes, chokidar dispatch, per-agent correlation).

Gemini CLI is tracked through process detection and terminal pattern matching, so it needs no setup.

### Claude Code

Uses Claude's native hooks in `~/.claude/settings.json` with three scripts under `~/.claude/hooks/`:

- `ccmux-session-start.sh`: writes the marker on session create/resume
- `ccmux-session-end.sh`: removes the marker
- `ccmux-state-notify.sh`: updates state on `idle_prompt` / `permission_prompt`

### Codex CLI

Uses Codex's native hooks (`~/.codex/hooks.json` plus the codex hooks feature flag in `~/.codex/config.toml`, which is `[features] codex_hooks = true` pre-0.124 and `[features] hooks = true` on 0.124+; ccmux recognizes either) with three scripts under `~/.codex/hooks/`:

- `ccmux-session-start.sh`: writes the marker when a Codex session starts
- `ccmux-stop.sh`: refreshes the marker at the end of every turn
- `ccmux-permission-request.sh`: marks the session as `waiting_permission` when the user is asked to approve a tool

Tool-approval detection (`PermissionRequest`) needs Codex >= 0.122.

Setup also adds `thread-id` to Codex's terminal title, which is how a row follows `/new`, `/fork` and `/resume`:

```toml
[tui]
terminal_title = ["activity", "thread-name", "project-name", "thread-id"] # added by ccmux
```

If you already set your own `terminal_title`, setup leaves it alone. Add `"thread-id"` to it yourself to get the same behavior. Restart open Codex sessions to pick up the change. The `thread-name` item needs Codex >= 0.154; older versions warn about it and skip it.

### Cursor CLI

Uses Cursor's native hooks (`~/.cursor/hooks.json`) with four scripts under `~/.cursor/hooks/`:

- `ccmux-session-start.sh`: writes the marker on fresh chat launch
- `ccmux-session-end.sh`: unlinks the marker when the chat ends
- `ccmux-before-submit-prompt.sh`: flips state to `working` and records the last prompt (1 KB cap)
- `ccmux-stop.sh`: refreshes state back to `idle` at turn completion

Requires `cursor-agent` >= 2026.1.16 (when the hooks feature landed).

### OpenCode

Uses OpenCode's plugin system rather than shell hooks. `ccmux setup --agent opencode` drops a single auto-discovered JS plugin at `~/.config/opencode/plugin/ccmux.js` (honors `$XDG_CONFIG_HOME`). The plugin subscribes to OpenCode's in-process event bus and writes a marker for every session on the server:

- `session.created` / `session.updated`: marker with directory + title
- `session.status` (busy/retry/idle): refreshes state to `working` or `idle`
- `message.updated` / `message.part.updated`: captures the user's last prompt (1 KB cap) into the marker (parity with Claude/Codex/Cursor)
- `permission.asked` / `permission.replied`: flips state to `waiting_permission` with the pending tool, clears back to `working` on reply
- `session.deleted`: unlinks the marker

Because one OpenCode server can host many sessions, the daemon folds all markers sharing a server PID into the single ccmux Session for the tmux pane that hosts the server. Status is worst-of (`waiting > working > idle`); `cwd` and `nativeSessionId` come from the newest-activity marker, while `pendingTool` and the attention indicator come from the newest-waiting marker.

OpenCode 2 rejects that plugin and runs its sessions in a shared background service outside your panes, so setup also installs a TUI plugin at `~/.config/opencode/plugins/ccmux/tui.js`, which runs inside each pane's OpenCode and reports the session that pane is showing (OpenCode 1 ignores it). On 2.x, setup removes the 1.x plugin instead of installing it. Notification Approve/Deny buttons are not offered on OpenCode 2 yet.

### Pi / oh-my-pi

Both use Pi's extension system rather than shell hooks (oh-my-pi, `omp`, is a hard fork of Pi that kept the extension API). `ccmux setup --agent pi` / `--agent omp` drops a single auto-discovered JS extension at `~/.pi/agent/extensions/ccmux.js` or `~/.omp/agent/extensions/ccmux.js`. The extension subscribes to the agent's lifecycle events and writes one marker per session:

- `session_start`: marker with the session id, transcript path, and cwd (fired at launch, so the marker carries full identity immediately)
- `before_agent_start`: captures the user's last prompt (1 KB cap)
- `agent_start` / `agent_end`: flips state to `working` / `idle` (these bracket one full user prompt, so the row never flickers mid-response the way per-turn events would)
- `session_shutdown`: unlinks the marker

omp additionally handles the in-place session swaps that change the session id (`session_switch` for `/new` and `/resume`, `session_branch` for `/branch` and fork): each reaps the old session's marker and seeds a fresh one for the new id, since omp mutates the session in place rather than emitting a shutdown/start pair.

Both run one session per process, so there's no server-style aggregation; the daemon correlates the marker's PID to its tmux pane via process ancestry and links `nativeSessionId`.

Approvals are where the two diverge. Unlike Pi, omp gates tool calls behind an Approve/Deny prompt, so its extension also tracks `tool_approval_requested` (flips to `waiting_permission` with the gated tool's name) and `tool_approval_resolved` (clears back to `working` once the last outstanding approval is answered; approve and deny both resume the loop). omp rows show a permission wait with Approve/Deny buttons. Pi rows show `Question` while an `ask_user_question` or `ask_question` tool is waiting for input; answer it in the Pi pane. omp emits these events only when an approval mode is configured; on its default `yolo` mode nothing is gated, and installing the ccmux extension does not change that either way.

### Antigravity CLI

Uses Antigravity's global named-hook config at `~/.gemini/config/hooks.json` with two scripts under `~/.gemini/config/hooks/`:

- `ccmux-preinvocation.sh`: creates or refreshes the marker as `working` before each model invocation
- `ccmux-stop.sh`: refreshes the marker as `idle` when the execution loop stops

Antigravity exposes no session-start hook, so a fresh idle session remains pane-tracked until its first prompt. ccmux deliberately does not install `PreToolUse`: in Antigravity v1.1.1, an empty `{}` response silently denies the tool call. Permission attention instead comes from the native permission dialog detected in pane content.

### Copilot CLI

Drops one hooks file plus its marker script into Copilot's auto-discovered `~/.copilot/hooks/` dir (`ccmux-copilot.json` and `ccmux-copilot.sh`), registering observational events only:

- `sessionStart`: writes the marker (`working` if the session launched with an initial prompt, else `idle`)
- `userPromptSubmitted`: flips the marker to `working`
- `notification`: flips to `waiting` when the payload is a permission or elicitation dialog (other notification types are ignored)
- `agentStop`: flips back to `idle`
- `sessionEnd`: removes the marker

ccmux deliberately does not install Copilot's `permissionRequest` hook: it is a deciding hook whose output can allow or deny the tool call. Permission attention is observed through `notification` instead. Copilot's `events.jsonl` is also tailed as a log source (it flushes in real time, including the mid-wait `permission.requested`), and its held-open `session.db` backs no-hooks native-id discovery.

### Matching priority (with hooks installed)

1. **Marker file** (authoritative): Direct PID/TTY/session-id/transcript from the hook, re-verified on every scan so a wrong binding heals itself
2. **Process start time**: For panes markers don't claim, ccmux correlates session timestamps with agent process start times, matching each same-directory group as a whole within a 10-minute tolerance. When two candidates are too close to call, the session is left unbound rather than guessed.

Without hooks, the daemon does not use historical session IDs to claim pane ownership. It creates pane-scoped sessions from live process + tmux discovery, then attaches agent log metadata only when it can safely tie a log to the running process.

### Sandboxes and pty wrappers

Agents launched through a **sandbox or a pty-allocating wrapper** (`nono run -- claude`, `fence`, `script -q /dev/null claude`) still get a row: the wrapper keeps the pane's terminal and moves the agent onto a pty of its own, and ccmux follows the pane's process tree down to the agent when the terminals don't match. Verified with Claude Code and pi.

This works for agents ccmux recognizes by executable name (Claude Code, pi, codex, cursor, copilot). Gemini CLI, Antigravity and oh-my-pi are also matched by a path fragment of the full command line, so a wrapper whose own arguments spell that path (`script -q /dev/null /opt/homebrew/bin/gemini`) is itself detected as the agent, on the pane's tty, and the tree is never consulted. The row still appears and still points at the right pane; its PID is the wrapper's.

Hook (native) tracking is a separate question. A sandbox must allow writes to `~/.config/ccmux` for the agent's hook to write its marker file. Denied, the row still appears and still binds to the right pane, but the authoritative per-turn hook signals are gone and status falls back to whatever the agent's own log says. For Claude that means the transcript alone, and it is worth knowing that a Claude row tracked this way gets no terminal-pattern fallback: its state changes when the transcript records the end of a turn, which can lag the visible answer on screen.

## 🧩 Custom Agents

The built-in agents are the happy path: they ship with hook integration for authoritative session matching. If you run an agent ccmux doesn't support out of the box, you can teach it one in `~/.config/ccmux/ccmux.json`. Custom agents fall back to process matching plus terminal pattern scanning (no hooks), so detection is less precise than a built-in, but it gets unsupported agents onto the board.

<details>
<summary><strong>Defining a custom agent</strong></summary>

```json
{
  "agents": {
    "myagent": {
      "processMatch": "myagent",
      "terminalRules": [
        {
          "matchAny": ["thinking...", "esc to interrupt"],
          "status": "working"
        },
        {
          "matchAll": ["approve?", "[y/n]"],
          "status": "waiting",
          "attentionType": "permission",
          "pendingTool": "Command"
        }
      ],
      "resumeCommand": "myagent resume {id}",
      "promptCommand": "{bin} '{prompt}'"
    }
  }
}
```

`promptCommand` is what `ccmux spawn --prompt` types into the new pane. It
must start an **interactive** session with the prompt submitted, not a
one-shot/print run. `{prompt}` is the prompt text and has to stay wrapped in
single quotes, because that is the quoting ccmux escapes for. ccmux reads the
template the way `sh` does and refuses it unless every `{prompt}` lands in a
real single-quoted context with the template's quotes balanced, so an unquoted
or double-quoted placeholder is rejected, and so is one whose single quotes sit
inside double quotes (`sh -c "agent '{prompt}'"`), where `'` is just an
ordinary character and the escaping would do nothing. Backticks, `$(`,
backslashes, and bash/zsh `$'...'` quoting are rejected too, and the error
names whichever one it found. The optional `{bin}`
resolves to the agent's launcher, so a wrapper binary or `executable` override
survives.

You can also override built-in agent settings by using the agent's name as the key (e.g., `"claude"`, `"codex"`). An override of `notificationActions` (the notification button/reply keystroke map) **replaces the whole map**, it is not merged key by key; it also controls the reply surfaces (`replyOnQuestion`, `replyOnFinished`, `permissionReplyPrelude`, the `plan*` keys, and the `unsafeReplyPattern` reply guard, written as a regex string like `readyPattern`), so any key you leave out is dropped rather than inherited from the built-in default. Copy across every key you still want when you override it. The one exception is `unsafeReplyPattern`: it is carried forward from the built-in as a safety default even when your override omits it, so a partial override can't accidentally re-enable unapproved shell execution through a reply. To disable it on purpose, set an explicit never-match pattern (e.g. `"/(?!x)x/"`). `approvalKeysVerifiedThroughMajor` carries forward the same way: it is the newest major version of the agent whose prompt the `approve`/`deny` keys were verified on (OpenCode's is `1`), and sessions on a newer or unresolved version get no Approve/Deny buttons. Set a larger number only once you have checked your keys against that version's prompt.

| Field                 | Required | Description                                                                         |
| :-------------------- | :------- | :---------------------------------------------------------------------------------- |
| `processMatch`        | Yes\*    | Regex to match the process executable                                               |
| `commandPatterns`     | No       | Additional regex patterns to match full commands                                    |
| `terminalRules`       | No       | Ordered terminal matching rules                                                     |
| `versionCommand`      | No       | Command to get agent version                                                        |
| `versionPatterns`     | No       | Regex patterns to extract version from output                                       |
| `resumeCommand`       | No       | Command template for restarting (`{id}` placeholder)                                |
| `promptCommand`       | No       | Command template for `spawn --prompt` (`{prompt}` placeholder, single-quoted)       |
| `forkCommand`         | No       | Command template for Fork / `spawn --fork` (`{path}` single-quoted, or `{id}`)      |
| `interrupt`           | No       | `{ keys }` tmux keys that stop a running turn (`i`); without it `i` skips the agent  |
| `sessionFilePattern`  | No       | Regex to extract session ID from log filenames                                      |
| `executable`          | No       | Command used to launch the agent (defaults to key)                                  |
| `hooks`               | No       | `{ type }` (built-in override only; internal)                                       |
| `notificationActions` | No       | Notification button/reply keystroke map (built-in override only; whole-map replace) |

\* Required for new agents; optional when overriding built-in agents.

Invoke-related fields (`invokeMode`, `errorRules`, `readyPattern`) are documented in [`docs/invoke.md`](docs/invoke.md).

Each `terminalRules` entry must define exactly one matcher:

- `matchAny`: matches when any string is present in the last 30 lines on screen (case-insensitive)
- `matchAll`: matches only when every string is present in the last 30 lines on screen (case-insensitive)

Only the visible screen is checked, never scrollback, so a prompt that has scrolled away stops matching.

Rules are evaluated top-to-bottom, and the first match wins. This lets you express broad "working" prompts and more specific multi-line waiting prompts without detector-specific logic.

</details>

## 🔌 Non-default tmux Server

By default every tmux call resolves ambiently: `$TMUX` when ccmux runs inside tmux, tmux's default socket otherwise. That breaks when your agents live on a named server (`tmux -L work`) but the daemon was auto-started from a plain login shell, which lands it on the default socket. It scans a server with no panes on it, finds nothing, and the board sits empty.

Name the server explicitly, by config or environment:

```bash
ccmux config set tmuxSocket work           # a label -> tmux -L work
ccmux config set tmuxSocket /tmp/my.sock   # a path  -> tmux -S /tmp/my.sock
ccmux daemon restart

export CCMUX_TMUX_SOCKET=work              # same thing, per shell (wins over the config key)
```

There is also a convenience flag for an explicitly started daemon:

```bash
ccmux daemon start -b --label work
ccmux daemon start -b --socket /tmp/my.sock
ccmux daemon status                        # prints the socket the running daemon tracks
```

A leading `/` means a socket path, anything else a label. Environment and config are the primary interface because the daemon is usually auto-started for you (it inherits your environment, so both reach it); the flag only applies to a `ccmux daemon start` you run yourself.

After an upgrade you do not need to restart the daemon by hand: the next ccmux command notices the running daemon is on an older build and replaces it, as long as it has no running invocations or queued handoffs (a busy daemon is kept, with a one-line warning). When that daemon was from an older version, the command that replaces it, `ccmux daemon restart` included, also restarts your open sidebars in place; a failure there goes to `~/.config/ccmux/ccmux.log`. A daemon started from a different checkout on the same version is left alone; switch with `ccmux daemon restart`. `ccmux daemon status` shows both builds.

Inside tmux, the client half of ccmux ignores the setting and uses the server you are attached to; the daemon always honors it, which is the point of the setting.

> [!NOTE]
> ccmux tracks exactly one tmux server. Pane ids (`%3`) are unique only within a server, and the daemon's marker directory and log watchers are process-global, so running two daemons against two servers is unsupported.

When the configured server cannot be reached, the picker, the sidebar, and `ccmux show` say so and name the socket (`tmux server unreachable at /private/tmp/tmux-501/work`) instead of reporting an empty session list.

If the socket file was deleted while tmux kept running (your attached terminal still works, but nothing new can connect), they also print the command that brings it back, for example `mkdir -p -m 700 /private/tmp/tmux-501 && kill -USR1 19086`. SIGUSR1 tells the tmux server to recreate its socket; ccmux only suggests it and never signals the server itself.

## 🌐 Remote / SSH

ccmux tracks the sessions on the machine where it runs, so for a remote devbox, run everything there: install ccmux, tmux, and your agents on the remote host, run `ccmux setup`, and attach over SSH. Detection, hooks, the picker, and the sidebar all work at full fidelity because nothing crosses the SSH boundary; your terminal is just the window into it.

The one piece that doesn't follow automatically is desktop notifications: the remote daemon has no desktop to deliver to. The `osc` [notification backend](#notifications) covers this by writing a notification escape sequence into the session's tmux pane, so it rides the terminal stream, SSH included, and renders as a banner in the emulator you're sitting in front of. Opt-in only (never picked by `auto`) and informational only: no buttons, reply, sound, or retraction, and paneless background sessions are skipped. Kitty clients get OSC 99, everything else OSC 9 (`title: body`); supported by Ghostty, iTerm2, and WezTerm (OSC 9) and Kitty (OSC 99), silently ignored by Apple Terminal and Alacritty.

```bash
# on the remote host
ccmux config set notifications.enabled true
ccmux config set notifications.backend osc
tmux set -g allow-passthrough all # add to tmux.conf to persist
ccmux notify                      # test: a banner should appear locally
```

Use `all` rather than `on`: at `on`, tmux only forwards passthrough sequences from visible panes, and the agent that needs your attention is usually in a window you're not looking at.

Nested tmux (a local tmux, SSH, then a remote tmux where ccmux runs) is detected automatically: the escape is wrapped twice so it survives both layers. Both tmux instances need `allow-passthrough all` (with `on`, the outer tmux drops the sequence whenever the SSH pane sits in a background local window), and ccmux can only verify the one it runs under, so set it on the local side too. A Kitty terminal behind an outer tmux receives the plain OSC 9 form, since Kitty can't be detected through that outer tmux; the banner still appears, just without per-session grouping.

## 🏗️ Architecture

ccmux has three layers: agents running in tmux panes, a background daemon that observes them, and clients (TUI + CLI utilities) that consume daemon state over HTTP/SSE.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/system-overview-dark.svg">
  <img alt="ccmux system overview" src="./docs/system-overview-light.svg">
</picture>

The daemon merges three signals into one session state: log parsing for agents that write JSONL transcripts, terminal pattern matching for agents that don't, and PID marker files written by hook adapters for authoritative session-to-pane mapping. It exposes a local HTTP API with SSE streaming on port 2269. The TUI connects as an SSE client and renders state reactively using Solid.js via the [@opentui/solid](https://github.com/anomalyco/opentui) framework.

For deeper internals (status detection cascade, session-to-pane binding, hook event lifecycle, PR enrichment, background agents, code map), see [`docs/architecture.md`](./docs/architecture.md). Per-agent hook quirks and the agent-owned files ccmux reads are in [`docs/agent-adapters.md`](./docs/agent-adapters.md).

<details>
<summary><strong>Session states</strong></summary>

| State       | Meaning                                                 |
| :---------- | :------------------------------------------------------ |
| **idle**    | Waiting for user input                                  |
| **working** | Processing (thinking, running tools, subagents)         |
| **waiting** | Needs attention: permission, plan approval, or question |

The status machine derives state from JSONL log entries, tracks pending tool IDs for parallel tool calls, and checks process liveness to detect crashed sessions.

</details>

## 🔧 Development

```bash
bun install              # Install dependencies
bun run dev              # Run with --watch
bun run typecheck        # Type check
bun test                 # Run tests
bun run build            # Bundle to dist/index.js (consumed by the launcher)
```

### Performance Profiling

Set `CCMUX_PERF=1` to enable performance instrumentation:

```bash
CCMUX_PERF=1 ccmux picker 2>/tmp/ccmux-perf.log
```

This outputs a startup waterfall and periodic runtime stats (FPS, memo recomputes, active timers) to stderr.

## 📄 License

MIT
