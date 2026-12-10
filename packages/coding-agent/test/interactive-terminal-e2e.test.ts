import { describe, expect, it, spyOn } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { logger } from "@oh-my-pi/pi-utils";
import { cfgTuiMotion, cfgTuiMouse } from "../src/modes/settings";
import { AskTool } from "../src/tools/ask";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { interactiveFixture } from "./helpers/ucodingagen25";

function dump(label: string, rows: readonly string[]): void {
	console.log(`==== ${label} ====`);
	for (const [i, row] of rows.entries()) console.log(String(i).padStart(3), JSON.stringify(row));
}

describe("libkitty end-to-end", () => {
	const fixture = interactiveFixture("@pi-libkitty-e2e-", { columns: 120, rows: 32 });

	const buffer = (): string[] => [...fixture.term.scrollback(), ...fixture.term.screen()];
	const viewport = (): string[] => fixture.term.screen();

	async function startAsk(deckQuestion?: string) {
		const { mode, term, session } = fixture;
		cfgTuiMouse.set(session.settings, false);
		cfgTuiMotion.set(session.settings, "none");
		await mode.init({ suppressWelcomeIntro: true });
		const html = deckQuestion
			? `<form><booldeck><card name="keep">${deckQuestion}</card></booldeck></form>`
			: '<form><label>Release note <input name="note"></label></form>';
		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "ask",
							name: "ask",
							arguments: { html },
						},
					],
				},
				{ content: ["Noted."] },
				{ content: ["Follow-up received."] },
			],
		});
		const tool = new AskTool({
			hasUI: true,
			cwd: session.sessionManager.getCwd(),
			getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => null,
			settings: session.settings,
			getAgentSession: () => session,
		});
		const execute = tool.execute.bind(tool);
		const context = session.buildAskReanswerContext(mode.getToolUIContext()!);
		tool.execute = (id, params, signal, onUpdate) => execute(id, params, signal, onUpdate, context);
		session.agent.getApiKey = () => "test-key";
		session.agent.streamFn = mock.stream;
		session.agent.setTools([tool]);
		const turn = session.agent.prompt("Please ask me for the release note.");
		await term.waitFor(rows => rows.some(row => row.includes(deckQuestion ?? "Release note")));
		if (!deckQuestion) {
			term.type("keep this draft");
			await term.waitFor(rows => rows.some(row => row.includes("keep this draft")));
		}
		return { turn };
	}

	function askResult(): ToolResultMessage {
		const result = fixture.session.messages.findLast(
			message => message.role === "toolResult" && message.toolName === "ask",
		);
		if (result?.role !== "toolResult") throw new Error("ask did not finish");
		return result;
	}

	it("returns composer Escape to the pending ask without cancelling its draft", async () => {
		const { turn } = await startAsk();
		const { mode, term, session } = fixture;
		await session.sendCustomMessage(
			{ customType: "mail-notice", content: "New inbox mail.", display: true, attribution: "agent" },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		term.press("escape");
		await term.settle();
		expect(mode.shell.focused()).toBe(mode.composer.field);
		term.press("escape");
		await term.settle();
		expect(session.isStreaming).toBe(true);
		expect(mode.shell.focused()).not.toBe(mode.composer.field);
		const isNotice = (message: (typeof session.messages)[number]) =>
			message.role === "custom" && message.customType === "mail-notice";
		expect(session.messages.some(isNotice)).toBe(false);
		term.press("enter");
		await turn;
		expect(askResult().isError).toBe(false);
		expect(JSON.stringify(askResult().content)).toContain("keep this draft");
		expect(session.messages.findIndex(isNotice)).toBeGreaterThan(session.messages.indexOf(askResult()));
	});

	it("discards unsubmitted input after an explicit stop and records its source", async () => {
		const info = spyOn(logger, "info");
		try {
			const { turn } = await startAsk();
			const { mode, session } = fixture;
			mode.interruptFromPointer();
			await turn;
			await session.waitForIdle();
			expect(session.isStreaming).toBe(false);
			expect(info).toHaveBeenCalledWith(
				"Turn abort requested",
				expect.objectContaining({ source: "stop-action", askPending: true }),
			);
			const result = askResult();
			expect(result.isError).toBe(true);
			expect(JSON.stringify(result.content)).not.toContain("keep this draft");
		} finally {
			info.mockRestore();
		}
	});

	it("explicitly cancels a running ask from the terminal's Cancel entry", async () => {
		const { turn } = await startAsk();
		const { term, session } = fixture;
		expect(term.text()).toMatch(/Submit\s+Cancel/);
		term.press("tab");
		term.press("right");
		term.press("enter");
		await turn;
		const result = askResult();
		expect(session.isStreaming).toBe(false);
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([{ type: "text", text: "Ask tool was cancelled by the user" }]);
		expect(JSON.stringify(result)).not.toContain("keep this draft");
	});

	it("honors a custom interrupt binding without refocusing an ask", async () => {
		const info = spyOn(logger, "info");
		try {
			const { turn } = await startAsk();
			const { mode, term } = fixture;
			mode.keybindings.setUserBindings({ "app.interrupt": ["escape", "alt+z"] });
			term.press("escape");
			await term.settle();
			expect(mode.shell.focused()).toBe(mode.composer.field);
			term.press("alt+z");
			await term.settle();
			expect(mode.shell.dock.slot("ask").occupied()).toBe(false);
			await turn;
			expect(askResult().isError).toBe(true);
			expect(info).toHaveBeenCalledWith(
				"Turn abort requested",
				expect.objectContaining({ source: "interrupt-binding", askPending: true }),
			);
		} finally {
			info.mockRestore();
		}
	});

	it.each(["swipe deck", "legacy ask"] as const)("cancels a non-turn %s with legacy Alt+X bytes", async kind => {
		const { mode, term } = fixture;
		cfgTuiMouse.set(mode.settings, false);
		await mode.init({ suppressWelcomeIntro: true });
		const ui = mode.getToolUIContext()!;
		const question = "Keep the keyboard shortcut?";
		const pending =
			kind === "swipe deck"
				? ui.formDialog!(`<form><booldeck><card name="keep">${question}</card></booldeck></form>`)
				: ui.askDialog!([{ id: "keep", question, options: [{ label: "Yes" }, { label: "No" }] }]);
		await term.waitFor(rows => rows.some(row => row.includes(question)));
		term.feed("\x1bx");
		await term.settle();
		expect(mode.shell.dock.slot("ask").occupied()).toBe(false);
		expect(await pending).toBeUndefined();
	});

	it.each([
		["swipe deck", "down"],
		["swipe deck", "tab"],
		["legacy ask", "down"],
		["legacy ask", "tab"],
	] as const)("navigates to %s Cancel with select-down bound to %s", async (kind, key) => {
		const { mode, term } = fixture;
		cfgTuiMouse.set(mode.settings, false);
		await mode.init({ suppressWelcomeIntro: true });
		mode.keybindings.setUserBindings({ "app.ask.cancel": [], "tui.select.down": key });
		const ui = mode.getToolUIContext()!;
		const question = "Cancel without a shortcut?";
		const pending =
			kind === "swipe deck"
				? ui.formDialog!(`<form><booldeck><card name="keep">${question}</card></booldeck></form>`)
				: ui.askDialog!([{ id: "keep", question, options: [{ label: "Yes" }, { label: "No" }] }]);
		await term.waitFor(rows => rows.some(row => row.includes(question)), 1000);
		const hint = kind === "swipe deck" ? "for Undo and Cancel" : "past the last option to Cancel";
		expect(term.text()).toContain(`${key === "tab" ? "⇥" : "↓"} ${hint}`);
		if (key === "down") {
			term.press("tab");
			term.press("enter");
			await term.settle();
			expect(mode.shell.dock.slot("ask").occupied()).toBe(true);
			term.press("escape");
			await term.settle();
		}
		// The legacy dialog walks the option rows (including Other) before Cancel.
		for (let i = 0; i < (kind === "swipe deck" ? 2 : 3); i++) term.press(key);
		await term.waitFor(rows => rows.some(row => row.includes("⏎ Cancel")), 1000);
		term.press("enter");
		await term.settle();
		expect(mode.shell.dock.slot("ask").occupied()).toBe(false);
		expect(await pending).toBeUndefined();
	});

	it("does not stop a running swipe ask on one Tab and Enter even when Tab moves down", async () => {
		const { turn } = await startAsk("Keep running?");
		const { mode, session, term } = fixture;
		mode.keybindings.setUserBindings({ "app.ask.cancel": [], "tui.select.down": "tab" });
		term.press("tab");
		term.press("enter");
		await term.settle();
		expect(session.isStreaming).toBe(true);
		expect(mode.shell.dock.slot("ask").occupied()).toBe(true);
		term.press("tab");
		term.press("tab");
		await term.waitFor(rows => rows.some(row => row.includes("⏎ Cancel")), 1000);
		term.press("enter");
		await turn;
		expect(askResult().isError).toBe(true);
	});

	it("shows only Cancel's Enter hint once chosen on a finished swipe deck", async () => {
		const { turn } = await startAsk("Submit or cancel?");
		const { term } = fixture;
		term.press("right");
		await term.waitFor(
			rows => rows.some(row => row.includes("That's every card")) && rows.some(row => row.includes("⏎ send")),
			1000,
		);
		term.press("down");
		term.press("down");
		await term.waitFor(rows => rows.some(row => row.includes("⏎ Cancel")), 1000);
		expect(term.screen().join("\n")).not.toContain("⏎ send");
		term.press("enter");
		await turn;
		expect(askResult().isError).toBe(true);
	});

	it("does not show an Enter hint for a swipe deck when confirmation is unbound", async () => {
		const { turn } = await startAsk("No confirm key?");
		const { mode, term } = fixture;
		mode.keybindings.setUserBindings({ "tui.select.confirm": [] });
		term.press("right");
		await term.waitFor(rows => rows.some(row => row.includes("That's every card")), 1000);
		expect(term.screen().join("\n")).not.toContain("⏎ send");
		term.press("down");
		term.press("down");
		await term.waitFor(rows => rows.some(row => row.includes("Cancel selected")), 1000);
		expect(term.screen().join("\n")).not.toContain("⏎ Cancel");
		term.feed("\x1bx");
		await turn;
		expect(askResult().isError).toBe(true);
	});

	async function draft(text: string) {
		await fixture.mode.init({ suppressWelcomeIntro: true });
		void fixture.mode.getUserInput();
		await fixture.term.settle();
		fixture.term.type(text);
		await fixture.term.waitFor(() => viewport().some(row => row.includes(text)));
	}

	it("paints the submitted user message before any model reply", async () => {
		await fixture.mode.init({ suppressWelcomeIntro: true });
		const pending = fixture.mode.getUserInput();
		await fixture.term.settle();

		fixture.term.type("hi there omp");
		await fixture.term.settle();
		fixture.term.press("enter");
		const input = await pending;
		expect(input.text).toBe("hi there omp");

		// The optimistic user-message block must be on the physical screen now,
		// before any assistant output exists.
		await fixture.term.waitFor(() => viewport().some(row => row.includes("hi there omp")));
		const rows = viewport();
		const hits = rows.filter(row => row.includes("hi there omp"));
		if (hits.length !== 1) dump("viewport after submit", rows);
		expect(hits.length).toBe(1);
	});

	it("keeps the whole buffer clean across non-overflowing width resizes", async () => {
		fixture.term.resize(140, 40);
		await draft("MARKER_DRAFT");

		fixture.term.resize(120, 40);
		await Bun.sleep(300);
		await fixture.term.settle();
		fixture.term.resize(110, 40);
		await Bun.sleep(300);
		await fixture.term.settle();

		// Content always fit the screen, so the terminal never pushed live rows
		// into scrollback: the entire buffer must hold exactly one copy.
		const rows = buffer();
		const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (drafts.length !== 1) dump("scroll buffer after resizes", rows);
		expect(drafts.length).toBe(1);
		const welcomes = rows.filter(row => row.includes("vtest"));
		expect(welcomes.length).toBe(1);
	});

	it("keeps the screen exact through an overflowing shrink", async () => {
		await draft("MARKER_DRAFT");

		// Width+height shrink: the live viewport rewraps taller than the new
		// screen, so the terminal itself pushes stale top rows into scrollback.
		// Those pushed rows are unreachable to an inline app; the contract is an
		// exact screen and no duplicate of the bottom-anchored rows anywhere.
		fixture.term.resize(88, 26);
		await Bun.sleep(300);
		await fixture.term.settle();

		const rows = viewport();
		const editors = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (editors.length !== 1) dump("viewport after overflowing shrink", rows);
		expect(editors.length).toBe(1);
		expect(rows.filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);
		expect(buffer().filter(row => row.includes("MARKER_DRAFT")).length).toBe(1);
	});

	it("keeps one editor through a drag storm, shrink, and grow", async () => {
		await draft("MARKER_DRAFT");

		// `tui.resizeScrollback` defaults to "rebuild".
		// Drag storm: several unsettled steps inside one settle window.
		fixture.term.resize(112, 30);
		await Bun.sleep(30);
		fixture.term.resize(104, 28);
		await Bun.sleep(30);
		fixture.term.resize(96, 24);
		await Bun.sleep(300);
		await fixture.term.settle();
		// Height-only shrink, then a combined grow back out.
		fixture.term.resize(96, 18);
		await Bun.sleep(300);
		await fixture.term.settle();

		// Observe only paints after the final resize begins: the initial frame
		// used this same size and must not satisfy the completion condition.
		let rebuiltSize: string | undefined;
		const removePaintListener = fixture.mode.shell.host!.onFrame(frame => {
			if (frame.reset && !frame.alt) rebuiltSize = `${frame.columns}x${frame.rows}`;
		});
		try {
			fixture.term.resize(120, 32);
			await fixture.term.waitFor(() => rebuiltSize === "120x32");
			// The polling helper times out without throwing. Require the actual
			// normal-buffer replay before checking for duplicate transcript rows.
			expect(rebuiltSize).toBe("120x32");

			const rows = buffer();
			const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
			if (drafts.length !== 1) dump("scroll buffer after drag storm", rows);
			expect(drafts.length).toBe(1);
			expect(viewport().filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);

			// The editor is still live: typing paints into the one surviving editor.
			fixture.term.type("X");
			await fixture.term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFTX")));
			expect(viewport().filter(row => row.includes("MARKER_DRAFTX")).length).toBe(1);
		} finally {
			removePaintListener();
		}
	});

	const assistant = (
		content: AssistantMessage["content"],
		stopReason: AssistantMessage["stopReason"] = "stop",
	): AssistantMessage => ({
		...createAssistantMessage(""),
		content,
		stopReason,
		model: "claude-sonnet",
		timestamp: 1,
	});
	const filler = () =>
		Array.from({ length: 12 }, (_, i) => assistant([{ type: "text", text: `Filler answer ${i}.` }]));

	it.each(["thinking", "tool activity"])(
		"hides retired %s through the real shortcut and preserves the draft",
		async kind => {
			fixture.start({ columns: 120, rows: 10 });
			const { mode, term } = fixture;
			await mode.init({ suppressWelcomeIntro: true });
			void mode.getUserInput();
			await term.settle();

			const marker = "RETIRED_CONTENT_MARKER";
			if (kind === "thinking") {
				const first = assistant([
					{ type: "thinking", thinking: marker },
					{ type: "text", text: "First visible answer." },
				]);
				mode.noteDisplayableThinkingContent(first);
				mode.addMessageToChat(first);
				for (const reply of filler()) mode.addMessageToChat(reply);
			} else {
				const id = "retired-tool-call";
				const call = assistant(
					[{ type: "toolCall", id, name: "bash", arguments: { command: `printf ${marker}` } }],
					"toolUse",
				);
				const result: ToolResultMessage = {
					role: "toolResult",
					toolCallId: id,
					toolName: "bash",
					content: [{ type: "text", text: marker }],
					isError: false,
					timestamp: 2,
				};
				mode.keybindings.setUserBindings({ "app.tools.toggleVisibility": "alt+o" });
				mode.renderSessionContext({
					messages: [call, result, ...filler()],
					models: {},
					injectedTtsrRules: [],
					mode: "none",
				});
			}

			// Force the initial content into committed scrollback, not just the live viewport.
			const retired = () => term.scrollback().some(row => row.includes(marker));
			for (let i = 0; i < 20 && !retired(); i++) await term.settle();
			expect(retired()).toBe(true);
			const draft = "LIVE_EDITOR_DRAFT";
			term.type(draft);
			await term.waitFor(() => viewport().some(row => row.includes(draft)));

			if (kind === "thinking") term.press("ctrl+t");
			else {
				term.press("alt+o");
				await term.waitFor(() => mode.toolActivity === "concise");
				term.press("alt+o");
			}
			const hidden = () => !buffer().some(row => row.includes(marker));
			await term.waitFor(hidden);
			expect(hidden()).toBe(true);
			if (kind === "tool activity") expect(mode.toolActivity).toBe("hidden");
			expect(viewport().some(row => row.includes(draft))).toBe(true);
		},
	);

	it("keeps a reply above an open ask form in scrollback or on screen", async () => {
		const markers = Array.from({ length: 30 }, (_, i) => `Reply marker ${i + 1} of 30.`);
		fixture.start({ columns: 100, rows: 30 });
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		mode.addMessageToChat({
			role: "assistant",
			content: [{ type: "text", text: markers.join("\n\n") }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		});
		await term.waitFor(screen => screen.some(row => row.includes(markers.at(-1)!)));

		// A form taller than the rows the reply leaves free.
		const options = Array.from(
			{ length: 8 },
			(_, i) => `<label><input type="radio" name="q" value="${i}"> Option ${i}</label>`,
		);
		const closed = new AbortController();
		void mode.getToolUIContext()!.formDialog!(
			`<form><p>Pick one?</p>${options.join("")}<textarea name="notes"></textarea></form>`,
			{ signal: closed.signal },
		);
		const misplaced = () => {
			const rows = buffer();
			return markers.filter(marker => rows.filter(row => row.includes(marker)).length !== 1);
		};
		try {
			await term.waitFor(screen => screen.some(row => row.includes("Option 7")));
			for (let i = 0; i < 10 && misplaced().length > 0; i++) await term.settle();
			expect(misplaced()).toEqual([]);
			expect(viewport().some(row => row.includes(markers.at(-1)!))).toBe(true);
		} finally {
			closed.abort();
		}
		await term.waitFor(screen => !screen.some(row => row.includes("Option 7")));
		expect(misplaced()).toEqual([]);
	});
});
