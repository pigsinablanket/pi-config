/**
 * Safeguard Extension
 *
 * Intercepts tool calls (bash, edit, write) and prompts for confirmation
 * before potentially dangerous or out-of-scope operations.
 *
 * Checks:
 *   - sudo → block
 *   - rm → confirm
 *   - curl|wget piped to shell → block
 *   - file modification outside CWD (bash: sed -i, tee, cp, mv, chmod, chown, truncate) → confirm
 *   - edit/write to path outside CWD → confirm
 *   - /tmp paths are always allowed without confirmation
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { isToolCallEventType } from "@mariozechner/pi-coding-agent";
import { checkBashCommand, checkPathOutsideCwd } from "./checks";
import { promptConfirm } from "./ui";

export default function (pi: ExtensionAPI) {


  pi.on("tool_call", async (event, ctx) => {
    // --- Bash commands ---
    if (isToolCallEventType("bash", event)) {
      const result = checkBashCommand(event.input.command);

      if (result.action === "block") {
        return { block: true, reason: result.message };
      }

      if (result.action === "confirm") {
        if (!ctx.hasUI) {
          return { block: true, reason: "Confirmation required but no UI available" };
        }

        const allowed = await promptConfirm(ctx, result, event.input.command);
        if (!allowed) {
          return { block: true, reason: "Blocked by user" };
        }
      }
    }

    // --- Edit / Write tools ---
    if (event.toolName === "edit" || event.toolName === "write") {
      const path = event.input.path as string;
      if (!path) return undefined;

      const outside = checkPathOutsideCwd(path, ctx.cwd);
      if (!outside) return undefined;

      const label = event.toolName === "edit" ? "Edit" : "Write";
      const result = {
        action: "confirm" as const,
        category: "outside-cwd" as const,
        title: `${label} outside CWD`,
        message: `The ${event.toolName} tool targets a path outside the current working directory.`,
        detail: `Path: ${path}\nResolves to: ${outside.resolved}\nCWD: ${outside.cwd}`,
      };

      if (!ctx.hasUI) {
        return { block: true, reason: "Confirmation required but no UI available" };
      }

      const allowed = await promptConfirm(ctx, result);
      if (!allowed) {
        return { block: true, reason: "Blocked by user" };
      }
    }

    return undefined;
  });
}
