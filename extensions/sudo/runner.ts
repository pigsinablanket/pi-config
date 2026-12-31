/**
 * sudo runner.
 *
 * Runs the target as root through bash: `bash -c <command>` or
 * `bash <scriptPath>`. The password is handed to `sudo -S` over a stdin
 * pipe: it never appears in argv, the environment, or any file, and sudo's
 * own prompt is silenced with `-p ''`. Output is capped to its last
 * MAX_OUTPUT_BYTES (tail kept), like the built-in bash tool's truncation.
 */
import { spawn } from "node:child_process";

export interface SudoResult {
  /** Exit code of the command; null when the process could not be spawned or was killed by a signal */
  code: number | null;
  stdout: string;
  stderr: string;
  /** True when sudo rejected the password (authentication failure, not command failure) */
  authFailure: boolean;
  /** True when output was truncated to its last MAX_OUTPUT_BYTES */
  truncated: boolean;
  /** True when the process tree was killed because the abort signal fired */
  aborted: boolean;
}

const MAX_OUTPUT_BYTES = 256 * 1024;
const AUTH_FAILURE_RE = /sorry, try again|incorrect password/i;
const KILL_GRACE_MS = 5000;

export function runSudo(
  target: { command: string; scriptPath?: string },
  password: string,
  options: { cwd: string; signal?: AbortSignal },
): Promise<SudoResult> {
  return new Promise((resolve) => {
    const bashArgs = target.scriptPath ? [target.scriptPath] : ["-c", target.command];
    const child = spawn("sudo", ["-S", "-p", "", "--", "bash", ...bashArgs], {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group so abort can kill sudo, bash, and the command together
      detached: process.platform !== "win32",
    });

    let outChunks: string[] = [];
    let errChunks: string[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let aborted = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (killTimer) clearTimeout(killTimer);
      const stderr = errChunks.join("");
      resolve({
        code,
        stdout: outChunks.join(""),
        stderr,
        authFailure: code !== 0 && AUTH_FAILURE_RE.test(stderr),
        truncated,
        aborted,
      });
    };

    const killTree = (signal: NodeJS.Signals) => {
      try {
        if (child.pid && process.platform !== "win32") {
          process.kill(-child.pid, signal);
          return;
        }
      } catch {
        // Process group already gone; fall through to the direct kill
      }
      try {
        child.kill(signal);
      } catch {
        // Already exited
      }
    };

    function onAbort() {
      aborted = true;
      killTree("SIGTERM");
      killTimer = setTimeout(() => killTree("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    }

    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    // Keep the tail of each stream; drop the head once the cap is reached
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      outChunks.push(chunk);
      outBytes += Buffer.byteLength(chunk);
      while (outBytes > MAX_OUTPUT_BYTES && outChunks.length > 1) {
        outBytes -= Buffer.byteLength(outChunks.shift()!);
        truncated = true;
      }
    });
    child.stderr.on("data", (chunk: string) => {
      errChunks.push(chunk);
      errBytes += Buffer.byteLength(chunk);
      while (errBytes > MAX_OUTPUT_BYTES && errChunks.length > 1) {
        errBytes -= Buffer.byteLength(errChunks.shift()!);
        truncated = true;
      }
    });

    child.on("error", (err) => {
      errChunks.push(err.message);
      finish(null);
    });
    child.on("close", (code) => finish(code));

    // Hand the password to sudo, then close stdin so the command sees EOF.
    // EPIPE is possible when sudo exits without reading (e.g. a valid
    // timestamp cache from the user's own terminal); ignore it.
    child.stdin.on("error", () => {});
    child.stdin.end(password + "\n");
  });
}