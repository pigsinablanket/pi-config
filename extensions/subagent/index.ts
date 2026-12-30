/**
 * subagent extension
 *
 * Run one or more tasks in separate pi agent sessions, each with its own
 * context, working directory, model, and tool set.
 *
 * Entry points:
 *   - `subagent` tool   (LLM-callable)
 *   - `/subagent` command (plain task text, or a JSON spec)
 *
 * Spec fields:
 *   task        single task (alternative to tasks)
 *   tasks       array of task specs for fan-out
 *   concurrency max tasks running at once, default 1
 *   cwd/model/tools/agent
 *               defaults applied to every task; per-task fields override
 *
 * Task fields:
 *   task   (required) self-contained task description
 *   cwd    optional working directory, supports ~
 *   model  optional "provider/model-id", default = parent model
 *   tools  optional tool allowlist, default = all default tools
 *   agent  optional named agent from <agentDir>/agents/*.md; provides
 *          system prompt and default model/tools. Precedence:
 *          task field > agent > spec default > parent session.
 *
 * If any task text contains {previous}, the run is strictly sequential and
 * each {previous} is replaced with the previous task's result text; a
 * failure skips the remaining tasks.
 */

import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	parseFrontmatter,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

interface SubagentTaskSpec {
	task: string;
	cwd?: string;
	model?: string;
	tools?: string[];
	agent?: string;
	/** Resolved agent system prompt, filled in by normalizeSpec. */
	systemPrompt?: string;
}

interface SubagentSpec {
	task?: string;
	tasks?: SubagentTaskSpec[];
	concurrency?: number;
	cwd?: string;
	model?: string;
	tools?: string[];
	agent?: string;
}

/** Aggregated token/cost stats over a subagent session's assistant messages. */
interface UsageSummary {
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
}

interface SubagentResult {
	ok: boolean;
	task: string;
	text: string;
	model?: string;
	cwd?: string;
	usage?: UsageSummary;
	sessionFile?: string;
	error?: string;
}

/** Named agent definition loaded from <agentDir>/agents/*.md. */
interface AgentDef {
	name: string;
	stem: string;
	description: string;
	systemPrompt: string;
	tools?: string[];
	model?: string;
}

interface WatchEntry {
	task: string;
	model?: string;
	cwd?: string;
	text: string;
	tool?: string;
	done: boolean;
	ok?: boolean;
	error?: string;
}

/**
 * Live panel listing running subagents with a tail of their output.
 * Rendered as a widget above the editor; cleared a few seconds after the
 * last subagent finishes.
 */
class WatchPanel {
	private entries: WatchEntry[] = [];
	private ui: ExtensionContext["ui"] | undefined;
	private tui: { requestRender(): void } | undefined;
	private theme: { fg(color: string, text: string): string } | undefined;
	private renderTimer: ReturnType<typeof setTimeout> | undefined;
	private clearTimer: ReturnType<typeof setTimeout> | undefined;

	private fg(color: string, text: string): string {
		return this.theme ? this.theme.fg(color, text) : text;
	}

	attach(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		this.ui = ctx.ui;
	}

	add(task: string, meta?: { model?: string; cwd?: string }): WatchEntry {
		if (this.entries.length === 0) {
			this.ui?.setWidget("subagent-watch", (tui, theme) => {
				this.tui = tui;
				this.theme = theme;
				return {
					render: (width: number) => this.renderLines(width),
					invalidate: () => {},
				};
			});
		}
		const entry: WatchEntry = { task, ...meta, text: "", done: false };
		this.entries.push(entry);
		this.tui?.requestRender();
		return entry;
	}

	onText(entry: WatchEntry, delta: string): void {
		entry.text = (entry.text + delta).slice(-8000);
		this.requestRenderThrottled();
	}

	onTool(entry: WatchEntry, toolName: string): void {
		entry.tool = toolName;
		this.tui?.requestRender();
	}

	finish(entry: WatchEntry, ok: boolean, error?: string): void {
		entry.done = true;
		entry.ok = ok;
		entry.error = error;
		this.tui?.requestRender();
		if (this.entries.every((e) => e.done)) {
			this.clearTimer = setTimeout(() => {
				this.clearTimer = undefined;
				if (this.entries.every((e) => e.done)) {
					this.ui?.setWidget("subagent-watch", undefined);
					this.entries = [];
				}
			}, 3000);
		}
	}

