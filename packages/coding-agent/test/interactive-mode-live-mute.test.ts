import { beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController } from "@oh-my-pi/pi-coding-agent/live/controller";
import { jsx, type KeyEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { useModeHarness } from "./helpers/tcodingagen19";

const approvalPrompt = { full: "Allow tool: bash\nCommand: echo hello", compact: "Allow tool: bash" };

describe("Space in an active /live call", () => {
	const h = useModeHarness({ session: () => ({ settings: Settings.isolated({ "startup.quiet": true }) }) });

	beforeEach(async () => {
		vi.spyOn(LiveSessionController.prototype, "start").mockResolvedValue(undefined);
		vi.spyOn(LiveSessionController.prototype, "stop").mockResolvedValue(undefined);
		vi.spyOn(LiveSessionController.prototype, "toggleMute").mockImplementation(() => {});
		await h.mode.init({ suppressWelcomeIntro: true });
	});

	async function pressSpace(): Promise<void> {
		h.term.feed(" ");
		await h.term.settle();
	}

	function openApproval(signal?: AbortSignal) {
		return h.mode.getToolUIContext()!.approve!(approvalPrompt, { signal });
	}

	function showDialog(label: string, placement?: "cover") {
		const space = vi.fn();
		const options = { placement, focus: (root: UiNode) => root.children()[0]! };
		const handle = h.mode.showEditorAreaDialog(
			() =>
				jsx("col", {
					children: jsx("text", {
						spans: [{ t: label }],
						onKey: (key: KeyEvent) => {
							if (key.id !== "space") return false;
							space();
							return true;
						},
					}),
				}),
			options,
		);
		return { handle, space };
	}

	it("gives Space to a docked approval until it closes, then mutes the call", async () => {
		await h.mode.handleLiveCommand();
		await pressSpace();
		expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);
		const pending = openApproval();
		await h.term.waitFor(screen => screen.some(row => row.includes(approvalPrompt.compact)));
		await pressSpace();
		expect(h.mode.composer.text()).toBe(" ");
		expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);

		h.term.press("escape");
		expect(await pending).toBe("deny");
		await pressSpace();
		expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(2);
	});

	it.each([true, false])("mutes after a selector closes (selector opened first: %s)", async selectorFirst => {
		if (!selectorFirst) await h.mode.handleLiveCommand();
		const pending = h.mode.showHookSelector("Choose a database", ["SQLite", "Postgres"]);
		await h.term.waitFor(screen => screen.some(row => row.includes("Choose a database")));
		if (selectorFirst) await h.mode.handleLiveCommand();
		h.term.press("enter");
		expect(await pending).toBe("SQLite");
		await pressSpace();
		expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);
	});

	it("returns to an open picker when a confirmation is dismissed", async () => {
		await h.mode.handleLiveCommand();
		const picker = showDialog("Picker");
		const pending = h.mode.showHookConfirm("Delete?", "This cannot be undone.");
		await h.term.waitFor(screen => screen.some(row => row.includes("Delete?")));
		h.term.press("escape");
		expect(await pending).toBe(false);
		await pressSpace();
		expect(picker.space).toHaveBeenCalledTimes(1);
		expect(LiveSessionController.prototype.toggleMute).not.toHaveBeenCalled();
		picker.handle.close();
		await pressSpace();
		expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);
	});

	it.each(["nested", "out of order"] as const)(
		"returns Space to the pending approval after covering dialogs close (%s)",
		async order => {
			await h.mode.handleLiveCommand();
			const pending = openApproval();
			await h.term.waitFor(screen => screen.some(row => row.includes(approvalPrompt.compact)));
			const first = showDialog("First dialog");
			const second = showDialog("Second dialog", "cover");
			if (order === "out of order") {
				first.handle.close();
				await pressSpace();
				expect(second.space).toHaveBeenCalledTimes(1);
				second.handle.close();
			} else {
				second.handle.close();
				await pressSpace();
				expect(first.space).toHaveBeenCalledTimes(1);
				first.handle.close();
			}
			await pressSpace();
			expect(h.mode.composer.text()).toBe(" ");
			expect(LiveSessionController.prototype.toggleMute).not.toHaveBeenCalled();

			h.term.press("escape");
			expect(await pending).toBe("deny");
			await pressSpace();
			expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);
		},
	);

	it("keeps the covering dialog’s keys when the underlying approval is cancelled", async () => {
		await h.mode.handleLiveCommand();
		const abort = new AbortController();
		const pending = openApproval(abort.signal);
		await h.term.waitFor(screen => screen.some(row => row.includes(approvalPrompt.compact)));
		const dialog = showDialog("Covering dialog");
		abort.abort();
		expect(await pending).toBe("deny");
		await pressSpace();
		expect(dialog.space).toHaveBeenCalledTimes(1);
		expect(LiveSessionController.prototype.toggleMute).not.toHaveBeenCalled();
		dialog.handle.close();
		await pressSpace();
		expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);
	});
});
