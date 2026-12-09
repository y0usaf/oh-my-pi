/**
 * A scripted stand-in for `agy acp` running Google's own agent: real ACP framing (the
 * `AgentSideConnection` omp's own ACP mode serves), no network and no Google account.
 * Tests drive each `session/prompt` with a script. Run as a program (`bun this-file
 * <argv-file> ...args`), it records its arguments and answers every prompt with one line.
 */
import type {
	AgyNativeTransport,
	AgyNativeTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/native-host";
import {
	type Agent,
	AgentSideConnection,
	ClientSideConnection,
	type ContentBlock,
	type PermissionOption,
	type PromptResponse,
	RequestError,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionUpdate,
	type ToolCallUpdate,
	ndJsonStream,
} from "@oh-my-pi/pi-utils/acp";

/** One `session/prompt` as the script sees it. */
export interface PromptTurn {
	sessionId: string;
	prompt: ContentBlock[];
	update(update: SessionUpdate): Promise<void>;
	askPermission(toolCall: ToolCallUpdate, options: PermissionOption[]): Promise<RequestPermissionResponse>;
	/** Resolves when the client sends `session/cancel` for this session. */
	cancelled: Promise<void>;
}

export type PromptScript = (turn: PromptTurn) => Promise<PromptResponse>;

export interface RecordedCall {
	method: string;
	params: Record<string, unknown>;
}

/** The roster `agy acp` advertises: bare model ids plus a separate thought level. */
const CONFIG_OPTIONS: SessionConfigOption[] = [
	{
		id: "model",
		name: "Model",
		type: "select",
		currentValue: "gemini-4-neon",
		options: [
			{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
			{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
		],
	},
	{
		id: "thought_level",
		name: "Thinking level",
		type: "select",
		currentValue: "high",
		options: [
			{ value: "low", name: "Low" },
			{ value: "medium", name: "Medium" },
			{ value: "high", name: "High" },
		],
	},
];

export const ALLOW_ONCE: PermissionOption = { optionId: "allow-once", name: "Allow", kind: "allow_once" };
export const ALLOW_ALWAYS: PermissionOption = {
	optionId: "allow-always",
	name: "Allow always",
	kind: "allow_always",
	_meta: { "agy.security.warning": { message: "Covers every npm command" } },
};
export const REJECT_ONCE: PermissionOption = { optionId: "reject-once", name: "Deny", kind: "reject_once" };

export class FakeAgyAgent {
	readonly calls: RecordedCall[] = [];
	/** Sessions this agent knows: what `session/resume` and `session/load` accept. */
	readonly sessions = new Map<string, SessionUpdate[]>();
	agentCapabilities: Record<string, unknown> = { loadSession: true, sessionCapabilities: { resume: {} } };
	script: PromptScript = async () => ({ stopReason: "end_turn" });
	/** Processes this agent served, as the host started them. */
	spawned = 0;
	readonly #cancels = new Map<string, PromiseWithResolvers<void>>();
	#created = 0;

	methods(): string[] {
		return this.calls.map(call => call.method);
	}

	/** The transport the native host would spawn, over in-memory pipes. */
	connect(options: AgyNativeTransportOptions): AgyNativeTransport {
		this.spawned++;
		const toAgent = new TransformStream<Uint8Array, Uint8Array>();
		const toClient = new TransformStream<Uint8Array, Uint8Array>();
		const connection = new ClientSideConnection(
			() => ({
				requestPermission: (params, request) => options.onPermission(params, request?.signal),
				sessionUpdate: options.onUpdate,
			}),
			ndJsonStream(toAgent.writable, toClient.readable),
		);
		new AgentSideConnection(peer => this.serve(peer), ndJsonStream(toClient.writable, toAgent.readable));
		const exited = Promise.withResolvers<number>();
		let closed = false;
		return {
			connection,
			exited: exited.promise,
			close: () => {
				if (closed) return;
				closed = true;
				exited.resolve(143);
			},
		};
	}

	/** ACP handlers for one connection. */
	serve(peer: AgentSideConnection): Agent {
		const record = (method: string, params: unknown) =>
			this.calls.push({ method, params: params as Record<string, unknown> });
		return {
			initialize: params => {
				record("initialize", params);
				return {
					protocolVersion: 1,
					agentCapabilities: this.agentCapabilities,
					agentInfo: { name: "agy", version: "1.5.22" },
				};
			},
			authenticate: params => {
				record("authenticate", params);
				return {};
			},
			newSession: params => {
				record("session/new", params);
				const sessionId = `session-${++this.#created}`;
				this.sessions.set(sessionId, []);
				return { sessionId, configOptions: CONFIG_OPTIONS };
			},
			resumeSession: params => {
				record("session/resume", params);
				if (!this.sessions.has(params.sessionId)) throw RequestError.invalidParams(undefined, "Session not found");
				return { configOptions: CONFIG_OPTIONS };
			},
			loadSession: async params => {
				record("session/load", params);
				const history = this.sessions.get(params.sessionId);
				if (!history) throw RequestError.invalidParams(undefined, "Session not found");
				for (const update of history) await peer.sessionUpdate({ sessionId: params.sessionId, update });
				return { configOptions: CONFIG_OPTIONS };
			},
			setSessionConfigOption: params => {
				record("session/set_config_option", params);
				return { configOptions: CONFIG_OPTIONS };
			},
			cancel: params => {
				record("session/cancel", params);
				this.#cancels.get(params.sessionId)?.resolve();
			},
			prompt: params => {
				record("session/prompt", params);
				const cancelled = Promise.withResolvers<void>();
				this.#cancels.set(params.sessionId, cancelled);
				const history = this.sessions.get(params.sessionId) ?? [];
				for (const block of params.prompt) history.push({ sessionUpdate: "user_message_chunk", content: block });
				return this.script({
					sessionId: params.sessionId,
					prompt: params.prompt,
					update: async update => {
						history.push(update);
						await peer.sessionUpdate({ sessionId: params.sessionId, update });
					},
					askPermission: (toolCall, options) =>
						peer.requestPermission({ sessionId: params.sessionId, toolCall, options }),
					cancelled: cancelled.promise,
				});
			},
		};
	}
}

if (import.meta.main) {
	const [argvFile, ...args] = process.argv.slice(2);
	await Bun.write(argvFile!, JSON.stringify(args));
	const env = Object.fromEntries(
		["GEMINI_HOME", "SSH_TTY", "AGY_ACP_FORCE_FILE_STORAGE", "ELECTRON_RUN_AS_NODE", "GEMINI_API_KEY"].map(key => [
			key,
			process.env[key] ?? null,
		]),
	);
	await Bun.write(`${argvFile}.env`, JSON.stringify(env));
	const agent = new FakeAgyAgent();
	agent.script = async turn => {
		await turn.update({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "hello from the fake agent" },
		});
		return { stopReason: "end_turn" };
	};
	const stdout = new WritableStream<Uint8Array>({
		write: chunk => {
			process.stdout.write(chunk);
		},
	});
	const stdin = Bun.stdin.stream() as ReadableStream<Uint8Array>;
	new AgentSideConnection(peer => agent.serve(peer), ndJsonStream(stdout, stdin));
}
