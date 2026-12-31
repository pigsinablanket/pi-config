import path from "node:path";
import fs from "node:fs";

// --- Result types ---

export type CheckAction = "allow" | "block" | "confirm";

export interface CheckResult {
  action: CheckAction;
  category?: string;
  title?: string;
  message: string;
  detail?: string;
  /** 1-based line in the command that triggered the rule, when known */
  lineNumber?: number;
  /** Content of the triggering line, when known */
  lineText?: string;
}

// --- Blocked patterns (always block, no confirmation) ---

const BLOCK_PATTERNS: { pattern: RegExp; title: string; message: string }[] = [
  {
    pattern: /\b(curl|wget)\b.*\|\s*(bash|sh)\b/,
    title: "Remote script pipe blocked",
    message:
      "Piping remote scripts directly into a shell (curl|wget ... | sh/bash) is not allowed. Download the file first, inspect it, then run it manually.",
  },
];

// --- Confirm patterns (prompt user before proceeding) ---

const CONFIRM_PATTERNS: { pattern: RegExp; category: string; title: string; message: string }[] = [
  {
    pattern: /\brm\b/,
    category: "rm",
    title: "rm command",
    message: "This command uses 'rm' which can delete files.",
  },
];

// --- File-modifying commands that target paths ---
// Extracts target file paths from known file-modifying commands.

interface FileModCommand {
  detect: RegExp;
  extractTargets: (cmd: string) => string[];
}

const FILE_MOD_COMMANDS: FileModCommand[] = [
  {
    // sed -i [suffix] file... — targets are non-flag, non-expression args
    detect: /\bsed\b.*-i/,
    extractTargets: (cmd) => {
      const afterSed = cmd.replace(/^.*?\bsed\b\s+/, "");
      // Remove -i and optional suffix
      const cleaned = afterSed.replace(/-i(\S?)(\s?)/, " ");
      return cleaned
        .split(/\s+/)
        .filter((arg) => !arg.startsWith("-") && !arg.startsWith("'") && !arg.startsWith('"'));
    },
  },
  {
    // tee file... — first non-flag arg before pipe
    detect: /\btee\b\s/,
    extractTargets: (cmd) => {
      const afterTee = cmd.replace(/^.*?\btee\b\s+/, "").split(/\s*\|/)[0];
      const args = afterTee.split(/\s+/);
      for (const arg of args) {
        if (!arg.startsWith("-")) return [arg];
      }
      return [];
    },
  },
  {
    // cp src dest — last path arg
    detect: /\bcp\b\s/,
    extractTargets: (cmd) => {
      const afterCp = cmd.replace(/^.*?\bcp\b\s+/, "").split(/\s*\|/)[0];
      const args = afterCp.split(/\s+/).filter((a) => !a.startsWith("-"));
      return args.length > 0 ? [args[args.length - 1]] : [];
    },
  },
  {
    // mv src dest — last path arg
    detect: /\bmv\b\s/,
    extractTargets: (cmd) => {
      const afterMv = cmd.replace(/^.*?\bmv\b\s+/, "").split(/\s*\|/)[0];
      const args = afterMv.split(/\s+/).filter((a) => !a.startsWith("-"));
      return args.length > 0 ? [args[args.length - 1]] : [];
    },
  },
  {
    // chmod mode file... — path args after mode
    detect: /\bchmod\b\s/,
    extractTargets: (cmd) => {
      const afterChmod = cmd.replace(/^.*?\bchmod\b\s+/, "").split(/\s*\|/)[0];
      const args = afterChmod.split(/\s+/);
      const targets: string[] = [];
      let skippedMode = false;
      for (const arg of args) {
        if (arg.startsWith("-")) continue; // skip flags like -R
        if (!skippedMode && /^([ugo][+\-=]|[\d]{3,4})$/.test(arg)) {
          skippedMode = true; // skip mode
          continue;
        }
        targets.push(arg);
      }
      return targets;
    },
  },
  {
    // chown [owner]:[group] file... — path args after owner
    detect: /\bchown\b\s/,
    extractTargets: (cmd) => {
      const afterChown = cmd.replace(/^.*?\bchown\b\s+/, "").split(/\s*\|/)[0];
      const args = afterChown.split(/\s+/);
      const targets: string[] = [];
      let skippedOwner = false;
      for (const arg of args) {
        if (arg.startsWith("-")) continue;
        if (!skippedOwner) {
          skippedOwner = true;
          continue;
        }
        targets.push(arg);
      }
      return targets;
    },
  },
  {
    // truncate -s size file... — path args
    detect: /\btruncate\b\s/,
    extractTargets: (cmd) => {
      const afterTrunc = cmd.replace(/^.*?\btruncate\b\s+/, "").split(/\s*\|/)[0];
      return afterTrunc.split(/\s+/).filter((arg) => !arg.startsWith("-"));
    },
  },
];

// Paths that are always allowed without confirmation
const ALLOWED_PATHS: string[] = ["/tmp"];

// --- Public API ---

/**
 * Extract path-like arguments from a command (non-flag, non-variable tokens).
 */
function extractPathTargets(command: string): string[] {
  return command
    .split(/\s+/)
    .filter((token) => !token.startsWith("-") && !token.startsWith("$") && token !== "|");
}

/**
 * Find the first line matching the pattern (1-based line number).
 */
function findLineMatch(
  command: string,
  pattern: RegExp,
): { lineNumber: number; lineText: string } | undefined {
  const lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (pattern.test(lines[i])) return { lineNumber: i + 1, lineText: lines[i] };
  }
  return undefined;
}

