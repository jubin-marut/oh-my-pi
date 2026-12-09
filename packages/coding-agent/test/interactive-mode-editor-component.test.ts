import { beforeEach, describe, expect, it, vi } from "bun:test";
import { LiveSessionController } from "@oh-my-pi/pi-coding-agent/live/controller";
import { jsx, type TextEdit, type UiNode } from "@oh-my-pi/pi-tui";
import { useModeHarness } from "./helpers/tcodingagen19";

// Custom editor components (`setEditorComponent`) are gone: extensions hook the composer
// (`addKeyHandler`/`addDecorator`/`setSubmitTransform`/`setShape`). What stays is the startup gate.
describe("InteractiveMode composer startup submit gate", () => {
	const h = useModeHarness();

	it("keeps Enter from sending (or clearing) a draft typed before init finishes", () => {
		h.mode.composer.setText("draft prompt");
		h.mode.composer.submit();
		expect(h.mode.composer.text()).toBe("draft prompt");
	});
});

describe("InteractiveMode bracketed paste in the editor area", () => {
	const h = useModeHarness();

	beforeEach(async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		h.mode.composer.setText("draft");
	});

	it("leaves the hidden composer draft unchanged during a live call", async () => {
		vi.spyOn(LiveSessionController.prototype, "start").mockResolvedValue(undefined);
		vi.spyOn(LiveSessionController.prototype, "stop").mockResolvedValue(undefined);
		await h.mode.handleLiveCommand();
		expect(h.mode.editorAreaDialogOpen()).toBe(true);
		h.term.paste("ignored by the visualizer");
		expect(h.mode.composer.text()).toBe("draft");

		// Focus restoration can target the composer even though it isn't mounted.
		h.mode.shell.focus(h.mode.composer.field);
		h.term.paste("discarded with stale focus");
		expect(h.mode.composer.text()).toBe("draft");
	});

	it("pastes into an open dialog and the restored composer, but not into a closing dialog", () => {
		let dialogText = "";
		const dialog = h.mode.showEditorAreaDialog(
			() =>
				jsx("col", {
					children: jsx("editor", {
						text: "",
						onEdit: (edit: TextEdit) => {
							dialogText += edit.text;
						},
						ref: (node: UiNode) => node.onDispose(() => h.term.paste("discarded during close")),
					}),
				}),
			{ focus: node => node.children()[0]! },
		);
		h.term.paste("dialog text");
		expect(dialogText).toBe("dialog text");
		expect(h.mode.composer.text()).toBe("draft");

		dialog.close();
		expect(dialogText).toBe("dialog text");
		expect(h.mode.composer.text()).toBe("draft");
		h.term.paste("\ncomposer text");
		expect(h.mode.composer.text()).toBe("draft\ncomposer text");
	});
});
