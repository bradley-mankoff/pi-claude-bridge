/**
 * Translate pi's transcript-shaped provider input into the prompt/tools fields used by
 * the bridge's downstream consumers.
 *
 * System messages before the first conversation message are the system prompt: pi's own
 * join of them (getSystemMessageText), forwarded whole. A later system message is a
 * prompt change that happened mid-conversation: it becomes a user-role note at its own
 * place, holding pi's rendering of the update (renderSystemMessageUpdate) inside a
 * <system-reminder> tag, so everything before the note keeps its cache. Tools are
 * resolved from every system message, early or late, exactly as pi replays them; a
 * later message carrying only tool changes adds no note.
 */
import {
	getCurrentSystemMessage,
	getCurrentTools,
	getSystemMessageText,
	renderSystemMessageUpdate,
	type Context,
} from "@earendil-works/pi-ai";

type BridgeMessage = Context["messages"][number];
type UserBridgeMessage = Extract<BridgeMessage, { role: "user" }>;

const NOTE_OPEN = "<system-reminder>\n";
const NOTE_CLOSE = "\n</system-reminder>";

/**
 * Every note this module has made, by origin. A note is recognised by where it
 * came from, never by its text: add-ons send real user messages in the same
 * <system-reminder> form, and those are the person (an add-on) speaking, so
 * they must start a turn like any other message. The objects live within one
 * provider call (toBridgeContext makes them; the routing in index.ts reads them), so
 * a WeakSet keyed on the object itself is enough and holds nothing alive.
 */
const notes = new WeakSet<object>();

/**
 * Restore the prompt and tools fields expected by the bridge. The prompt comes only
 * from the system messages before the first conversation message; each later system
 * message with section or content changes becomes a note in place, and a tool-only
 * later message is dropped once its tools are resolved. Contexts without system
 * messages are returned unchanged because systemless one-off calls already use the
 * bridge-compatible shape.
 */
export function toBridgeContext(context: Context): Context {
	if (!context.messages.some((message) => message.role === "system")) return context;
	let lead = context.messages.findIndex((message) => message.role !== "system");
	if (lead === -1) lead = context.messages.length;
	const head = getCurrentSystemMessage(context.messages.slice(0, lead));
	const tools = getCurrentTools(context.messages);
	const messages: BridgeMessage[] = [];
	for (const message of context.messages.slice(lead)) {
		if (message.role !== "system") {
			messages.push(message);
		} else {
			const note = systemReminderNote(message);
			if (note) messages.push(note);
		}
	}
	return {
		...context,
		systemPrompt: head ? getSystemMessageText(head) || undefined : undefined,
		tools: tools.length > 0 ? tools : undefined,
		messages,
	};
}

/** The user-role note for a later system message, or undefined when it changes no prompt text. */
function systemReminderNote(message: Extract<BridgeMessage, { role: "system" }>): UserBridgeMessage | undefined {
	const text = renderSystemMessageUpdate(message);
	if (!text) return undefined;
	const note: UserBridgeMessage = { role: "user", content: `${NOTE_OPEN}${text}${NOTE_CLOSE}`, timestamp: message.timestamp };
	notes.add(note);
	return note;
}

/** Whether `message` is a note this module made from a later system message (by origin, not by text). */
export function isSystemReminderNote(message: { role: string }): boolean {
	return message.role === "user" && notes.has(message);
}

/** `messages` with every prompt-state system message removed from conversation history. */
export function nonSystemMessages<T extends { role: string }>(messages: readonly T[]): T[] {
	return messages.filter((message) => message.role !== "system");
}
