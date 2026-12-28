import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import { createDaemonCommand } from "./commands/daemon";
import { createShowCommand } from "./commands/show";
import { createDismissCommand } from "./commands/dismiss";
import { createKillCommand } from "./commands/kill";
import { createRestartCommand } from "./commands/restart";
import { createSwitchCommand } from "./commands/switch";
import { createReviewCommand } from "./commands/review";
import { createSendCommand } from "./commands/send";
import { createScreenCommand } from "./commands/screen";
import { createLastCommand } from "./commands/last";
import { createHandoffCommand } from "./commands/handoff";
import { createStatusCommand } from "./commands/status";
import { createPickerCommand } from "./commands/picker";
import { createSetupCommand } from "./commands/setup";
import { createDebugCommand } from "./commands/debug";
import { createConfigCommand } from "./commands/config";
import { createSpawnCommand } from "./commands/spawn";
import { createBatchCommand } from "./commands/batch";
import { createWaitCommand } from "./commands/wait";
import { createInvokeCommand } from "./commands/invoke";
import { createSidebarCommand } from "./commands/sidebar";
import { createNotifyCommand } from "./commands/notify";
import { createWorktreeCommand } from "./commands/worktree";
import {
  createCompletionCommand,
  createCompleteCommand,
} from "./commands/completion";
import { settleFreshInstall } from "./lib/upgrade-notice";

export function createProgram(): Command {
  const program = new Command();

  program
    .name("ccmux")
    .description(
      "Track all your AI coding agents (Claude Code, Codex, Cursor, ...) in tmux and jump to the one that needs you",
    )
    .version(pkg.version)
    // Before the command, which may create the files that make a fresh
    // install look like an old one. Not run for `--version` or `--help`, and
    // the completion commands write nothing at all (see `completion.ts`).
    .hook("preAction", (_program, command) => {
      if (!["completion", "__complete"].includes(command.name()))
        settleFreshInstall();
    });

  program.addCommand(createDaemonCommand());
  program.addCommand(createShowCommand());
  program.addCommand(createDismissCommand());
  program.addCommand(createKillCommand());
  program.addCommand(createRestartCommand());
  program.addCommand(createSwitchCommand());
  program.addCommand(createReviewCommand());
  program.addCommand(createSendCommand());
  program.addCommand(createScreenCommand());
  program.addCommand(createLastCommand());
  program.addCommand(createHandoffCommand());
  program.addCommand(createStatusCommand());
  program.addCommand(createPickerCommand(), { isDefault: true });
  program.addCommand(createSetupCommand());
  program.addCommand(createDebugCommand());
  program.addCommand(createConfigCommand());
  program.addCommand(createSpawnCommand());
  program.addCommand(createBatchCommand());
  program.addCommand(createWaitCommand());
  program.addCommand(createInvokeCommand());
  program.addCommand(createSidebarCommand());
  program.addCommand(createNotifyCommand());
  program.addCommand(createWorktreeCommand());
  program.addCommand(createCompletionCommand());
  program.addCommand(createCompleteCommand(), { hidden: true });

  return program;
}
