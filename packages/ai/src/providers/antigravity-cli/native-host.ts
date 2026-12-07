/**
 * Google's own Antigravity agent over ACP: `agy acp` with its default agent,
 * Google's system prompt, tools, permission rules and conversation history.
 * omp sends each user turn as one `session/prompt` and shows what the agent
 * streams; it runs none of the agent's tools and never replays the transcript.
 * One ACP session serves one omp session and is resumed by id.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord, logger, VERSION } from "@oh-my-pi/pi-utils";
import {
	ClientSideConnection,
	type ContentBlock,
	type LoadSessionResponse,
	ndJsonStream,
	type PermissionOption,
	type PlanEntry,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
	type ToolCallUpdate,
} from "@oh-my-pi/pi-utils/acp";
import type {
	AntigravityAgentPayload,
	Context,
	Message,
	Model,
	ProviderPermissionHandler,
	ProviderPermissionOption,
	ProviderSessionState,
	ProviderToolContent,
	ProviderToolDiff,
} from "../../types";
import { resolveAgyBinary } from "./binary";
import { agyCredentialEnv } from "./credentials";
import {
	type AgyScheduler,
	agyModelValue,
	emit,
	FINAL_NOTICE,
	mapAgyError,
	mayBecomeRetryNotice,
	modelValues,
	quotaNotice,
	RETRY_NOTICE,
	rateLimitError,
	scheduleTimer,
	TRAILING_WARNING,
	thoughtLevel,
	withTimeout,
} from "./host";
import { inputBlocks } from "./reconcile";
import type { StepWriter } from "./step-writer";

const STARTUP_TIMEOUT_MS = 60_000;
const CANCEL_TIMEOUT_MS = 5_000;
/** Tool output kept per call; the agent keeps the full result in its own history. */
const MAX_TOOL_OUTPUT = 16_000;
const TRUNCATED_OUTPUT = "[earlier output truncated]\n";
/** agy routes its own questions to the user through `session/request_permission` with these call ids. */
const QUESTION_CALL = /^interaction_/;
const SECURITY_WARNING_META = "agy.security.warning";
const PLAN_ID = "acp:plan";
const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

/** Per-turn request settings. */
export interface AgyNativeStepOptions {
	cwd?: string;
	reasoning?: string;
	signal?: AbortSignal;
	/** Answers the agent's permission requests; absent, every request is rejected. */
	onPermission?: ProviderPermissionHandler;
}

/** ACP operations the native host uses; injectable for tests. */
export type AgyNativeConnection = Pick<
	ClientSideConnection,
	| "initialize"
	| "authenticate"
	| "newSession"
	| "loadSession"
	| "resumeSession"
	| "setSessionConfigOption"
	| "prompt"
	| "cancel"
	| "signal"
>;

/** Owned process/connection resources. close must terminate the transport and is idempotent. */
export interface AgyNativeTransport {
	connection: AgyNativeConnection;
	exited: Promise<number>;
	close(): void;
}

/** Arguments for the production transport or an isolated test transport. */
export interface AgyNativeTransportOptions {
	geminiDir: string;
	cwd: string;
	signal: AbortSignal;
	onUpdate(notification: SessionNotification): void;
	onPermission(request: RequestPermissionRequest, signal: AbortSignal | undefined): Promise<RequestPermissionResponse>;
}

/** Dependency seam for deterministic ACP lifecycle tests, not an alternative inference API. */
export interface AgyNativeHostOptions {
	startTransport?: (options: AgyNativeTransportOptions) => Promise<AgyNativeTransport>;
	startupTimeoutMs?: number;
	cancelTimeoutMs?: number;
	schedule?: AgyScheduler;
}

interface NativeProcess extends AgyNativeTransport {
	token: object;
	cwd: string;
	/** The agent advertises `session/resume` (reopen without replaying history). */
	resume: boolean;
	/** The agent advertises `session/load` (reopen, replaying history as updates omp ignores). */
	load: boolean;
	onClosed(): void;
}

interface NativeSession {
	id: string;
	/** Turns completed in this session, as recorded on the last assistant message omp holds. */
	turn: number;
	/** Live in the current process. */
	open: boolean;
	agyModel?: string;
	agyModels?: string[];
	effort?: string;
	defaultEffort?: string;
}

