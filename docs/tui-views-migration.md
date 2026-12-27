# TUI key migration: Sessions · Worktrees · PRs & issues

The picker now has three persistent views: Sessions, Worktrees, and PRs & issues. `h`/`l` cycle them. The sidebar keeps compact `W`/`N` overlays without a strip: there `h`/`l` move between the Worktrees and PRs & issues panels and `h` returns to Sessions, and on the sidebar's Sessions list they do nothing.

Sessions always lists every session, in every repo. Worktrees and PRs & issues share one repo filter:

- `W` and `N` open Worktrees or PRs & issues on the cursor row's repo, including when that view is already open. On a row with no repo they open all repos and say so.
- `h`/`l` or a click on a tab opens the next view on all repos from Sessions, and keeps the filter between the other two.
- `s` flips between the cursor row's repo and all repos. It does nothing on Sessions.
- Going back to Sessions ends the filter.

`/` searches in every view, Worktrees included, and inside the repo filter when one is on. While its input is open every letter is text, so `x` or `s` typed there never runs a shortcut; Esc clears it and gives the keys back.

While narrowed, the strip ends with `scope: <repo>`, the repo's header reads `orbit-web (4 of 18)`, the footer offers `s all repos`, and the sidebar's overlay titles name the repo (`Worktrees · orbit-web`).

To see only sessions, `ccmux config set showTabs false` takes the picker's row of tabs away the next time it opens and gives the list its line. `h`/`l` then do nothing in any picker view (the sidebar is unchanged); `W`, `N` and the `:` palette still open the other two views and `q` leaves them. Those views say what they are on the first line, as in the sidebar (`Worktrees · orbit-web`), and `s` still flips the repo filter. On Sessions the line returns only while it has a signal to show: the connection, a degraded daemon, invokes, marks, hide-idle or a search that hides rows.

| Previously                                  | Now                                                           |
| ------------------------------------------- | ------------------------------------------------------------- |
| Sessions: `h`/`l` or Space collapse groups  | Enter on a header collapses it; `zm`/`zr` collapse/expand all |
| Worktrees: `h`/`l` switch Worktrees/PR tabs | Cycle the three views; PRs and issues share one               |
| Worktrees: Tab changes scope                | `s` flips the repo filter; Tab focuses the preview            |
| Worktrees/Source picker: `r` refreshes      | `R` refreshes; `r` restarts the attached session              |
| Worktrees: `n` opens the Source picker      | `N` opens PRs & issues; `n` creates a session here            |
| Worktrees: `d` reviews the branch           | `d` reviews uncommitted work; `D` reviews branch vs base      |
| Worktrees: `D` consents to dirty deletion   | Dirty deletion is a Y/N question during removal confirmation  |
| Sessions: `o` opens the PR on GitHub        | `O` opens it; `o` shows or hides ordinary tmux sessions       |

Worktrees keeps each repo's removable worktrees together below the others, under a `─ removable (N) ───` line, as 1.4 did under `├─ removable · N`. Rows have no checkboxes now: a mark is the `✓` in the number column. The group appears once removal classification has arrived, and `a` marks exactly the rows in it.

Space marks a row or a header's group in every view. `a` marks all visible rows (in Worktrees, the removable ones); `A` clears marks. `x` kills/removes marked rows, otherwise the cursor row or header's group (in Worktrees, that repo's removable rows; a hand-marked row that cannot go refuses the whole removal). `X` kills the sessions the current view shows: on Sessions that is every repo, so its confirmation leads with the count, and in the other two views the attached sessions. Collapsed groups are excluded from `X` in all three views. The confirmation freezes its target set; it never grows to sessions that arrive afterward. PRs & issues keeps explicitly marked sources selected when their groups collapse. A search keeps the marks it hides without acting on them. Marks replace the row number with `✓` and end when the session is removed; a reused ID does not inherit a mark. Worktree rows stay one line; confirmation discloses the dirty files, ignored files and sessions that would be lost, wrapping those consequences at sidebar width.

`?` is scrollable and generated from the action registry. `headerFacts.pr` defaults on; set it to false to hide header/session PR badges and stop background source polling. GitHub unavailability stays silent in the strip and headers until a lookup has succeeded; only a later failure marks a cached value stale. A repo with no remote is an answer, not a failure: it shows no error and no `~`, and PRs & issues says it has no GitHub remote only when narrowed to it or when no repo there has one. A remote on a host `gh` does not know is still a failure. PRs & issues still loads sources when opened.

PRs & issues also keeps one-line rows. Compact `CI ✓`/`CI ✗`/`CI ◐` marks show checks; `changes` means changes requested in review. Draft, labels and branch follow, with author and age where space permits. The sidebar now includes the index so marks remain visible. Session row identity and the needs attention band remain available in every `b` grouping.

Every view has a preview beside its list (`P` toggles it; it opens on its own at 140+ columns). `Tab` focuses it: in Sessions keys go to the pane, in Worktrees and PRs & issues focus scrolls (`j`/`k`, `Ctrl+D`/`Ctrl+U`, `g`/`G`). `:` opens a fuzzy palette over every action in the current view, including the few with no key (group by a specific mode, copy the session id, open the transcript in `$PAGER`).

The footer now teaches only the everyday keys and ends in `: more`. `N`, `W`, `R`, `d`/`D` and `P` are unchanged as keys and listed in `?` and `:`; `space mark` appears on the Worktrees footer only, as does `a mark removable` while the list has something removable, and `b group:<mode>` stays, at the lowest rank, as the one place the grouping is named.
