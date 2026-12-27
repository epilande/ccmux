# Upgrading from 1.4 to 1.5: keys and views

The first picker you open after upgrading shows the short version of this page once. <kbd>Enter</kbd>, <kbd>Esc</kbd>, <kbd>q</kbd> or a click dismisses it for good, and a new install never sees it.

## Bring back most of the 1.4 look

```bash
ccmux config set showTabs false       # no row of view tabs
ccmux config set columnHeader never   # no column names above the list
```

Both apply to the picker the next time it opens. They change the look, not the keys: `Space` still marks, and with the tabs off `h`/`l` do nothing rather than collapsing groups.

## Keys that changed

"Nothing" means the key had no effect there in 1.4. The tables compare v1.4.8 with 1.5.

### Sessions list

| Key                 | 1.4                                                           | 1.5                                                                                               |
| ------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `Space`             | Collapse or expand the group, on a header                     | Mark the row, or the header's whole group                                                         |
| `Enter` on a header | Collapse or expand the group                                  | The same, and now the only key for one group                                                      |
| `h`                 | Collapse the group (from a session too)                       | Previous view. Nothing in the sidebar or with `showTabs` off                                      |
| `l`                 | Expand the group, or step into it                             | Next view. Nothing in the sidebar or with `showTabs` off                                          |
| `x`                 | Kill the session or the header's group                        | The marked rows when there are any, otherwise the same                                            |
| `X`                 | Kill every session but background agents, listed or not       | Kill only the sessions listed, background agents included: not those in collapsed groups or hidden by `f` or a search |
| `r`                 | Restart the session                                           | The marked rows when there are any, otherwise the same                                            |
| `R`                 | Reconnect to the daemon                                       | Reconnect, and refresh the GitHub and worktree facts                                              |
| `W`                 | Open the Worktrees panel                                      | Open the Worktrees view on this repo                                                              |
| `N`                 | Open the Start work list                                      | Open the PRs & issues view on this repo                                                           |
| `W`, `n` on `needs attention` or the `sessions` header | Nothing                    | `W` opens Worktrees on all repos, `n` opens the new-session dialog                                |
| `Tab`               | Focus the preview, only on a row with a pane                  | The same, and on a header or a row with no pane it focuses the preview to scroll it               |
| `Shift+Tab` in a focused preview | Leave the preview                                | Sent to the agent (Claude's mode switch). `Tab` or `Esc` leaves                                    |
| `Ctrl+N`/`Ctrl+P` in a focused preview | Next or previous line, headers included    | Next or previous session that has a pane                                                          |

### Worktrees

| Key                | 1.4 panel                                                     | 1.5 view                                                                                     |
| ------------------ | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `h` / `l`          | Switch between its Worktrees and PRs tabs                     | Previous / next view. PRs moved to PRs & issues                                              |
| `←` / `→`          | The same as `h` / `l`                                         | Nothing                                                                                      |
| `Tab`              | Switch between this repo and all repos                        | Focus the preview. `s` switches repos                                                        |
| `Space`            | Select a removable worktree                                   | Mark any row, or a header's group. `x` refuses marks it cannot remove                        |
| `a`                | Select the removable worktrees that are clean and have no agent | Mark every removable worktree                                                              |
| `A`                | The same as `a`                                               | Clear marks                                                                                  |
| `x`                | Remove the selection, or the row                              | Remove the marked rows, otherwise the row or the header's removable rows                     |
| `X`                | The same as `x`                                               | Kill the sessions attached to the listed worktrees                                           |
| `d`                | Review the branch against its base                            | Review uncommitted work                                                                      |
| `D`                | Include a worktree with uncommitted work in the removal       | Review the branch against its base. Removal asks about uncommitted work with a Y/N question  |
| `Ctrl+D`           | The same as `d`                                               | Scroll the preview down. Nothing with no preview                                             |
| `Alt+H` / `Alt+L`  | The same as `h` / `l`                                         | Resize the preview. Nothing with no preview                                                  |
| `n`                | Open the Start work list                                      | New session in this worktree. `N` opens PRs & issues                                         |
| `Ctrl+N`           | The same as `n`                                               | Next row                                                                                     |
| `r`                | Refresh                                                       | Restart the attached session                                                                 |
| `R`                | The same as `r`                                               | Refresh                                                                                      |

### PRs & issues (the Start work list in 1.4)

| Key       | 1.4     | 1.5                                          |
| --------- | ------- | -------------------------------------------- |
| `r`       | Refresh | Restart the session on this row's checkout   |
| `R`       | Refresh | Refresh                                      |
| `q` / `Esc` | Back to Worktrees when opened from there, otherwise Sessions | Sessions, wherever it was opened from |

## New keys

| Key               | Where                    | What it does                                                         |
| ----------------- | ------------------------ | -------------------------------------------------------------------- |
| `a` / `A`         | Sessions, PRs & issues   | Mark every listed row / clear marks                                  |
| `V`               | Sessions                 | Mark a range with `j`/`k`; `V` or `Esc` ends it and keeps the marks  |
| `i`               | Sessions                 | Interrupt the running turn                                           |
| `e`               | Sessions                 | Rename or merge a group                                              |
| `O`               | Sessions                 | Open the PR on GitHub                                                |
| `o`               | PRs & issues             | Open the PR or issue on GitHub (Worktrees already had it)            |
| `o`               | Sessions                 | Show or hide the tmux sessions with no agent in them                 |
| `:`               | Every picker view        | Command palette                                                      |
| `s`               | Worktrees, PRs & issues  | This repo / all repos                                                |
| `h` / `l`         | PRs & issues             | Previous / next view                                                 |
| `W` / `N`         | Worktrees, PRs & issues  | Open that view on the row's repo                                     |
| `Space`           | PRs & issues             | Mark the row, or a header's group                                    |
| `x` / `X`         | PRs & issues             | Kill the sessions on the marked rows or this one / on every row      |
| `n`               | PRs & issues             | New session here                                                     |
| `d` / `D`         | PRs & issues             | Review uncommitted work / the branch, on a checked-out row           |
| `y`               | PRs & issues             | Copy the URL                                                         |
| `Tab`             | PRs & issues             | Focus the preview to scroll it                                       |
| `/`               | Worktrees                | Search                                                               |
| `Enter` on a header | Worktrees, PRs & issues | Collapse or expand that repo                                        |
| `gg` / `G`, `1`-`9`, `-` / `=`, `zm` / `zr`, `P`, `Ctrl+U`, `?` | Worktrees, PRs & issues | What they do on Sessions |
| `Ctrl+P`          | Worktrees                | Previous row (PRs & issues already had it)                           |
| `Ctrl+D`, `Alt+H` / `Alt+L` | PRs & issues   | What they do on Sessions (Worktrees already had them, see above)     |

## Keys that did not change

On Sessions: `j`/`k` and the arrows, `Ctrl+N`/`Ctrl+P`, `gg`/`G`, `1`-`9`, `/`, `m`, `y`, `n` on a row, `f`, `F`, `p`, `b`, `d`/`D`, `P`, `Ctrl+D`/`Ctrl+U`, `Alt+H`/`Alt+L`, `J`/`K`, `<`/`>`, `-`/`=`, `zm`/`zr`, `?`, `q`/`Esc`. In Worktrees, `Enter`, `y`, `o` and `q`/`Esc`. In PRs & issues, `Enter` and `/`. The new-session, Copy and handoff dialogs and the row menus keep all of theirs.

## The three views

The picker now has three persistent views: Sessions, Worktrees, and PRs & issues. `h`/`l` cycle them. The sidebar keeps compact `W`/`N` overlays without a strip: there `l` moves between the Worktrees and PRs & issues panels and `h` returns to Sessions, and on the sidebar's Sessions list they do nothing.

Sessions always lists every session, in every repo. Worktrees and PRs & issues share one repo filter:

- `W` and `N` open Worktrees or PRs & issues on the cursor row's repo, including when that view is already open. On a row with no repo they open all repos and say so.
- `h`/`l` or a click on a tab opens the next view on all repos from Sessions, and keeps the filter between the other two.
- `s` flips between the cursor row's repo and all repos. It does nothing on Sessions.
- Going back to Sessions ends the filter.

`/` searches in every view, Worktrees included, and inside the repo filter when one is on. While its input is open every letter is text, so `x` or `s` typed there never runs a shortcut; Esc clears it and gives the keys back.

While narrowed, the strip ends with `scope: <repo>`, the repo's header reads `orbit-web (4 of 18)`, the footer offers `s all repos`, and the sidebar's overlay titles name the repo (`Worktrees · orbit-web`).

To see only sessions, `ccmux config set showTabs false` takes the picker's row of tabs away the next time it opens and gives the list its line. `h`/`l` then do nothing in any picker view (the sidebar is unchanged); `W`, `N` and the `:` palette still open the other two views and `q` leaves them. Those views say what they are on the first line, as in the sidebar (`Worktrees · orbit-web`), and `s` still flips the repo filter. On Sessions the line returns only while it has a signal to show: the connection, a degraded daemon, invokes, marks, hide-idle or a search that hides rows.

Worktrees keeps each repo's removable worktrees together below the others, under a `─ removable (N) ───` line, as 1.4 did under `├─ removable · N`. Rows have no checkboxes now: a mark is the `✓` in the number column. The group appears once removal classification has arrived, and `a` marks exactly the rows in it.

Space marks a row or a header's group in every view. `a` marks all visible rows (in Worktrees, the removable ones); `A` clears marks. `x` kills/removes marked rows, otherwise the cursor row or header's group (in Worktrees, that repo's removable rows; a hand-marked row that cannot go refuses the whole removal). `X` kills the sessions the current view shows: on Sessions that is every repo, so its confirmation leads with the count, and in the other two views the attached sessions. Collapsed groups are excluded from `X` in all three views. The confirmation freezes its target set; it never grows to sessions that arrive afterward. PRs & issues keeps explicitly marked sources selected when their groups collapse. A search keeps the marks it hides without acting on them. Marks replace the row number with `✓` and end when the session is removed; a reused ID does not inherit a mark. Worktree rows stay one line; confirmation discloses the dirty files, ignored files and sessions that would be lost, wrapping those consequences at sidebar width.

`?` is scrollable and generated from the action registry. `headerFacts.pr` defaults on; set it to false to hide header/session PR badges and stop background source polling. GitHub unavailability stays silent in the strip and headers until a lookup has succeeded; only a later failure marks a cached value stale. A repo with no remote is an answer, not a failure: it shows no error and no `~`, and PRs & issues says it has no GitHub remote only when narrowed to it or when no repo there has one. A remote on a host `gh` does not know is still a failure. PRs & issues still loads sources when opened.

PRs & issues also keeps one-line rows. Compact `CI ✓`/`CI ✗`/`CI ◐` marks show checks; `changes` means changes requested in review. Draft, labels and branch follow, with author and age where space permits. The sidebar now includes the index so marks remain visible. Session row identity and the needs attention band remain available in every `b` grouping.

Every view has a preview beside its list (`P` toggles it; it opens on its own at 140+ columns). `Tab` focuses it: in Sessions keys go to the pane, in Worktrees and PRs & issues focus scrolls (`j`/`k`, `Ctrl+D`/`Ctrl+U`, `g`/`G`). `:` opens a fuzzy palette over every action in the current view, including the few with no key (group by a specific mode, copy the session id, open the transcript in `$PAGER`).

The footer now teaches only the everyday keys and ends in `: more`. `N`, `W`, `R`, `d`/`D` and `P` are unchanged as keys and listed in `?` and `:`; `space mark` appears on the Worktrees footer only, as does `a mark removable` while the list has something removable, and `b group:<mode>` stays, at the lowest rank, as the one place the grouping is named.
