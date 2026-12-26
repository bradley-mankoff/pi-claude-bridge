/**
 * A prompt section change that lands beside a tool result is a note, not a person
 * speaking. The bridge decides what a request is from its last real message, so a
 * trailing note must not hide the tool result: delivered to a running query with
 * that result, quiet after a stopped call, and still a continuation (not a new
 * prompt) after a restart or a rewritten history.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getSessionPath } from "cc-session-io";

const mod = await import("../src/index.js");
const { setQuery, resetSharedSession, activeQueryContexts, markRebuildForSession } = mod.__test;
let providerConfig;
mod.default({
	on: () => {},
	registerProvider: (_name, config) => { providerConfig = config; },
});
const streamSimple = providerConfig.streamSimple;
const model = providerConfig.models[0];

const calls = [];
const scripts = [];
const init = (id) => ({ type: "system", subtype: "init", session_id: id });
const ev = (event) => ({ type: "stream_event", event });
const toolUse = (id) => [
	ev({ type: "message_start", message: { id: `msg_${id}`, usage: {} } }),
	ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__custom-tools__read", input: {} } }),
	ev({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } }),
	ev({ type: "content_block_stop", index: 0 }),
	ev({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} }),
	ev({ type: "message_stop" }),
];
const text = (t) => [
	ev({ type: "message_start", message: { id: "msg_text", usage: {} } }),
	ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
	ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } }),
	ev({ type: "content_block_stop", index: 0 }),
	ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} }),
	ev({ type: "message_stop" }),
];
const result = (t) => ({ type: "result", subtype: "success", is_error: false, result: t });

let clock = 0;
const user = (t) => ({ role: "user", content: t, timestamp: clock++ });
const userBlocks = (t) => ({ role: "user", content: [{ type: "text", text: t }], timestamp: clock++ });
const patch = (sections) => ({ role: "system", content: "", sections, timestamp: clock++ });
const assistant = (content, stopReason) => ({ role: "assistant", content,
	api: "claude-bridge", provider: "claude-bridge", model: "claude-bridge/opus",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason, timestamp: clock++ });
const toolCall = (id) => assistant([{ type: "toolCall", id, name: "read", arguments: { path: "a" } }], "toolUse");
const said = (t) => assistant([{ type: "text", text: t }], "stop");
const toolResult = (id) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "file" }], isError: false, timestamp: clock++ });
const settle = () => new Promise((r) => setTimeout(r, 30));
const replyText = (message) => message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
const promptTextOf = (message) => {
	const content = message?.message?.content;
	return typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => b.text ?? "").join("") : "";
};

beforeEach(() => {
	resetSharedSession();
	activeQueryContexts.clear();
	calls.length = 0;
	scripts.length = 0;
	setQuery(({ prompt, options }) => {
		const script = scripts.shift();
		if (!script) throw new Error("no fake script queued");
		const resumed = options.env?.CLAUDE_CODE_RESUME_INTERRUPTED_TURN === "1";
		const call = { options, resumed, stdinPrompts: [], records: [] };
		calls.push(call);
		let closed = false, onClose;
		const killed = new Promise((r) => { onClose = r; });
		const gen = (async function* () {
			const input = prompt[Symbol.asyncIterator]();
			let first;
			if (resumed) {
				const records = readFileSync(getSessionPath(options.resume, options.cwd, process.env.CLAUDE_CONFIG_DIR), "utf8").trim().split("\n").map(JSON.parse);
				call.records = records;
				const inlineRecord = records.at(-1);
				first = { type: "user", uuid: inlineRecord.uuid, message: inlineRecord.message };
			} else {
				first = (await input.next()).value;
				call.stdinPrompts.push(first);
			}
			void (async () => {
				for await (const msg of input) call.stdinPrompts.push(msg);
			})().catch(() => {});
			const content = first.message.content;
			call.prompt = typeof content === "string" ? content : content.map((b) => b.text ?? "").join("");
			const sessionId = options.sessionId ?? options.resume;
			for (const step of script.steps) {
				if (closed) return;
				if (typeof step === "function") { await step(killed); continue; }
				if (step.type === "system" && step.subtype === "init") {
					yield { ...step, session_id: sessionId };
					yield { ...first, isReplay: true, session_id: sessionId };
				} else yield step;
			}
		})();
		gen.interrupt = async () => {};
		gen.close = () => { closed = true; onClose(); };
		return gen;
	});
});

afterEach(() => setQuery(null));

const recordTexts = (call) => call.records.map((r) => JSON.stringify(r.message?.content ?? "")).join("\n");

describe("a section change beside a tool result", () => {
	it("reaches the running query with that result", async () => {
		let openGate;
		const gate = new Promise((r) => { openGate = r; });
		scripts.push({ steps: [init("cc-parked"), ...toolUse("toolu_1"), () => gate, ...text("after tool"), result("after tool")] });
		const tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
		const ask = user("read a");
		const parked = await streamSimple(model, { messages: [ask], tools }, { sessionId: "pi-note-parked" }).result();
		assert.equal(parked.stopReason, "toolUse");

		const second = streamSimple(model, { messages: [ask, parked, toolResult("toolu_1"), patch({ stamp: "STAMP-ONE" })], tools },
			{ sessionId: "pi-note-parked" });
		await settle();
		assert.equal(calls.length, 1, "no fresh query starts");
		assert.ok(calls[0].stdinPrompts.map(promptTextOf).some((t) => t.includes('<system-reminder>\nUpdated system prompt section "stamp":\n\nSTAMP-ONE\n</system-reminder>')),
			"the note is written to the running query, ahead of the result");
		openGate();
		const reply = await second.result();
		assert.equal(replyText(reply), "after tool", "the running query carries the turn on");
		assert.equal(calls.length, 1);
	});

	it("after a stopped tool call ends quietly without starting a turn", async () => {
		const controller = new AbortController();
		controller.abort();
		const reply = await streamSimple(model, {
			messages: [user("read a"), toolCall("toolu_2"), toolResult("toolu_2"), patch({ stamp: "STAMP-ONE" })], tools: [],
		}, { sessionId: "pi-note-stopped", signal: controller.signal }).result();
		assert.equal(calls.length, 0, "no query starts for the note");
		assert.equal(reply.stopReason, "stop");
		assert.equal(replyText(reply), "", "the turn ends empty, as after a stopped call without a note");
	});

	it("after a restart, the turn continues with its continuation instruction and the note stands before it", async () => {
		scripts.push({ steps: [init("cc-restarted"), ...text("answer after restart"), result("answer after restart")] });
		const reply = await streamSimple(model, {
			messages: [user("read a"), toolCall("toolu_3"), toolResult("toolu_3"), patch({ stamp: "STAMP-ONE" })], tools: [],
		}, { sessionId: "pi-note-restarted" }).result();
		assert.equal(calls.length, 1);
		assert.match(calls[0].prompt, /interrupted and resumed/, "the continuation instruction is the prompt, not the note");
		const records = recordTexts(calls[0]);
		assert.ok(records.includes("STAMP-ONE"), "the note is in the resumed history");
		assert.ok(records.indexOf("STAMP-ONE") < records.indexOf("interrupted and resumed"), "the note stands before the continuation");
		assert.equal(replyText(reply), "answer after restart");
	});

	it("after a rewritten history, the turn continues with its continuation instruction and the note stands before it", async () => {
		scripts.push({ steps: [init("cc-rewritten"), ...text("answer after rewrite"), result("answer after rewrite")] });
		markRebuildForSession("pi-note-rewritten", "session_compact:threshold");
		const reply = await streamSimple(model, {
			messages: [user("read a"), toolCall("toolu_4"), toolResult("toolu_4"), patch({ stamp: "STAMP-ONE" })], tools: [],
		}, { sessionId: "pi-note-rewritten" }).result();
		assert.equal(calls.length, 1);
		assert.match(calls[0].prompt, /compacted/, "the continuation instruction is the prompt, not the note");
		const records = recordTexts(calls[0]);
		assert.ok(records.includes("STAMP-ONE"), "the note is in the rewritten history");
		assert.ok(records.indexOf("STAMP-ONE") < records.indexOf("compacted"), "the note stands before the continuation");
		assert.equal(replyText(reply), "answer after rewrite");
	});
});

describe("a real user message shaped like a note", () => {
	const reminderShaped = "<system-reminder>\nBackground job 7 finished: tests failed.\n</system-reminder>";

	it("with string content still starts a turn with its own text as the prompt", async () => {
		scripts.push({ steps: [init("cc-real-reminder-string"), ...text("noted"), result("noted")] });
		const reply = await streamSimple(model, {
			messages: [user("run the tests"), said("running"), user(reminderShaped)], tools: [],
		}, { sessionId: "pi-real-reminder-string" }).result();
		assert.equal(calls.length, 1);
		assert.equal(calls[0].prompt, reminderShaped, "the real message is the prompt, not a continuation");
		assert.equal(replyText(reply), "noted");
	});

	it("with block content still starts a turn with its own text as the prompt", async () => {
		scripts.push({ steps: [init("cc-real-reminder-blocks"), ...text("noted"), result("noted")] });
		const reply = await streamSimple(model, {
			messages: [user("run the tests"), said("running"), userBlocks(reminderShaped)], tools: [],
		}, { sessionId: "pi-real-reminder-blocks" }).result();
		assert.equal(calls.length, 1);
		assert.equal(calls[0].prompt, reminderShaped, "the real message is the prompt, not a continuation");
		assert.equal(replyText(reply), "noted");
	});
});
