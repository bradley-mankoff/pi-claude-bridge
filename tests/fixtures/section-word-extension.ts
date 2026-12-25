// Test extension: an ending-word section that changes, then goes away.
//
// Turn 1 puts the section in the leading prompt, turn 2 changes it mid-conversation,
// and turn 3 onward removes it. Stands in for any add-on that rewrites its prompt
// section while a conversation is running; the bridge must deliver each change
// where it happens and keep the cached prefix.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	let turn = 0;
	pi.on("before_agent_start", (event) => {
		turn += 1;
		const sections = event.systemPromptOptions.sections;
		if (turn === 1) sections.endword = "End every reply with the word ALPHA.";
		else if (turn === 2) sections.endword = "End every reply with the word BETA.";
		else delete sections.endword;
	});
}
