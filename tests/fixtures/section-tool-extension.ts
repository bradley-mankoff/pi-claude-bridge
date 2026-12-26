// Test extension: a registered tool that goes away beside a prompt section change.
//
// Turn 1 offers the MarkerTool and an ending-word section. Turn 2 changes the
// section and takes MarkerTool out of the active tools in the same request, so
// the later system message carries both a section change and a tool removal;
// the bridge must import rather than reuse, because Claude Code replays the
// tools it recorded for the session. Turn 3 onward removes the section too.
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	let turn = 0;
	pi.registerTool({
		name: "MarkerTool",
		label: "Marker tool for the live removal test",
		description: "Returns a marker string. Use this when asked to call MarkerTool.",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text" as const, text: "MARKER-TOOL-EXECUTED" }], details: {} };
		},
	});
	pi.on("before_agent_start", (event) => {
		turn += 1;
		const sections = event.systemPromptOptions.sections;
		if (turn === 1) {
			sections.endword = "End every reply with the word ALPHA.";
		} else if (turn === 2) {
			sections.endword = "End every reply with the word BETA.";
			pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "MarkerTool"));
		} else {
			delete sections.endword;
		}
	});
}
