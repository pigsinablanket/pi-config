/**
 * sudo extension — run commands as root with a human-in-the-loop gate.
 *
 * The user confirms what will run (with a short description of what it does),
 * types the sudo password into a masked prompt (once per session), and the
 * password is handed to `sudo -S` over a stdin pipe. It lives in memory only:
 * never written to disk, never passed as a tool parameter (which would leak
 * it into the session transcript), and dropped on session shutdown or
 * /sudo-forget.
 *
 * Single simple commands run inline. For anything more complex the model is
 * expected to write a script under /tmp/ first and pass it as script_path;
 * the confirmation dialog then shows the description plus a preview of the
 * script.
 *
 * Commands:
 *   /sudo-forget — drop the cached password for this session
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { runSudo } from "./runner";
import { confirmRoot, promptPassword } from "./ui";

const MAX_AUTH_ATTEMPTS = 3;
const PREVIEW_MAX_LINES = 40;

interface ToolTextResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
  details: {};
}

export default function (pi: ExtensionAPI) {
  let cachedPassword: string | undefined;
  // Serialize sudo calls: parallel tool calls would otherwise stack password
  // prompts and run root commands concurrently
  let queue: Promise<unknown> = Promise.resolve();

  pi.on("session_shutdown", () => {
    cachedPassword = undefined;
  });

  pi.registerCommand("sudo-forget", {
    description: "Forget the cached sudo password for this session",
    handler: async (_args, ctx) => {
      const hadCache = cachedPassword !== undefined;
      cachedPassword = undefined;
      ctx.ui.notify(hadCache ? "sudo password forgotten" : "no cached sudo password", "info");
    },
  });

  pi.registerTool({
    name: "sudo",
    label: "Sudo",
    description:
      "Run a shell command with root privileges. The user confirms what will run and may need to type the sudo password into a masked prompt; the password is cached in memory for the rest of the session. Use this tool instead of prefixing bash commands with sudo. For a single simple command, pass command. For anything more complex (chains, loops, conditionals, heredocs, multi-step operations), write a script under /tmp/ first and pass script_path with a short description of what the script does. Commands that expect further interactive input are not supported: stdin is consumed by the password.",
    promptSnippet:
      "Run a command as root (user confirms the command; sudo password prompted once per session)",
    promptGuidelines: [
      "Use the sudo tool — not bash with a sudo prefix — when a command needs root privileges; the user confirms the command and enters the sudo password.",
      "When using the sudo tool, prefer a script for anything beyond a simple one-liner: write the script under /tmp/ first, then call sudo with script_path and a short description of what the script does; pass command only for a single simple command.",
    ],
    parameters: Type.Object({
      command: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Single simple command to run as root (bash syntax). For anything more complex, write a script under /tmp/ and pass script_path instead.",
        }),
      ),
      script_path: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Path to a script under /tmp/ to run as root with bash. Preferred for anything beyond a simple one-liner. Requires description.",
        }),
      ),
      description: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Short human-readable description of what will run as root; shown in the confirmation dialog. Required with script_path.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (!ctx.hasUI) {
        return {
          content: [
            {
              type: "text",
              text: "sudo requires an interactive session: no UI is available to confirm the command or prompt for the password",
            },
          ],
          isError: true,
          details: {},
        };
      }

      const invalid = (message: string): ToolTextResult => ({
        content: [{ type: "text", text: message }],
        isError: true,
        details: {},
      });

      const command = params.command;
      const scriptPathArg = params.script_path;
      const description = params.description;
      if ((command ? 1 : 0) + (scriptPathArg ? 1 : 0) !== 1) {
        return invalid("provide exactly one of command or script_path");
      }

      let scriptPath: string | undefined;
      let scriptPreview: string | undefined;
      if (scriptPathArg) {
        if (!description) {
          return invalid("script_path requires a short description of what the script does");
        }
        const abs = resolve(ctx.cwd, scriptPathArg);
        if (!abs.startsWith("/tmp/")) {
          return invalid(`script_path must be under /tmp/ (got ${scriptPathArg})`);
        }
        try {
          if (!statSync(abs).isFile()) {
            return invalid(`script_path is not a regular file: ${scriptPathArg}`);
          }
          scriptPreview = readScriptPreview(abs);
        } catch (err) {
          return invalid(`cannot read script ${scriptPathArg}: ${err instanceof Error ? err.message : String(err)}`);
        }
        scriptPath = abs;
      }

      const status = (text: string) =>
        onUpdate?.({ content: [{ type: "text", text }], details: {} });

      const cancelled = (reason: string): ToolTextResult => ({
        content: [{ type: "text", text: `cancelled: ${reason}` }],
        isError: true,
        details: {},
      });

      const run = async (): Promise<ToolTextResult> => {
        const approved = await confirmRoot(ctx, { description, command, scriptPath, scriptPreview });
        if (!approved) {
          return cancelled("user did not approve running the command as root");
        }

        for (let attempt = 1; ; attempt++) {
          if (signal?.aborted) {
            return cancelled("turn aborted");
          }

          let password = cachedPassword;
          if (password === undefined) {
            status("sudo: waiting for password…");
            password = await promptPassword(
              ctx,
              attempt > 1 ? `password rejected — attempt ${attempt} of ${MAX_AUTH_ATTEMPTS}` : undefined,
            );
            if (password === undefined) {
              return cancelled("password prompt dismissed");
            }
          }

          const result = await runSudo({ command: command ?? "", scriptPath }, password, { cwd: ctx.cwd, signal });

          if (result.aborted) {
            return cancelled("sudo process killed");
          }

          if (result.authFailure) {
            cachedPassword = undefined;
            if (attempt < MAX_AUTH_ATTEMPTS) {
              status(`sudo: password rejected (attempt ${attempt}/${MAX_AUTH_ATTEMPTS}), prompting again`);
              continue;
            }
            return {
              content: [{ type: "text", text: `sudo: password rejected ${MAX_AUTH_ATTEMPTS} times` }],
              isError: true,
              details: {},
            };
          }

          cachedPassword = password;

          const parts: string[] = [];
          if (result.stdout.trim()) parts.push(result.stdout.trim());
          if (result.stderr.trim()) parts.push(`stderr:\n${result.stderr.trim()}`);
          if (result.truncated) parts.push("(output truncated to the last 256KB)");
          if (result.code !== 0) parts.push(`exit code: ${result.code}`);
          return {
            content: [{ type: "text", text: parts.join("\n\n") || "(no output)" }],
            isError: result.code !== 0,
            details: {},
          };
        }
      };

      const task = queue.then(run);
      queue = task.catch(() => undefined);
      return task;
    },
  });
}

/** First PREVIEW_MAX_LINES of a script, with a note when it was cut short. */
function readScriptPreview(path: string): string {
  const lines = readFileSync(path, "utf8").split("\n");
  const shown = lines.slice(0, PREVIEW_MAX_LINES).join("\n");
  const rest = lines.length - PREVIEW_MAX_LINES - (lines[lines.length - 1] === "" ? 1 : 0);
  return rest > 0 ? `${shown}\n… (${rest} more line${rest === 1 ? "" : "s"} not shown)` : shown;
}