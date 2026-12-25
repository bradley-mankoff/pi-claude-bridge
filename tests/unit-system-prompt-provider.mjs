// Provider-level: the system prompt actually handed to Claude Code. By default CC's preset
// goes in front with pi's whole prompt appended; provider.systemPromptPreset: false sends
// pi's prompt alone as a plain string. Runs real Claude Code against a local API stub (offline, no network).
import { it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";

const mod = await import("../src/index.js");
const { __test } = mod;
const { buildSystemPrompt, buildSystemPromptState } =
	await import(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js", import.meta.url).href);

const cwd = mkdtempSync(join(tmpdir(), "sp-provider-cwd-"));
const agentDir = mkdtempSync(join(tmpdir(), "sp-provider-agent-"));
const handlers = {};
let provider;
function activate() {
	for (const key of Object.keys(handlers)) delete handlers[key];
	mod.default({ on: (name, fn) => { (handlers[name] ??= []).push(fn); }, registerProvider: (_id, value) => { provider = value; } });
}
const model = () => provider.models.find((m) => m.id.includes("haiku")) ?? provider.models[0];
const head = (opts) => { const state = buildSystemPromptState(opts); return { role: "system", content: state.content, sections: state.sections, timestamp: 0 }; };
const user = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
const say = (text) => ({ role: "assistant", content: [{ type: "text", text }], provider: model().provider, timestamp: 1 });
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const sentSystemText = () => (requestSystems.at(-1) ?? []).map((b) => b.text ?? "").join("\n");
const bodyText = (content) => typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => b.text ?? "").join("") : "";
const sentMessageTexts = () => (requestBodies.at(-1)?.messages ?? []).map((m) => bodyText(m.content));
const sentToolNames = () => (requestBodies.at(-1)?.tools ?? []).map((tool) => tool.name);
const sentTool = (name) => (requestBodies.at(-1)?.tools ?? []).find((tool) => tool.name === name);

const launches = [], requestSystems = [], requestBodies = [], env = {};
const server = createServer(async (request, response) => {
	const chunks = [];
	for await (const chunk of request) chunks.push(chunk);
	if (request.method !== "POST" || !request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
		response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
		return;
	}
	const body = JSON.parse(Buffer.concat(chunks).toString());
	requestSystems.push(body.system);
	requestBodies.push(body);
	const event = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end([
		event("message_start", { message: { id: `msg_${launches.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
		event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
		event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ACK" } }),
		event("content_block_stop", { index: 0 }),
		event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
		event("message_stop", {}),
	].join(""));
});

before(async () => {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	Object.assign(env, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "offline-test", PI_CODING_AGENT_DIR: agentDir, DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" });
	for (const [key, value] of Object.entries(env)) process.env[key] = value;
	__test.setQuery((params) => { launches.push(params.options); return query(params); });
});
after(async () => {
	__test.setQuery(null);
	__test.resetSharedSession();
	for (const key of Object.keys(env)) delete process.env[key];
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	rmSync(cwd, { recursive: true, force: true });
	rmSync(agentDir, { recursive: true, force: true });
});

function writeConfig(providerConfig) {
	writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify({ provider: providerConfig }));
}
async function startTurn(sessionId, messages) {
	const ctx = { cwd, mode: "tui", ui: { notify: () => {} }, sessionManager: { getSessionId: () => sessionId }, modelRegistry: { getProvider: () => true }, getAllTools: () => [] };
	for (const fn of handlers.session_start) fn({}, ctx);
	const output = await provider.streamSimple(model(), { messages, tools: [] }, { sessionId }).result();
	assert.equal(output.stopReason, "stop", output.errorMessage);
	return output;
}

it("default puts CC's preset in front with pi's prompt appended", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	await startTurn("sp-default", [head({ cwd }), user("hello")]);
	assert.deepEqual(launches.at(-1).settingSources, ["user"], "user settings stay enabled by default");
	assert.deepEqual(launches.at(-1).systemPrompt, { type: "preset", preset: "claude_code", append: buildSystemPrompt({ cwd }) });
	const sent = sentSystemText();
	assert.ok(sent.includes(buildSystemPrompt({ cwd })), "CC sends pi's prompt as the preset's append");
	assert.ok(sent.includes("You are Claude Code"), "the CC preset is present");
});

for (const userSettings of [false, true]) it(`userSettings ${userSettings} reaches the provider query`, { timeout: 120_000 }, async () => {
	writeConfig({ userSettings });
	activate();
	__test.resetSharedSession();
	await startTurn(`user-settings-${userSettings}`, [head({ cwd }), user("hello")]);
	assert.deepEqual(launches.at(-1).settingSources, userSettings ? ["user"] : []);
});

it("systemPromptPreset false sends pi's whole prompt as a plain string", { timeout: 120_000 }, async () => {
	writeConfig({ systemPromptPreset: false });
	activate();
	__test.resetSharedSession();
	await startTurn("sp-plain", [head({ cwd }), user("hello")]);
	const systemPrompt = launches.at(-1).systemPrompt;
	assert.equal(typeof systemPrompt, "string", "off is a plain string, not a preset");
	assert.equal(systemPrompt, buildSystemPrompt({ cwd }));
	const sent = sentSystemText();
	assert.ok(sent.includes(buildSystemPrompt({ cwd })), "CC sends pi's prompt verbatim");
	assert.ok(!sent.includes("You are Claude Code"), "no CC preset when off");
});

it("switching the preset changes the digest and re-imports the session", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const history = [head({ cwd }), user("one")];
	await startTurn("sp-switch", history);
	const first = __test.getSharedSession("sp-switch");
	// Control: the same preset again reuses the CC session.
	await startTurn("sp-switch", [...history, say("ACK"), user("two")]);
	const reused = __test.getSharedSession("sp-switch");
	assert.equal(reused.ccSessionId, first.ccSessionId, "an unchanged prompt reuses the CC session");
	// Switching the preset changes the digest and full-imports into a new session.
	writeConfig({ systemPromptPreset: false });
	activate();
	await startTurn("sp-switch", [...history, say("ACK"), user("two"), say("ACK"), user("three")]);
	const switched = __test.getSharedSession("sp-switch");
	assert.notEqual(switched.promptDigest, first.promptDigest, "the preset setting is part of the digest");
	assert.notEqual(switched.ccSessionId, first.ccSessionId, "a changed prompt takes a full import into a new CC session");
	assert.equal(launches.at(-1).forkSession, undefined, "a prompt change is a full import, not a fork");
	assert.equal(launches.at(-1).resume, switched.ccSessionId, "the full import resumes the new CC session");
});

const patch = (sections, extra = {}) => ({ role: "system", content: "", sections, timestamp: 2, ...extra });

it("a section added between turns arrives as a note and keeps the first system prompt and session", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const history = [head({ cwd }), user("one")];
	await startTurn("sp-added", history);
	const first = __test.getSharedSession("sp-added");
	await startTurn("sp-added", [...history, say("ACK"), patch({ stamp: "STAMP-ONE" }), user("two")]);
	assert.deepEqual(launches.at(-1).systemPrompt.append, buildSystemPrompt({ cwd }), "the system prompt is the first request's, without the added section");
	assert.ok(!sentSystemText().includes("STAMP-ONE"), "the added section is not folded into the system prompt");
	const texts = sentMessageTexts();
	assert.ok(texts.some((text) => text.includes('<system-reminder>\nUpdated system prompt section "stamp":\n\nSTAMP-ONE\n</system-reminder>')), "the change arrives as a system-reminder note");
	assert.ok(texts.some((text) => text.includes("one")) && texts.some((text) => text.includes("ACK")) && texts.some((text) => text.includes("two")), "the conversation still reaches Claude Code");
	const after = __test.getSharedSession("sp-added");
	assert.equal(after.promptDigest, first.promptDigest, "the prompt digest is unchanged");
	assert.equal(after.ccSessionId, first.ccSessionId, "the session is reused, not imported again");
});

it("a section changed between turns arrives as a note and keeps the first system prompt and session", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const opts = { cwd, appendSystemPrompt: "End every reply with ALPHA." };
	const history = [head(opts), user("one")];
	await startTurn("sp-changed", history);
	const first = __test.getSharedSession("sp-changed");
	await startTurn("sp-changed", [...history, say("ACK"), patch({ addendum: "End every reply with BETA." }), user("two")]);
	assert.deepEqual(launches.at(-1).systemPrompt.append, buildSystemPrompt(opts), "the system prompt still carries the first version of the section");
	assert.ok(!sentSystemText().includes("BETA"), "the changed text is not folded into the system prompt");
	assert.ok(sentMessageTexts().some((text) => text.includes('<system-reminder>\nUpdated system prompt section "addendum":\n\nEnd every reply with BETA.\n</system-reminder>')), "the change arrives as a note at its place");
	const after = __test.getSharedSession("sp-changed");
	assert.equal(after.promptDigest, first.promptDigest, "the prompt digest is unchanged");
	assert.equal(after.ccSessionId, first.ccSessionId, "the session is reused, not imported again");
});

it("a section removed between turns arrives as a removal note and keeps the first system prompt and session", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const opts = { cwd, appendSystemPrompt: "End every reply with ALPHA." };
	const history = [head(opts), user("one")];
	await startTurn("sp-removed", history);
	const first = __test.getSharedSession("sp-removed");
	await startTurn("sp-removed", [...history, say("ACK"), patch({ addendum: null }), user("two")]);
	assert.deepEqual(launches.at(-1).systemPrompt.append, buildSystemPrompt(opts), "the system prompt is still the first request's");
	assert.ok(sentMessageTexts().some((text) => text.includes('<system-reminder>\nRemoved system prompt section "addendum".\n</system-reminder>')), "the removal arrives as a note at its place");
	const after = __test.getSharedSession("sp-removed");
	assert.equal(after.promptDigest, first.promptDigest, "the prompt digest is unchanged");
	assert.equal(after.ccSessionId, first.ccSessionId, "the session is reused, not imported again");
});

const tool = (name, description = `${name} description`, parameters = { type: "object", properties: {} }) => ({ name, description, parameters });

it("a tool-only change between turns adds no note and changes the tools offered", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const firstHead = { ...head({ cwd }), toolsAdded: [tool("alpha_tool")] };
	const history = [firstHead, user("one")];
	await startTurn("sp-tools", history);
	assert.ok(sentToolNames().includes("mcp__custom-tools__alpha_tool"), "the first request offers alpha_tool");
	await startTurn("sp-tools", [...history, say("ACK"), patch({}, { toolsAdded: [tool("beta_tool")] }), user("two")]);
	assert.ok(sentToolNames().includes("mcp__custom-tools__beta_tool"), "the next request offers the added tool");
	assert.ok(!sentMessageTexts().some((text) => text.includes("<system-reminder>")), "a tool-only change adds no note");
});

it("a tool removed beside a section change is no longer offered and the session is imported again", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const firstHead = { ...head({ cwd }), toolsAdded: [tool("alpha_tool"), tool("beta_tool")] };
	const history = [firstHead, user("one")];
	await startTurn("sp-tool-removed-section", history);
	const first = __test.getSharedSession("sp-tool-removed-section");
	assert.ok(sentToolNames().includes("mcp__custom-tools__alpha_tool"), "the first request offers alpha_tool");
	await startTurn("sp-tool-removed-section", [...history, say("ACK"), patch({ stamp: "STAMP-ONE" }, { toolsRemoved: [{ name: "alpha_tool" }] }), user("two")]);
	assert.ok(!sentToolNames().includes("mcp__custom-tools__alpha_tool"), "the removed tool is not offered in its old form");
	assert.ok(sentToolNames().includes("mcp__custom-tools__beta_tool"), "the kept tool is still offered");
	assert.ok(sentMessageTexts().some((text) => text.includes("STAMP-ONE")), "the section change still arrives as a note");
	assert.deepEqual(launches.at(-1).systemPrompt.append, buildSystemPrompt({ cwd }), "the system prompt is still the first request's");
	const after = __test.getSharedSession("sp-tool-removed-section");
	assert.notEqual(after.ccSessionId, first.ccSessionId, "a removal takes a full import, not a reuse");
});

it("a tool removed without a section change is no longer offered at the next fresh query", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const firstHead = { ...head({ cwd }), toolsAdded: [tool("alpha_tool"), tool("beta_tool")] };
	const history = [firstHead, user("one")];
	await startTurn("sp-tool-removed-only", history);
	const first = __test.getSharedSession("sp-tool-removed-only");
	await startTurn("sp-tool-removed-only", [...history, say("ACK"), patch({}, { toolsRemoved: [{ name: "alpha_tool" }] }), user("two")]);
	assert.ok(!sentToolNames().includes("mcp__custom-tools__alpha_tool"), "the removed tool is not offered");
	assert.ok(sentToolNames().includes("mcp__custom-tools__beta_tool"), "the kept tool is still offered");
	assert.notEqual(__test.getSharedSession("sp-tool-removed-only").ccSessionId, first.ccSessionId, "a removal takes a full import, not a reuse");
});

it("a tool redefined with a different description is offered in its new form after an import", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const firstHead = { ...head({ cwd }), toolsAdded: [tool("alpha_tool")] };
	const history = [firstHead, user("one")];
	await startTurn("sp-tool-redefined-description", history);
	const first = __test.getSharedSession("sp-tool-redefined-description");
	assert.equal(sentTool("mcp__custom-tools__alpha_tool")?.description, "alpha_tool description", "the first request offers the first description");
	await startTurn("sp-tool-redefined-description", [...history, say("ACK"), patch({ stamp: "STAMP-ONE" }, { toolsAdded: [tool("alpha_tool", "alpha_tool redefined description")] }), user("two")]);
	assert.equal(sentTool("mcp__custom-tools__alpha_tool")?.description, "alpha_tool redefined description", "the next request offers the new description, not the old form");
	assert.notEqual(__test.getSharedSession("sp-tool-redefined-description").ccSessionId, first.ccSessionId, "a redefinition takes a full import, not a reuse");
});

it("a tool redefined with different parameters is offered in its new form after an import", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const firstHead = { ...head({ cwd }), toolsAdded: [tool("alpha_tool")] };
	const history = [firstHead, user("one")];
	await startTurn("sp-tool-redefined-params", history);
	const first = __test.getSharedSession("sp-tool-redefined-params");
	await startTurn("sp-tool-redefined-params", [...history, say("ACK"), patch({}, { toolsAdded: [tool("alpha_tool", "alpha_tool description", { type: "object", properties: { path: { type: "string" } }, required: ["path"] })] }), user("two")]);
	assert.ok(JSON.stringify(sentTool("mcp__custom-tools__alpha_tool")?.input_schema ?? {}).includes('"path"'), "the next request offers the new parameters");
	assert.notEqual(__test.getSharedSession("sp-tool-redefined-params").ccSessionId, first.ccSessionId, "a redefinition takes a full import, not a reuse");
});

it("a tool added beside a section change keeps reusing the session and is offered", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const firstHead = { ...head({ cwd }), toolsAdded: [tool("alpha_tool")] };
	const history = [firstHead, user("one")];
	await startTurn("sp-tool-added-section", history);
	const first = __test.getSharedSession("sp-tool-added-section");
	await startTurn("sp-tool-added-section", [...history, say("ACK"), patch({ stamp: "STAMP-ONE" }, { toolsAdded: [tool("beta_tool")] }), user("two")]);
	assert.ok(sentToolNames().includes("mcp__custom-tools__beta_tool"), "the added tool is offered");
	assert.ok(sentMessageTexts().some((text) => text.includes("STAMP-ONE")), "the section change arrives as a note");
	const after = __test.getSharedSession("sp-tool-added-section");
	assert.equal(after.ccSessionId, first.ccSessionId, "an added tool keeps reusing the session");
	assert.equal(after.promptDigest, first.promptDigest, "the prompt digest is unchanged");
});

it("a session with no tool record imports once, then reuses", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const firstHead = { ...head({ cwd }), toolsAdded: [tool("alpha_tool")] };
	const history = [firstHead, user("one")];
	await startTurn("sp-legacy-tools", history);
	const first = __test.getSharedSession("sp-legacy-tools");
	__test.setSharedSession("sp-legacy-tools", { ...first, toolDigests: undefined });
	await startTurn("sp-legacy-tools", [...history, say("ACK"), patch({ stamp: "STAMP-ONE" }), user("two")]);
	assert.ok(sentToolNames().includes("mcp__custom-tools__alpha_tool"), "the legacy pointer's turn still offers the current tools");
	const imported = __test.getSharedSession("sp-legacy-tools");
	assert.notEqual(imported.ccSessionId, first.ccSessionId, "with no tool record, the first turn imports once to establish one");
	await startTurn("sp-legacy-tools", [...history, say("ACK"), patch({ stamp: "STAMP-ONE" }), user("two"), say("ACK"), user("three")]);
	assert.equal(__test.getSharedSession("sp-legacy-tools").ccSessionId, imported.ccSessionId, "the next unchanged turn reuses the session again");
});

it("a resumed history gives the same system prompt and note as before the restart", { timeout: 120_000 }, async () => {
	writeConfig({});
	activate();
	__test.resetSharedSession();
	const history = [head({ cwd }), user("one")];
	await startTurn("sp-resumed", history);
	const withNote = [...history, say("ACK"), patch({ stamp: "STAMP-ONE" }), user("two")];
	await startTurn("sp-resumed", withNote);
	const before = __test.getSharedSession("sp-resumed");
	__test.forgetSessionMemory();
	await startTurn("sp-resumed", [...withNote, say("ACK"), user("three")]);
	assert.deepEqual(launches.at(-1).systemPrompt.append, buildSystemPrompt({ cwd }), "the resumed system prompt is the first request's");
	assert.ok(sentMessageTexts().some((text) => text.includes("STAMP-ONE")), "the earlier note still stands where it stood");
	assert.equal(__test.getSharedSession("sp-resumed").promptDigest, before.promptDigest, "the resumed prompt digest is unchanged");
});