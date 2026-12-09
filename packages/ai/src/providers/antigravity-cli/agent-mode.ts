/**
 * Process-wide Antigravity CLI agent mode. In `native` mode Google's own agent is the only
 * thing omp may run through `agy`: the bridge (omp's prompt and tools over `--agent bridge`)
 * repurposes the Antigravity harness as a raw model proxy, which Antigravity's Additional
 * Terms §6 prohibit. Kept apart from `host.ts` so hosts can set it without loading the
 * transport.
 */
import { ConfigurationError } from "../../error/validation";
import type { AntigravityAgentMode } from "../../types";

let configuredAgentMode: AntigravityAgentMode = "native";

/**
 * Set the process-wide agent mode. Hosts call this from their settings so it binds every
 * request, including side requests that never pass `antigravityAgent`.
 */
export function configureAntigravityCliAgent(mode: AntigravityAgentMode | undefined): void {
	configuredAgentMode = mode ?? "native";
}

/** The process-wide agent mode set by {@link configureAntigravityCliAgent}. */
export function antigravityCliAgentMode(): AntigravityAgentMode {
	return configuredAgentMode;
}

/** A request would have driven agy as a model behind omp's loop while only Google's agent may run. */
export class AntigravityBridgeDisabledError extends ConfigurationError {
	constructor() {
		super(
			"Antigravity CLI runs only Google's own agent (providers.antigravity-cli.agent: native), so omp will not drive it as a model for this request (Antigravity Additional Terms §6 prohibit using the harness as a raw model proxy). Give this feature a model from another provider (its model role or retry.fallbackChains), or set providers.antigravity-cli.agent to bridge.",
		);
		this.name = "AntigravityBridgeDisabledError";
	}
}

/** Throws unless the bridge transport may start; every bridge spawn goes through it. */
export function assertAgyBridgeAllowed(): void {
	if (configuredAgentMode === "native") throw new AntigravityBridgeDisabledError();
}
