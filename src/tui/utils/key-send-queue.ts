import type { ForwardedKey } from "./tmux-keys";

/**
 * Sends forwarded keys one at a time, in the order they were typed. Each send
 * is its own `tmux send-keys` process, and processes started together finish
 * in any order, so the next one starts only once the last has settled.
 *
 * The pane is fixed when the key is queued, so moving or ending the focus
 * cannot redirect a key. A send that fails is skipped, never retried. With no
 * send in progress, a key is sent before this returns.
 */
export function createKeySendQueue(
  send: (pane: string, key: ForwardedKey) => Promise<unknown>,
): (pane: string, key: ForwardedKey) => void {
  const queue: { pane: string; key: ForwardedKey }[] = [];
  let draining = false;

  async function drain(): Promise<void> {
    draining = true;
    for (let next = queue.shift(); next; next = queue.shift()) {
      try {
        await send(next.pane, next.key);
      } catch {
        // One lost key must not hold up the ones typed after it.
      }
    }
    draining = false;
  }

  return (pane, key) => {
    queue.push({ pane, key });
    if (!draining) void drain();
  };
}