	dispose(ctx: ExtensionContext): void {
		if (this.renderTimer) clearTimeout(this.renderTimer);
		if (this.clearTimer) clearTimeout(this.clearTimer);
		this.renderTimer = undefined;
		this.clearTimer = undefined;
		if (ctx.hasUI) ctx.ui.setWidget("subagent-watch", undefined);
		this.entries = [];
		this.tui = undefined;
		this.theme = undefined;
		this.ui = undefined;
	}

	private requestRenderThrottled(): void {
		if (this.renderTimer || !this.tui) return;
		this.renderTimer = setTimeout(() => {
			this.renderTimer = undefined;
			this.tui?.requestRender();
		}, 100);
	}

	private renderLines(width: number): string[] {
		const lines: string[] = [];
		// Reserve room for "● [n/m] " prefix and a " — tool" suffix.
		const maxTaskLen = Math.max(20, width - 22);
		this.entries.forEach((e, i) => {
			const idx = this.fg("dim", `[${i + 1}/${this.entries.length}] `);
			const label =
				e.task.length > maxTaskLen ? e.task.slice(0, maxTaskLen - 1) + "…" : e.task;
			if (e.done) {
				lines.push(
					e.ok
						? this.fg("success", "✓ ") + idx + this.fg("muted", label)
						: this.fg("error", `✗ ${idx}${label} — ${e.error ?? "failed"}`),
				);
				return;
			}
			const tool = e.tool ? this.fg("dim", ` — ${e.tool}`) : "";
			lines.push(this.fg("accent", "● ") + idx + label + tool);
			const tailLines = e.text
				.trim()
				.split("\n")
				.filter((l) => l.trim())
				.slice(-TAIL_LINES);
			if (tailLines.length === 0) tailLines.push(e.tool ? "running" : "starting");
			const tailMax = Math.max(10, width - 8);
			for (const tail of tailLines) {
				const tailText = tail.length > tailMax ? tail.slice(0, tailMax - 1) + "…" : tail;
				lines.push("    " + this.fg("dim", tailText));
			}
			if (e.text.trim().split("\n").filter((l) => l.trim()).length > TAIL_LINES) {
				lines.splice(lines.length - TAIL_LINES, 0, this.fg("dim", "    …"));
			}
		});
		return lines;
	}
}

const TAIL_LINES = 5;

const watchPanel = new WatchPanel();

/** Sessions currently running, aborted and disposed on shutdown/reload. */
interface ActiveSession {
	abort(): Promise<void>;
	dispose(): void;
}

const activeSessions = new Set<ActiveSession>();

function expandPath(p: string, baseCwd: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
	return isAbsolute(p) ? p : resolve(baseCwd, p);
}

function resolveModel(ref: string, ctx: ExtensionContext) {
	const slash = ref.indexOf("/");
	if (slash <= 0) throw new Error(`model must be "provider/model-id", got: ${ref}`);
	const provider = ref.slice(0, slash);
	const id = ref.slice(slash + 1);
	const model = ctx.modelRegistry.find(provider, id);
	if (!model) throw new Error(`unknown model: ${ref}`);
	return model;
}

/** Load all agent definitions from <agentDir>/agents/*.md, skipping malformed files. */
function loadAgents(): AgentDef[] {
	const dir = join(getAgentDir(), "agents");
	if (!existsSync(dir)) return [];
	const agents: AgentDef[] = [];
	for (const file of readdirSync(dir)) {
		if (!file.endsWith(".md")) continue;
		let content: string;
		try {
			content = readFileSync(join(dir, file), "utf-8");
		} catch {
			continue;
		}
		const { frontmatter, body } = parseFrontmatter<{
			name?: unknown;
			description?: unknown;
			tools?: unknown;
			model?: unknown;
		}>(content);
		if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") continue;
		agents.push({
			name: frontmatter.name,
			stem: file.slice(0, -3),
			description: frontmatter.description,
			systemPrompt: body.trim(),
			tools: normalizeAgentTools(frontmatter.tools),
			model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
		});
	}
	return agents;
}

