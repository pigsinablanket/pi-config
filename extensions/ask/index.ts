/**
 * Ask Extension — Send a read-only information request.
 *
 * Usage: /ask "What does this codebase do?"
 *
 * For that turn only:
 *   - Blocks `edit`, `write`, and `bash` tool calls
 *   - Injects a system prompt instructing the agent this is info-only
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

const BLOCKED_TOOLS = new Set(["edit", "write", "bash"]);
const ASK_INSTRUCTION = `
## Ask Mode (Read-Only)
This is an information request only. Do NOT modify, create, or delete any files. Do NOT run shell commands. You may only read files and answer questions. If the user asks you to change something, explain what would be needed instead of doing it.`;

export default function (pi: ExtensionAPI) {
    let askMode = false;

    // Block file-modifying tools while ask mode is active
    pi.on("tool_call", async (event) => {
        if (!askMode) return;
        if (BLOCKED_TOOLS.has(event.toolName)) {
            return {
                block: true,
                reason: `Tool '${event.toolName}' is disabled in ask mode (read-only).`,
            };
        }
    });

    // Inject read-only instruction into the system prompt
    pi.on("before_agent_start", async (event) => {
        if (!askMode) return;
        return {
            systemPrompt: event.systemPrompt + ASK_INSTRUCTION,
        };
    });

    // Clear ask mode after the agent finishes its turn
    pi.on("agent_end", async () => {
        if (askMode) {
            askMode = false;
        }
    });

    pi.registerCommand("ask", {
        description: "Send a read-only information request (blocks edit/write/bash)",
        handler: async (args, ctx) => {
            if (!args || !args.trim()) {
                ctx.ui.notify("Usage: /ask \"your question\"", "error");
                return;
            }
            askMode = true;
            await ctx.waitForIdle();
            pi.sendUserMessage(args);
        },
    });
}
