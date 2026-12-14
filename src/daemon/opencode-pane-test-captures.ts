/**
 * Panes captured (`tmux capture-pane -p`) from a real OpenCode 1.19.6 at
 * 140x40 with its right-hand sidebar open (OpenCode shows it on terminals
 * wider than 120 columns), in a checkout whose long cwd and branch wrap the
 * sidebar's last line onto the row of the composer's `╹▀▀▀` bottom edge.
 * Trailing blanks are trimmed and the sandbox path renamed; nothing else is
 * changed.
 */

/** Idle after a finished answer that has a standalone `────` rule and quotes
 *  the `esc interrupt` control. The sidebar's `for-the-sidebar-check` shares
 *  the edge row, and the idle status rows under it carry no control. */
export const OPENCODE_SIDEBAR_IDLE = `     + Thought: 1.5s                                                                                Lighthouse keeper short story

     ────────────────                                                                               Context
     Press esc interrupt to stop a long run.                                                        8,885 tokens
     done (L idle)                                                                                  4% used
                                                                                                    $0.00 spent
     ▣  Build · DeepSeek V4.1 Flash Free · 3.6s
                                                                                                    LSP
  ┃                                                                                                 LSPs are disabled
  ┃  Reply with exactly twelve lines and nothing else, no markdown, no code block, no blank
  ┃  lines. Line 1 is eight box-drawing dashes: ────────  Line 2: Press esc interrupt to stop a
  ┃  long run.  Lines 3 to 12: the words "filler line" followed by the line number. (L12-1)
  ┃

     + Thought: 1.8s

     ────────────────
     Press esc interrupt to stop a long run.
     filler line 3
     filler line 4
     filler line 5                                                                                    ⬖ Getting started                ✕
     filler line 6
     filler line 7                                                                                      OpenCode includes free models
     filler line 8                                                                                      so you can start immediately.
     filler line 9
     filler line 10                                                                                     Connect from 75+ providers to
     filler line 11                                                                                     use other models, including
     filler line 12                                                                                     Claude, GPT, Gemini etc

     ▣  Build · DeepSeek V4.1 Flash Free · 3.4s                                                         Connect provider        /connect

  ┃
  ┃                                                                                                 /tmp/proj1-workspace-with-a-
  ┃                                                                                                 deliberately-long-directory-name-for-
  ┃  Build · DeepSeek V4.1 Flash Free OpenCode                                                      wrap:feature/another-long-branch-name-
  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀    for-the-sidebar-check
   /tmp/proj1-workspace-with-a-deliberately-long-directory-name-for-   8.9K (4%) ctrl+p commands
   wrap                                                                                             • OpenCode 1.19.6
`;

/** Mid-turn: the control is under the edge, which here has its row to itself
 *  (the working status row is one line, so the sidebar ends above it). */
export const OPENCODE_SIDEBAR_WORKING = `  ┃                                                                                                 Lighthouse keeper short story
  ┃  Without using any tools or markdown, write a 1500-word short story about a lighthouse
  ┃  keeper as plain paragraphs. (L1)                                                               Context
  ┃                                                                                                 0 tokens
                                                                                                    0% used
     ▣  Build · DeepSeek V4.1 Flash Free                                                            $0.00 spent

                                                                                                    LSP
                                                                                                    LSPs are disabled











                                                                                                      ⬖ Getting started                ✕

                                                                                                        OpenCode includes free models
                                                                                                        so you can start immediately.

                                                                                                        Connect from 75+ providers to
                                                                                                        use other models, including
                                                                                                        Claude, GPT, Gemini etc

                                                                                                        Connect provider        /connect


  ┃                                                                                                 /tmp/proj1-workspace-with-a-
  ┃                                                                                                 deliberately-long-directory-name-for-
  ┃                                                                                                 wrap:feature/another-long-branch-name-
  ┃  Build · DeepSeek V4.1 Flash Free OpenCode                                                      for-the-sidebar-check
  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀
   ⬝⬝⬝⬝⬝⬝⬝⬝  esc interrupt                                           tab agents  ctrl+p commands    • OpenCode 1.19.6
`;
