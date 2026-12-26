import { closeSync, mkdirSync, openSync, readdirSync } from "fs";
import { join } from "path";
import { CCMUX_DIR } from "./config";

/**
 * Its presence means the 1.4 to 1.5 notice is settled: dismissed here, or
 * never due because ccmux was first installed at 1.5.
 *
 * A file of its own rather than a key in `state.json`. That file is an
 * unlocked read-modify-write shared by every picker, every sidebar and the
 * daemon, so another writer can drop a key it read before we wrote it, and a
 * dropped key here would bring back a notice the user already dismissed.
 */
export const UPGRADE_NOTICE_MARKER = "upgrade-notice-1.5";

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Synchronous, because the one-shot picker can exit on the very next key. */
export function settleUpgradeNotice(dir: string = CCMUX_DIR): void {
  try {
    mkdirSync(dir, { recursive: true });
    closeSync(openSync(join(dir, UPGRADE_NOTICE_MARKER), "a"));
  } catch {
    // An unwritable dir costs a repeated notice, never the command.
  }
}

/**
 * Settle the notice for a brand-new install: nothing in ccmux's dir yet.
 *
 * Runs ahead of every command, not only the picker. The daemon creates
 * `state.json` and `ccmux config set` creates `ccmux.json`, so by the first
 * picker those files exist on a fresh install too and prove nothing.
 */
export function settleFreshInstall(dir: string = CCMUX_DIR): void {
  if (entries(dir).length === 0) settleUpgradeNotice(dir);
}

/** Whether this is an install from before 1.5 that has not dismissed it. */
export function upgradeNoticeDue(dir: string = CCMUX_DIR): boolean {
  const found = entries(dir);
  return found.length > 0 && !found.includes(UPGRADE_NOTICE_MARKER);
}
