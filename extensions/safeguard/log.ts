/**
 * Blocked-operation log.
 *
 * Appends one JSON object per blocked tool call to
 * ~/.pi/safeguard/blocked.jsonl for later analysis. Writes are
 * best-effort: failures are swallowed so logging never affects the
 * guarded tool call.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";

export type BlockVerdict = "rule-block" | "no-ui" | "user-denied";

/** One JSONL record. `command` holds the raw bash command, or the offending
 *  path for edit/write blocks. */
export interface BlockedEvent {
  ts: string;
  tool: string;
  verdict: BlockVerdict;
  category?: string;
  reason: string;
  command: string;
  /** 1-based line in a multi-line command that triggered the rule, when known */
  line?: number;
  cwd: string;
  session?: string;
  model?: string;
  truncated?: boolean;
}

const LOG_DIR = path.join(os.homedir(), ".pi", "safeguard");
const LOG_FILE = path.join(LOG_DIR, "blocked.jsonl");
const MAX_COMMAND_BYTES = 64 * 1024;

/**
 * Append a blocked event to the log. Fields describing the session
 * (cwd, session, model) are filled in from ctx. Synchronous on purpose:
 * blocks are rare, and sync writes guarantee the record survives before
 * a short-lived process (e.g. `pi -p`) exits.
 */
export function logBlocked(
  ctx: ExtensionContext,
  event: Omit<BlockedEvent, "ts" | "cwd" | "session" | "model" | "truncated">,
): void {
  let command = event.command;
  let truncated = false;
  if (Buffer.byteLength(command) > MAX_COMMAND_BYTES) {
    command = Buffer.from(command).subarray(0, MAX_COMMAND_BYTES).toString();
    truncated = true;
  }

  const record: BlockedEvent = {
    ts: new Date().toISOString(),
    tool: event.tool,
    verdict: event.verdict,
    reason: event.reason,
    command,
    cwd: ctx.cwd,
    session: ctx.sessionManager.getSessionId(),
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
    truncated: truncated || undefined,
  };
  if (event.category !== undefined) record.category = event.category;
  if (event.line !== undefined) record.line = event.line;

  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify(record) + "\n");
    fs.chmodSync(LOG_FILE, 0o600);
  } catch {
    // Best-effort: never let a logging failure surface in the guarded call.
  }
}