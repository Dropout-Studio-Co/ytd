import * as prompts from "@clack/prompts";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	BUILT_INS,
	discoverModels,
	displayModel,
	validateProfile,
	type AgentProfile,
	type CustomAdapter,
	type ModelSuggestion
} from "./agents.ts";
import { PALACE_DIR, type ConcurrencySettings } from "./config.ts";
import { validateSubLangs } from "./fetch.ts";
import {
	resolveOutputPath,
	resolveOutputTarget,
	validateOutputWritable,
	type OutputTarget
} from "./output.ts";
import type { TranscriptionRequest } from "./transcribe.ts";
import {
	opencodeOnboarding,
	providerGroups,
	providerOf,
	type OpencodeInspection,
	type OpencodeOnboarding,
	type OpencodeProvider
} from "./opencode.ts";
import { Presenter, createPresenter, oneLine } from "./ui.ts";

export const SETTINGS_PATH = join(homedir(), ".ytd/config.json");
export interface Settings {
	version: 1;
	selected?: AgentProfile;
	recent: AgentProfile[];
	adapters: Record<string, CustomAdapter>;
	outputDir?: string;
}

/**
 * Freebuff was a supported agent until it was removed. Saved files may still name it, so it is
 * recognized before strict validation instead of leaving an install unable to start.
 */
const REMOVED_AGENT = "freebuff";
export const REMOVED_AGENT_ERROR =
	"Freebuff support was removed from ytd. Choose another agent and model: ytd settings, or --agent NAME --model ID.";

/** The one pre-migration copy kept for recovery; written before any settings change. */
export const legacyBackupPath = (path = SETTINGS_PATH) => `${path}.freebuff-backup.json`;

const removedAgentProfile = (value: unknown): boolean => {
	const profile = value as AgentProfile | undefined;
	// A trusted custom wrapper that happens to use this name is unrelated to the removed agent.
	return (
		Boolean(profile) &&
		typeof profile === "object" &&
		!Array.isArray(profile) &&
		profile!.agent === REMOVED_AGENT &&
		!profile!.custom
	);
};