/**
 * Find the first line containing the given text (1-based line number).
 */
function findLineContaining(
  command: string,
  text: string,
): { lineNumber: number; lineText: string } | undefined {
  const lines = command.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(text)) return { lineNumber: i + 1, lineText: lines[i] };
  }
  return undefined;
}

/**
 * Check if all path targets of a command fall under allowed paths.
 */
function allTargetsInAllowedPaths(command: string, pattern: RegExp): boolean {
  // Drop the first token — it is the command word (e.g. "rm"), not a path
  const targets = extractPathTargets(command).slice(1);
  if (targets.length === 0) return false;

  for (const target of targets) {
    let absPath: string;
    if (path.isAbsolute(target)) {
      absPath = target;
    } else {
      absPath = path.join(process.cwd(), target);
    }
    const normalized = path.normalize(absPath).replace(/\/$/, "");

    const inAllowed = ALLOWED_PATHS.some(
      (allowed) =>
        normalized === allowed.replace(/\/$/, "") ||
        normalized.startsWith(allowed.replace(/\/$/, "") + "/"),
    );
    if (!inAllowed) return false;
  }
  return true;
}

/**
 * Check a bash command against all safeguard rules.
 */
export function checkBashCommand(command: string): CheckResult {
  // 1. Check blocked patterns
  for (const rule of BLOCK_PATTERNS) {
    if (rule.pattern.test(command)) {
      const line = findLineMatch(command, rule.pattern);
      return {
        action: "block",
        category: rule.title.toLowerCase().replace(/\s+/g, "-"),
        title: rule.title,
        message: rule.message,
        lineNumber: line?.lineNumber,
        lineText: line?.lineText,
      };
    }
  }

  // 2. Check confirm patterns
  for (const rule of CONFIRM_PATTERNS) {
    if (rule.pattern.test(command)) {
      // Skip if all path targets are in allowed paths (e.g. /tmp)
      if (allTargetsInAllowedPaths(command, rule.pattern)) {
        continue;
      }
      // Point at the first matching line whose targets are not all allowed
      let lineInfo: { lineNumber: number; lineText: string } | undefined;
      const lines = command.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (
          rule.pattern.test(lines[i]) &&
          !allTargetsInAllowedPaths(lines[i], rule.pattern)
        ) {
          lineInfo = { lineNumber: i + 1, lineText: lines[i] };
          break;
        }
      }
      return {
        action: "confirm",
        category: rule.category,
        title: rule.title,
        message: rule.message,
        detail: command,
        lineNumber: lineInfo?.lineNumber,
        lineText: lineInfo?.lineText,
      };
    }
  }

  // 3. Check file-modifying commands for outside-CWD targets
  for (const cmdDef of FILE_MOD_COMMANDS) {
    if (!cmdDef.detect.test(command)) continue;
    const targets = cmdDef.extractTargets(command);
    for (const target of targets) {
      // Skip variables, wildcards, empty
      if (target.startsWith("$") || target === "*" || target === "") continue;
      const outside = checkPathOutsideCwd(target, process.cwd());
      if (outside) {
        const line = findLineContaining(command, target);
        return {
          action: "confirm",
          category: "outside-cwd",
          title: "File modification outside CWD",
          message:
            "This command modifies a file outside the current working directory.",
          detail: `Target: ${target}\nResolves to: ${outside.resolved}\nCWD: ${outside.cwd}`,
          lineNumber: line?.lineNumber,
          lineText: line?.lineText,
        };
      }
    }
  }

  return { action: "allow", message: "" };
}

/**
 * Resolve a path and check if it's outside the given cwd.
 * Returns null if path is inside cwd, or { resolved, cwd } if outside.
 */
export function checkPathOutsideCwd(
  targetPath: string,
  cwd: string,
): { resolved: string; cwd: string } | null {
  // Resolve to absolute path
  let absPath: string;
  if (path.isAbsolute(targetPath)) {
    absPath = targetPath;
  } else {
    absPath = path.join(cwd, targetPath);
  }

  // Normalize (resolve . and ..)
  const normalized = normalizePath(absPath);
  const cwdNorm = normalizePath(cwd).replace(/\/$/, "");

  // Skip allowed paths
  for (const allowed of ALLOWED_PATHS) {
    const allowedNorm = allowed.replace(/\/$/, "");
    if (normalized === allowedNorm || normalized.startsWith(allowedNorm + "/")) {
      return null;
    }
  }

  // Check if outside CWD
  if (normalized !== cwdNorm && !normalized.startsWith(cwdNorm + "/")) {
    return { resolved: normalized, cwd: cwdNorm };
  }

  return null;
}

/**
 * Normalize a path by resolving . and .. segments.
 * For non-existent directories, walks up to the nearest existing parent.
 */
function normalizePath(inputPath: string): string {
  const dirPart = path.dirname(inputPath);
  const basePart = path.basename(inputPath);

  if (fs.existsSync(dirPart)) {
    return path.join(fs.realpathSync.native ? resolveDir(dirPart) : dirPart, basePart);
  }

  // Directory doesn't exist — try parent
  const parentDir = path.dirname(dirPart);
  if (fs.existsSync(parentDir)) {
    return path.join(resolveDir(parentDir), path.basename(dirPart), basePart);
  }

  // Fall back to path.normalize (handles . and .. but not symlinks)
  return path.normalize(inputPath);
}

function resolveDir(dirPath: string): string {
  try {
    return fs.realpathSync.native(dirPath);
  } catch {
    return dirPath;
  }
}
