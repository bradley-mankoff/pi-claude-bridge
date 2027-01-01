// Tool-result extraction: walks the context tail to collect this turn's
// tool results. Pi appends results to context and calls the provider again;
// this scrapes them back out. Walks past user messages (steer/followUp) that
// pi may inject between toolResults. Stops at the nearest assistant message
// (turn boundary).
// Extracted from index.ts so tests can import without activating the extension.

type McpContent = Array<
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
>;

export interface McpResult {
	content: McpContent;
	isError?: boolean;
	toolCallId?: string;
	[key: string]: unknown;
}

/** First line of a long failed result handed over without the error mark. */
const TOOL_CALL_FAILED_LINE = "The tool call failed. Its full output follows:";

/**
 * The line a failed result must start with, or undefined to hand it over as-is.
 *
 * Claude Code cuts an error-marked tool result to its first and last 5,000
 * characters once it is longer than 10,000 characters, lets an unmarked one
 * through whole up to 50,000 characters, and replaces an unmarked one past
 * 50,000 with a 2KB preview (tests/int-cc-contracts.mjs pins all three). So
 * a failed result in the middle range — longer than the 10,000 it would keep
 * as an error, line included within the 50,000 it keeps whole unmarked —
 * travels without the error mark, this line in a text block of its own saying
 * the call failed. Every other failed result keeps its mark and is cut as
 * today; successful results are never touched. Length is the sum over pi's own
 * text blocks, counted identically by live delivery and by a rebuild, so
 * the same result is marked the same way both times however many text
 * blocks it has.
 */
export function longFailureLine(
	blocks: readonly { type?: unknown; text?: unknown }[],
	isError: boolean | undefined,
): string | undefined {
	if (!isError) return undefined;
	const length = blocks.reduce(
		(total, block) => total + (block.type === "text" && typeof block.text === "string" ? block.text.length : 0),
		0,
	);
	return length > 10_000 && length + TOOL_CALL_FAILED_LINE.length <= 50_000 ? TOOL_CALL_FAILED_LINE : undefined;
}

function toolResultToMcpContent(
	content: string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
): McpContent {
	if (typeof content === "string") return [{ type: "text", text: content || "" }];
	if (!Array.isArray(content)) return [{ type: "text", text: "" }];
	const blocks: McpContent = [];
	for (const block of content) {
		if (block.type === "text" && block.text) blocks.push({ type: "text", text: block.text });
		else if (block.type === "image" && block.data && block.mimeType) blocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
	}
	return blocks.length ? blocks : [{ type: "text", text: "" }];
}

export function extractAllToolResults(
	messages: Array<{ role: string; content?: unknown; toolCallId?: string; isError?: boolean; [key: string]: unknown }>,
): McpResult[] {
	const results: McpResult[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "toolResult") {
			const raw = msg.content as string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			const content = toolResultToMcpContent(raw);
			// Decided from pi's own blocks, as a rebuild decides it — not from
			// the converted content, whose shape differs between the two paths.
			const line = longFailureLine(typeof raw === "string" ? [{ type: "text", text: raw }] : Array.isArray(raw) ? raw : [], msg.isError);
			results.unshift(line
				? { content: [{ type: "text", text: line }, ...content], isError: false, toolCallId: msg.toolCallId }
				: { content, isError: msg.isError, toolCallId: msg.toolCallId });
		} else if (msg.role === "assistant") break;
		// user messages: skip (steer/followUp injected mid-tool-execution)
	}
	return results;
}