function normalizeAgentTools(raw: unknown): string[] | undefined {
	const parts = Array.isArray(raw)
		? raw.filter((t): t is string => typeof t === "string")
		: typeof raw === "string"
			? raw.split(",")
			: [];
	const tools = parts.map((t) => t.trim()).filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

/** Find an agent by frontmatter name or file stem, case-insensitive. */
function resolveAgent(name: string): AgentDef {
	const agents = loadAgents();
	const want = name.toLowerCase();
	const agent = agents.find(
		(a) => a.name.toLowerCase() === want || a.stem.toLowerCase() === want,
	);
	if (!agent) {
		const available = agents.map((a) => a.name).sort().join(", ");
		throw new Error(
			available
				? `unknown agent: ${name} (available: ${available})`
				: `unknown agent: ${name} (no agents found in ${join(getAgentDir(), "agents")})`,
		);
	}
	return agent;
}

function aggregateUsage(messages: unknown[]): UsageSummary {
	const usage: UsageSummary = {
		turns: 0,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		contextTokens: 0,
	};
	for (const m of messages) {
		const msg = m as { role?: string; usage?: Record<string, unknown> };
		if (msg.role !== "assistant" || !msg.usage) continue;
		const u = msg.usage;
		usage.turns++;
		usage.input += typeof u.input === "number" ? u.input : 0;
		usage.output += typeof u.output === "number" ? u.output : 0;
		usage.cacheRead += typeof u.cacheRead === "number" ? u.cacheRead : 0;
		usage.cacheWrite += typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
		const cost = u.cost as { total?: unknown } | undefined;
		usage.cost += cost && typeof cost.total === "number" ? cost.total : 0;
		if (typeof u.totalTokens === "number") usage.contextTokens = u.totalTokens;
	}
	return usage;
}

function compactNum(n: number): string {
	if (n >= 1e6) return `${Math.round((n / 1e6) * 10) / 10}M`;
	if (n >= 1e3) return `${Math.round((n / 1e3) * 10) / 10}k`;
	return String(n);
}

/** Compact one-line usage summary, e.g. "3 turns in:12k out:1.2k cost:$0.0042". */
function formatUsage(u: UsageSummary | undefined): string | undefined {
	if (!u || u.turns === 0) return undefined;
	const parts = [`${u.turns} turns`];
	if (u.input) parts.push(`in:${compactNum(u.input)}`);
	if (u.output) parts.push(`out:${compactNum(u.output)}`);
	const cache = [u.cacheRead ? `R${compactNum(u.cacheRead)}` : "", u.cacheWrite ? `W${compactNum(u.cacheWrite)}` : ""]
		.filter(Boolean)
		.join("/");
	if (cache) parts.push(`cache:${cache}`);
	if (u.cost) parts.push(`cost:$${+u.cost.toFixed(4)}`);
	if (u.contextTokens) parts.push(`ctx:${compactNum(u.contextTokens)}`);
	return parts.join(" ");
}

function extractAssistantText(session: { messages: unknown[] }): string {
	for (let i = session.messages.length - 1; i >= 0; i--) {
		const msg = session.messages[i] as { role?: string; content?: unknown };
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		const text = msg.content
			.filter((c): c is { type: string; text: string } =>
				typeof c === "object" && c !== null && (c as { type?: string }).type === "text"
			)
			.map((c) => c.text)
			.join("\n");
		if (text.trim()) return text;
	}
	return "";
}

async function runSubagent(
	spec: SubagentTaskSpec,
	ctx: ExtensionContext,
	signal?: AbortSignal,
): Promise<SubagentResult> {
	const cwd = spec.cwd ? expandPath(spec.cwd, ctx.cwd) : ctx.cwd;
	if (!existsSync(cwd)) throw new Error(`cwd does not exist: ${cwd}`);

	const model = spec.model ? resolveModel(spec.model, ctx) : ctx.model;
	if (!model) throw new Error("no model: parent session has no model and spec.model is empty");

	// Mirror createAgentSession's default loader, appending the agent's system
	// prompt on top of any auto-discovered append-prompt files.
	let resourceLoader: DefaultResourceLoader | undefined;
	let settingsManager: SettingsManager | undefined;
	if (spec.systemPrompt) {
		settingsManager = SettingsManager.create(cwd, getAgentDir());
		resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: getAgentDir(),
			settingsManager,
			appendSystemPromptOverride: (base) => [...base, spec.systemPrompt as string],
		});
		await resourceLoader.reload();
	}

	const { session } = await createAgentSession({
		cwd,
		model,
		thinkingLevel: ctx.thinkingLevel,
		...(settingsManager ? { settingsManager } : {}),
		...(resourceLoader ? { resourceLoader } : {}),
		// Explicit allowlist with "subagent" stripped; otherwise exclude it so
		// subagents cannot spawn their own subagents.
		...(spec.tools
			? { tools: spec.tools.filter((t) => t !== "subagent") }
			: { excludeTools: ["subagent"] }),
	});

	activeSessions.add(session);
	signal?.addEventListener("abort", () => void session.abort(), { once: true });

	watchPanel.attach(ctx);
	const watchEntry = watchPanel.add(spec.task, {
		model: `${model.provider}/${model.id}`,
		cwd,
	});

	let streamed = "";
	session.subscribe((event) => {
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			streamed += event.assistantMessageEvent.delta;
			watchPanel.onText(watchEntry, event.assistantMessageEvent.delta);
		} else if (event.type === "tool_execution_start") {
			watchPanel.onTool(watchEntry, event.toolName);
		}
	});

	try {
		await session.prompt(spec.task);
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		watchPanel.finish(watchEntry, false, error);
		return {
			ok: false,
			task: spec.task,
			text: "",
			model: `${model.provider}/${model.id}`,
			cwd,
			usage: aggregateUsage(session.messages),
			sessionFile: session.sessionFile,
			error,
		};
	} finally {
		// Skip dispose if shutdown already disposed this session.
		if (activeSessions.delete(session)) session.dispose();
	}

	watchPanel.finish(watchEntry, true);
	return {
		ok: true,
		task: spec.task,
		text: extractAssistantText(session) || streamed,
		model: `${model.provider}/${model.id}`,
		cwd,
		usage: aggregateUsage(session.messages),
		sessionFile: session.sessionFile,
	};
}

