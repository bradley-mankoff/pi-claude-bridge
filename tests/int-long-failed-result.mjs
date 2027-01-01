#!/usr/bin/env node
// Integration test for a long failing shell command through pi and the bridge.
//
// tests/fixtures/long-failure-output.py prints about 48,000 characters with
// MIDDLEMARKER in its middle line and exits 1. Claude Code cuts an
// error-marked result to its first and last 5,000 characters, which cannot
// contain that marker, so finding it in the result Claude Code sends on is
// proof the whole output arrived. The assertions read the transport facts —
// pi's own tool execution record and Claude Code's session transcript —
// rather than what the model repeats back, which would only echo them
// unreliably.
//
// Requires: ANTHROPIC_API_KEY or CC logged in. Must run outside the sandbox
// unless CLAUDE_CONFIG_DIR points somewhere writable with a login in it.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { getProjectDir } from "cc-session-io";
import { createRpcHarness } from "./lib/rpc-harness.mjs";

const TEST_TIMEOUT = 120_000;
const FAILED_LINE = "The tool call failed. Its full output follows:";

const harness = createRpcHarness({
	name: "long-failed-result",
	args: ["--model", "claude-bridge/claude-haiku-5-5"],
	defaultTimeout: TEST_TIMEOUT,
});

describe("a long failing shell command through pi and the bridge", () => {
	const { startAndWait, stop, addListener, promptAndWait, DEBUG_LOG, RPC_LOG } = harness;

	// The debug log accumulates across the run, so scope assertions to the
	// bytes this test wrote.
	const logMark = () => statSync(DEBUG_LOG).size;
	const logSince = (mark) => readFileSync(DEBUG_LOG, "utf8").slice(mark);

	/** The CC session file for the last query in a slice of the debug log. */
	function sessionIdFrom(log) {
		const targets = [...log.matchAll(/syncResult: path=[a-z-]+ sessionId=([0-9a-f-]+)/g)].map((m) => m[1]);
		const completed = [...log.matchAll(/for-await loop exited, wasAborted=false, capturedSessionId=([0-9a-f]+)/g)].map((m) => m[1]);
		assert.ok(targets.length > 0, "no syncResult in debug log — the query never reached the provider");
		assert.ok(completed.length > 0, "no completed query in debug log — the query never completed");
		const id = targets.at(-1);
		assert.ok(id.startsWith(completed.at(-1)), `last completed query ${completed.at(-1)} is not the last synced session ${id}`);
		const file = `${getProjectDir(harness.DIR)}/${id}.jsonl`;
		assert.ok(existsSync(file), `no session file ${file}`);
		return file;
	}

	/** Text of a tool result's content, string or blocks. */
	const textOf = (content) => typeof content === "string" ? content
		: (content ?? []).map((b) => b.text ?? "").join("\n");

	before(async () => {
		await startAndWait();
	});

	after(async () => {
		await stop();
		console.log(`  RPC log: ${RPC_LOG}`);
		console.log(`  Debug log: ${DEBUG_LOG}`);
	});

	it("reaches Claude whole, with the added line and the exit code, while pi's record still says failed", async () => {
		const mark = logMark();
		const executions = [];
		const remove = addListener((msg) => {
			if (msg.type === "tool_execution_end") executions.push(msg);
		});
		try {
			await promptAndWait(
				"Use the bash tool to run exactly this command once: python3 tests/fixtures/long-failure-output.py . Then reply with just the word DONE.",
			);
		} finally {
			remove();
		}

		// Pi's own record: the call failed, and pi handed the bridge the whole
		// output with the exit code in its text.
		const execution = executions.find((e) => e.toolName === "bash");
		assert.ok(execution, `pi reported no bash execution — events: ${JSON.stringify(executions.map((e) => e.toolName))}`);
		assert.equal(execution.isError, true, "pi's own record no longer says the call failed");
		const piText = textOf(execution.result?.content);
		assert.ok(piText.includes("MIDDLEMARKER"), "pi's own result lost the middle of the output");
		assert.ok(piText.includes("Command exited with code 1"), `pi's result lost the exit code: …${piText.slice(-80)}`);

		// What Claude Code recorded and sends on to Claude: the same output
		// whole, unmarked, headed by the added line.
		const records = readFileSync(sessionIdFrom(logSince(mark)), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
		const results = records.flatMap((r) => (Array.isArray(r.message?.content) ? r.message.content : [])).filter((b) => b.type === "tool_result");
		const block = results.find((b) => textOf(b.content).includes("MIDDLEMARKER"));
		assert.ok(block, `Claude Code's session holds no whole result — ${results.length} result(s), longest ${Math.max(0, ...results.map((b) => textOf(b.content).length))} characters`);
		const text = textOf(block.content);
		assert.ok(!block.is_error, "the long failed result reached Claude Code still marked as an error");
		assert.ok(text.startsWith(FAILED_LINE), `the result does not start with the added line: ${text.slice(0, 80)}`);
		assert.ok(text.includes("L0000-"), "the result lost its first line");
		assert.ok(text.includes("L0479-"), "the result lost its last line");
		assert.ok(text.includes("Command exited with code 1"), "the result lost the exit code");
		assert.ok(text.length > 48_000, `the result is ${text.length} characters, not the whole output plus the line`);
	});
});
