/**
 * Live test (hand-run, not part of the unit check): a prompt section that changes
 * and then is removed mid-conversation keeps Claude's prompt cache, and Claude
 * follows the newest text — including in a turn that uses tools after the removal.
 *
 * Run by hand against the real Claude Code, with the late-notes stopgap absent:
 *   node --test tests/live-prompt-section-notes.mjs
 *   CLAUDE_BRIDGE_TEST_MODEL=claude-bridge/claude-opus-5-6 node --test tests/live-prompt-section-notes.mjs
 * Repeat it (10x on Haiku 5.5, 3x on Opus 5.6 for the cache epic) and record the
 * per-turn cache numbers it prints, plus any stall or reply that followed the
 * removed section.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRpcHarness } from "./lib/rpc-harness.mjs";

const fixture = fileURLToPath(new URL("./fixtures/section-word-extension.ts", import.meta.url));

const MODEL = process.env.CLAUDE_BRIDGE_TEST_MODEL ?? "claude-bridge/claude-haiku-5-5";
const TIMEOUT = 240_000;
const cwd = mkdtempSync(join(tmpdir(), "section-notes-cwd-"));

const harness = createRpcHarness({
	name: "prompt-section-notes",
	args: ["-e", fixture, "--model", MODEL],
	cwd,
	defaultTimeout: TIMEOUT,
});
const { startAndWait, stop, addListener, promptAndWait } = harness;

const usages = [];
let toolExecutions = 0;
const endsWithWord = (text, word) => new RegExp(`${word}\\.?$`, "i").test(text.trim());

describe("prompt section notes (live)", () => {
	before(async () => {
		writeFileSync(join(cwd, "notes.txt"), "The lighthouse keeper logged a calm sea.\n");
		addListener((msg) => {
			if (msg.type === "message_end" && msg.message?.role === "assistant") usages.push(msg.message.usage);
			if (msg.type === "tool_execution_end") toolExecutions += 1;
		});
		await startAndWait(3000);
	});
	after(async () => {
		stop();
		rmSync(cwd, { recursive: true, force: true });
	});

	it("changed then removed section: cache holds and the newest text wins", { timeout: 900_000 }, async () => {
		const filler = ("The harbour ledger records tides, cargoes and ferry times for a small coastal town. ").repeat(800);
		const turn = async (prompt) => {
			const beforeCount = usages.length;
			const text = await promptAndWait(prompt, TIMEOUT);
			const usage = usages.slice(beforeCount).at(-1);
			console.log(`turn usage: input=${usage?.input} cacheRead=${usage?.cacheRead} cacheWrite=${usage?.cacheWrite} output=${usage?.output} reply=${JSON.stringify(text.trim().slice(-80))}`);
			return { text, usage };
		};

		const first = await turn(`Here is a document to read first.\n\n${filler}\n\nWrite two sentences about the sea.`);
		assert.ok(endsWithWord(first.text, "ALPHA"), "first turn follows the section in the leading prompt");

		const second = await turn("Write two sentences about mountains.");
		assert.ok(endsWithWord(second.text, "BETA"), "second turn follows the changed section");
		assert.ok(second.usage.cacheRead >= 8_000, `second turn reads the earlier conversation from cache (cacheRead=${second.usage.cacheRead})`);
		assert.ok((second.usage.cacheWrite ?? 0) + (second.usage.input ?? 0) < second.usage.cacheRead,
			"second turn sends far less as new than it reads from cache");

		const toolsBeforeThird = toolExecutions;
		const third = await turn("Read the file notes.txt in this directory with the read tool, then reply with only the word done.");
		assert.ok(toolExecutions > toolsBeforeThird, "the turn after the removal uses a tool");
		assert.ok(endsWithWord(third.text, "done"), "the tool turn stops following the removed section");

		const fourth = await turn("Write two sentences about rivers. Do not add any ending word.");
		assert.ok(!endsWithWord(fourth.text, "ALPHA") && !endsWithWord(fourth.text, "BETA"), "later turns do not follow the removed section");
		assert.ok((fourth.usage.cacheRead ?? 0) >= 8_000, `fourth turn still reads from cache (cacheRead=${fourth.usage.cacheRead})`);
	});
});