interface NativeStep {
	writer: StepWriter;
	onPermission?: ProviderPermissionHandler;
	/** Aborted when the step ends early: withdraws open permission prompts. */
	controller: AbortController;
	done: PromiseWithResolvers<void>;
	aborted: boolean;
	cancelling: boolean;
	prompt?: Promise<PromptResponse>;
	tools: Map<string, ToolCallUpdate>;
}

/** Owns one `agy acp` process running Google's agent and the ACP session of one omp session. */
export class AgyNativeHost implements ProviderSessionState {
	readonly #geminiDir: string;
	readonly #options: Required<AgyNativeHostOptions>;
	readonly #exits = new Set<Promise<number>>();
	#process: NativeProcess | undefined;
	#session: NativeSession | undefined;
	#step: NativeStep | undefined;
	#loading = false;
	/** A cancelled prompt still settling; the next turn waits for it. */
	#draining: Promise<void> | undefined;
	#contextTokens = 0;
	/** Trailing line of streamed text withheld because it may still become a quota notice. */
	#held: { kind: "text" | "thinking"; text: string } | undefined;

	/** geminiDir is the account-scoped agy configuration and conversation directory. */
	constructor(geminiDir: string, options: AgyNativeHostOptions = {}) {
		this.#geminiDir = geminiDir;
		this.#options = {
			startTransport: options.startTransport ?? startNativeTransport,
			startupTimeoutMs: options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
			cancelTimeoutMs: options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS,
			schedule: options.schedule ?? scheduleTimer,
		};
	}

	/** Send the user's new input as one ACP prompt and stream the agent's turn until it ends. */
	async step(model: Model, context: Context, options: AgyNativeStepOptions, writer: StepWriter): Promise<void> {
		if (this.#step) throw new Error("Antigravity CLI is already running a request for this session");
		const step: NativeStep = {
			writer,
			onPermission: options.onPermission,
			controller: new AbortController(),
			done: Promise.withResolvers<void>(),
			aborted: false,
			cancelling: false,
			tools: new Map(),
		};
		step.done.promise.catch(() => undefined);
		this.#step = step;
		const onAbort = () => {
			step.aborted = true;
			void this.#cancel(step, new Error("Request was aborted"));
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (options.signal?.aborted) onAbort();
			step.controller.signal.throwIfAborted();
			const input = newInput(context.messages);
			if (input.length === 0) {
				throw new Error(
					"Antigravity's own agent only answers your messages; omp's automatic follow-ups are not available in this mode.",
				);
			}
			const cwd = options.cwd ?? process.cwd();
			if (this.#draining) await this.#setup(step, this.#draining);
			this.#reconcile(latestTurn(context.messages));
			const agy = this.#process;
			if (!agy || agy.cwd !== cwd) {
				this.#stopProcess();
				await this.#setup(step, this.#startProcess(cwd, step));
			}
			if (!this.#session?.open) await this.#setup(step, this.#openSession(cwd));
			await this.#setup(step, this.#configure(model, options.reasoning));
			step.controller.signal.throwIfAborted();
			this.#prompt(step, input);
			await step.done.promise;
		} catch (error) {
			// A failure before the prompt leaves the process in an unknown state; after it, the
			// process and session stay usable for the next turn.
			if (!step.prompt) this.#stopProcess();
			this.#settle(step, error);
			throw step.aborted ? new Error("Request was aborted") : mapAgyError(error);
		} finally {
			options.signal?.removeEventListener("abort", onAbort);
			if (this.#step === step) this.#step = undefined;
		}
	}

	/** Stop the process; the agent's conversation stays on disk and later requests resume it. */
	close(): void {
		const step = this.#step;
		if (step) this.#settle(step, new Error("Antigravity CLI session closed"));
		this.#stopProcess();
		this.#session = undefined;
	}

	/** close, then wait for the process to exit. Google's conversations are the user's history and are kept. */
	async dispose(): Promise<void> {
		this.close();
		await withTimeout(
			Promise.all(this.#exits),
			this.#options.cancelTimeoutMs,
			"Antigravity CLI did not exit",
			this.#options.schedule,
		);
	}

	/**
	 * Continue the live session only while omp's transcript still ends at its last turn. A
	 * rewound or edited transcript cannot be mirrored into Google's history, so it starts a
	 * new session; a host without one (omp restarted) reopens the recorded session.
	 */
	#reconcile(latest: AntigravityAgentPayload | undefined): void {
		const session = this.#session;
		if (session && (latest ? latest.sessionId === session.id && latest.turn === session.turn : session.turn === 0))
			return;
		this.#session = latest ? { id: latest.sessionId, turn: latest.turn, open: false } : undefined;
	}

	async #setup<T>(step: NativeStep, operation: Promise<T>): Promise<T> {
		const interrupted = Promise.withResolvers<never>();
		const onAbort = () => interrupted.reject(step.controller.signal.reason);
		step.controller.signal.addEventListener("abort", onAbort, { once: true });
		if (step.controller.signal.aborted) onAbort();
		try {
			return await withTimeout(
				Promise.race([operation, interrupted.promise]),
				this.#options.startupTimeoutMs,
				"Antigravity CLI setup timed out",
				this.#options.schedule,
			);
		} finally {
			step.controller.signal.removeEventListener("abort", onAbort);
		}
	}

	#requireProcess(): NativeProcess {
		if (!this.#process) throw new Error("Antigravity CLI process is unavailable");
		return this.#process;
	}

	async #startProcess(cwd: string, step: NativeStep): Promise<void> {
		const token = {};
		const starting = this.#options.startTransport({
			geminiDir: this.#geminiDir,
			cwd,
			signal: step.controller.signal,
			onUpdate: notification => {
				if (this.#process?.token !== token) return;
				try {
					this.#onUpdate(notification);
				} catch (error) {
					const active = this.#step;
					if (active) this.#settle(active, error);
				}
			},
			onPermission: (request, signal) =>
				this.#process?.token === token ? this.#onPermission(request, signal) : Promise.resolve(CANCELLED),
		});
		void starting.then(
			transport => {
				if (step.controller.signal.aborted) transport.close();
			},
			() => undefined,
		);
		const transport = await starting;
		const agy: NativeProcess = {
			connection: transport.connection,
			exited: transport.exited,
			close: () => transport.close(),
			token,
			cwd,
			resume: false,
			load: false,
			onClosed: () => {
				if (this.#process === agy) this.#lost(new Error("Antigravity CLI ACP connection closed"));
			},
		};
		this.#process = agy;
		this.#exits.add(transport.exited);
		void transport.exited.then(
			code => {
				this.#exits.delete(transport.exited);
				if (this.#process === agy) this.#lost(new Error(`Antigravity CLI exited with code ${code}`));
			},
			() => {
				if (this.#process === agy) this.#lost(new Error("Antigravity CLI process exit failed"));
			},
		);
		agy.connection.signal.addEventListener("abort", agy.onClosed, { once: true });
		if (agy.connection.signal.aborted) agy.onClosed();
		const initialized = await agy.connection.initialize({
			protocolVersion: 1,
			clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			clientInfo: { name: "omp", title: "oh-my-pi", version: VERSION },
		});
		const capabilities = initialized.agentCapabilities;
		agy.load = capabilities?.loadSession === true;
		agy.resume = isRecord(capabilities?.sessionCapabilities) && isRecord(capabilities.sessionCapabilities.resume);
		await agy.connection.authenticate({ methodId: "oauth-personal" }).catch((error: unknown) => {
			throw new Error(
				`Antigravity is not signed in for ${this.#geminiDir}. In a terminal on this machine run: SSH_TTY=1 GEMINI_HOME=${this.#geminiDir} agy acp --login (${error instanceof Error ? error.message : String(error)})`,
			);
		});
	}

	#stopProcess(): void {
		const agy = this.#process;
		this.#process = undefined;
		this.#held = undefined;
		if (this.#session) this.#session.open = false;
		if (!agy) return;
		agy.connection.signal.removeEventListener("abort", agy.onClosed);
		agy.close();
	}

	/** The process died: fail the running turn; the next one resumes the session in a new process. */
	#lost(error: Error): void {
		const step = this.#step;
		this.#stopProcess();
		if (step) this.#settle(step, error);
	}

	/** Reopen the recorded session without replaying it, or start a new one. */
	async #openSession(cwd: string): Promise<void> {
		const agy = this.#requireProcess();
		const recorded = this.#session;
		if (recorded && (agy.resume || agy.load)) {
			try {
				const request = { sessionId: recorded.id, cwd, mcpServers: [] };
				let reopened: LoadSessionResponse;
				if (agy.resume) reopened = await agy.connection.resumeSession(request);
				else {
					// `session/load` replays the conversation as updates; omp already shows it.
					this.#loading = true;
					try {
						reopened = await agy.connection.loadSession(request);
					} finally {
						this.#loading = false;
					}
				}
				if (this.#process !== agy) throw new Error("Antigravity CLI stopped while reopening its session");
				this.#session = {
					id: recorded.id,
					turn: recorded.turn,
					open: true,
					agyModels: modelValues(reopened.configOptions),
					defaultEffort: thoughtLevel(reopened.configOptions),
				};
				this.#contextTokens = 0;
				return;
			} catch (error) {
				if (this.#process !== agy) throw error;
				logger.warn("Antigravity CLI could not reopen its session; starting a new one", {
					sessionId: recorded.id,
					error: String(error),
				});
			}
		} else if (recorded) {
			logger.warn("Antigravity CLI cannot reopen sessions; starting a new one", { sessionId: recorded.id });
		}
		const created = await agy.connection.newSession({ cwd, mcpServers: [] });
		this.#session = {
			id: created.sessionId,
			turn: 0,
			open: true,
			agyModels: modelValues(created.configOptions),
			defaultEffort: thoughtLevel(created.configOptions),
		};
		this.#contextTokens = 0;
	}

	async #configure(model: Model, effort: string | undefined): Promise<void> {
		const session = this.#session;
		if (!session) throw new Error("Antigravity CLI session is unavailable");
		const connection = this.#requireProcess().connection;
		const agyModel = agyModelValue(model, effort, session.agyModels);
		if (session.agyModel !== agyModel) {
			const response = await connection.setSessionConfigOption({
				sessionId: session.id,
				configId: "model",
				value: agyModel,
			});
			session.agyModel = agyModel;
			session.agyModels = modelValues(response.configOptions) ?? session.agyModels;
			session.defaultEffort = thoughtLevel(response.configOptions) ?? session.defaultEffort;
			session.effort = thoughtLevel(response.configOptions);
		}
		// An effort-suffixed model value already pins the thought level.
		const desired = agyModel === model.id ? (effort ?? session.defaultEffort) : undefined;
		if (desired && session.effort !== desired) {
			await connection.setSessionConfigOption({ sessionId: session.id, configId: "thought_level", value: desired });
			session.effort = desired;
		}
	}

	#prompt(step: NativeStep, blocks: ContentBlock[]): void {
		const session = this.#session;
		if (!session) throw new Error("Antigravity CLI session is unavailable");
		this.#held = undefined;
		const prompt = this.#requireProcess().connection.prompt({ sessionId: session.id, prompt: blocks });
		step.prompt = prompt;
		prompt
			.then(
				response => this.#turnEnded(step, session, response),
				error => {
					if (!step.cancelling) this.#settle(step, error);
				},
			)
			.catch(error => this.#settle(step, error));
	}

	#turnEnded(step: NativeStep, session: NativeSession, response: PromptResponse): void {
		if (this.#step !== step || step.cancelling || step.writer.done) return;
		if (response.stopReason === "cancelled") {
			this.#settle(step, new Error("Antigravity CLI cancelled the request"));
			return;
		}
		if (response.stopReason === "refusal") {
			this.#settle(step, new Error("Antigravity refused the request"));
			return;
		}
		const exhausted = this.#held && quotaNotice(FINAL_NOTICE, this.#held.text);
		if (exhausted) {
			this.#settle(step, rateLimitError(exhausted));
			return;
		}
		this.#releaseHeld(step.writer);
		step.writer.usage(this.#contextTokens, response.usage);
		session.turn++;
		step.writer.finish(response.stopReason === "max_tokens" ? "length" : "stop", {
			type: "antigravityAgent",
			sessionId: session.id,
			turn: session.turn,
		});
		step.done.resolve();
	}

	/** End `step` with `error` once; anything the agent still sends for it is ignored. */
	#settle(step: NativeStep, error: unknown): void {
		if (!step.controller.signal.aborted) step.controller.abort(error);
		step.done.reject(error);
	}

	/**
	 * `session/cancel`, then wait for the prompt to settle so the next turn starts clean. An agent
	 * that does not confirm in time is stopped; its session is reopened next turn.
	 */
	async #cancel(step: NativeStep, error: Error): Promise<void> {
		if (step.cancelling || step.writer.done) return;
		step.cancelling = true;
		const prompt = step.prompt;
		const session = this.#session;
		const agy = this.#process;
		// Withdraw any open permission prompt and report the end now; the agent settles behind it.
		this.#settle(step, error);
		if (!prompt || !session || !agy) return;
		const draining = withTimeout(
			Promise.all([agy.connection.cancel({ sessionId: session.id }), prompt.catch(() => undefined)]),
			this.#options.cancelTimeoutMs,
			"Antigravity CLI did not confirm cancellation",
			this.#options.schedule,
		).then(
			() => undefined,
			() => {
				if (this.#process === agy) this.#stopProcess();
			},
		);
		this.#draining = draining;
		await draining;
		if (this.#draining === draining) this.#draining = undefined;
	}

	#onUpdate(notification: SessionNotification): void {
		const step = this.#step;
		if (
			this.#loading ||
			!step?.prompt ||
			step.cancelling ||
			step.controller.signal.aborted ||
			notification.sessionId !== this.#session?.id
		)
			return;
		const update = notification.update;
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk":
				if (update.content.type === "text")
					this.#stream(
						step,
						update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking",
						update.content.text,
					);
				return;
			case "usage_update":
				this.#contextTokens = update.used;
				return;
			case "tool_call":
			case "tool_call_update": {
				const { sessionUpdate: _, ...call } = update;
				this.#trackTool(step, call);
				return;
			}
			case "plan":
				this.#releaseHeld(step.writer);
				step.writer.providerTool(planBlock(update.entries));
				return;
		}
	}

	/** Merge an ACP tool call or update into the call's block: fields an update omits keep their value. */
	#trackTool(step: NativeStep, update: ToolCallUpdate): ProviderToolContent {
		const previous = step.tools.get(update.toolCallId);
		const call: ToolCallUpdate = {
			toolCallId: update.toolCallId,
			title: update.title ?? previous?.title,
			kind: update.kind ?? previous?.kind,
			status: update.status ?? previous?.status,
			content: update.content ?? previous?.content,
			locations: update.locations ?? previous?.locations,
			rawInput: update.rawInput ?? previous?.rawInput,
			rawOutput: update.rawOutput ?? previous?.rawOutput,
		};
		step.tools.set(update.toolCallId, call);
		const block = toolBlock(call);
		this.#releaseHeld(step.writer);
		step.writer.providerTool(block);
		return block;
	}

	async #onPermission(
		request: RequestPermissionRequest,
		signal: AbortSignal | undefined,
	): Promise<RequestPermissionResponse> {
		const step = this.#step;
		if (!step?.prompt || step.cancelling || step.controller.signal.aborted || request.sessionId !== this.#session?.id)
			return CANCELLED;
		const block = this.#trackTool(step, request.toolCall);
		const question = QUESTION_CALL.test(request.toolCall.toolCallId);
		let chosen: string | undefined;
		if (step.onPermission) {
			const withdrawn = signal ? AbortSignal.any([step.controller.signal, signal]) : step.controller.signal;
			try {
				chosen = await step.onPermission(
					{
						provider: step.writer.output.provider,
						toolCallId: block.id,
						title: block.title,
						kind: block.kind,
						input: block.input,
						paths: block.paths ?? [],
						purpose: question ? "question" : "approval",
						options: request.options.map(permissionOption),
					},
					withdrawn,
				);
			} catch (error) {
				logger.warn("Antigravity CLI permission handler failed; rejecting the request", { error: String(error) });
				chosen = undefined;
			}
			if (withdrawn.aborted) return CANCELLED;
		} else if (!question) {
			chosen = request.options.find(option => option.kind === "reject_once")?.optionId;
		}
		return chosen !== undefined && request.options.some(option => option.optionId === chosen)
			? { outcome: { outcome: "selected", optionId: chosen } }
			: CANCELLED;
	}

	/**
	 * agy may split a quota notice across chunks, so the unfinished last line is withheld until
	 * it either reads as a quota notice or can no longer become one; a trailing warning line is
	 * withheld until the turn continues past it or ends on it.
	 */
	#stream(step: NativeStep, kind: "text" | "thinking", chunk: string): void {
		if (this.#held?.kind !== kind) this.#releaseHeld(step.writer);
		const text = (this.#held?.text ?? "") + chunk;
		this.#held = undefined;
		const exhausted = quotaNotice(RETRY_NOTICE, text);
		if (exhausted) {
			void this.#cancel(step, rateLimitError(exhausted));
			return;
		}
		const lineStart = text.lastIndexOf("\n") + 1;
		const retryStart = mayBecomeRetryNotice(text.slice(lineStart)) ? lineStart : text.length;
		const visible = text.slice(0, Math.min(retryStart, TRAILING_WARNING.exec(text)?.index ?? text.length));
		if (visible.length < text.length) this.#held = { kind, text: text.slice(visible.length) };
		if (visible) emit(step.writer, kind, visible);
	}

	#releaseHeld(writer: StepWriter): void {
		const held = this.#held;
		this.#held = undefined;
		if (held) emit(writer, held.kind, held.text);
	}
}

