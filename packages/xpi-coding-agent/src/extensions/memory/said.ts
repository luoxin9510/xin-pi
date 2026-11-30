// `memory-said`: the owner's typed text, recorded from the `input` event (spec 02 section 7.1, decision 27). It is a custom
// entry (not in the model's context). Input an extension sent (`source: "extension"`) is never recorded. The handler
// never transforms or blocks.

import type { ExtensionAPI } from "../../core/extensions/types.ts";
import { SAID_ENTRY } from "./evidence.ts";

export function registerSaid(pi: ExtensionAPI, active: () => boolean): void {
	pi.on("input", (event) => {
		if (active() && event.source !== "extension") {
			try {
				pi.appendEntry(SAID_ENTRY, {
					text: event.text,
					source: event.source,
					at: new Date().toISOString(),
					spans: event.pasted ?? [],
				});
			} catch {}
		}
		return { action: "continue" };
	});
}
