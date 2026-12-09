import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	AuthStorage,
	type Model,
	type ProviderPermissionRequest,
	type ProviderToolContent,
} from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { configureAntigravityCliAgent } from "@oh-my-pi/pi-ai/providers/antigravity-cli/agent-mode";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import * as agyCredentials from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mapAgentSessionEventToAcpSessionUpdates } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-event-mapper";
import { ComposerPredictionController } from "@oh-my-pi/pi-coding-agent/modes/controllers/composer-prediction-controller";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import {
	ANTIGRAVITY_SUBAGENT_UNAVAILABLE,
	antigravityAgentStreamOptions,
	createProviderPermissionHandler,
} from "@oh-my-pi/pi-coding-agent/session/antigravity-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { generateSessionTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { Composer } from "../src/ui/composer/composer";
import { resolveModelCompactionSettings } from "@oh-my-pi/pi-coding-agent/session/model-compaction-threshold";
import { providerToolView } from "@oh-my-pi/pi-coding-agent/ui/transcript/messages/provider-tool-view";

const AGY = getBundledModel("antigravity-cli", "gemini-4-neon") as Model;
const SONNET = getBundledModel("anthropic", "claude-sonnet-4-5") as Model;
const NATIVE = { "providers.antigravity-cli.agent": "native" } as const;
const ref = (model: Model) => `${model.provider}/${model.id}`;

afterEach(() => {
	vi.restoreAllMocks();
	configureAntigravityCliAgent(undefined);
});