/** The user's input since omp's last assistant message; omp's own synthetic follow-ups are not the agent's to answer. */
function newInput(messages: readonly Message[]): ContentBlock[] {
	const last = messages.findLastIndex(message => message.role === "assistant");
	return messages
		.slice(last + 1)
		.flatMap(message =>
			(message.role === "user" && !message.synthetic) || (message.role === "developer" && message.userInitiated)
				? inputBlocks(message)
				: [],
		);
}

/** The newest native turn omp's transcript records. */
function latestTurn(messages: readonly Message[]): AntigravityAgentPayload | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "assistant" && message.providerPayload?.type === "antigravityAgent")
			return message.providerPayload;
	}
	return undefined;
}

function toolBlock(call: ToolCallUpdate): ProviderToolContent {
	const output: string[] = [];
	const diffs: ProviderToolDiff[] = [];
	for (const item of call.content ?? []) {
		if (item.type === "diff") {
			diffs.push({
				path: item.path,
				...(item.oldText != null ? { oldText: item.oldText } : {}),
				newText: item.newText,
			});
		} else if (item.type === "terminal") {
			output.push(`[terminal ${item.terminalId}]`);
		} else if (item.content.type === "text") {
			output.push(item.content.text);
		} else if (item.content.type === "resource" && "text" in item.content.resource) {
			output.push(item.content.resource.text);
		} else if (item.content.type === "resource_link") {
			output.push(item.content.uri);
		}
	}
	if (output.length === 0 && call.rawOutput !== undefined && call.rawOutput !== null) {
		output.push(typeof call.rawOutput === "string" ? call.rawOutput : JSON.stringify(call.rawOutput, null, 2));
	}
	const text = output.join("\n");
	const paths = (call.locations ?? []).map(location => location.path);
	return {
		type: "providerTool",
		id: call.toolCallId,
		title: call.title || "Tool",
		...(call.kind ? { kind: call.kind } : {}),
		status: call.status ?? "pending",
		...(isRecord(call.rawInput) ? { input: call.rawInput } : {}),
		...(text
			? { output: text.length > MAX_TOOL_OUTPUT ? TRUNCATED_OUTPUT + text.slice(-MAX_TOOL_OUTPUT) : text }
			: {}),
		...(diffs.length > 0 ? { diffs } : {}),
		...(paths.length > 0 ? { paths } : {}),
	};
}

