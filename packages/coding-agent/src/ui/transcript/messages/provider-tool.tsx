/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A tool an agent run by the provider executed itself (Google's Antigravity agent in
 * `providers.antigravity-cli.agent: native`): a collapsible section headed by the call's
 * title and status, holding its input, output and file diffs. Display-only: omp never runs it.
 *
 * Terminal look: `omp.assistant.provider-tool` (`src/ui/styles/messages/assistant.ts`) draws
 * the head and a short preview.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import {
	PROVIDER_TOOL_STATUS,
	type ProviderToolTerm,
	type ProviderToolView,
	providerToolHead,
} from "./provider-tool-view";

/** One provider-executed tool call, updated in place as the agent reports progress. */
export function ProviderToolNode(props: {
	slot: string;
	view: () => ProviderToolView | undefined;
	collapsed: () => boolean;
}): JSXNode {
	return (
		<section
			key={props.slot}
			role="omp.assistant.provider-tool"
			collapsible
			collapsed={props.collapsed}
			head={() => {
				const view = props.view();
				return view ? providerToolHead(view) : [];
			}}
			term={(): ProviderToolTerm | undefined => {
				const view = props.view();
				if (!view) return undefined;
				const status = PROVIDER_TOOL_STATUS[view.status];
				return {
					head: view.head,
					glyph: status.glyph,
					label: status.label,
					failed: view.status === "failed",
					preview: view.preview,
				};
			}}
		>
			<md key="body" text={() => props.view()?.body ?? ""} />
		</section>
	);
}
