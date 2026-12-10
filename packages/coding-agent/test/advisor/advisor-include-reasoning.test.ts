import { describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { advisorIncludesReasoning } from "@oh-my-pi/pi-coding-agent/session/session-advisors";

describe("advisorIncludesReasoning", () => {
	const claude = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const gpt = getBundledModel("openai", "gpt-5.4")!;

	it("leaves primary reasoning out for models whose classifier refuses replayed reasoning", () => {
		expect(advisorIncludesReasoning({}, claude)).toBe(false);
	});

	it("includes primary reasoning for other models by default", () => {
		expect(advisorIncludesReasoning({}, gpt)).toBe(true);
	});

	it("honours an explicit includeReasoning either way", () => {
		expect(advisorIncludesReasoning({ includeReasoning: true }, claude)).toBe(true);
		expect(advisorIncludesReasoning({ includeReasoning: false }, gpt)).toBe(false);
	});
});
