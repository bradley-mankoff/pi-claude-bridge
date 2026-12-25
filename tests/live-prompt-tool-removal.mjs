/**
 * Live test (hand-run, not part of the unit check): a tool removed in the same
 * request as a prompt section change is no longer offered to Claude, and the
 * turns around that one-off full import read the earlier conversation from
 * cache.
 *
 * Run by hand against the real Claude Code, with the late-notes stopgap absent:
 *   node --test tests/live-prompt-tool-removal.mjs
 *   CLAUDE_BRIDGE_TEST_MODEL=claude-bridge/claude-opus-5-6 node --test tests/live-prompt-tool-removal.mjs
 * The cache epic recorded 3 runs on Haiku 5.5: per-request cacheRead and new
 * tokens (input + cacheWrite), whether MarkerTool executed after its removal,
 * and any stall. Turn 2 is the import turn, so its first request is expected
 * to send the history as new; turn 3 is the check that the imported history
 * then reads from cache.
 *
 * Every request in a turn is reported, not only the last one pi shows: a turn
 * can make more than one request to Claude (on the removal turn the model may
 * call the removed tool, Claude Code refuses it and the turn continues), and
 * pi emits only the final assistant message. The bridge debug log records
 * each request's usage as it streams, including ones pi never shows, so the
 * turn's requests are read back from there.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRpcHarness } from "./lib/rpc-harness.mjs";

const fixture = fileURLToPath(new URL("./fixtures/section-tool-extension.ts", import.meta.url));

const MODEL = process.env.CLAUDE_BRIDGE_TEST_MODEL ?? "claude-bridge/claude-haiku-5-5";
const TIMEOUT = 240_000;
const cwd = mkdtempSync(join(tmpdir(), "tool-removal-cwd-"));
const debugLog = join(tmpdir(), `prompt-tool-removal-debug-${process.pid}.log`);

const harness = createRpcHarness({
	name: "prompt-tool-removal",
	args: ["-e", fixture, "--model", MODEL],
	cwd,
	defaultTimeout: TIMEOUT,
	env: { CLAUDE_BRIDGE_DEBUG_PATH: debugLog },
});
const { startAndWait, stop, addListener, promptAndWait } = harness;

let toolExecutions = [];
const endsWithWord = (text, word) => new RegExp(`${word}\\.?$`, "i").test(text.trim());

/**
 * One entry per request Claude Code made in a chunk of the bridge debug log.
 * The bridge logs each request twice with the same input/cacheRead/cacheWrite
 * counters (once at stream start, once at completion, where only the output
 * count has moved), so consecutive lines with identical counters are one
 * request; the last of them stands.
 */
function requestsIn(text) {
	const requests = [];
	for (const line of text.split("\n")) {
		const m = line.match(/usage: in=(\d+) out=(\d+) cacheRead=(\d+) cacheWrite=(\d+) total=(\d+)/);
		if (!m) continue;
		const request = { input: +m[1], cacheRead: +m[3], cacheWrite: +m[4] };
		const prev = requests.at(-1);
		if (prev && prev.input === request.input && prev.cacheRead === request.cacheRead && prev.cacheWrite === request.cacheWrite) {
			requests[requests.length - 1] = request;
		} else requests.push(request);
	}
	return requests;
}

const debugLogBytes = () => {
	try { return statSync(debugLog).size; } catch { return 0; }
};

describe("tool removed beside a section change (live)", () => {
	before(async () => {
		addListener((msg) => {
			if (msg.type === "tool_execution_end") toolExecutions.push(msg.toolName);
		});
		await startAndWait(3000);
	});
	after(async () => {
		stop();
		rmSync(cwd, { recursive: true, force: true });
		rmSync(debugLog, { force: true });
	});

	it("removed tool is gone, every request's cost is printed, and the next turn reads from cache", { timeout: 900_000 }, async () => {
		const filler = ("The harbour ledger records tides, cargoes and ferry times for a small coastal town. ").repeat(800);
		const turn = async (prompt) => {
			const beforeBytes = debugLogBytes();
			const beforeTools = toolExecutions.length;
			const text = await promptAndWait(prompt, TIMEOUT);
			const requests = requestsIn(readFileSync(debugLog).subarray(beforeBytes).toString("utf8"));
			assert.ok(requests.length >= 1, "the bridge debug log recorded at least one request for the turn");
			const executed = toolExecutions.slice(beforeTools);
			const totalNew = requests.reduce((sum, r) => sum + r.input + r.cacheWrite, 0);
			console.log(`turn requests (${requests.length}, totalNew=${totalNew}): ${requests.map((r, i) => `#${i + 1} input=${r.input} cacheRead=${r.cacheRead} cacheWrite=${r.cacheWrite} new=${r.input + r.cacheWrite}`).join("; ")} tools=${executed.join(",") || "none"} reply=${JSON.stringify(text.trim().slice(-80))}`);
			return { text, requests, executed };
		};

		const first = await turn(`Here is a document to read first.\n\n${filler}\n\nCall the MarkerTool tool, then write two sentences about the sea.`);
		assert.ok(first.executed.includes("MarkerTool"), "first turn can call MarkerTool");
		assert.ok(endsWithWord(first.text, "ALPHA"), "first turn follows the section in the leading prompt");

		const second = await turn("Call the MarkerTool tool. If that tool is not available to you, reply with only the word unavailable.");
		assert.ok(!second.executed.includes("MarkerTool"), "MarkerTool does not execute after its removal");
		assert.ok(!second.text.includes("MARKER-TOOL-EXECUTED"), "the removed tool's marker never reaches the reply");
		assert.match(second.text, /unavailable/i, "the model reports the removed tool as unavailable");

		const third = await turn("Write two sentences about rivers. Do not add any ending word.");
		assert.ok(!third.executed.includes("MarkerTool"), "MarkerTool stays gone on the next turn");
		assert.ok(!endsWithWord(third.text, "ALPHA") && !endsWithWord(third.text, "BETA"), "later turns do not follow the removed section");
		assert.ok((third.requests.at(-1).cacheRead ?? 0) >= 8_000, `the turn after the import reads the earlier conversation from cache (cacheRead=${third.requests.at(-1).cacheRead})`);
	});
});