/**
 * Run tasks with at most `concurrency` in flight. A failing task never
 * aborts its siblings; results keep task order.
 */
async function runPool(
	tasks: SubagentTaskSpec[],
	concurrency: number,
	runOne: (task: SubagentTaskSpec) => Promise<SubagentResult>,
	onStatus?: (status: string) => void,
): Promise<SubagentResult[]> {
	const results: SubagentResult[] = new Array(tasks.length);
	let next = 0;
	let done = 0;

	const worker = async () => {
		while (true) {
			const i = next++;
			if (i >= tasks.length) return;
			onStatus?.(`${done + 1}/${tasks.length} done, running: ${tasks[i].task.slice(0, 60)}`);
			try {
				results[i] = await runOne(tasks[i]);
			} catch (err) {
				results[i] = {
					ok: false,
					task: tasks[i].task,
					text: "",
					error: err instanceof Error ? err.message : String(err),
				};
			}
			done++;
			onStatus?.(`${done}/${tasks.length} done`);
		}
	};

	const workers = Array.from({ length: Math.max(1, Math.min(concurrency, tasks.length)) }, worker);
	await Promise.all(workers);
	return results;
}

/**
 * Run tasks strictly sequentially for {previous} chains: each occurrence of
 * {previous} is replaced with the previous task's result text. A failure
 * marks the remaining tasks as skipped.
 */
async function runSequential(
	tasks: SubagentTaskSpec[],
	runOne: (task: SubagentTaskSpec) => Promise<SubagentResult>,
	onStatus?: (status: string) => void,
): Promise<SubagentResult[]> {
	const results: SubagentResult[] = [];
	let previousText = "";
	let previousFailed = false;
	for (let i = 0; i < tasks.length; i++) {
		const raw = tasks[i];
		if (previousFailed) {
			results.push({ ok: false, task: raw.task, text: "", error: "skipped: previous task failed" });
			onStatus?.(`${i + 1}/${tasks.length} done`);
			continue;
		}
		const task = { ...raw, task: raw.task.replaceAll("{previous}", previousText) };
		onStatus?.(`${i + 1}/${tasks.length} running: ${task.task.slice(0, 60)}`);
		try {
			const result = await runOne(task);
			results.push(result);
			previousFailed = !result.ok;
			if (result.ok) previousText = result.text;
		} catch (err) {
			results.push({
				ok: false,
				task: raw.task,
				text: "",
				error: err instanceof Error ? err.message : String(err),
			});
			previousFailed = true;
		}
		onStatus?.(`${i + 1}/${tasks.length} done`);
	}
	return results;
}

