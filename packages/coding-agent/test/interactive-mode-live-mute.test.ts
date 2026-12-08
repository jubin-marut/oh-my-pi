import { beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController } from "@oh-my-pi/pi-coding-agent/live/controller";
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
