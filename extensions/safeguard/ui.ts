import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import { DynamicBorder } from "@mariozechner/pi-coding-agent";
import {
  Container,
  Text,
  Spacer,
  Key,
  matchesKey,
  truncateToWidth,
  type Component,
} from "@mariozechner/pi-tui";
import type { CheckResult } from "./checks";

// Theme shape used by ctx.ui.custom callback
interface SafeguardTheme {
  fg: (color: string, text: string) => string;
  bg: (color: string, text: string) => string;
  bold: (text: string) => string;
}

// --- Category icons ---

const CATEGORY_ICONS: Record<string, string> = {
  rm: "🗑️",
  "outside-cwd": "📂",
};

const CATEGORY_COLORS: Record<string, string> = {
  rm: "warning",
  "outside-cwd": "warning",
};

/**
 * Prompt the user with a custom overlay confirmation dialog.
 * Returns true if the user allowed the operation.
 */
export async function promptConfirm(
  ctx: ExtensionContext,
  result: CheckResult,
  command?: string,
): Promise<boolean> {
  return await ctx.ui.custom<boolean>((tui, theme, _kb, done) => {
    const icon = result.category ? (CATEGORY_ICONS[result.category] ?? "⚠️") : "⚠️";
    const colorName = result.category
      ? (CATEGORY_COLORS[result.category] ?? "warning")
      : "warning";

    const container = new Container();

    // Top border
    container.addChild(new DynamicBorder((s: string) => theme.fg("warning", s)));

    // Title with icon
    const titleLine = `${icon}  ${result.title ?? "Safeguard"}`;
    container.addChild(
      new Text(theme.fg(colorName, theme.bold(titleLine)), 1, 0),
    );

    // Message
    container.addChild(new Spacer(1));
    container.addChild(new Text(theme.fg("text", result.message), 1, 0));

    // Offending line, shown on its own when the detail is not the raw
    // command (outside-CWD results carry structured path info instead)
    const detailIsCommand = command !== undefined && result.detail === command;
    if (result.lineText && result.lineNumber && !detailIsCommand) {
      const totalLines = command ? command.split("\n").length : 1;
      container.addChild(new Spacer(1));
      container.addChild(
        new Text(theme.fg("dim", `  line ${result.lineNumber} of ${totalLines}:`), 1, 0),
      );
      container.addChild(
        new Text(highlightLine(theme as SafeguardTheme, tui.width, result.lineText), 0, 0),
      );
    }

    // Detail (command or path info), windowed around the offending line
    if (result.detail || command) {
      container.addChild(new Spacer(1));
      const detailText = result.detail || command || "";
      const allLines = detailText.split("\n");
      const offenderIdx =
        detailIsCommand && result.lineNumber ? result.lineNumber - 1 : -1;
      const rendered = renderDetailLines(
        allLines,
        offenderIdx,
        theme as SafeguardTheme,
        tui.width,
      );
      for (const line of rendered) {
        container.addChild(new Text(line, 0, 0));
      }
    }

    // Spacer before buttons
    container.addChild(new Spacer(1));

    // Button row
    const buttons = new ButtonRow(theme as SafeguardTheme, {
      onAllow: () => done(true),
      onDeny: () => done(false),
    });
    container.addChild(buttons);

    // Help text
    container.addChild(
      new Text(
        theme.fg("dim", "y allow  n deny  esc deny"),
        1,
        0,
      ),
    );

    // Bottom border
    container.addChild(new DynamicBorder((s: string) => theme.fg("warning", s)));

    return {
      render: (w: number) => container.render(w),
      invalidate: () => container.invalidate(),
      handleInput: (data: string) => {
        if (matchesKey(data, Key.enter) || data === "y") {
          done(true);
        } else if (matchesKey(data, Key.escape) || data === "n") {
          done(false);
        } else {
          buttons.handleInput?.(data);
          tui.requestRender();
        }
      },
    };
  }, { overlay: true });
}

// --- Detail rendering ---

const MAX_DETAIL_LINES = 8;
const CONTEXT_LINES = 2;

function dimLine(theme: SafeguardTheme, width: number, line: string): string {
  return truncateToWidth(
    theme.bg("customMessageBg", theme.fg("dim", `  ${line}`)),
    width,
  );
}

function highlightLine(theme: SafeguardTheme, width: number, line: string): string {
  return truncateToWidth(
    theme.bg("customMessageBg", theme.fg("error", theme.bold(`▶ ${line}`))),
    width,
  );
}

function elideLine(theme: SafeguardTheme, width: number, count: number): string {
  return truncateToWidth(
    theme.fg("dim", `  ⋯ ${count} more line${count === 1 ? "" : "s"} omitted ⋯`),
    width,
  );
}

/**
 * Render detail lines, windowing around the offending line (0-based index,
 * or -1) when there are too many lines to show in full.
 */
function renderDetailLines(
  lines: string[],
  offenderIdx: number,
  theme: SafeguardTheme,
  width: number,
): string[] {
  let start = 0;
  let end = lines.length;
  if (lines.length > MAX_DETAIL_LINES) {
    if (offenderIdx >= 0 && offenderIdx < lines.length) {
      start = Math.max(0, offenderIdx - CONTEXT_LINES);
      end = Math.min(lines.length, offenderIdx + CONTEXT_LINES + 1);
    } else {
      end = MAX_DETAIL_LINES;
    }
  }
  const out: string[] = [];
  if (start > 0) out.push(elideLine(theme, width, start));
  for (let i = start; i < end; i++) {
    out.push(
      i === offenderIdx
        ? highlightLine(theme, width, lines[i])
        : dimLine(theme, width, lines[i]),
    );
  }
  if (end < lines.length) out.push(elideLine(theme, width, lines.length - end));
  return out;
}

// --- ButtonRow component ---

interface ButtonRowOptions {
  onAllow: () => void;
  onDeny: () => void;
}

class ButtonRow implements Component {
  private theme: SafeguardTheme;
  private onAllow: () => void;
  private onDeny: () => void;
  private selected: "allow" | "deny" = "allow";
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(theme: SafeguardTheme, options: ButtonRowOptions) {
    this.theme = theme;
    this.onAllow = options.onAllow;
    this.onDeny = options.onDeny;
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.left) || data === "n") {
      this.selected = "deny";
      this.invalidate();
    } else if (matchesKey(data, Key.right) || data === "y") {
      this.selected = "allow";
      this.invalidate();
    } else if (matchesKey(data, Key.enter)) {
      this.selected === "allow" ? this.onAllow() : this.onDeny();
    }
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const t = this.theme;

    const allowBtn =
      this.selected === "allow"
        ? t.bg("selectedBg", t.fg("success", t.bold("  Allow  ")))
        : t.fg("success", "  Allow  ");

    const denyBtn =
      this.selected === "deny"
        ? t.bg("selectedBg", t.fg("error", t.bold("  Deny  ")))
        : t.fg("error", "  Deny  ");

    const line = ` ${allowBtn}  ${denyBtn} `;
    this.cachedLines = [truncateToWidth(line, width)];
    this.cachedWidth = width;
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}