function normalizeSpec(spec: SubagentSpec): { tasks: SubagentTaskSpec[]; concurrency: number } {
	let raw: SubagentTaskSpec[];
	if (spec.tasks && spec.tasks.length > 0) {
		raw = spec.tasks;
	} else if (spec.task) {
		raw = [{ task: spec.task }];
	} else {
		throw new Error("spec must include a task or a non-empty tasks array");
	}
	for (const t of raw) {
		if (typeof t.task !== "string" || !t.task.trim()) {
			throw new Error("every task needs a non-empty task string");
		}
	}
	// Per field: task > agent > spec default. The agent's tools act as the
	// default allowlist; an explicit task tools list overrides them entirely.
	const tasks = raw.map((t) => {
		const agentName = t.agent ?? spec.agent;
		const agent = agentName ? resolveAgent(agentName) : undefined;
		return {
			...t,
			cwd: t.cwd ?? spec.cwd,
			model: t.model ?? agent?.model ?? spec.model,
			tools: t.tools ?? agent?.tools ?? spec.tools,
			systemPrompt: agent?.systemPrompt,
		};
	});
	const concurrency = spec.concurrency ?? 1;
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new Error(`concurrency must be a positive integer, got: ${spec.concurrency}`);
	}
	return { tasks, concurrency };
}

function formatResults(results: SubagentResult[]): string {
	const okCount = results.filter((r) => r.ok).length;
	const header = `subagent run: ${okCount}/${results.length} succeeded`;
	if (results.length === 1) {
		const r = results[0];
		const meta = [
			r.ok ? "succeeded" : "failed",
			r.model ? `model: ${r.model}` : undefined,
			r.cwd ? `cwd: ${r.cwd}` : undefined,
			formatUsage(r.usage),
			r.sessionFile ? `session: ${r.sessionFile}` : undefined,
		]
			.filter((line): line is string => line !== undefined)
			.join(" | ");
		return r.ok ? `${header}\n${meta}\n\n${r.text}` : `${header}\n${meta}\nerror: ${r.error}`;
	}
	const blocks = results.map((r, i) => {
		const meta = [
			`task ${i + 1}: ${r.task.slice(0, 80)}`,
			r.ok ? "succeeded" : "failed",
			r.model ? `model: ${r.model}` : undefined,
			r.cwd ? `cwd: ${r.cwd}` : undefined,
			formatUsage(r.usage),
			r.sessionFile ? `session: ${r.sessionFile}` : undefined,
		]
			.filter((line): line is string => line !== undefined)
			.join(" | ");
		const body = r.ok ? r.text : `error: ${r.error}`;
		return `--- ${meta} ---\n${body}`;
	});
	return [header, ...blocks].join("\n\n");
}

const specSchema = Type.Object({
	task: Type.Optional(
		Type.String({
			description:
				"Self-contained task for a single subagent. The subagent cannot see this conversation. Use tasks for fan-out instead.",
		}),
	),
	tasks: Type.Optional(
		Type.Array(
			Type.Object({
				task: Type.String({
					description: "Self-contained task for this subagent.",
				}),
				cwd: Type.Optional(
					Type.String({
						description: "Working directory. Supports ~. Default: current directory.",
					}),
				),
				model: Type.Optional(
					Type.String({ description: 'Model as "provider/model-id". Default: parent model.' }),
				),
				tools: Type.Optional(
					Type.Array(Type.String(), {
						description: 'Allowlist of tool names, e.g. ["read", "bash"].',
					}),
				),
				agent: Type.Optional(
					Type.String({
						description:
							"Named agent from the agents directory; provides system prompt and default model/tools.",
					}),
				),
			}),
			{ description: "Tasks to run, up to `concurrency` at a time." },
		),
	),
	concurrency: Type.Optional(
		Type.Number({ description: "Max tasks running at once. Default: 1." }),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Default working directory for all tasks. Supports ~.",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: 'Default model for all tasks as "provider/model-id". Default: parent model.',
		}),
	),
	tools: Type.Optional(
		Type.Array(Type.String(), {
			description: "Default tool allowlist for all tasks.",
		}),
	),
	agent: Type.Optional(
		Type.String({
			description: "Default named agent for all tasks.",
		}),
	),
});