/** A fake `agy` on the resolved path that only records each spawn's arguments. */
async function recordAgySpawns(dir: string): Promise<() => Promise<string[]>> {
	const log = path.join(dir, "spawns.log");
	const fake = path.join(dir, "agy");
	await Bun.write(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 1\n`);
	await fs.chmod(fake, 0o755);
	vi.spyOn(agyBinary, "resolveAgyBinary").mockResolvedValue(fake);
	vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(path.join(dir, "gemini"));
	vi.spyOn(agyCredentials, "stageAgyCredentials").mockResolvedValue();
	return async () => {
		try {
			return (await Bun.file(log).text()).split("\n").filter(Boolean);
		} catch {
			return [];
		}
	};
}

/** A registry offering `models`, every one signed in. */
function registryOf(models: Model[]) {
	return {
		getAvailable: () => models,
		getApiKey: async () => "test-key",
		authStorage: { rotateSessionCredential: async () => false },
		resolver: () => async () => "test-key",
	} as never;
}

const RUN: ProviderPermissionRequest = {
	provider: "antigravity-cli",
	toolCallId: "run-1",
	title: "Run rm -rf build",
	kind: "execute",
	input: { CommandLine: "rm -rf build" },
	paths: [],
	purpose: "approval",
	options: [
		{ id: "allow-once", name: "Allow", kind: "allow_once" },
		{ id: "allow-always", name: "Allow always", kind: "allow_always" },
		{ id: "reject-once", name: "Deny", kind: "reject_once" },
	],
};

function contextWith(settings: Settings, ui?: Record<string, unknown>): AgentToolContext {
	return { settings, hasUI: ui !== undefined, ui } as unknown as AgentToolContext;
}

describe("Antigravity native agent mode", () => {
	it("hands only a top-level session's agy requests to Google's agent", () => {
		const native = Settings.isolated(NATIVE);
		expect(antigravityAgentStreamOptions(native, AGY, 0, () => undefined)).toMatchObject({
			antigravityAgent: "native",
		});
		// A subagent never gets Google's agent: its loop needs omp's tools.
		expect(antigravityAgentStreamOptions(native, AGY, 1, () => undefined)).toEqual({});
		expect(antigravityAgentStreamOptions(Settings.isolated(), AGY, 0, () => undefined)).toMatchObject({
			antigravityAgent: "native",
		});
		expect(
			antigravityAgentStreamOptions(Settings.isolated({ "providers.antigravity-cli.agent": "bridge" }), AGY, 0, () => undefined),
		).toEqual({});
	});

	it("turns auto-compaction off while Google's agent owns the context", () => {
		expect(resolveModelCompactionSettings(Settings.isolated(NATIVE), AGY).enabled).toBe(false);
		expect(resolveModelCompactionSettings(Settings.isolated(), AGY).enabled).toBe(false);
		expect(
			resolveModelCompactionSettings(Settings.isolated({ "providers.antigravity-cli.agent": "bridge" }), AGY).enabled,
		).toBe(true);
	});

	it.each([
		{
			name: "yolo allows once without asking",
			settings: {},
			answer: undefined,
			expected: "allow-once",
		},
		{
			name: "a tools.approval deny rejects without asking",
			settings: { "tools.approvalMode": "always-ask", "tools.approval": { antigravity: "deny" } },
			answer: undefined,
			expected: "reject-once",
		},
		{
			name: "approving for the session allows always",
			settings: { "tools.approvalMode": "always-ask" },
			answer: "session",
			expected: "allow-always",
		},
		{
			name: "a denied prompt rejects",
			settings: { "tools.approvalMode": "always-ask" },
			answer: "deny",
			expected: "reject-once",
		},
	] as const)(
		"answers permission requests through omp's approval policy: $name",
		async ({ settings, answer, expected }) => {
			const approve = vi.fn(async () => answer);
			const handler = createProviderPermissionHandler(() =>
				contextWith(Settings.isolated({ ...NATIVE, ...settings }), { approve, select: vi.fn() }),
			);

			expect(await handler(RUN, new AbortController().signal)).toBe(expected);
			expect(approve).toHaveBeenCalledTimes(answer === undefined ? 0 : 1);
		},
	);

	it("rejects a prompt-requiring request when no UI can ask, and routes questions to a select", async () => {
		const headless = createProviderPermissionHandler(() =>
			contextWith(Settings.isolated({ "tools.approvalMode": "always-ask" })),
		);
		expect(await headless(RUN, new AbortController().signal)).toBe("reject-once");

		const select = vi.fn(async (_title: string, _options: string[]) => "SQLite");
		const ask = createProviderPermissionHandler(() => contextWith(Settings.isolated(), { select }));
		const question: ProviderPermissionRequest = {
			...RUN,
			toolCallId: "interaction_1",
			title: "Which database?",
			purpose: "question",
			options: [
				{ id: "pg", name: "Postgres", kind: "allow_once" },
				{ id: "sqlite", name: "SQLite", kind: "allow_once" },
			],
		};
		expect(await ask(question, new AbortController().signal)).toBe("sqlite");
		expect(select.mock.calls[0]?.[1]).toEqual(["Postgres", "SQLite"]);
	});

	it("renders a provider-executed edit as a unified diff with a changed-file preview", () => {
		const view = providerToolView({
			type: "providerTool",
			id: "edit-1",
			title: "Edit a.ts",
			kind: "edit",
			status: "completed",
			diffs: [{ path: "/work/a.ts", oldText: "one\ntwo\n", newText: "one\nthree\n" }],
		});

		expect(view.body).toContain("```diff\n--- /work/a.ts\n+++ /work/a.ts\n@@ -1,2 +1,2 @@\n one\n-two\n+three\n```");
		expect(view.preview).toEqual(["/work/a.ts +1 -1"]);
	});

	it("forwards provider-executed tools to ACP clients as one tool call updated in place", () => {
		const block = (status: ProviderToolContent["status"]): ProviderToolContent => ({
			type: "providerTool",
			id: "run-1",
			title: "Run npm test",
			kind: "execute",
			status,
			...(status === "completed" ? { output: "1 passed" } : {}),
		});
		const message = (status: ProviderToolContent["status"]): AssistantMessage => ({
			role: "assistant",
			content: [block(status)],
			api: "antigravity-acp",
			provider: "antigravity-cli",
			model: AGY.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		});
		const progress = { textEmitted: false, thoughtEmitted: false };
		const updates = (["in_progress", "completed"] as const).flatMap(status =>
			mapAgentSessionEventToAcpSessionUpdates(
				{
					type: "message_update",
					message: message(status),
					assistantMessageEvent: { type: "providertool_update", contentIndex: 0, partial: message(status) },
				},
				"s",
				{ getMessageProgress: () => progress },
			),
		);

		expect(updates.map(update => update.update)).toEqual([
			{
				sessionUpdate: "tool_call",
				toolCallId: "run-1",
				title: "Run npm test",
				kind: "execute",
				status: "in_progress",
			},
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "run-1",
				title: "Run npm test",
				kind: "execute",
				status: "completed",
				content: [{ type: "content", content: { type: "text", text: "1 passed" } }],
			},
		]);
	});

	it("routes titles, predictions and subagents to other providers' models in native mode, or skips them, never starting agy", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agy-side-"));
		const release = bindEffects(Settings.isolated(NATIVE));
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		try {
			const spawns = await recordAgySpawns(dir);
			// Anything that still reached agy goes through the real provider, which would spawn it.
			const complete = vi
				.spyOn(ai, "completeSimple")
				.mockImplementation(async (model, context, options) =>
					model.api === "antigravity-acp"
						? await ai.streamSimple(model, context, options).result()
						: ({ stopReason: "stop", content: [{ type: "text", text: "<title>Parser fix</title>" }] } as never),
				);

			// Titles: an Antigravity tiny role and the session's own model are skipped; the smol role answers.
			const roles = { tiny: ref(AGY), smol: ref(SONNET) };
			const routed = await generateSessionTitle(
				"Fix the parser",
				registryOf([AGY, SONNET]),
				Settings.isolated({ ...NATIVE, modelRoles: roles }),
				undefined,
				AGY,
			);
			expect(routed).toBe("Parser fix");
			expect(complete.mock.calls.map(([model]) => ref(model))).toEqual([ref(SONNET)]);
			// With no other provider's model there is no title, and nothing is sent.
			complete.mockClear();
			const skipped = await generateSessionTitle(
				"Fix the parser",
				registryOf([AGY]),
				Settings.isolated({ ...NATIVE, modelRoles: { tiny: ref(AGY) } }),
				undefined,
				AGY,
			);
			expect(skipped).toBeNull();
			expect(complete).not.toHaveBeenCalled();

			// Predictions are side turns on the session's model: none for Google's agent.
			const runEphemeralTurn = vi.fn(async () => {
				throw new Error("a prediction reached the session's model");
			});
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendMessage({ role: "user", content: "fix the bug", timestamp: 1 });
			new ComposerPredictionController({
				settings: Settings.isolated({ ...NATIVE, "composer.predictions": true }),
				viewSession: {
					model: AGY,
					sessionId: "s",
					isStreaming: false,
					isCompacting: false,
					messages: [],
					sessionManager,
					ephemeralMaxTokensPreservesRequest: () => true,
					runEphemeralTurn,
				},
				composer: new Composer({ text: "" }),
			} as unknown as ConstructorParameters<typeof ComposerPredictionController>[0]).request();
			expect(runEphemeralTurn).not.toHaveBeenCalled();

			// Subagents: an Antigravity model in the agent's list is passed over for the next one;
			// without one, the task fails and says how to configure a subagent model.
			const modelRegistry = new ModelRegistry(authStorage);
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([AGY, SONNET]);
			vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");
			const started = vi
				.spyOn(sdkModule, "createAgentSession")
				.mockRejectedValue(new Error("stop after model resolution"));
			const subagent = (model: string | string[]) =>
				runSubprocess({
					cwd: dir,
					artifactsDir: dir,
					agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
					task: "trace the bug",
					index: 0,
					id: "Native",
					modelOverride: model,
					parentActiveModelPattern: ref(AGY),
					authStorage,
					modelRegistry,
					settings: Settings.isolated(NATIVE),
					enableLsp: false,
					enableIrc: false,
				});
			await subagent([ref(AGY), ref(SONNET)]);
			expect(started).toHaveBeenCalledTimes(1);
			expect(ref(started.mock.calls[0]![0]!.model!)).toBe(ref(SONNET));
			const refused = await subagent(ref(AGY));
			expect(started).toHaveBeenCalledTimes(1);
			expect(refused.exitCode).not.toBe(0);
			expect(refused.error).toContain(ANTIGRAVITY_SUBAGENT_UNAVAILABLE);

			expect(await spawns()).toEqual([]);
		} finally {
			release();
			await authStorage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
