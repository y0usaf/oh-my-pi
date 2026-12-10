import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const APPROVED = "local://approved-plan.md";

describe("AgentSession approved plan restore", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-plan-restore-");
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function resume(planEnabled: boolean): AgentSession {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const sessionManager = SessionManager.inMemory(tempDir.path());
		sessionManager.appendModeChange("none", { approvedPlanFilePath: APPROVED });
		return new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated({ "plan.enabled": planEnabled }),
			modelRegistry,
		});
	}

	it("restores a recorded approval while plan mode is enabled", async () => {
		const session = resume(true);
		expect(session.getPlanReferencePath()).toBe(APPROVED);
		await session.dispose();
	});

	it("ignores a recorded approval once plan mode is disabled", async () => {
		const session = resume(false);
		expect(session.getPlanReferencePath()).toBe("local://PLAN.md");
		await session.dispose();
	});
});