/** ACP replaces the whole plan on every update; it renders as one checklist block per turn. */
function planBlock(entries: readonly PlanEntry[]): ProviderToolContent {
	const marks = { pending: "[ ]", in_progress: "[~]", completed: "[x]" } as const;
	return {
		type: "providerTool",
		id: PLAN_ID,
		title: "Plan",
		kind: "plan",
		status: entries.every(entry => entry.status === "completed") ? "completed" : "in_progress",
		output: entries.map(entry => `${marks[entry.status]} ${entry.content}`).join("\n"),
	};
}

function permissionOption(option: PermissionOption): ProviderPermissionOption {
	const meta = option._meta?.[SECURITY_WARNING_META];
	const warning = isRecord(meta)
		? [meta.message, meta.title].find((text): text is string => typeof text === "string" && text.trim() !== "")
		: undefined;
	return {
		id: option.optionId,
		name: option.name,
		kind: option.kind,
		...(warning ? { warning: warning.trim() } : {}),
	};
}

const STRIPPED_ENV: Record<string, true> = {
	GEMINI_API_KEY: true,
	GOOGLE_API_KEY: true,
	GOOGLE_APPLICATION_CREDENTIALS: true,
	GOOGLE_CLOUD_PROJECT: true,
	GOOGLE_CLOUD_LOCATION: true,
	GOOGLE_CLOUD_QUOTA_PROJECT: true,
	GOOGLE_GENAI_USE_VERTEXAI: true,
	GCLOUD_PROJECT: true,
	CLOUDSDK_CORE_PROJECT: true,
	AGY_ACP_CCPA_PROJECT: true,
	AGY_ACP_ENABLE_OAUTH: true,
	GEMINI_HOME: true,
	AGY_ACP_FORCE_FILE_STORAGE: true,
	ANTIGRAVITY_HARNESS_PATH: true,
	BROWSER: true,
	PYTHONUNBUFFERED: true,
	ELECTRON_RUN_AS_NODE: true,
	CHROME_CRASHPAD_PIPE_NAME: true,
};
const CA_BUNDLES = [
	"/etc/ssl/certs/ca-bundle.crt",
	"/etc/ssl/certs/ca-certificates.crt",
	"/etc/pki/tls/certs/ca-bundle.crt",
	"/etc/ssl/cert.pem",
];

