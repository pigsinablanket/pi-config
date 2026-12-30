/**
 * model-name extension
 *
 * The built-in footer shows the model ID (e.g. ep_01maz...) and extension
 * statuses render left-aligned below it. This replaces the footer so the
 * model's display name sits on the directory line, right-aligned, above
 * the stats line (which still shows the provider and model ID).
 */

import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type Usage = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { total: number };
};

function formatTokens(count: number): string {
	if (count < 1000) return `${count}`;
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function formatCwd(cwd: string): string {
	const home = process.env.HOME;
	if (home && (cwd === home || cwd.startsWith(`${home}/`))) {
		return `~${cwd.slice(home.length)}`;
	}
	return cwd;
}

export default function (pi: ExtensionAPI) {
	let tuiRef: { requestRender(): void } | undefined;

	const install = (ctx: ExtensionContext) => {
		ctx.ui.setFooter((tui, theme, footerData) => {
			tuiRef = tui;
			const unsub = footerData.onBranchChange(() => tui.requestRender());

			return {
				dispose: unsub,
				invalidate() {},
				render(width: number): string[] {
					// Directory line: dir (+ branch, session name) left, model name right.
					let pwd = formatCwd(ctx.sessionManager.getCwd());
					const branch = footerData.getGitBranch();
					if (branch) pwd = `${pwd} (${branch})`;
					const sessionName = ctx.sessionManager.getSessionName();
					if (sessionName) pwd = `${pwd} • ${sessionName}`;
					const modelName =
						ctx.model?.name ?? ctx.model?.id ?? "no-model";

					let pwdLine: string;
					if (visibleWidth(pwd) + 2 + visibleWidth(modelName) <= width) {
						pwdLine =
							theme.fg("dim", pwd) +
							" ".repeat(width - visibleWidth(pwd) - visibleWidth(modelName)) +
							theme.fg("dim", modelName);
					} else {
						pwdLine = truncateToWidth(
							theme.fg("dim", pwd),
							Math.max(1, width - visibleWidth(modelName) - 1),
							theme.fg("dim", "..."),
						) + " " + theme.fg("dim", modelName);
					}

					// Stats line: usage totals, context usage, provider + model ID.
					const totals: Usage = {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						cost: { total: 0 },
					};
					let latestCacheHitRate: number | undefined;
					for (const entry of ctx.sessionManager.getEntries()) {
						const e = entry as {
							type: string;
							usage?: Usage;
							message?: { role: string; usage?: Usage };
						};
						const usage =
							e.type === "message" ? e.message?.usage : e.usage;
						if (!usage) continue;
						totals.input += usage.input;
						totals.output += usage.output;
						totals.cacheRead += usage.cacheRead;
						totals.cacheWrite += usage.cacheWrite;
						totals.cost.total += usage.cost.total;
						if (e.type === "message" && e.message?.role === "assistant") {
							const prompt =
								usage.input + usage.cacheRead + usage.cacheWrite;
							latestCacheHitRate =
								prompt > 0 ? (usage.cacheRead / prompt) * 100 : undefined;
						}
					}

					const stats: string[] = [];
					if (totals.input) stats.push(`↑${formatTokens(totals.input)}`);
					if (totals.output) stats.push(`↓${formatTokens(totals.output)}`);
					if (totals.cacheRead) stats.push(`R${formatTokens(totals.cacheRead)}`);
					if (totals.cacheWrite) stats.push(`W${formatTokens(totals.cacheWrite)}`);
					if ((totals.cacheRead > 0 || totals.cacheWrite > 0) && latestCacheHitRate !== undefined) {
						stats.push(`CH${latestCacheHitRate.toFixed(1)}%`);
					}
					if (totals.cost.total) stats.push(`$${totals.cost.total.toFixed(3)}`);
					const usage = ctx.getContextUsage();
					const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
					const contextDisplay =
						usage?.percent === null || usage?.percent === undefined
							? `?/${formatTokens(contextWindow)}`
							: `${usage.percent.toFixed(1)}%/${formatTokens(contextWindow)}`;
					const contextStr =
						(usage?.percent ?? 0) > 90
							? theme.fg("error", contextDisplay)
							: (usage?.percent ?? 0) > 70
								? theme.fg("warning", contextDisplay)
								: contextDisplay;
					stats.push(contextStr);

					let right = ctx.model?.id ?? "no-model";
					if (ctx.model?.reasoning) {
						const level = ctx.thinkingLevel ?? "off";
						right = level === "off" ? `${right} • thinking off` : `${right} • ${level}`;
					}
					if (footerData.getAvailableProviderCount() > 1 && ctx.model) {
						right = `(${ctx.model.provider}) ${right}`;
					}

					const left = stats.join(" ");
					const statsLine =
						visibleWidth(left) + 2 + visibleWidth(right) <= width
							? left + " ".repeat(width - visibleWidth(left) - visibleWidth(right)) + right
							: left + " " + truncateToWidth(right, Math.max(1, width - visibleWidth(left) - 1), "");

					const lines = [pwdLine, theme.fg("dim", statsLine)];

					const statuses = [...footerData.getExtensionStatuses().entries()]
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([, text]) => text);
					if (statuses.length > 0) {
						lines.push(truncateToWidth(theme.fg("dim", statuses.join(" ")), width, theme.fg("dim", "...")));
					}
					return lines;
				},
			};
		});
	};

	pi.on("session_start", (_event, ctx) => install(ctx));
	pi.on("model_select", () => tuiRef?.requestRender());
}
