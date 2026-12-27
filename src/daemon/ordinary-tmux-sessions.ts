import type { OrdinaryTmuxSession, TmuxPane } from "../types";

/**
 * The tmux sessions with no agent in any pane, one entry per session, sorted
 * by name.
 *
 * `agentPaneIds` is every pane an agent is known to be in. Matched by pane id
 * rather than by the session name on the agent's own pane: a window linked
 * into two sessions (or a grouped session's shared windows) is listed once
 * under each, and both of them contain the agent.
 */
export function findOrdinaryTmuxSessions(
  panes: readonly TmuxPane[],
  agentPaneIds: ReadonlySet<string>,
): OrdinaryTmuxSession[] {
  const names = new Map<string, string>();
  const withAgent = new Set<string>();
  for (const pane of panes) {
    if (!pane.sessionId) continue;
    names.set(pane.sessionId, pane.sessionName);
    if (agentPaneIds.has(pane.paneId)) withAgent.add(pane.sessionId);
  }
  return [...names]
    .filter(([id]) => !withAgent.has(id))
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
