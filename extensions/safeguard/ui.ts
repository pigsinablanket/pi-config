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

    // Detail (command or path info)
    if (result.detail || command) {
      container.addChild(new Spacer(1));
      const detailText = result.detail || command || "";
      const lines = detailText.split("\n").map((line) => {
        return truncateToWidth(
          theme.bg("customMessageBg", theme.fg("dim", `  ${line}`)),
          tui.width,
        );
      });
      for (const line of lines) {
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