export default function (pi: ExtensionAPI) {
	pi.on("session_shutdown", (_event, ctx) => {
		watchPanel.dispose(ctx);
		for (const session of activeSessions) {
			void session.abort();
			session.dispose();
		}
		activeSessions.clear();
	});

	// Show /subagent command results in the transcript (TUI-only, not sent to LLM).
	pi.registerEntryRenderer("subagent-result", (entry, { expanded }, theme) => {
		const data = entry.data as SubagentResult;
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(
			new Text(
				`${theme.bold(data.ok ? "subagent ✓" : "subagent ✗")} ${data.task.slice(0, 100)}`,
			),
		);
		const meta = [data.model, data.cwd, formatUsage(data.usage), data.sessionFile]
			.filter(Boolean)
			.join("  ");
		if (meta) box.addChild(new Text(theme.fg("dim", meta)));
		const body = data.ok ? data.text : `error: ${data.error}`;
		if (expanded || body.length <= 400) {
			box.addChild(new Text(body));
		} else {
			box.addChild(new Text(theme.fg("dim", `${body.slice(0, 400)}… (expand for full output)`)));
		}
		return box;
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Run one or more tasks in separate pi agent sessions. Each subagent has its own context and cannot see this conversation, so every task must be self-contained. Tasks can run in different directories, with different models or restricted tool sets, or as a named agent providing a system prompt and default model/tools. If any task text contains {previous}, tasks run strictly sequential and each receives the previous task's result; a failure skips the rest. Otherwise up to `concurrency` tasks run at once and a failing task does not abort the others. Returns one result block per task.",
		promptSnippet:
			"Run self-contained task(s) in isolated subagent session(s) (own cwd/model/tools or named agent, {previous} chaining, fan-out with concurrency)",
		parameters: Type.Object({
			spec: specSchema,
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			let tasks: SubagentTaskSpec[];
			let concurrency: number;
			try {
				({ tasks, concurrency } = normalizeSpec(params.spec));
			} catch (err) {
				return {
					content: [
						{
							type: "text",
							text: `invalid subagent spec: ${err instanceof Error ? err.message : String(err)}`,
						},
					],
					isError: true,
					details: {},
				};
			}
			try {
				const status = (text: string) => {
					onUpdate?.({ content: [{ type: "text", text: `subagent: ${text}` }], details: {} });
				};
				const run = (task: SubagentTaskSpec) => runSubagent(task, ctx, signal);
				const results = tasks.some((t) => t.task.includes("{previous}"))
					? await runSequential(tasks, run, status)
					: await runPool(tasks, concurrency, run, status);
				return {
					content: [{ type: "text", text: formatResults(results) }],
					isError: results.every((r) => !r.ok),
					details: { results },
				};
			} catch (err) {
				return {
					content: [
						{
							type: "text",
							text: `subagent failed to start: ${err instanceof Error ? err.message : String(err)}`,
						},
					],
					isError: true,
					details: {},
				};
			}
		},
	});

	pi.registerCommand("subagent", {
		description:
			'Run task(s) in subagent session(s). Args: task text, or a JSON spec: {"task":"...","agent":"name"} or {"tasks":[{"task":"...","agent":"name","cwd":"...","model":"provider/id","tools":["read","bash"]}],"concurrency":2}. Tasks containing {previous} run sequentially with the previous task result substituted.',
		handler: async (args, ctx) => {
			const trimmed = (args ?? "").trim();
			let spec: SubagentSpec;
			if (!trimmed) {
				ctx.ui.notify(
					'Usage: /subagent <task> or /subagent {"tasks":[{"task":"...","agent":"name"}],"concurrency":2} (use {previous} in task text to chain results)',
					"error",
				);
				return;
			}
			if (trimmed.startsWith("{")) {
				try {
					spec = JSON.parse(trimmed) as SubagentSpec;
				} catch (err) {
					ctx.ui.notify(`Invalid JSON spec: ${err instanceof Error ? err.message : String(err)}`, "error");
					return;
				}
			} else {
				spec = { task: trimmed };
			}

			let tasks: SubagentTaskSpec[];
			let concurrency: number;
			try {
				({ tasks, concurrency } = normalizeSpec(spec));
			} catch (err) {
				ctx.ui.notify(
					`Invalid spec: ${err instanceof Error ? err.message : String(err)}`,
					"error",
				);
				return;
			}

			ctx.ui.notify(
				`subagent started: ${tasks.length} task(s), concurrency ${concurrency}`,
				"info",
			);
			const run = (task: SubagentTaskSpec) => runSubagent(task, ctx);
			const results = tasks.some((t) => t.task.includes("{previous}"))
				? await runSequential(tasks, run)
				: await runPool(tasks, concurrency, run);
			const okCount = results.filter((r) => r.ok).length;
			ctx.ui.notify(
				`${okCount}/${results.length} subagent task(s) finished`,
				okCount === results.length ? "info" : "error",
			);
			for (const result of results) {
				pi.appendEntry("subagent-result", result);
			}
		},
	});
}
