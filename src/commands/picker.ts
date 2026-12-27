import { Command } from "commander";
import { defaultReconcileDeps, probeDaemon, settleDaemon } from "./shared";
import { getPreferences } from "../lib/preferences";
import { getUIState, resolvePromptDisplay } from "../lib/state";
import {
  VALID_ICON_STYLES,
  isValidIconStyle,
  type IconStyle,
} from "../lib/icons";
import { markStartup } from "../lib/startup-timing";
import { claimOwnPane } from "../lib/pane-role";
import { setPinnedTmuxClientTty } from "../lib/tmux-client";
import { forkableAgentNames } from "../lib/agents";
import { settleUpgradeNotice, upgradeNoticeDue } from "../lib/upgrade-notice";

/**
 * Resolves the effective `persistent` setting from CLI flag and config,
 * in that precedence order: CLI flag (either `--persistent` or
 * `--no-persistent`) > config value > default (false).
 */
export function resolvePersistent(
  cliPersistent: boolean | undefined,
  configPersistent: boolean | undefined,
): boolean {
  return cliPersistent ?? configPersistent ?? false;
}

export function createPickerCommand(): Command {
  return new Command("picker")
    .description("Launch the TUI session picker")
    .option("--preview", "Show preview panel")
    .option("--no-preview", "Hide preview panel")
    .option("--icons <style>", "Icon style: none, emoji, nerdfont, dot")
    .option("--persistent", "Keep picker open after switching sessions")
    .option("--no-persistent", "Close picker after switching sessions")
    .option(
      "--client-tty <tty>",
      "tmux client tty to act on (passed by the --client-tty popup binding, see README)",
    )
    .action(
      async (options: {
        preview?: boolean;
        icons?: string;
        persistent?: boolean;
        clientTty?: string;
      }) => {
        markStartup("cli_parse");

        // Before anything can switch a client. The value is validated where it
        // is consumed, not here: a malformed one must be refused with a toast
        // the user can act on, never silently replaced by tmux's guess.
        setPinnedTmuxClientTty(options.clientTty);

        if (options.icons && !isValidIconStyle(options.icons)) {
          console.error(
            `Invalid icon style: ${options.icons}. Valid styles: ${VALID_ICON_STYLES.join(", ")}`,
          );
          process.exit(1);
        }

        // Run daemon probe, config loading, and TUI import in parallel. The
        // probe has no side effects; starting or replacing the daemon waits
        // for the join below.
        const reconcileDeps = defaultReconcileDeps({
          log: (line) => console.log(line),
        });
        const [daemonProbe, prefs, uiState, tui] = await Promise.all([
          probeDaemon(reconcileDeps),
          getPreferences(),
          getUIState(),
          import("../tui"),
        ]);
        markStartup("parallel_init");

        await settleDaemon(daemonProbe, reconcileDeps);
        markStartup("daemon_ready");

        // Undefined when nobody chose: the store then opens the preview on a
        // terminal at least PREVIEW_AUTO_MIN_WIDTH columns wide.
        const showPreview =
          options.preview ?? uiState.showPreview ?? prefs.showPreview;
        const iconStyle =
          (options.icons as IconStyle) ?? prefs.iconStyle ?? "dot";
        // State file takes precedence over prefs for previewWidth
        const previewWidth = uiState.previewWidth ?? prefs.previewWidth;
        const persistent = resolvePersistent(
          options.persistent,
          prefs.persistent,
        );

        // Mark persistent picker panes so the daemon ignores them for active-pane tracking
        if (persistent) void claimOwnPane("picker");

        await tui.launchTUI({
          initialPreview: showPreview,
          showTabs: prefs.showTabs,
          iconStyle,
          previewWidth,
          columns: prefs.columns,
          promptLines: prefs.promptLines,
          breakpoints: prefs.breakpoints,
          ageFadeAfter: prefs.ageFade?.after,
          columnHeader: prefs.columnHeader,
          attentionBand: prefs.attentionBand,
          searchPaneContent: prefs.searchPaneContent,
          searchPaneLines: prefs.searchPaneLines,
          searchTranscript: prefs.searchTranscript,
          groupBy: uiState.groupBy ?? prefs.groupBy,
          collapsedGroups: uiState.collapsedGroups,
          pinnedGroups: uiState.pinnedGroups,
          groupAliases: uiState.groupAliases,
          groupLayouts: uiState.groupLayouts,
          hideIdle: uiState.hideIdle,
          showOrdinarySessions: uiState.showOrdinarySessions,
          promptDisplay: resolvePromptDisplay(uiState, prefs.promptDisplay),
          persistent,
          lastSpawnAgent: uiState.lastSpawnAgent,
          reviewHandback: prefs.reviewHandback,
          forkableAgents: forkableAgentNames(prefs),
          theme: prefs.theme,
          // Picker only: both settings it names are the picker's, and a
          // toggle opens a sidebar per window, each of which would show it.
          onUpgradeNoticeDismissed: upgradeNoticeDue()
            ? settleUpgradeNotice
            : undefined,
        });
      },
    );
}
