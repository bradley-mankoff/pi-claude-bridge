#!/usr/bin/env node
// A failed tool result longer than 10,000 characters reaches Claude Code
// whole instead of cut to its first and last 5,000, by travelling without
// the error mark and with one added line saying the call failed. The limits
// behind those numbers (error-marked results cut at 10,000, unmarked ones
// whole to 50,000) are pinned against Claude Code itself in
// tests/int-cc-contracts.mjs.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractAllToolResults } from "../src/extract-tool-results.js";
import { convertPiMessages } from "../src/convert.js";

const FAILED_LINE = "The tool call failed. Its full output follows:";
const LONGEST_FITTING = 50_000 - FAILED_LINE.length;

/** One pi tool result as the last turn of a transcript, extracted for live delivery. */
function liveResult(content, isError) {
	const [result] = extractAllToolResults([
		{ role: "assistant", content: [{ type: "toolCall", id: "toolu_1", name: "bash", arguments: {} }] },
		{ role: "toolResult", toolCallId: "toolu_1", toolName: "bash", content, isError },
	]);
	return result;
}

/** The one tool_result block a rebuilt transcript hands over for one pi result. */
function rebuiltResult(content, isError, recorded) {
	const { anthropicMessages } = convertPiMessages([
		{ role: "assistant", content: [{ type: "toolCall", id: "toolu_1", name: "bash", arguments: {} }] },
		{ role: "toolResult", toolCallId: "toolu_1", toolName: "bash", content, isError },
	], new Map(), recorded);
	return anthropicMessages[1].content[0];
}

describe("live delivery of a long failed result", () => {
	it("a failed result of 10,001 characters travels unmarked, line first, text unchanged", () => {
		const text = "x".repeat(10_001);
		const result = liveResult(text, true);
		assert.equal(result.isError, false);
		assert.deepEqual(result.content, [
			{ type: "text", text: FAILED_LINE },
			{ type: "text", text },
		]);
	});

	it("a failed result of 48,000 characters travels unmarked, line first, text unchanged", () => {
		const text = "x".repeat(48_000);
		const result = liveResult(text, true);
		assert.equal(result.isError, false);
		assert.deepEqual(result.content, [
			{ type: "text", text: FAILED_LINE },
			{ type: "text", text },
		]);
	});

	it("the longest failed result that fits with the line makes exactly 50,000 characters", () => {
		const text = "x".repeat(LONGEST_FITTING);
		const result = liveResult(text, true);
		assert.equal(result.isError, false);
		assert.deepEqual(result.content, [
			{ type: "text", text: FAILED_LINE },
			{ type: "text", text },
		]);
		assert.equal(result.content.reduce(( total, block) => total + (block.text?.length ?? 0), 0), 50_000);
	});

	it("a failed result of 10,000 characters keeps the error mark and gains no line", () => {
		const text = "x".repeat(10_000);
		const result = liveResult(text, true);
		assert.equal(result.isError, true);
		assert.deepEqual(result.content, [{ type: "text", text }]);
	});

	it("a failed result one character too long for the line included keeps the error mark", () => {
		const text = "x".repeat(LONGEST_FITTING + 1);
		const result = liveResult(text, true);
		assert.equal(result.isError, true);
		assert.deepEqual(result.content, [{ type: "text", text }]);
	});

	it("a successful result of 48,000 characters is unmarked and unchanged", () => {
		const text = "x".repeat(48_000);
		const result = liveResult(text, false);
		assert.equal(result.isError, false);
		assert.deepEqual(result.content, [{ type: "text", text }]);
	});

	it("length is the sum over text blocks, with an image kept in its place", () => {
		const first = "a".repeat(6_000);
		const second = "b".repeat(6_000);
		const image = { type: "image", data: "BASE64DATA", mimeType: "image/png" };
		const result = liveResult([{ type: "text", text: first }, { type: "text", text: second }, image], true);
		assert.equal(result.isError, false);
		assert.deepEqual(result.content, [
			{ type: "text", text: FAILED_LINE },
			{ type: "text", text: first },
			{ type: "text", text: second },
			image,
		]);
	});
});

describe("a rebuilt conversation's long failed result", () => {
	it("10,000 characters keeps the error mark and gains no line", () => {
		const text = "x".repeat(10_000);
		const block = rebuiltResult(text, true);
		assert.equal(block.is_error, true);
		assert.equal(block.content, text);
	});

	it("48,000 characters loses the error mark and starts with the same line in its own block", () => {
		const text = "x".repeat(48_000);
		const block = rebuiltResult(text, true);
		assert.ok(!("is_error" in block), `expected no is_error, got ${JSON.stringify(block)}`);
		assert.deepEqual(block.content, [
			{ type: "text", text: FAILED_LINE },
			{ type: "text", text },
		]);
	});

	// The rebuild must measure pi's own text blocks, as live delivery does.
	// Flattening first would count the newline inserted between blocks:
	// two blocks summing to 10,000 would then wrongly lose the error mark.
	it("two text blocks summing to 10,000 characters keep the error mark in a rebuild", () => {
		const first = "a".repeat(5_000);
		const second = "b".repeat(5_000);
		const block = rebuiltResult([{ type: "text", text: first }, { type: "text", text: second }], true);
		assert.equal(block.is_error, true);
		assert.equal(block.content, `${first}\n${second}`);
	});

	// …and at the top end the inserted newline would push the longest fitting
	// result past Claude Code's 50,000 limit on its own.
	it("two text blocks summing to the longest fitting length lose the mark and keep both blocks", () => {
		const first = "a".repeat(24_977);
		const second = "b".repeat(24_977);
		const block = rebuiltResult([{ type: "text", text: first }, { type: "text", text: second }], true);
		assert.ok(!("is_error" in block), `expected no is_error, got ${JSON.stringify(block).slice(0, 120)}`);
		assert.deepEqual(block.content, [
			{ type: "text", text: FAILED_LINE },
			{ type: "text", text: first },
			{ type: "text", text: second },
		]);
	});

	it("a rebuilt result of two 6,000-character text blocks and an image keeps all three behind the line", () => {
		const first = "a".repeat(6_000);
		const second = "b".repeat(6_000);
		const block = rebuiltResult([
			{ type: "text", text: first },
			{ type: "text", text: second },
			{ type: "image", data: "BASE64DATA", mimeType: "image/png" },
		], true);
		assert.ok(!("is_error" in block), `expected no is_error, got ${JSON.stringify(block).slice(0, 120)}`);
		assert.deepEqual(block.content, [
			{ type: "text", text: FAILED_LINE },
			{ type: "text", text: first },
			{ type: "text", text: second },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "BASE64DATA" } },
		]);
	});

	it("a result Claude Code recorded is carried over word for word, cut notice and all", () => {
		const recordedBlock = {
			type: "tool_result",
			tool_use_id: "toolu_1",
			content: `${"x".repeat(5_000)}\n… output cut …\n${"x".repeat(5_000)}`,
			is_error: true,
		};
		const block = rebuiltResult("x".repeat(48_000), true, new Map([["toolu_1", recordedBlock]]));
		assert.deepEqual(block, recordedBlock);
	});
});