export async function agyNativeEnv(home: string, base: Record<string, string | undefined> = Bun.env) {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(base)) {
		if (value !== undefined && STRIPPED_ENV[key.toUpperCase()] !== true) env[key] = value;
	}
	const acp = path.join(home, "antigravity-acp");
	const tmp = path.join(acp, "tmp");
	await fs.mkdir(tmp, { recursive: true, mode: 0o700 });
	await Bun.write(path.join(acp, "settings.json"), '{"auth":{"type":"oauth-personal"}}\n');
	let ca: string | undefined;
	if (base.SSL_CERT_FILE === undefined && base.SSL_CERT_DIR === undefined) {
		for (const candidate of [base.NIX_SSL_CERT_FILE, ...CA_BUNDLES]) {
			if (candidate && path.isAbsolute(candidate) && (await Bun.file(candidate).exists())) {
				ca = candidate;
				break;
			}
		}
	}
	return {
		...env,
		...(ca ? { SSL_CERT_FILE: ca } : {}),
		...agyCredentialEnv(),
		GEMINI_HOME: home,
		AGY_ACP_FORCE_FILE_STORAGE: "1",
		PYTHONUNBUFFERED: "1",
		ELECTRON_RUN_AS_NODE: "1",
		TMPDIR: tmp,
	};
}

/** Production ACP subprocess running Google's default agent with its own permission prompts. */
async function startNativeTransport(options: AgyNativeTransportOptions): Promise<AgyNativeTransport> {
	const binary = await resolveAgyBinary();
	options.signal.throwIfAborted();
	const child = Bun.spawn([binary, "acp"], {
		cwd: options.cwd,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		env: await agyNativeEnv(options.geminiDir),
	});
	let closed = false;
	// SIGTERM lets the agent finish writing its conversation, which later turns resume.
	const close = () => {
		if (closed) return;
		closed = true;
		child.kill("SIGTERM");
	};
	try {
		const input = new WritableStream<Uint8Array>({
			write: async chunk => {
				child.stdin.write(chunk);
				await child.stdin.flush();
			},
			close: async () => {
				await child.stdin.end();
			},
		});
		const connection = new ClientSideConnection(
			() => ({
				requestPermission: (params, request) => options.onPermission(params, request?.signal),
				sessionUpdate: options.onUpdate,
			}),
			ndJsonStream(input, child.stdout),
		);
		return { connection, exited: child.exited, close };
	} catch (error) {
		close();
		throw error;
	}
}
