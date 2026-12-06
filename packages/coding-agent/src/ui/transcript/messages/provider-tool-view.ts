/**
 * What a tool an agent run by the provider executed itself (Google's Antigravity agent in
 * `providers.antigravity-cli.agent: native`) shows: its head, status, Markdown body (input,
 * output, unified diffs) and a short terminal preview. Rendered by `provider-tool.tsx`.
 */
import type { ProviderToolContent } from "@oh-my-pi/pi-ai";
import { structuredPatchHunks } from "@oh-my-pi/pi-natives";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { PREVIEW_LIMITS, shortenPath } from "../../../utils/render-utils";

/** Rows of output or diff the expanded body keeps; the agent holds the rest. */
const BODY_LINES = 200;
const INPUT_CHARS = 2_000;
const DIFF_CONTEXT_LINES = 3;

export const PROVIDER_TOOL_STATUS: Record<ProviderToolContent["status"], { glyph: string; label: string }> = {
	pending: { glyph: "○", label: "waiting" },
	in_progress: { glyph: "◐", label: "running" },
	completed: { glyph: "✓", label: "done" },
	failed: { glyph: "✗", label: "failed" },
};

/** What the section shows: computed from the block so streaming updates rebuild it whole. */
export interface ProviderToolView {
	/** `Run npm test`, with the files it touches when the title does not name them. */
	head: string;
	status: ProviderToolContent["status"];
	/** Markdown body: input, output and unified diffs. */
	body: string;
	/** A few rows for a collapsed terminal view: plan entries, the output's tail, or changed files. */
	preview: string[];
}

/** A code fence longer than any backtick run inside `text`. */
function fence(text: string, info = ""): string {
	const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), match => match[0].length));
	const ticks = "`".repeat(longest + 1);
	return `${ticks}${info}\n${text}\n${ticks}`;
}

function lastLines(text: string, count: number): string[] {
	const lines = text.replace(/\n+$/, "").split("\n");
	return lines.length > count ? [`… ${lines.length - count} earlier lines`, ...lines.slice(-count)] : lines;
}

function unifiedDiff(diff: NonNullable<ProviderToolContent["diffs"]>[number]): {
	text: string;
	added: number;
	removed: number;
} {
	const hunks = structuredPatchHunks(diff.oldText ?? "", diff.newText, DIFF_CONTEXT_LINES);
	const lines = [`--- ${diff.oldText === undefined ? "/dev/null" : diff.path}`, `+++ ${diff.path}`];
	let added = 0;
	let removed = 0;
	for (const hunk of hunks) {
		lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines);
		for (const line of hunk.lines) {
			if (line.startsWith("+")) added++;
			else if (line.startsWith("-")) removed++;
		}
	}
	const shown =
		lines.length > BODY_LINES ? [...lines.slice(0, BODY_LINES), `… ${lines.length - BODY_LINES} more lines`] : lines;
	return { text: shown.join("\n"), added, removed };
}

export function providerToolView(block: ProviderToolContent): ProviderToolView {
	const paths = (block.paths ?? []).map(path => shortenPath(path));
	// A title that already names the file (`Edit a.ts` for `/repo/src/a.ts`) keeps it short.
	const named =
		paths.length > 0 && !paths.some(path => block.title.includes(path.split("/").at(-1) ?? path))
			? ` · ${paths.join(", ")}`
			: "";
	const sections: string[] = [];
	const preview: string[] = [];
	if (block.kind === "plan") {
		const entries = (block.output ?? "").split("\n").filter(line => line.trim() !== "");
		sections.push(entries.map(entry => `- ${entry}`).join("\n"));
		preview.push(...entries.slice(0, PREVIEW_LIMITS.COLLAPSED_ITEMS));
		if (entries.length > PREVIEW_LIMITS.COLLAPSED_ITEMS)
			preview.push(`… ${entries.length - PREVIEW_LIMITS.COLLAPSED_ITEMS} more`);
	} else {
		if (block.input && Object.keys(block.input).length > 0) {
			const input = JSON.stringify(block.input, null, 2);
			sections.push(fence(input.length > INPUT_CHARS ? `${input.slice(0, INPUT_CHARS)}\n…` : input, "json"));
		}
		if (block.output) {
			sections.push(fence(lastLines(block.output, BODY_LINES).join("\n")));
			preview.push(...lastLines(block.output, PREVIEW_LIMITS.OUTPUT_COLLAPSED));
		}
		for (const diff of block.diffs ?? []) {
			const { text, added, removed } = unifiedDiff(diff);
			sections.push(fence(text, "diff"));
			if (preview.length < PREVIEW_LIMITS.COLLAPSED_ITEMS)
				preview.push(`${shortenPath(diff.path)} +${added} -${removed}`);
		}
	}
	return { head: `${block.title}${named}`, status: block.status, body: sections.join("\n\n"), preview };
}

/** `✓ Run npm test · done`: the head both renderers show. */
export function providerToolHead(view: ProviderToolView): TspSpan[] {
	const status = PROVIDER_TOOL_STATUS[view.status];
	return [
		{ t: `${status.glyph} `, s: view.status === "failed" ? "error" : "muted" },
		{ t: view.head },
		{ t: ` · ${status.label}`, s: view.status === "failed" ? "error" : "muted" },
	];
}

/** Terminal fields: the painter has no Markdown body to fold, so it draws the head and preview. */
export type ProviderToolTerm = {
	head: string;
	glyph: string;
	label: string;
	failed: boolean;
	preview: readonly string[];
};
