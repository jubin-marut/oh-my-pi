import { beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController } from "@oh-my-pi/pi-coding-agent/live/controller";
import { jsx, type KeyEvent } from "@oh-my-pi/pi-tui";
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

	it("mutes from a freshly opened card", async () => {
		await h.mode.handleLiveCommand();
		await pressSpace();
		expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);
	});

	it("mutes while an agent turn is streaming", async () => {
		h.session.agent.state.isStreaming = true;
		await h.mode.handleLiveCommand();
		await pressSpace();
		expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);
	});

	it("gives Space to an approval until it closes, then mutes the call", async () => {
		await h.mode.handleLiveCommand();
		const pending = h.mode.getToolUIContext()!.approve!(approvalPrompt);
		await h.term.waitFor(screen => screen.some(row => row.includes(approvalPrompt.compact)));
		await pressSpace();
		expect(LiveSessionController.prototype.toggleMute).not.toHaveBeenCalled();

		h.term.press("escape");
		expect(await pending).toBe("deny");
		await pressSpace();
		expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);
	});

	function showDirectDialog(label: string, placement?: "cover") {
		const space = vi.fn();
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
			{ placement, focus: root => root.children()[0]! },
		);
		return { handle, space };
	}

	it.each(["single", "nested", "out of order", "replacement"] as const)(
		"returns Space to the pending approval after direct dialogs close (%s)",
		async order => {
			await h.mode.handleLiveCommand();
			const pending = h.mode.getToolUIContext()!.approve!(approvalPrompt);
			await h.term.waitFor(screen => screen.some(row => row.includes(approvalPrompt.compact)));
			const first = showDirectDialog("First dialog");
			if (order === "single") {
				first.handle.close();
			} else {
				const second = showDirectDialog("Second dialog", "cover");
				if (order === "out of order") {
					first.handle.close();
					await pressSpace();
					expect(second.space).toHaveBeenCalledTimes(1);
					second.handle.close();
				} else {
					if (order === "replacement") {
						const replacement = showDirectDialog("Replacement dialog");
						await pressSpace();
						expect(replacement.space).toHaveBeenCalledTimes(1);
						replacement.handle.close();
						expect(second.space).not.toHaveBeenCalled();
					} else {
						second.handle.close();
					}
					await pressSpace();
					expect(first.space).toHaveBeenCalledTimes(1);
					first.handle.close();
				}
			}
			await h.term.waitFor(screen => screen.some(row => row.includes(approvalPrompt.compact)));
			await pressSpace();
			expect(h.mode.composer.text()).toBe(" ");
			expect(LiveSessionController.prototype.toggleMute).not.toHaveBeenCalled();

			h.term.press("escape");
			expect(await pending).toBe("deny");
			await pressSpace();
			expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);
		},
	);

	it("keeps the covering dialog's keys when the underlying approval is cancelled", async () => {
		await h.mode.handleLiveCommand();
		const abort = new AbortController();
		const pending = h.mode.getToolUIContext()!.approve!(approvalPrompt, { signal: abort.signal });
		await h.term.waitFor(screen => screen.some(row => row.includes(approvalPrompt.compact)));
		const dialog = showDirectDialog("Covering dialog");
		abort.abort();
		expect(await pending).toBe("deny");
		await pressSpace();
		expect(dialog.space).toHaveBeenCalledTimes(1);
		expect(LiveSessionController.prototype.toggleMute).not.toHaveBeenCalled();
		dialog.handle.close();
		await pressSpace();
		expect(LiveSessionController.prototype.toggleMute).toHaveBeenCalledTimes(1);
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
});