function backupLegacySettings(path: string, original: string): void {
	const backup = legacyBackupPath(path);
	// An interrupted migration leaves the original untouched, so a second copy would be identical.
	if (existsSync(backup)) return;
	const temp = `${backup}.${process.pid}.${crypto.randomUUID()}.tmp`;
	const fd = openSync(temp, "wx", 0o600);
	try {
		writeFileSync(fd, original);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(temp, backup);
}

/**
 * Drops the removed agent from the active and recent selections in memory, keeping every other
 * setting intact. Idempotent: once migrated, later loads find nothing to change and write nothing.
 */
function migrateRemovedAgent(config: Settings): boolean {
	const recent = Array.isArray(config.recent) ? config.recent : [];
	if (!removedAgentProfile(config.selected) && !recent.some(removedAgentProfile)) return false;
	if (removedAgentProfile(config.selected)) delete config.selected;
	if (Array.isArray(config.recent))
		config.recent = config.recent.filter((profile) => !removedAgentProfile(profile));
	return true;
}

export function loadSettings(path = SETTINGS_PATH): Settings {
	if (!existsSync(path)) return { version: 1, recent: [], adapters: {} };
	const original = readFileSync(path, "utf8");
	const config = JSON.parse(original) as Settings;
	// Migrated in memory first: an invalid or unsupported file is reported and never rewritten.
	const migrated =
		Boolean(config) &&
		typeof config === "object" &&
		!Array.isArray(config) &&
		migrateRemovedAgent(config);
	if (
		config.version !== 1 ||
		!Array.isArray(config.recent) ||
		!config.recent.every(validateProfile) ||
		(config.selected && !validateProfile(config.selected)) ||
		!config.adapters ||
		typeof config.adapters !== "object" ||
		Array.isArray(config.adapters)
	)
		throw new Error(`Invalid or unsupported settings in ${path}; original file preserved`);
	if (config.outputDir !== undefined) {
		if (typeof config.outputDir !== "string")
			throw new Error(`Invalid outputDir in ${path}; original file preserved`);
		resolveOutputPath(config.outputDir);
	}
	for (const [agent, custom] of Object.entries(config.adapters))
		if (BUILT_INS.includes(agent as (typeof BUILT_INS)[number]))
			throw new Error(
				`Custom adapter ${agent} conflicts with the built-in ${agent} agent; rename it in ${path}`
			);
		else if (!validateProfile({ agent, model: "validation", custom }))
			throw new Error(`Invalid custom adapter ${agent}; settings preserved`);
	if (migrated) {
		backupLegacySettings(path, original);
		saveSettings(config, path);
		console.warn(
			`Removed Freebuff from saved agent settings; the previous file is preserved at ${legacyBackupPath(path)}`
		);
	}
	return config;
}
export function saveSettings(config: Settings, path = SETTINGS_PATH): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
	const fd = openSync(temp, "wx", 0o600);
	try {
		writeFileSync(fd, JSON.stringify(config, null, "\t") + "\n");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(temp, path);
}

export interface CliArgs {
	command: "run" | "settings" | "add" | "help";
	url?: string;
	agent?: string;
	model?: string;
	effort?: string;
	output?: string;
	show?: boolean;
	resetOutput?: boolean;
	contextTokens?: number;
	timeoutMs?: number;
	fetchConcurrency?: number;
	extractConcurrency?: number;
	fetchPacingMs?: number;
	maxAttempts?: number;
	perf?: boolean;
	verbose?: boolean;
	transcribe?: boolean;
	whisperCommand?: string;
	whisperModel?: string;
	limit?: number;
	noShorts?: boolean;
	lang?: string;
	dryRun?: boolean;
}

/** Operational controls for one run. Defaults come from CONCURRENCY and stay conservative. */
export interface RunSettings {
	replaceRouting: boolean;
	concurrency: Partial<ConcurrencySettings>;
	/** Print the measured performance report when the run ends. */
	perf: boolean;
	/** Narrate every video instead of aggregating progress on large runs. */
	verbose: boolean;
	/** Local speech-to-text for captionless videos. Off unless explicitly requested. */
	transcription?: TranscriptionRequest;
	/** Explicitly configured output destination (flag, env, or saved setting). */
	output?: OutputTarget;
	/** Cap discovery to at most this many distinct videos across tabs. */
	limit?: number;
	/** Exclude the shorts tab when enumerating channels. */
	noShorts?: boolean;
	/** Subtitle language selector passed to yt-dlp --sub-langs. */
	lang?: string;
	/** Read-only preview without creating directories, fetching, calling agents, or mutating state. */
	dryRun?: boolean;
}
export function parseArgs(argv: string[]): CliArgs {
	const out: CliArgs = { command: "run" };
	let args = [...argv];
	if (args[0] === "settings") {
		out.command = "settings";
		args = args.slice(1);
	} else if (args[0] === "agents" && args[1] === "add") {
		out.command = "add";
		args = args.slice(2);
	}
	const isMissingFlagValue = (value: string | undefined): value is undefined | "" =>
		!value || value.startsWith("--") || value === "-h" || value === "-o" || value.startsWith("-o=");
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--help" || arg === "-h") {
			out.command = "help";
			continue;
		}
		if (arg === "-o" || arg.startsWith("-o=")) {
			const value = arg.startsWith("-o=") ? arg.slice(3) : args[++i];
			if (isMissingFlagValue(value)) throw new Error("-o requires a value");
			if (out.output !== undefined) throw new Error("--output was supplied more than once");
			out.output = value;
			continue;
		}
		if (arg.startsWith("--")) {
			const [flag, inline] = arg.split(/=(.*)/s);
			const booleans: Record<
				string,
				"perf" | "verbose" | "transcribe" | "show" | "resetOutput" | "noShorts" | "dryRun"
			> = {
				"--perf": "perf",
				"--verbose": "verbose",
				"--transcribe": "transcribe",
				"--show": "show",
				"--reset-output": "resetOutput",
				"--no-shorts": "noShorts",
				"--dry-run": "dryRun"
			};
			const boolKey = booleans[flag];
			if (boolKey) {
				if (inline !== undefined) throw new Error(`${flag} does not take a value`);
				if (out[boolKey]) throw new Error(`${flag} was supplied more than once`);
				out[boolKey] = true;
				continue;
			}
			// Numeric and textual flags are mapped separately so each assignment has one type.
			const numeric: Record<
				string,
				| "contextTokens"
				| "timeoutMs"
				| "fetchConcurrency"
				| "extractConcurrency"
				| "fetchPacingMs"
				| "maxAttempts"
				| "limit"
			> = {
				"--context-tokens": "contextTokens",
				"--timeout-ms": "timeoutMs",
				"--fetch-concurrency": "fetchConcurrency",
				"--extract-concurrency": "extractConcurrency",
				"--fetch-pacing-ms": "fetchPacingMs",
				"--max-attempts": "maxAttempts",
				"--limit": "limit"
			};
			const textual: Record<
				string,
				"agent" | "model" | "effort" | "output" | "lang" | "whisperCommand" | "whisperModel"
			> = {
				"--agent": "agent",
				"--model": "model",
				"--effort": "effort",
				"--output": "output",
				"--lang": "lang",
				"--whisper-command": "whisperCommand",
				"--whisper-model": "whisperModel"
			};
			const ranges: Record<string, [number, number]> = {
				contextTokens: [4096, Number.MAX_SAFE_INTEGER],
				timeoutMs: [1, Number.MAX_SAFE_INTEGER],
				fetchConcurrency: [1, 64],
				extractConcurrency: [1, 32],
				fetchPacingMs: [0, 600_000],
				maxAttempts: [1, 10],
				limit: [1, 100_000]
			};
			const numericKey = numeric[flag];
			const textualKey = textual[flag];
			if (!numericKey && !textualKey) throw new Error(`Unknown argument: ${flag}`);
			const value = inline ?? args[++i];
			if (isMissingFlagValue(value)) throw new Error(`${flag} requires a value`);
			const duplicate = (lookup: keyof CliArgs) => out[lookup] !== undefined;
			if (numericKey) {
				if (duplicate(numericKey)) throw new Error(`${flag} was supplied more than once`);
				const [min, max] = ranges[numericKey]!;
				const n = Number(value);
				if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid ${flag}`);
				out[numericKey] = n;
			} else if (textualKey) {
				if (duplicate(textualKey)) throw new Error(`${flag} was supplied more than once`);
				out[textualKey] = textualKey === "lang" ? validateSubLangs(value) : value;
			}
		} else if (out.command === "help") {
			// `--help` is a terminal instruction: a source written before or after it must not turn
			// the request for usage into an argument error.
			continue;
		} else if (!out.url && out.command === "run") out.url = arg;
		else throw new Error(`Unexpected argument: ${arg}`);
	}
	if (out.command !== "help") {
		if (out.show && out.command !== "settings") {
			throw new Error("--show is only valid with ytd settings");
		}
		if (out.resetOutput && out.command !== "settings") {
			throw new Error("--reset-output is only valid with ytd settings");
		}
		if (out.output !== undefined && out.command === "add") {
			throw new Error("--output is only valid for run and settings");
		}
		if (out.output !== undefined && out.resetOutput) {
			throw new Error("Cannot combine --output and --reset-output");
		}
		if (out.show && (out.output !== undefined || out.resetOutput)) {
			throw new Error("Cannot combine --show with --output or --reset-output");
		}
		if (out.limit !== undefined && out.command !== "run") {
			throw new Error("--limit is only valid for run");
		}
		if (out.noShorts && out.command !== "run") {
			throw new Error("--no-shorts is only valid for run");
		}
		if (out.lang !== undefined && out.command !== "run") {
			throw new Error("--lang is only valid for run");
		}
		if (out.dryRun && out.command !== "run") {
			throw new Error("--dry-run is only valid for run");
		}
	}
	return out;
}

export function profileFromArgs(args: CliArgs, settings: Settings): AgentProfile | undefined {
	// A trusted custom wrapper may reuse the removed name.
	if (args.agent === REMOVED_AGENT && !settings.adapters[REMOVED_AGENT])
		throw new Error(REMOVED_AGENT_ERROR);
	const previous = settings.selected;
	const agent = args.agent ?? previous?.agent;
	if (!agent) return undefined;
	if (args.agent && args.agent !== previous?.agent && !args.model)
		throw new Error("Changing agent requires --model (or choose both in ytd settings)");
	const changed = agent !== previous?.agent;
	const model = args.model ?? (!changed ? previous?.model : undefined);
	if (!model) throw new Error("Select a model with --model or ytd settings");
	const modelLabel =
		(!changed && previous?.model === model ? previous.modelLabel : undefined) ??
		settings.recent.find((p) => p.agent === agent && p.model === model)?.modelLabel;
	const custom = settings.adapters[agent];
	const profile: AgentProfile = {
		agent,
		model,
		...(modelLabel ? { modelLabel } : {}),
		...(!changed && previous?.model === model
			? {
					...(previous.contextTokens ? { contextTokens: previous.contextTokens } : {}),
					timeoutMs: previous.timeoutMs,
					effort: previous.effort
				}
			: {}),
		...(args.effort ? { effort: args.effort } : {}),
		...(args.contextTokens ? { contextTokens: args.contextTokens } : {}),
		...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
		...(custom ? { custom } : {})
	};
	if (!validateProfile(profile)) throw new Error(`Unknown or invalid agent/model: ${agent}`);
	return profile;
}

export type Choice = { value: string; label: string; hint?: string; disabled?: boolean };
export interface Picker {
	text(message: string, initial?: string): Promise<string>;
	select(
		message: string,
		choices: Choice[],
		initial?: string,
		searchable?: boolean
	): Promise<string>;
}
export class Cancelled extends Error {
	constructor() {
		super("Cancelled; no ingestion started");
	}
}
function checked<T>(value: T | symbol): T {
	if (prompts.isCancel(value)) throw new Cancelled();
	return value as T;
}

/**
 * Make picker display text safe to draw.
 *
 * A label or a hint is built from something outside this process — an agent's own provider list,
 * a model catalog, a trusted adapter's name — so it is printed as text and never allowed to move
 * the cursor or clear the screen. A long label is bounded rather than allowed to wrap the menu
 * into unreadability on a small terminal. The value is returned untouched: it is what gets
 * selected, saved and searched, so shortening it would change the run.
 */
export function displayChoices(choices: Choice[]): Choice[] {
	return choices.map((choice) => ({
		...choice,
		label: oneLine(choice.label, 100),
		...(choice.hint === undefined ? {} : { hint: oneLine(choice.hint, 200) })
	}));
}
const picker: Picker = {
	async text(message, initial) {
		return checked<string>(
			await prompts.text({
				message,
				initialValue: initial,
				validate: (value) => (!value?.trim() ? "Enter a value" : undefined)
			})
		);
	},
	async select(message, options, initialValue, searchable = false) {
		const maxItems = Math.max(2, Math.min(8, (process.stdout.rows ?? 24) - 8));
		const shown = displayChoices(options);
		return checked<string>(
			await (searchable
				? prompts.autocomplete({ message, options: shown, initialValue, maxItems })
				: prompts.select({ message, options: shown, initialValue, maxItems }))
		);
	}
};

// Fallback effort names for harnesses without per-model variants. OpenCode has none: only the
// variants its model metadata lists are offered, because it rejects every other value.
export const EFFORTS: Record<string, string[]> = {
	claude: ["low", "medium", "high", "xhigh", "max"],
	codex: ["none", "minimal", "low", "medium", "high", "xhigh"],
	pi: ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
};

/** Context windows are shown only when the harness reports one. */
const contextHint = (tokens?: number) =>
	tokens === undefined
		? undefined
		: `${
				tokens >= 1_000_000
					? `${Number((tokens / 1_000_000).toFixed(1))}M`
					: `${Math.round(tokens / 1000)}k`
			} context`;

const connectedNames = (providers: OpencodeProvider[]) =>
	providers
		.filter((provider) => provider.connected)
		.map((provider) => provider.name)
		.join(", ");

/** Reads OpenCode's providers; a failed read is reported, never treated as "none connected". */
async function inspectProviders(
	onboarding: OpencodeOnboarding,
	present: Presenter
): Promise<OpencodeProvider[] | undefined> {
	let inspection: OpencodeInspection;
	try {
		inspection = await onboarding.inspect();
	} catch (error) {
		inspection = { standalone: false, error: (error as Error).message };
	}
	if (!inspection.providers) {
		present.line(`OpenCode: ${inspection.error ?? "providers are unavailable"}.`);
		return undefined;
	}
	if (inspection.providers.some((provider) => provider.connected))
		present.line(`OpenCode providers: ${connectedNames(inspection.providers)}.`);
	return inspection.providers;
}

/**
 * Runs OpenCode's own login, which adds or refreshes one provider, then re-reads what OpenCode
 * reports instead of assuming it succeeded. ytd never reads or stores credentials, and nothing is
 * saved until a selection completes.
 */
async function connectProvider(
	onboarding: OpencodeOnboarding,
	present: Presenter
): Promise<OpencodeProvider[] | undefined> {
	let code: number;
	try {
		code = await onboarding.login();
	} catch (error) {
		present.line(`OpenCode: login could not start: ${(error as Error).message}.`);
		code = 1;
	}
	const providers = await inspectProviders(onboarding, present);
	if (code !== 0)
		present.line(
			"OpenCode: login did not complete; saved settings are unchanged. Connect later with: opencode auth login"
		);
	else if (providers && !providers.some((provider) => provider.connected))
		present.line(
			"OpenCode: login finished without a connected provider; saved settings are unchanged."
		);
	return providers;
}

/** Shows connected providers and, when none is connected, offers OpenCode's own login. */
async function prepareOpencode(
	ui: Picker,
	onboarding: OpencodeOnboarding,
	present: Presenter
): Promise<OpencodeProvider[] | undefined> {
	const providers = await inspectProviders(onboarding, present);
	if (!providers || providers.some((provider) => provider.connected)) return providers;
	const action = await ui.select(
		"No OpenCode provider is connected",
		[
			{ value: "login", label: "Connect a provider now", hint: "runs opencode auth login" },
			{
				value: "skip",
				label: "Enter a model ID instead",
				hint: "connect later: opencode auth login"
			}
		],
		"login"
	);
	if (action === "login") return connectProvider(onboarding, present);
	present.line("OpenCode: no provider connected. Connect one with: opencode auth login");
	return providers;
}

async function chooseProfile(
	config: Settings,
	ui: Picker,
	models: typeof discoverModels,
	installed: (name: string) => boolean,
	onboarding: OpencodeOnboarding = opencodeOnboarding,
	present: Presenter = createPresenter()
): Promise<AgentProfile> {
	const names = [...BUILT_INS, ...Object.keys(config.adapters)];
	const readyNames = new Set(
		names.filter((value) => installed(config.adapters[value]?.executable ?? value))
	);
	const savedAgent = names.find(
		(value) => readyNames.has(value) && value === config.selected?.agent
	);
	// A configuration with no saved agent starts on OpenCode when it is installed, without
	// overriding a saved preference, connecting anything, or choosing a model on the user's
	// behalf: every other installed adapter stays one keystroke away.
	const defaultAgent =
		savedAgent ?? [...readyNames].find((value) => value === "opencode") ?? [...readyNames][0];
	// Clack draws no hint for disabled rows and may start on one, so name the state in the label
	// and start on an installed agent. Installed rows say whether they are simply available, the
	// saved choice, or the one the cursor starts on.
	const agents = names
		.map((value) => {
			if (!readyNames.has(value))
				return { value, label: `${value} (not installed)`, disabled: true };
			const state =
				value === savedAgent ? "saved" : value === defaultAgent ? "preferred" : undefined;
			return {
				value,
				// An adapter name is a file's own text: it is displayed, never allowed to drive the
				// terminal. The value stays exact, because it is what gets saved and re-searched.
				label: oneLine(value, 60),
				hint: oneLine(
					[config.adapters[value] ? "trusted wrapper" : "headless", state]
						.filter(Boolean)
						.join(" \u00b7 "),
					80
				)
			};
		})
		.sort((a, b) => Number(Boolean(a.disabled)) - Number(Boolean(b.disabled)));
	const ready = agents.filter((choice) => !choice.disabled);
	if (!ready.length)
		throw new Error(
			"No installed agents found. Configure one separately or add a trusted wrapper with ytd agents add."
		);
	const agent = await ui.select("Agent", agents, (defaultAgent ?? ready[0]!.value) as string, true);
	if (!ready.some((choice) => choice.value === agent))
		throw new Error(
			agent ? `${agent} is not installed; no agent was selected` : "No installed agent was selected"
		);
	// OpenCode lists models only for connected providers, so it is prepared before discovery.
	let providers = agent === "opencode" ? await prepareOpencode(ui, onboarding, present) : undefined;
	let suggestions = await models(agent);
	const recent = config.recent.filter((p) => p.agent === agent);
	const merged = () => {
		const map = new Map<string, ModelSuggestion>();
		const put = (suggestion: ModelSuggestion) => {
			const existing = map.get(suggestion.id);
			if (!existing) {
				map.set(suggestion.id, suggestion);
				return;
			}
			map.set(suggestion.id, {
				...existing,
				...suggestion,
				// Keep a previously catalogued name when the current listing omits it.
				...(!suggestion.label && existing.label ? { label: existing.label } : {})
			});
		};
		for (const p of recent)
			put({
				id: p.model,
				...(p.modelLabel ? { label: p.modelLabel } : {}),
				...(p.contextTokens !== undefined ? { contextTokens: p.contextTokens } : {})
			});
		for (const suggestion of suggestions) put(suggestion);
		return map;
	};
	let model: string;
	let offered: ModelSuggestion[];
	for (;;) {
		const unique = merged();
		// Only OpenCode reports many providers for one agent; other pickers stay one flat list.
		const groups = agent === "opencode" ? providerGroups([...unique.values()]) : undefined;
		const initialProvider = providers?.find((provider) => provider.connected)?.id;
		const provider = groups
			? await ui.select(
					"Provider",
					groups.map((group) => {
						const entry = providers?.find((candidate) => candidate.id === group.id);
						return {
							value: group.id,
							label: entry?.name ?? group.id,
							// Connection state only as OpenCode reports it; a listed model is not entitlement.
							hint: [
								`${group.models.length} model${group.models.length === 1 ? "" : "s"}`,
								entry ? (entry.connected ? "connected" : "not connected") : undefined
							]
								.filter(Boolean)
								.join(" · ")
						};
					}),
					groups.some((group) => group.id === initialProvider) ? initialProvider : undefined,
					true
				)
			: undefined;
		const options = [...unique.values()].filter(
			(option) => !provider || providerOf(option.id) === provider
		);
		// An empty list is a state worth naming: it means nothing was reported or nothing is
		// connected, not that the agent has no models. Exact entry and refresh stay available.
		if (!options.length)
			present.line(
				agent === "opencode"
					? "No models are listed for this provider. Enter an exact model ID, connect another provider, or refresh the catalog."
					: `No model suggestions were reported by ${agent}. Enter an exact model ID.`
			);
		const savedModel = config.selected?.agent === agent ? config.selected.model : undefined;
		const modelChoice = await ui.select(
			"Model",
			options
				.map((option) => {
					const label = option.label ?? option.id;
					return {
						value: option.id,
						label,
						hint: [
							// A display name never hides the exact ID that is saved and searched.
							label === option.id ? undefined : option.id,
							contextHint(option.contextTokens),
							recent.some((p) => p.model === option.id) ? "recent" : undefined,
							option.hint ?? "suggestion; availability depends on your account"
						]
							.filter(Boolean)
							.join(" · ")
					};
				})
				.concat([
					{
						value: "__exact__",
						label: "Enter exact model ID",
						hint: "Any text model supported by this agent and account"
					},
					// A dynamic catalog can change while ytd is open; re-read it without restarting.
					...(agent === "opencode"
						? [
								{
									value: "__connect__",
									label: "Connect another provider",
									hint: "runs opencode auth login to add or refresh one provider"
								},
								{
									value: "__refresh__",
									label: "Refresh model catalog",
									hint: "Re-read providers and models from OpenCode"
								}
							]
						: [])
				]),
			options.some((option) => option.id === savedModel) ? savedModel : undefined,
			true
		);
		if (modelChoice === "__refresh__" || modelChoice === "__connect__") {
			providers =
				modelChoice === "__connect__"
					? await connectProvider(onboarding, present)
					: await inspectProviders(onboarding, present);
			suggestions = await models(agent);
			continue;
		}
		offered = [...unique.values()];
		model = modelChoice === "__exact__" ? (await ui.text("Exact model ID")).trim() : modelChoice;
		break;
	}
	// Only variants the model lists are offered; OpenCode rejects everything else at preflight.
	const variants =
		offered.find((m) => m.id === model)?.variants ?? (agent === "opencode" ? [] : undefined);
	// An OpenCode model ID ending in #variant already selects its variant.
	const effortChoice =
		agent === "opencode" && model.includes("#")
			? "__default__"
			: await ui.select(
					"Effort",
					[
						{ value: "__default__", label: "Use configured agent default" },
						...(variants ?? EFFORTS[agent] ?? []).map((value) => ({
							value,
							label: oneLine(value, 40)
						})),
						{ value: "__exact__", label: "Enter exact effort/variant" }
					],
					"__default__"
				);
	const effort =
		effortChoice === "__exact__"
			? (await ui.text("Exact effort/variant")).trim()
			: effortChoice === "__default__"
				? undefined
				: effortChoice;
	const previous =
		config.selected?.agent === agent && config.selected.model === model
			? config.selected
			: undefined;
	const contextTokens = previous
		? previous.contextTokens
		: offered.find((m) => m.id === model)?.contextTokens;
	const timeoutMs = previous?.timeoutMs;
	const custom = config.adapters[agent];
	const chosen =
		offered.find((m) => m.id === model) ??
		(model.includes("#") ? offered.find((m) => m.id === model.split("#")[0]) : undefined);
	const modelLabel = chosen?.label ? oneLine(chosen.label, 200) : undefined;
	return {
		agent,
		model,
		...(modelLabel && modelLabel !== model ? { modelLabel } : {}),
		...(effort ? { effort } : {}),
		...(contextTokens ? { contextTokens } : {}),
		...(timeoutMs ? { timeoutMs } : {}),
		...(custom ? { custom } : {})
	};
}

export const USAGE =
	"Usage: ytd [youtube-url] [--agent NAME --model ID] [--effort LEVEL] [--output PATH | -o PATH]\n       [--limit N] [--no-shorts] [--lang CODES] [--dry-run]\n       ytd settings [--show | --output PATH | -o PATH | --reset-output] | ytd agents add\nAdvanced: --context-tokens N --timeout-ms N --fetch-concurrency N --extract-concurrency N\n          --fetch-pacing-ms N --max-attempts N --perf --verbose\nOptional local transcription (off by default): --transcribe --whisper-command PATH --whisper-model PATH\nOutput destination precedence: --output/-o > YTD_OUTPUT_DIR > saved outputDir > default Mind Palace.\nNon-interactive runs require a URL and a saved or explicit agent/model (except --dry-run).";

export async function resolveCli(
	argv = process.argv.slice(2),
	options: {
		interactive?: boolean;
		path?: string;
		ui?: Picker;
		models?: typeof discoverModels;
		installed?: (name: string) => boolean;
		onboarding?: OpencodeOnboarding;
		present?: Presenter;
	} = {}
): Promise<{
	url: string;
	profile: AgentProfile | undefined;
	replaceRouting: boolean;
	run: RunSettings;
} | null> {
	const args = parseArgs(argv);
	if (args.command === "help") {
		console.log(USAGE);
		return null;
	}
	const interactive =
		options.interactive ??
		Boolean(process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== "dumb");
	const config = loadSettings(options.path);
	const ui = options.ui ?? picker;
	const models = options.models ?? discoverModels;
	const installed =
		options.installed ?? ((name: string) => Boolean(Bun.which(name, { PATH: process.env.PATH })));
	const onboarding = options.onboarding ?? opencodeOnboarding;
	const present = options.present ?? createPresenter();
	prompts.updateSettings({
		withGuide: false,
		accessible: Boolean(process.env.NO_COLOR || process.env.TERM === "dumb")
	});
	const settingsFlagMode =
		args.command === "settings" && (args.show || args.output !== undefined || args.resetOutput);
	if (args.command !== "run" && !interactive && !settingsFlagMode)
		throw new Error(
			"Settings and adapter setup require an interactive terminal; config.json remains unchanged."
		);
	if (settingsFlagMode) {
		if (args.output !== undefined) {
			const resolved = resolveOutputPath(args.output);
			validateOutputWritable(resolveOutputTarget({ saved: resolved }), { dryRun: true });
			config.outputDir = resolved;
			saveSettings(config, options.path);
			const target = resolveOutputTarget({ saved: config.outputDir });
			present.stage("ok", `Output destination saved: ${target.dir} (${target.mode})`);
			return null;
		}
		if (args.resetOutput) {
			delete config.outputDir;
			saveSettings(config, options.path);
			const target = resolveOutputTarget({});
			present.stage("ok", `Output destination reset to default Mind Palace: ${target.dir}`);
			return null;
		}
		const target = resolveOutputTarget({
			env: process.env.YTD_OUTPUT_DIR,
			saved: config.outputDir
		});
		const rows: [string, string][] = [
			[
				"agent",
				config.selected
					? `${config.selected.agent} / ${displayModel(config.selected)}${config.selected.effort ? ` / ${config.selected.effort}` : ""}`
					: "(not configured)"
			],
			["output", `${target.dir} (${target.mode}, ${target.source})`]
		];
		if (config.outputDir && target.source !== "settings") {
			rows.push(["saved output", config.outputDir]);
		}
		present.entries("Settings", rows);
		return null;
	}
	// Orientation before the first prompt, and nothing more: a person should know what the menus
	// below are for. It is skipped entirely when output is redirected or unstyled.
	if (interactive && args.command !== "add")
		present.header(
			"ytd \u2014 YouTube to verified field notes",
			args.command === "settings"
				? "Choose the agent, model and effort to remember for future runs."
				: "Choose the agent and model for this run, then the source to ingest."
		);
	if (args.command === "add") {
		const name = (await ui.text("Adapter name")).trim();
		if (
			!/^[\w-]+$/.test(name) ||
			BUILT_INS.includes(name as (typeof BUILT_INS)[number]) ||
			config.adapters[name]
		)
			throw new Error("Choose a unique adapter name; existing adapters were preserved");
		const executable = (await ui.text("Trusted executable path (wrapper owns isolation)")).trim();
		if (!installed(executable)) throw new Error("Trusted executable is unavailable");
		const json = await ui.text(
			"Non-secret argument array as JSON; use {model} and {effort}",
			'["--model","{model}"]'
		);
		const argArray: unknown = JSON.parse(json);
		if (!Array.isArray(argArray) || !argArray.every((arg) => typeof arg === "string"))
			throw new Error("Arguments must be a JSON array of strings, never a shell command");
		config.adapters[name] = { executable, args: argArray };
		saveSettings(config, options.path);
		console.log(
			`Added ${name}. The wrapper must read stdin, write its answer to stdout, diagnose on stderr, and exit successfully.`
		);
		return null;
	}
	let profile: AgentProfile | undefined;
	let replaceRouting =
		args.agent !== undefined || args.model !== undefined || args.effort !== undefined;
	const explicit =
		args.agent !== undefined ||
		args.model !== undefined ||
		args.effort !== undefined ||
		args.contextTokens !== undefined ||
		args.timeoutMs !== undefined;
	if (args.command === "settings")
		profile = await chooseProfile(config, ui, models, installed, onboarding, present);
	else {
		try {
			profile = profileFromArgs(args, config);
		} catch (e) {
			if (!interactive || explicit) throw e;
		}
		if (!profile && !args.dryRun && !interactive)
			throw new Error(
				"No saved agent/model. Supply --agent and --model; no fallback was selected."
			);
		if (interactive && !explicit && profile && !args.dryRun) {
			let remembered = profile;
			if (!remembered.modelLabel) {
				try {
					const base = remembered.model.split("#")[0];
					const suggestion = (await models(remembered.agent, remembered.model)).find(
						(m) => m.id === remembered.model || m.id === base
					);
					const label = suggestion?.label ? oneLine(suggestion.label, 200) : undefined;
					if (label && label !== remembered.model)
						remembered = { ...remembered, modelLabel: label };
				} catch {
					/* display metadata is optional; the exact model ID still identifies the run */
				}
			}
			profile = remembered;
			const action = await ui.select(
				`${remembered.agent} / ${displayModel(remembered)}${remembered.effort ? ` / ${remembered.effort}` : ""}`,
				[
					{ value: "run", label: "Run" },
					{ value: "change", label: "Change agent/model" }
				],
				"run"
			);
			if (action === "change") profile = undefined;
		}
		if (!profile && !args.dryRun) {
			profile = await chooseProfile(config, ui, models, installed, onboarding, present);
			replaceRouting = true;
		}
	}
	if ((profile && !validateProfile(profile)) || (!profile && !args.dryRun))
		throw new Error("Invalid agent/model selection");
	if (args.command === "settings") {
		const outputChoice = await ui.select(
			"Output destination",
			[
				...(config.outputDir
					? [{ value: "__keep__", label: "Keep current", hint: config.outputDir }]
					: []),
				{ value: "__default__", label: "Default Mind Palace", hint: PALACE_DIR },
				{ value: "__custom__", label: "Set custom directory" }
			],
			config.outputDir ? "__keep__" : "__default__"
		);
		if (outputChoice === "__default__") {
			delete config.outputDir;
		} else if (outputChoice === "__custom__") {
			const raw = await ui.text("Output directory", config.outputDir);
			const resolved = resolveOutputPath(raw);
			validateOutputWritable(resolveOutputTarget({ saved: resolved }), { dryRun: true });
			config.outputDir = resolved;
		}
	}
	const url =
		args.command === "settings"
			? undefined
			: (args.url ?? (interactive ? await ui.text("YouTube URL") : undefined));
	if (args.command !== "settings" && !url) throw new Error(USAGE);
	if (args.command === "settings" || (interactive && !explicit && profile && !args.dryRun)) {
		config.selected = profile!;
		config.recent = [
			profile!,
			...config.recent.filter(
				(p) =>
					p.agent !== profile!.agent || p.model !== profile!.model || p.effort !== profile!.effort
			)
		].slice(0, 12);
		saveSettings(config, options.path);
	}
	if (args.command === "settings") {
		present.stage("ok", `Saved ${profile!.agent} / ${displayModel(profile!)}`);
		const target = resolveOutputTarget({ saved: config.outputDir });
		present.line(`Output: ${target.dir} (${target.mode})`);
		return null;
	}
	const envOutput = process.env.YTD_OUTPUT_DIR;
	const hasExplicitOutput =
		args.output !== undefined ||
		(envOutput !== undefined && envOutput.trim() !== "") ||
		config.outputDir !== undefined;
	const output = hasExplicitOutput
		? resolveOutputTarget({ flag: args.output, env: envOutput, saved: config.outputDir })
		: undefined;
	return {
		url: url!.trim(),
		profile,
		replaceRouting,
		run: {
			replaceRouting,
			concurrency: {
				...(args.fetchConcurrency !== undefined ? { fetch: args.fetchConcurrency } : {}),
				...(args.extractConcurrency !== undefined ? { extract: args.extractConcurrency } : {}),
				...(args.fetchPacingMs !== undefined ? { fetchPacingMs: args.fetchPacingMs } : {}),
				...(args.maxAttempts !== undefined ? { maxAttempts: args.maxAttempts } : {})
			},
			perf: args.perf ?? false,
			verbose: args.verbose ?? false,
			transcription: args.transcribe
				? {
						enabled: true,
						...(args.whisperCommand !== undefined ? { command: args.whisperCommand } : {}),
						...(args.whisperModel !== undefined ? { model: args.whisperModel } : {})
					}
				: undefined,
			...(args.limit !== undefined ? { limit: args.limit } : {}),
			...(args.noShorts ? { noShorts: true } : {}),
			...(args.lang !== undefined ? { lang: args.lang } : {}),
			...(args.dryRun ? { dryRun: true } : {}),
			...(output ? { output } : {})
		}
	};
}
