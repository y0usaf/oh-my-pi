/**
 * Antigravity CLI's `native` agent mode (`providers.antigravity-cli.agent`): Google's
 * own agent runs a session's main loop. omp forwards each user turn, shows what the
 * agent does, and answers its permission requests through omp's approval policy.
 */
import type { Model, ProviderPermissionHandler, ProviderPermissionRequest, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { AgentToolContext, ToolTier } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import type { ScopeLike } from "../config/registry";
import {
	extensionAnswerable,
	requestApproval,
	resolveApproval,
	resolveApprovalFromContext,
	sessionApprovalScope,
} from "../tools/approval";
import { runsAntigravityAgent } from "./settings";

/** `tools.approval` key for everything Google's agent asks to do. */
export const ANTIGRAVITY_AGENT_APPROVAL_KEY = "antigravity";

/** Shown once per session when Google's agent takes over its main loop. */
export const ANTIGRAVITY_AGENT_NOTICE =
	"Antigravity CLI runs Google's own agent (providers.antigravity-cli.agent: native): its prompt, tools and history. omp tools and compaction are off for this model; subagents and side requests (titles, predictions, summaries) only run on other providers' models.";

/** Why a task subagent cannot start when only Google's own Antigravity agent may run its model. */
export const ANTIGRAVITY_SUBAGENT_UNAVAILABLE =
	"Subagents cannot run on Antigravity CLI models while providers.antigravity-cli.agent is native: Google's own agent only runs a session's main loop, and driving agy as the model of omp's subagent loop is the bridge mode Antigravity's Additional Terms §6 prohibit. Give subagents a model from another provider: set modelRoles.task (or the agent's model), or list one in retry.fallbackChains.default.";

/**
 * Options that hand a main-loop request to Google's agent. Subagents (`taskDepth` > 0) never get
 * it: their task contract needs omp's tools, so the task executor runs them on another provider's
 * model, and the provider refuses an agy request that does not ask for Google's agent.
 */
export function antigravityAgentStreamOptions(
	scope: ScopeLike,
	model: Pick<Model, "api">,
	taskDepth: number,
	getContext: () => AgentToolContext | undefined,
): Pick<SimpleStreamOptions, "antigravityAgent" | "onProviderPermission"> {
	if (taskDepth > 0 || !runsAntigravityAgent(scope, model)) return {};
	return { antigravityAgent: "native", onProviderPermission: createProviderPermissionHandler(getContext) };
}

/** The approval tier an ACP tool kind needs; anything unrecognized is treated as running a command. */
function permissionTier(kind: string | undefined): ToolTier {
	switch (kind) {
		case "read":
		case "search":
		case "fetch":
		case "think":
			return "read";
		case "edit":
		case "delete":
		case "move":
			return "write";
		default:
			return "exec";
	}
}

function optionOf(request: ProviderPermissionRequest, kind: ProviderPermissionRequest["options"][number]["kind"]) {
	return request.options.find(option => option.kind === kind)?.id;
}

/**
 * Answer the agent's permission requests like a tool call omp would run: `tools.approvalMode`
 * and `tools.approval.antigravity` decide, and a prompt opens omp's approval dialog. A question
 * the agent asks the user opens a select. Without a UI, approvals are rejected and questions
 * cancelled.
 */
export function createProviderPermissionHandler(
	getContext: () => AgentToolContext | undefined,
): ProviderPermissionHandler {
	return async (request, signal) => {
		const context = getContext();
		const ui = context?.hasUI === false ? undefined : context?.ui;
		if (request.purpose === "question") {
			if (!ui) return undefined;
			const choice = await ui.select(
				request.title,
				request.options.map(option => option.name),
				{ signal },
			);
			return request.options.find(option => option.name === choice)?.id;
		}
		const tier = permissionTier(request.kind);
		const subject = { name: ANTIGRAVITY_AGENT_APPROVAL_KEY, approval: () => ({ tier }) };
		const args = {
			title: request.title,
			...(request.paths.length > 0 ? { paths: request.paths } : {}),
			...request.input,
		};
		const { approvalMode, userPolicies } = resolveApprovalFromContext(context);
		const resolved = resolveApproval(subject, args, approvalMode, userPolicies);
		const allow = optionOf(request, "allow_once") ?? optionOf(request, "allow_always");
		const reject = optionOf(request, "reject_once") ?? optionOf(request, "reject_always");
		if (resolved.policy === "allow") return allow;
		if (resolved.policy === "deny" || !ui) return reject;
		const always = optionOf(request, "allow_always");
		const scope = always ? sessionApprovalScope(resolved, ANTIGRAVITY_AGENT_APPROVAL_KEY) : undefined;
		const warnings = request.options.flatMap(option => (option.warning ? [`${option.name}: ${option.warning}`] : []));
		const broker = context?.approvalBroker;
		try {
			const { answer } = await requestApproval(ui, subject, args, {
				reason: resolved.reason,
				appendix: [`Google's Antigravity agent asks to run: ${request.title}`, ...warnings],
				...(scope ? { sessionSubject: "Antigravity actions like this" } : {}),
				signal,
				broker: broker
					? {
							broker,
							subject: {
								sessionId: context?.sessionManager?.getSessionId() ?? "",
								approvalId: crypto.randomUUID(),
								toolCallId: request.toolCallId,
								toolName: ANTIGRAVITY_AGENT_APPROVAL_KEY,
								...(resolved.reason ? { reason: resolved.reason } : {}),
								approvalMode,
								safetyChecks: false,
							},
							answerable: extensionAnswerable(resolved, { hasUI: true, safetyChecks: false }),
						}
					: null,
			});
			if (answer === "session") return always ?? allow;
			return answer === "deny" ? reject : allow;
		} catch (error) {
			if (!signal.aborted) logger.warn("Antigravity permission prompt failed", { error: String(error) });
			return undefined;
		}
	};
}
