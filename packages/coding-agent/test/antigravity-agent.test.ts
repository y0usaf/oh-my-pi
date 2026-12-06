import { describe, expect, it, vi } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ProviderPermissionRequest, ProviderToolContent } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mapAgentSessionEventToAcpSessionUpdates } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-event-mapper";
import {
	antigravityAgentStreamOptions,
	createProviderPermissionHandler,
} from "@oh-my-pi/pi-coding-agent/session/antigravity-agent";
import { resolveModelCompactionSettings } from "@oh-my-pi/pi-coding-agent/session/model-compaction-threshold";
import { providerToolView } from "@oh-my-pi/pi-coding-agent/ui/transcript/messages/provider-tool-view";

const AGY = getBundledModel("antigravity-cli", "gemini-4-neon") as Model;
const NATIVE = { "providers.antigravity-cli.agent": "native" } as const;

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
		// A subagent reports back through omp's tools, so it keeps the bridge.
		expect(antigravityAgentStreamOptions(native, AGY, 1, () => undefined)).toEqual({});
		expect(antigravityAgentStreamOptions(Settings.isolated(), AGY, 0, () => undefined)).toEqual({});
	});

	it("turns auto-compaction off while Google's agent owns the context", () => {
		expect(resolveModelCompactionSettings(Settings.isolated(NATIVE), AGY).enabled).toBe(false);
		expect(resolveModelCompactionSettings(Settings.isolated(), AGY).enabled).toBe(true);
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
});
