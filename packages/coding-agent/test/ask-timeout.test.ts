import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AskToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/ask";
import { Settings } from "../src/config/settings";
import type { ExtensionUIDialogOptions, ExtensionUISelectItem } from "../src/extensibility/extensions";
import type { ToolSession } from "../src/tools";
import { AskTool } from "../src/tools/ask";
import { HookSelector } from "../src/ui/overlays/pickers/hook-selector";
import { mountLayer } from "./helpers/layer-terminal";

type AskExecutionResult = AgentToolResult<AskToolDetails>;
type PromptSink = { hasHandlers(): boolean; emit: Mock<(event: unknown) => Promise<void>> };
type AskSelect = (
	title: string,
	options: ExtensionUISelectItem[],
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<string | undefined>;

const DB_FORM = `<form>
  <p>Which database?</p>
  <label><input type="radio" name="db" value="sqlite"> SQLite</label>
  <label><input type="radio" name="db" value="postgres" checked> Postgres</label>
</form>`;

async function drainMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

function createAskTool(options: {
	routeToInbox?: boolean;
	planMode?: boolean;
	timeout?: number | null;
	sink?: PromptSink;
	origin?: { id: string; generation: number; sink: PromptSink };
} = {}): AskTool {
	return new AskTool({
		hasUI: true,
		settings: Settings.isolated({
			...(options.timeout === null ? {} : { "ask.timeout": options.timeout ?? 0.01 }),
			"ask.timeoutRouteToInbox": options.routeToInbox ?? false,
			"ask.notify": "off",
			"speech.enabled": false,
		}),
		getPlanModeState: () => ({ enabled: options.planMode ?? false }),
		getSessionId: () => options.origin?.id ?? "native",
		getSessionGeneration: () => options.origin?.generation,
		getExtensionRunner: () => options.origin?.sink ?? options.sink,
	} as unknown as ToolSession);
}

function promptSink(): PromptSink {
	return { hasHandlers: () => true, emit: vi.fn(async (_event: unknown) => {}) };
}

function selectContext(select: AskSelect, extra: Record<string, unknown> = {}) {
	const abort = vi.fn();
	const context = {
		hasUI: true,
		ui: { select, input: vi.fn(), editor: vi.fn(), ...extra },
		abort,
	} as unknown as AgentToolContext;
	return { context, abort };
}

function runAsk(html: string, context: AgentToolContext, tool = createAskTool()) {
	const outcome: { result?: AskExecutionResult; rejection?: unknown } = {};
	void tool
		.execute("ask-timeout", { html }, undefined, undefined, context)
		.then(
			value => {
				outcome.result = value;
			},
			error => {
				outcome.rejection = error;
			},
		);
	return outcome;
}

describe("AskTool timeout", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	beforeEach(() => vi.useFakeTimers());

	it.each(["automatic", "reset", "queued"] as const)("submits the fallback from a %s countdown", async mode => {
		let controls: ExtensionUIDialogOptions | undefined;
		const { context, abort } = selectContext(
			(_title, _options, options) => {
				controls = options;
				if (mode === "reset") options?.onTimeoutStart?.();
				return Promise.withResolvers<string | undefined>().promise;
			},
			{ timeoutStartsOnPresentation: mode === "queued" },
		);
		const outcome = runAsk(DB_FORM, context);
		await drainMicrotasks();
		if (mode === "reset") {
			vi.advanceTimersByTime(9);
			controls?.onTimeoutReset?.();
			vi.advanceTimersByTime(9);
		} else if (mode === "queued") {
			vi.advanceTimersByTime(10);
		}
		await drainMicrotasks();
		expect(outcome.result).toBeUndefined();
		if (mode === "queued") controls?.onTimeoutStart?.();
		vi.advanceTimersByTime(mode === "reset" ? 1 : 10);
		await drainMicrotasks();
		expect(outcome.rejection).toBeUndefined();
		expect(outcome.result?.details).toMatchObject({
			answers: [{ name: "db", question: "Which database?", answer: "Postgres" }],
			timedOut: true,
		});
		expect(abort).not.toHaveBeenCalled();
	});

	it("keeps answered fields and defaults the rest when a later field times out", async () => {
		const select = vi.fn<AskSelect>(async (title, _options, dialogOptions) => {
			if (title === "Which database?") return "SQLite";
			dialogOptions?.onTimeoutStart?.();
			return Promise.withResolvers<string | undefined>().promise;
		});
		const { context, abort } = selectContext(select);
		const tail = `<p>Which auth?</p>
  <label><input type="radio" name="auth" value="jwt" checked> JWT</label>
  <label>Notes <textarea name="notes">none</textarea></label>`;
		const outcome = runAsk(DB_FORM.replace("</form>", `${tail}</form>`), context);

		await drainMicrotasks();
		await drainMicrotasks();
		vi.advanceTimersByTime(10);
		await drainMicrotasks();
		await drainMicrotasks();

		expect(outcome.rejection).toBeUndefined();
		expect(select).toHaveBeenCalledTimes(2);
		expect(outcome.result?.content[0]).toEqual({
			type: "text",
			text: `No answer before the timeout; submitted the form's current values:\n${JSON.stringify(
				{ db: "sqlite", auth: "jwt", notes: "none" },
				null,
				2,
			)}`,
		});
		expect(outcome.result?.details?.timedOut).toBe(true);
		expect(abort).not.toHaveBeenCalled();
	});

	it("returns every question and recommendation without applying either partial answers or defaults", async () => {
		const sink = promptSink();
		const tool = createAskTool({ routeToInbox: true, sink });
		const { abort, context } = selectContext(async title =>
			title === "Which database?" ? "SQLite" : Promise.withResolvers<string | undefined>().promise,
		);
		const form = DB_FORM.replace(
			"</form>",
			`<p>Which authentication?</p><label><input type="radio" name="auth" value="jwt" checked> JWT</label></form>`,
		);
		const pending = tool.execute("ask-multi", { html: form }, undefined, undefined, context);
		await drainMicrotasks();
		await drainMicrotasks();
		vi.advanceTimersByTime(10);
		const result = await pending;
		expect(result.details).toEqual({ answers: [], timedOut: true });
		expect(result.content[0]).toMatchObject({
			text: expect.stringMatching(/Not answered in time[\s\S]*Which database\?[\s\S]*SQLite \/ Postgres[\s\S]*preselected: Postgres[\s\S]*Which authentication\?[\s\S]*preselected: JWT/),
		});
		expect(sink.emit).toHaveBeenCalledTimes(1);
		expect(sink.emit).toHaveBeenCalledWith({
			type: "prompt_timeout", kind: "ask", toolCallId: "ask-multi", sessionId: "native",
			question: expect.stringContaining("Which authentication?"),
		});
		expect(abort).not.toHaveBeenCalled();
	});

	it("releases the Ask without waiting for a slow timeout handler", async () => {
		const sink = promptSink();
		sink.emit.mockImplementationOnce(() => new Promise(() => {}));
		const { context } = selectContext(vi.fn(), {
			formDialog: async () => ({ data: { db: "postgres" }, timedOut: true }),
		});
		const tool = createAskTool({ routeToInbox: true, sink });
		const result = await tool.execute("ask-wait", { html: DB_FORM }, undefined, undefined, context);
		expect(result.details).toEqual({ answers: [], timedOut: true });
		expect(sink.emit).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ planMode: false, timeout: null },
		{ planMode: true, timeout: null },
		{ planMode: true, timeout: 0.01 },
	])("keeps routed-out forms open (planMode=$planMode, timeout=$timeout)", async ({ planMode, timeout }) => {
		const sink = promptSink();
		const tool = createAskTool({ routeToInbox: false, planMode, timeout, sink });
		const answer = Promise.withResolvers<{ data: { db: string } }>();
		const formDialog = vi.fn((_html: string, _options: ExtensionUIDialogOptions) => answer.promise);
		const { context } = selectContext(vi.fn(), { formDialog });
		const pending = tool.execute("ask-local", { html: DB_FORM }, undefined, undefined, context);
		await drainMicrotasks();
		expect(formDialog).toHaveBeenCalledWith(DB_FORM, expect.objectContaining({
			timeout: undefined, discardFormOnTimeout: false,
		}));
		answer.resolve({ data: { db: "sqlite" } });
		expect((await pending).details?.answers[0]?.answer).toBe("SQLite");
		expect(sink.emit).not.toHaveBeenCalled();
	});

	it("keeps locally submitted values when a configured non-routing timeout expires", async () => {
		const sink = promptSink();
		const tool = createAskTool({ routeToInbox: false, sink });
		const { context } = selectContext(vi.fn(), {
			formDialog: async () => ({ data: { db: "sqlite" }, timedOut: true }),
		});
		const result = await tool.execute("ask-local-timeout", { html: DB_FORM }, undefined, undefined, context);
		expect(result.details?.answers[0]?.answer).toBe("SQLite");
		expect(sink.emit).not.toHaveBeenCalled();
	});

	it.each(["id", "generation", "runner"])("does not route a stale Ask after the origin %s changes", async change => {
		const sink = promptSink();
		const origin = { id: "native", generation: 2, sink };
		const tool = createAskTool({ routeToInbox: true, origin });
		const answer = Promise.withResolvers<{ data: { db: string }; timedOut: boolean }>();
		const { context } = selectContext(vi.fn(), { formDialog: () => answer.promise });
		const pending = tool.execute("ask-stale", { html: DB_FORM }, undefined, undefined, context);
		await drainMicrotasks();
		if (change === "id") origin.id = "another";
		else if (change === "generation") origin.generation++;
		else origin.sink = promptSink();
		answer.resolve({ data: { db: "sqlite" }, timedOut: true });
		expect((await pending).details).toEqual({ answers: [], timedOut: true });
		expect(sink.emit).not.toHaveBeenCalled();
		expect(origin.sink.emit).not.toHaveBeenCalled();
	});

	it.each(["apiKey", "api_key", "API-KEY", "api.key", "accessToken", "refresh_secret"])(
		"keeps credential defaults and options for %s out of Ask recovery",
		async name => {
			const sink = promptSink();
			const tool = createAskTool({ routeToInbox: true, sink });
			const { context } = selectContext(vi.fn(), {
				formDialog: async () => ({ data: {}, timedOut: true }),
			});
			const result = await tool.execute("ask-credential", {
				html: `<form><label>Key <input name="${name}" value="private-default" placeholder="private-prefill"></label>
					<select name="${name}Choice"><option selected>private-option</option></select></form>`,
			}, undefined, undefined, context);
			const block = result.content[0];
			expect(block?.type).toBe("text");
			if (block?.type === "text") expect(block.text).not.toContain("private-");
			expect(sink.emit).not.toHaveBeenCalled();
		},
	);

	it.each([false, true])("accepts an explicit answer normally (plan mode: %s)", async planMode => {
		const sink = promptSink();
		const tool = createAskTool({ routeToInbox: true, planMode, sink });
		const choice = Promise.withResolvers<string>();
		const { context } = selectContext(() => choice.promise);
		let settled = false;
		const pending = tool.execute("ask-answered", { html: DB_FORM }, undefined, undefined, context).then(result => {
			settled = true;
			return result;
		});
		await drainMicrotasks();
		vi.advanceTimersByTime(9);
		await drainMicrotasks();
		expect(settled).toBe(false);
		choice.resolve("SQLite");
		const result = await pending;
		expect(result.details).toEqual({
			answers: [{ name: "db", question: "Which database?", answer: "SQLite" }],
		});
		expect(sink.emit).not.toHaveBeenCalled();
	});

	it("bounds a fallback editor when Inbox routing is enabled", async () => {
		const sink = promptSink();
		const tool = createAskTool({ routeToInbox: true, sink });
		const { context } = selectContext(vi.fn(), {
			editor: () => Promise.withResolvers<string>().promise,
		});
		const pending = tool.execute(
			"ask-editor",
			{ html: "<form><label>Notes <textarea name='notes'>Draft</textarea></label></form>" },
			undefined,
			undefined,
			context,
		);
		await drainMicrotasks();
		vi.advanceTimersByTime(10);
		const result = await pending;
		expect(result.details).toEqual({ answers: [], timedOut: true });
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining('preselected: "Draft"') });
		expect(sink.emit).toHaveBeenCalledTimes(1);
	});

	it("returns swipe card choices without accepting any verdict when the deck times out", async () => {
		const sink = promptSink();
		const tool = createAskTool({ routeToInbox: true, sink });
		const { context } = selectContext(vi.fn(), {
			formDialog: async () => ({ data: { ship: true }, timedOut: true }),
		});
		const result = await tool.execute(
			"ask-deck",
			{ html: `<form><booldeck yes="Ship" no="Hold"><card name="ship"><p>Ready?</p></card></booldeck></form>` },
			undefined,
			undefined,
			context,
		);
		expect(result.details).toEqual({ answers: [], timedOut: true });
		expect(result.content[0]).toMatchObject({
			text: expect.stringContaining("Ready? (ship) — Options: Ship / Hold / Skip; preselected: none."),
		});
		expect(sink.emit).toHaveBeenCalledTimes(1);
	});

	it("preserves field constraints and checkbox defaults without exposing secret values", async () => {
		const sink = promptSink();
		const tool = createAskTool({ routeToInbox: true, sink });
		const html = `<form>
			<label>Replicas <input type="number" name="replicas" placeholder="2 to 5" required min="2" max="5" value="3"></label>
			<label>Region <input name="region" pattern="[a-z]+" minlength="2" maxlength="8"></label>
			<p>Which checks?</p>
			<label><input type="checkbox" name="checks" required checked> Smoke</label>
			<label><input type="checkbox" name="checks" checked> Rollback</label>
			<p>Notify whom?</p>
			<label><input type="checkbox" name="notify"> Ops</label>
			<label><input type="checkbox" name="notify"> Support</label>
			<label>Password <input type="password" name="pass" required value="password-sample"></label>
			<label>API Key <input name="apiKey" value="credential-sample"></label>
			<input type="hidden" name="config" value="hidden-sample">
		</form>`;
		const { context } = selectContext(vi.fn(), {
			formDialog: async () => ({ data: { pass: "user-typed-sample" }, timedOut: true }),
		});
		const result = await tool.execute("ask-constrained", { html }, undefined, undefined, context);
		const block = result.content[0];
		if (block?.type !== "text") throw new Error("Expected a decision summary");
		const { text } = block;
		expect(text).toContain('Replicas (replicas, required) — type: number; placeholder: "2 to 5"; min: 2; max: 5; preselected: 3.');
		expect(text).toContain('Region (region, optional) — type: text; minlength: 2; maxlength: 8; pattern: "[a-z]+"');
		expect(text).toContain('checks, required) — Options (choose any that apply): Smoke / Rollback / Other; preselected: ["Smoke","Rollback"]');
		expect(text).toContain("preselected: []");
		expect(text).toContain("Password (pass, required) — type: password; preselected: redacted");
		expect(text).not.toContain("-sample");
		expect(sink.emit).not.toHaveBeenCalled();
	});

	it("cannot auto-answer with Inbox routing enabled when there is no UI", async () => {
		const sink = promptSink();
		const tool = createAskTool({ routeToInbox: true, sink });
		const abort = vi.fn();
		await expect(
			tool.execute("ask-headless", { html: DB_FORM }, undefined, undefined, { hasUI: false, abort } as unknown as AgentToolContext),
		).rejects.toThrow("Ask tool requires interactive mode");
		expect(abort).toHaveBeenCalledTimes(1);
		expect(sink.emit).not.toHaveBeenCalled();
	});

	it("notifies callers when the selector countdown starts and resets", () => {
		const onTimeoutStart = vi.fn();
		const onTimeoutReset = vi.fn();
		const selector = mountLayer(() =>
			HookSelector({
				title: "Pick one",
				options: ["SQLite", "Postgres"],
				onSelect: vi.fn(),
				onCancel: vi.fn(),
				timeout: 10,
				onTimeoutStart,
				onTimeoutReset,
			}),
		);

		selector.handleInput("j");

		expect(onTimeoutStart).toHaveBeenCalledTimes(1);
		expect(onTimeoutReset).toHaveBeenCalledTimes(1);
		selector.dispose();
	});
});
