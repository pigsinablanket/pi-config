/**
 * User interaction for the sudo extension: the root confirmation and the
 * masked, one-time password prompt.
 *
 * The password is returned to the caller and handed straight to the sudo
 * runner's stdin pipe; it is never logged, persisted, or rendered unmasked.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

// Printable ASCII including space; pasted multi-character input appends as-is
const PRINTABLE_RE = /^[\x20-\x7E]+$/;

export interface ConfirmDetails {
  /** Short human-readable description of what will run as root */
  description?: string;
  /** Inline command, when the call used command instead of script_path */
  command?: string;
  /** Script path under /tmp/, when the call used script_path */
  scriptPath?: string;
  /** Truncated script contents shown under the script path */
  scriptPreview?: string;
}

/**
 * Ask the user to approve what will run as root. The dialog leads with the
 * description, then the command or the script path plus its preview.
 */
export async function confirmRoot(ctx: ExtensionContext, details: ConfirmDetails): Promise<boolean> {
  const lines: string[] = [];
  if (details.description) lines.push(details.description);
  if (details.command) {
    if (lines.length > 0) lines.push("");
    lines.push(`$ ${details.command}`);
  }
  if (details.scriptPath) {
    if (lines.length > 0) lines.push("");
    lines.push(`Script: ${details.scriptPath}`);
    if (details.scriptPreview) {
      lines.push("");
      lines.push(details.scriptPreview);
    }
  }
  return ctx.ui.confirm("Run as root?", lines.join("\n"), { blockedKind: "permission" });
}

/**
 * Masked password prompt. Resolves to the typed password, or undefined when
 * the user cancels (Esc) or submits an empty value.
 */
export async function promptPassword(
  ctx: ExtensionContext,
  note?: string,
): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>(
    (tui, theme, _kb, done) => {
      let value = "";
      const border = new DynamicBorder((s: string) => theme.fg("accent", s));

      return {
        render: (width: number): string[] => [
          ...border.render(width),
          truncateToWidth(theme.fg("accent", theme.bold("🔐 sudo password")), width),
          "",
          truncateToWidth(theme.fg("text", `Password: ${"*".repeat(value.length)}`), width),
          ...(note ? [truncateToWidth(theme.fg("warning", note), width)] : []),
          truncateToWidth(
            theme.fg("dim", "enter submit · esc cancel · kept in memory for this session only"),
            width,
          ),
          ...border.render(width),
        ],
        invalidate: () => {},
        handleInput: (data: string) => {
          if (matchesKey(data, Key.enter)) {
            done(value || undefined);
          } else if (matchesKey(data, Key.escape)) {
            done(undefined);
          } else if (matchesKey(data, Key.backspace)) {
            value = value.slice(0, -1);
          } else if (PRINTABLE_RE.test(data)) {
            value += data;
          } else {
            return;
          }
          tui.requestRender();
        },
      };
    },
    { overlay: true, blocked: { kind: "auth", message: "Enter sudo password" } },
  );
}