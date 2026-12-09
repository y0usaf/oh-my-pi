import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error/classes";
import { streamAntigravityCli } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import {
	AntigravityBridgeDisabledError,
	configureAntigravityCliAgent,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/agent-mode";
import * as binary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import * as credentials from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import { AgyHost } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { type AgyNativeStepOptions, AgyNativeHost } from "@oh-my-pi/pi-ai/providers/antigravity-cli/native-host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { loginAntigravityCli } from "@oh-my-pi/pi-ai/registry/oauth/antigravity-cli";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Message,
	Model,
	ProviderPermissionRequest,
	ProviderToolContent,
	Tool,
	UserMessage,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { RequestPermissionResponse } from "@oh-my-pi/pi-utils/acp";
import { ALLOW_ALWAYS, ALLOW_ONCE, FakeAgyAgent, REJECT_ONCE } from "./helpers/fake-agy-agent";
import { assistantMessage } from "./helpers/uai2";

const MODEL = getBundledModel("antigravity-cli", "gemini-4-neon") as Model<"antigravity-acp">;
const SYSTEM_PROMPT = "omp system prompt: use the edit tool";
const OMP_TOOL: Tool = {
	name: "edit",
	description: "omp's edit tool",
	parameters: { type: "object", properties: {} } as Tool["parameters"],
};
const IMAGE = { type: "image" as const, data: "aW1n", mimeType: "image/png" };

function user(text: string, extra: Partial<UserMessage> = {}): UserMessage {
	return { role: "user", content: text, timestamp: 0, ...extra };
}

/** A finished native turn as omp's transcript records it. */
function agentTurn(sessionId: string, turn: number): AssistantMessage {
	return assistantMessage([{ type: "text", text: "done" }], {
		api: "antigravity-acp",
		provider: "antigravity-cli",
		model: MODEL.id,
		stopReason: "stop",
		providerPayload: { type: "antigravityAgent", sessionId, turn },
	});
}

interface TurnResult {
	message: AssistantMessage;
	events: AssistantMessageEvent[];
	error?: unknown;
}

function hostFor(agent: FakeAgyAgent): AgyNativeHost {
	return new AgyNativeHost("/gemini", { startTransport: async options => agent.connect(options) });
}

async function turn(
	host: AgyNativeHost,
	messages: Message[],
	options: Partial<AgyNativeStepOptions> = {},
	onEvent?: (event: AssistantMessageEvent) => void,
): Promise<TurnResult> {
	const stream = new AssistantMessageEventStream();
	const events: AssistantMessageEvent[] = [];
	const push = stream.push.bind(stream);
	vi.spyOn(stream, "push").mockImplementation(event => {
		events.push(event);
		onEvent?.(event);
		push(event);
	});
	const writer = new StepWriter(MODEL, stream);
	try {
		await host.step(
			MODEL,
			{ systemPrompt: [SYSTEM_PROMPT], messages, tools: [OMP_TOOL] },
			{ cwd: "/work", ...options },
			writer,
		);
		return { message: writer.output, events };
	} catch (error) {
		return { message: writer.output, events, error };
	}
}

function providerTools(message: AssistantMessage): ProviderToolContent[] {
	return message.content.filter((block): block is ProviderToolContent => block.type === "providerTool");
}

afterEach(() => {
	vi.restoreAllMocks();
	configureAntigravityCliAgent(undefined);
});

/** Signed-in agy credentials in omp's api-key envelope; never sent anywhere, the binary is fake. */
const API_KEY = JSON.stringify({
	token: "access",
	refreshToken: "refresh",
	expiresAt: Date.now() + 3_600_000,
	email: "user@example.com",
});

/**
 * Installs a fake `agy` that records each spawn's arguments (one line per process) and then serves
 * {@link FakeAgyAgent} over stdio, with agy's per-account directories under `dir`.
 */
async function installFakeAgy(dir: string): Promise<{ spawns(): Promise<string[]>; geminiDir: string }> {
	const spawnLog = path.join(dir, "spawns.log");
	const fake = path.join(dir, "agy");
	const fixture = path.join(import.meta.dir, "helpers", "fake-agy-agent.ts");
	await Bun.write(
		fake,
		`#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(spawnLog)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} ${JSON.stringify(path.join(dir, "argv.json"))} "$@"\n`,
	);
	await fs.chmod(fake, 0o755);
	const geminiDir = path.join(dir, "gemini");
	vi.spyOn(binary, "resolveAgyBinary").mockResolvedValue(fake);
	vi.spyOn(binary, "agyGeminiDir").mockReturnValue(geminiDir);
	vi.spyOn(binary, "agyNativeProfileDir").mockReturnValue(path.join(dir, "native"));
	vi.spyOn(credentials, "stageAgyCredentials").mockResolvedValue();
	return {
		geminiDir,
		spawns: async () => {
			try {
				return (await Bun.file(spawnLog).text()).split("\n").filter(Boolean);
			} catch {
				return [];
			}
		},
	};
}

describe("antigravity-cli native agent", () => {
	it("streams Google's own turn as thinking, text, a plan and tools it ran itself, sending only the user's input", async () => {
		const agent = new FakeAgyAgent();
		agent.script = async turn => {
			await turn.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning." } });
			await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I'll fix it." } });
			await turn.update({
				sessionUpdate: "plan",
				entries: [
					{ content: "Read the file", priority: "high", status: "completed" },
					{ content: "Edit the file", priority: "high", status: "in_progress" },
				],
			});
			await turn.update({
				sessionUpdate: "tool_call",
				toolCallId: "edit-1",
				title: "Edit src/a.ts",
				kind: "edit",
				status: "pending",
				rawInput: { path: "src/a.ts" },
				locations: [{ path: "/work/src/a.ts" }],
			});
			await turn.update({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "in_progress" });
			await turn.update({
				sessionUpdate: "tool_call_update",
				toolCallId: "edit-1",
				status: "completed",
				content: [{ type: "diff", path: "/work/src/a.ts", oldText: "a\n", newText: "b\n" }],
			});
			await turn.update({
				sessionUpdate: "tool_call",
				toolCallId: "run-1",
				title: "Run npm test",
				kind: "execute",
				status: "in_progress",
				rawInput: { CommandLine: "npm test" },
			});
			await turn.update({
				sessionUpdate: "tool_call_update",
				toolCallId: "run-1",
				status: "failed",
				content: [
					{ type: "terminal", terminalId: "term-1" },
					{ type: "content", content: { type: "text", text: "1 failed" } },
				],
			});
			await turn.update({ sessionUpdate: "usage_update", used: 1234, size: 1_048_576 });
			await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixed." } });
			return {
				stopReason: "end_turn",
				usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, thoughtTokens: 5 },
			};
		};

		const { message, events, error } = await turn(hostFor(agent), [
			user("fix the bug", { content: [{ type: "text", text: "fix the bug" }, IMAGE] }),
		]);

		expect(error).toBeUndefined();
		expect(message.content.map(block => block.type)).toEqual([
			"thinking",
			"text",
			"providerTool",
			"providerTool",
			"providerTool",
			"text",
		]);
		const [plan, edit, run] = providerTools(message);
		expect(plan).toMatchObject({
			kind: "plan",
			status: "in_progress",
			output: "[x] Read the file\n[~] Edit the file",
		});
		expect(edit).toEqual({
			type: "providerTool",
			id: "edit-1",
			title: "Edit src/a.ts",
			kind: "edit",
			status: "completed",
			input: { path: "src/a.ts" },
			diffs: [{ path: "/work/src/a.ts", oldText: "a\n", newText: "b\n" }],
			paths: ["/work/src/a.ts"],
		});
		expect(run).toMatchObject({ id: "run-1", status: "failed", output: "[terminal term-1]\n1 failed" });
		// Each update replaces the call's block in place.
		const editIndex = message.content.indexOf(edit!);
		expect(
			events.filter(event => event.type === "providertool_update" && event.contentIndex === editIndex),
		).toHaveLength(3);
		expect(message.stopReason).toBe("stop");
		expect(message.providerPayload).toEqual({ type: "antigravityAgent", sessionId: "session-1", turn: 1 });
		expect(message.usage).toMatchObject({ contextTokens: 1234, input: 100, output: 20, reasoningTokens: 5 });

		// Google's agent gets the user's blocks only: no omp prompt, tools, MCP bridge or replayed transcript.
		expect(agent.calls.find(call => call.method === "session/new")?.params).toEqual({ cwd: "/work", mcpServers: [] });
		expect(agent.calls.find(call => call.method === "session/prompt")?.params.prompt).toEqual([
			{ type: "text", text: "fix the bug" },
			{ type: "image", data: "aW1n", mimeType: "image/png" },
		]);
		expect(JSON.stringify(agent.calls)).not.toContain(SYSTEM_PROMPT);
	});

	it("sends each later user message alone to the same live session", async () => {
		const agent = new FakeAgyAgent();
		const host = hostFor(agent);
		const first = await turn(host, [user("one")]);
		const second = await turn(host, [user("one"), first.message, user("two", { synthetic: true }), user("three")]);

		expect(second.error).toBeUndefined();
		expect(agent.methods().filter(method => method === "session/new")).toHaveLength(1);
		expect(agent.calls.filter(call => call.method === "session/prompt").at(-1)?.params.prompt).toEqual([
			{ type: "text", text: "three" },
		]);
		expect(second.message.providerPayload).toEqual({ type: "antigravityAgent", sessionId: "session-1", turn: 2 });
	});

	it.each([
		{
			name: "allows once when omp's approval allows",
			answer: (request: ProviderPermissionRequest) =>
				request.options.find(option => option.kind === "allow_once")?.id,
			outcome: { outcome: { outcome: "selected", optionId: "allow-once" } },
		},
		{
			name: "rejects when omp's approval denies",
			answer: (request: ProviderPermissionRequest) =>
				request.options.find(option => option.kind === "reject_once")?.id,
			outcome: { outcome: { outcome: "selected", optionId: "reject-once" } },
		},
		{
			name: "rejects without a handler, never allowing silently",
			answer: undefined,
			outcome: { outcome: { outcome: "selected", optionId: "reject-once" } },
		},
	])("$name", async ({ answer, outcome }) => {
		const agent = new FakeAgyAgent();
		let received: RequestPermissionResponse | undefined;
		agent.script = async turn => {
			received = await turn.askPermission(
				{
					toolCallId: "run-1",
					title: "Run rm -rf build",
					kind: "execute",
					status: "pending",
					rawInput: { CommandLine: "rm -rf build" },
				},
				[ALLOW_ONCE, ALLOW_ALWAYS, REJECT_ONCE],
			);
			return { stopReason: "end_turn" };
		};
		const requests: ProviderPermissionRequest[] = [];
		const onPermission = answer
			? async (request: ProviderPermissionRequest) => {
					requests.push(request);
					return answer(request);
				}
			: undefined;

		const { message } = await turn(hostFor(agent), [user("clean")], { onPermission });

		expect(received).toEqual(outcome as RequestPermissionResponse);
		// The waiting call shows in the transcript while omp decides.
		expect(providerTools(message)).toMatchObject([{ id: "run-1", status: "pending", kind: "execute" }]);
		if (answer) {
			expect(requests).toEqual([
				{
					provider: "antigravity-cli",
					toolCallId: "run-1",
					title: "Run rm -rf build",
					kind: "execute",
					input: { CommandLine: "rm -rf build" },
					paths: [],
					purpose: "approval",
					options: [
						{ id: "allow-once", name: "Allow", kind: "allow_once" },
						{
							id: "allow-always",
							name: "Allow always",
							kind: "allow_always",
							warning: "Covers every npm command",
						},
						{ id: "reject-once", name: "Deny", kind: "reject_once" },
					],
				},
			]);
		}
	});

	it("cancels a question the agent asks when nobody can answer it", async () => {
		const agent = new FakeAgyAgent();
		let received: RequestPermissionResponse | undefined;
		agent.script = async turn => {
			received = await turn.askPermission({ toolCallId: "interaction_1", title: "Which database?" }, [
				{ optionId: "pg", name: "Postgres", kind: "allow_once" },
				{ optionId: "sqlite", name: "SQLite", kind: "allow_once" },
			]);
			return { stopReason: "end_turn" };
		};

		await turn(hostFor(agent), [user("set up storage")]);

		expect(received).toEqual({ outcome: { outcome: "cancelled" } });
	});

	it("cancels mid-turn with session/cancel and continues the same session afterwards", async () => {
		const agent = new FakeAgyAgent();
		const cancelled = Promise.withResolvers<void>();
		agent.script = async turn => {
			await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } });
			await turn.cancelled;
			cancelled.resolve();
			return { stopReason: "cancelled" };
		};
		const host = hostFor(agent);
		const controller = new AbortController();
		const aborted = await turn(host, [user("long task")], { signal: controller.signal }, event => {
			if (event.type === "text_delta") controller.abort();
		});

		expect(aborted.error).toBeInstanceOf(Error);
		expect((aborted.error as Error).message).toBe("Request was aborted");
		// The abort reports at once; agy settles behind it.
		await cancelled.promise;

		agent.script = async () => ({ stopReason: "end_turn" });
		const next = await turn(host, [user("long task"), aborted.message, user("something else")]);
		expect(next.error).toBeUndefined();
		expect(agent.methods().filter(method => method === "session/new")).toHaveLength(1);
		expect(next.message.providerPayload).toEqual({ type: "antigravityAgent", sessionId: "session-1", turn: 1 });
	});

	it.each([
		{
			name: "a retry notice cancels agy's retry loop",
			notice: "⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Quota exceeded\n",
			ends: "cancelled" as const,
		},
		{
			name: "a final quota notice ends the turn",
			notice: "⚠ Individual quota reached. Resets in 1h2m.",
			ends: "end_turn" as const,
		},
	])("surfaces quota exhaustion as a 429: $name", async ({ notice, ends }) => {
		const agent = new FakeAgyAgent();
		const ended = Promise.withResolvers<void>();
		agent.script = async turn => {
			await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: notice } });
			if (ends === "cancelled") await turn.cancelled;
			ended.resolve();
			return { stopReason: ends };
		};

		const { error, message } = await turn(hostFor(agent), [user("hi")]);
		await ended.promise;

		expect(error).toBeInstanceOf(ProviderHttpError);
		expect((error as ProviderHttpError).status).toBe(429);
		expect(message.content).toEqual([]);
		expect(agent.methods().includes("session/cancel")).toBe(ends === "cancelled");
	});

	it.each([
		{
			name: "session/resume when advertised",
			capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
			method: "session/resume",
		},
		{
			name: "session/load, ignoring its history replay",
			capabilities: { loadSession: true },
			method: "session/load",
		},
	])("reopens the recorded session after a restart with $name", async ({ capabilities, method }) => {
		const agent = new FakeAgyAgent();
		await turn(hostFor(agent), [user("remember 42")]);
		agent.agentCapabilities = capabilities;
		agent.script = async turn => {
			await turn.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "42" } });
			return { stopReason: "end_turn" };
		};

		const restarted = hostFor(agent);
		const { message } = await turn(restarted, [user("remember 42"), agentTurn("session-1", 1), user("what was it?")]);

		expect(agent.calls.find(call => call.method === method)?.params).toEqual({
			sessionId: "session-1",
			cwd: "/work",
			mcpServers: [],
		});
		expect(agent.methods().filter(name => name === "session/new")).toHaveLength(1);
		expect(agent.calls.filter(call => call.method === "session/prompt").at(-1)?.params.prompt).toEqual([
			{ type: "text", text: "what was it?" },
		]);
		expect(message.content).toEqual([{ type: "text", text: "42" }]);
		expect(message.providerPayload).toEqual({ type: "antigravityAgent", sessionId: "session-1", turn: 2 });
	});

	it("starts a new session when the recorded one is gone or omp's transcript was rewound", async () => {
		const agent = new FakeAgyAgent();
		const restarted = hostFor(agent);
		const lost = await turn(restarted, [user("a"), agentTurn("session-gone", 3), user("b")]);
		expect(lost.message.providerPayload).toEqual({ type: "antigravityAgent", sessionId: "session-1", turn: 1 });

		const second = await turn(restarted, [user("a"), lost.message, user("c")]);
		expect(second.message.providerPayload).toMatchObject({ sessionId: "session-1", turn: 2 });
		// Editing the first message drops both later turns; Google's history cannot follow, so a new session starts.
		const rewound = await turn(restarted, [user("a, edited")]);
		expect(rewound.message.providerPayload).toEqual({ type: "antigravityAgent", sessionId: "session-2", turn: 1 });
	});

	it("signs in with the agent's own Google login before opening a session, as T3 Code does", async () => {
		const agent = new FakeAgyAgent();
		const { error } = await turn(hostFor(agent), [user("hi")]);

		expect(error).toBeUndefined();
		expect(agent.methods().slice(0, 3)).toEqual(["initialize", "authenticate", "session/new"]);
		expect(agent.calls[1]!.params).toEqual({ methodId: "oauth-personal" });
	});

	it("rejects a request with no new user input instead of improvising one", async () => {
		const agent = new FakeAgyAgent();
		const { error } = await turn(hostFor(agent), [
			user("hi"),
			agentTurn("session-1", 1),
			user("continue", { synthetic: true }),
		]);

		expect((error as Error).message).toContain("only answers your messages");
		expect(agent.methods()).not.toContain("session/prompt");
	});

	it("spawns `agy acp` with Google's default agent and no tool bridge or permission bypass", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agy-native-"));
		try {
			const argvFile = path.join(dir, "argv.json");
			const fake = path.join(dir, "agy");
			const fixture = path.join(import.meta.dir, "helpers", "fake-agy-agent.ts");
			await Bun.write(
				fake,
				`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} ${JSON.stringify(argvFile)} "$@"\n`,
			);
			await fs.chmod(fake, 0o755);
			vi.spyOn(binary, "resolveAgyBinary").mockResolvedValue(fake);
			const geminiDir = path.join(dir, "gemini");
			const host = new AgyNativeHost(geminiDir);

			process.env.GEMINI_API_KEY = "inherited";
			process.env.GEMINI_HOME = "/tmp/inherited-gemini";
			process.env.AGY_ACP_FORCE_FILE_STORAGE = "1";
			process.env.ELECTRON_RUN_AS_NODE = "1";
			const { message, error } = await turn(host, [user("hi")], { cwd: dir });
			await host.dispose();

			expect(error).toBeUndefined();
			expect(message.content).toEqual([{ type: "text", text: "hello from the fake agent" }]);
			expect(await Bun.file(argvFile).json()).toEqual(["acp"]);
			expect(await Bun.file(`${argvFile}.env`).json()).toEqual({
				GEMINI_HOME: null,
				SSH_TTY: process.env.SSH_TTY ?? null,
				AGY_ACP_FORCE_FILE_STORAGE: null,
				ELECTRON_RUN_AS_NODE: null,
				GEMINI_API_KEY: null,
			});
		} finally {
			delete process.env.GEMINI_API_KEY;
			delete process.env.GEMINI_HOME;
			delete process.env.AGY_ACP_FORCE_FILE_STORAGE;
			delete process.env.ELECTRON_RUN_AS_NODE;
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("starts no bridge while native mode is configured: side requests fail, the main loop runs Google's agent", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agy-native-only-"));
		try {
			const agy = await installFakeAgy(dir);
			configureAntigravityCliAgent("native");
			const sessions = new Map();
			const request = (systemPrompt: string, extra: Record<string, unknown> = {}) =>
				streamAntigravityCli(
					MODEL,
					{ systemPrompt: [systemPrompt], messages: [user("fix the parser")] },
					{ apiKey: API_KEY, cwd: dir, sessionId: "omp-session", providerSessionState: sessions, ...extra },
				).result();

			// A title request and a composer prediction are side requests: they never ask for Google's agent.
			const title = await request("Name this session in 3-7 words.", { sessionId: "omp-session:side:title" });
			const prediction = await request("Predict the user's next message.", { maxTokens: 64 });
			for (const side of [title, prediction]) {
				expect(side.stopReason).toBe("error");
				expect(side.errorMessage).toContain("providers.antigravity-cli.agent");
			}
			// A bridge host used directly refuses at its transport too, before writing `bridge.md`.
			const bridge = new AgyHost(path.join(agy.geminiDir, "direct"));
			const stream = new AssistantMessageEventStream();
			const step = bridge.step(
				MODEL,
				{ systemPrompt: [SYSTEM_PROMPT], messages: [user("hi")] },
				{ cwd: dir },
				new StepWriter(MODEL, stream),
			);
			await expect(step).rejects.toBeInstanceOf(AntigravityBridgeDisabledError);
			await bridge.dispose();

			const main = await request(SYSTEM_PROMPT, { agent: "native" });
			for (const host of sessions.values()) await (host as AgyNativeHost).dispose();

			expect(main.content).toEqual([{ type: "text", text: "hello from the fake agent" }]);
			const spawns = await agy.spawns();
			expect(spawns).toHaveLength(1);
			expect(spawns.some(args => args.includes("--agent"))).toBe(false);
			expect(await Bun.file(path.join(agy.geminiDir, "direct", "config", "agents", "bridge.md")).exists()).toBe(
				false,
			);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("fails fast with a non-retryable 403 on ToS account-disabled notices without emitting text", async () => {
		const agent = new FakeAgyAgent();
		agent.script = async req => {
			await req.update({
				sessionUpdate: "agent_message_chunk",
				content: {
					type: "text",
					text: "⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.\n\nSubmit Appeal: https://antigravity.google.com/appeal",
				},
			});
			return { stopReason: "end_turn" };
		};
		const { message, error } = await turn(hostFor(agent), [user("hi")]);
		expect(error).toBeInstanceOf(ProviderHttpError);
		expect((error as ProviderHttpError).status).toBe(403);
		expect((error as ProviderHttpError).message).toContain("disabled");
		expect(message.content).toEqual([]);
	});

	it("defaults to native mode and refuses bridge OAuth token export and refresh", async () => {
		await expect(
			loginAntigravityCli({ onPrompt: async () => "code" } as never),
		).rejects.toBeInstanceOf(AntigravityBridgeDisabledError);
		await expect(
			credentials.refreshAgyCredentials({ access: "a", refresh: "r", expires: 1 }),
		).rejects.toBeInstanceOf(AntigravityBridgeDisabledError);
	});
});
