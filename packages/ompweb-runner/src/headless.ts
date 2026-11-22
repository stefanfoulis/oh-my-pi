/**
 * Headless omp: `ompweb-omp --headless [omp flags]`, spawned by `ompweb host`, which speaks the
 * channel (`channel.ts`) on this process's stdin/stdout. Nothing else may write to stdout.
 *
 * Startup is omp's own `runRootCommand` (settings, auth, models, --resume/--continue, extensions,
 * MCP, plugins, settings watch, subagent revival); its `runSessionHost` hook hands the finished
 * session to `runHeadless` instead of the TUI or print mode.
 *
 * Unsolicited frames:
 *   omp → host  {t:"extension_error", extensionPath, event, error}   an extension handler threw
 *   omp → host  {t:"extension_error", action, error}                 an extension's message send failed
 */
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type {
	ExtensionRender,
	ExtensionRows,
	ExtensionUIContext,
	ExtensionUiHost,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { timedOutAskDialogResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { SessionHostContext } from "@oh-my-pi/pi-coding-agent/main";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { bubbleKey, bubblePaste } from "@oh-my-pi/pi-tui/dispatch";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { isUiNode, UiNode } from "@oh-my-pi/pi-tui/node";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { logger } from "@oh-my-pi/pi-utils";
import { type ByteReader, type CustomFactory, HostChannel, isExtensionRows } from "./channel";
import { currentExtensionTheme } from "./extension-theme";
import { inlineFormImages } from "./form-images";

// shortcut: custom views render at a fixed width; take the browser's width when a host sends one.
const CUSTOM_COLUMNS = 100;
const CUSTOM_ROWS = 40;

let headless = false;
let writeChannel: (line: string) => void = () => {};
let stdin: ByteReader | undefined;

/** Whether this process is a headless omp (`--headless`). */
export function isHeadless(): boolean {
	return headless;
}

/**
 * Turn this process into a headless omp before startup runs; returns the argv omp's parser gets.
 * stdout becomes the channel's alone: everything else written there goes to stderr.
 */
export function enterHeadless(argv: string[]): string[] {
	headless = true;
	writeChannel = process.stdout.write.bind(process.stdout);
	// Extensions and libraries may print; on stdout that would corrupt the channel.
	process.stdout.write = process.stderr.write.bind(process.stderr);
	console.log = console.info = console.debug = console.error;
	// Locked now, before extensions load, so none can read the host's frames.
	stdin = Bun.stdin.stream().getReader();
	return argv.filter(arg => arg !== "--headless");
}

/**
 * A node view as rows for the host: painted offline at the host's width, the host's keys decoded
 * and offered to the root node (a custom view's root takes focus), and a repaint requested
 * whenever a signal the paint reads changes. A rows view passes through unchanged.
 * shortcut: the paint clock and focus stay at the root, so spinners stand still and focusable
 * descendants (a picker, an input) never take the keys; give the view a real terminal backend
 * when a host needs either.
 */
function nodeRows(output: ExtensionRender, ui: ExtensionUiHost): ExtensionRender {
	if (isExtensionRows(output)) return output;
	const root = isUiNode(output) ? output : new UiNode("col", { children: output });
	const env = staticEnvironment(currentTheme(), { focus: root, now: Date.now() });
	let disposed = false;
	const disposeEffect = createRoot(dispose => {
		effect(() => {
			// A paint that throws draws an error row below instead of crashing the signal writer.
			try {
				renderBlock(root, ui.size().columns, { env });
			} catch {}
			if (!disposed) ui.requestRender();
		});
		return dispose;
	});
	return {
		render: width => {
			const theme = currentTheme();
			if (env.theme() !== theme) env.setTheme(theme);
			try {
				return renderBlock(root, width, { env }).rows;
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return [truncate(`extension render failed: ${message}`, width)];
			}
		},
		handleInput: data => {
			for (const event of decodeInput(data)) {
				if (event.type === "key") bubbleKey([root], event.key);
				else if (event.type === "paste") bubblePaste([root], event.paste);
			}
		},
		dispose: () => {
			if (disposed) return;
			disposed = true;
			disposeEffect();
			root.dispose();
		},
	};
}

/** Show a custom view with the host as its only screen (`ExtensionUIContext.custom`). */
function showCustom<T>(factory: CustomFactory<T>, signal: AbortSignal | undefined): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	let view: ExtensionRows | undefined;
	let closed = false;
	let scheduled = false;
	// The `ui` a custom view gets: a render request renders it for the host.
	const ui: ExtensionUiHost = {
		requestRender: () => {
			if (scheduled) return;
			scheduled = true;
			queueMicrotask(() => {
				scheduled = false;
				view?.render(CUSTOM_COLUMNS);
			});
		},
		size: () => ({ columns: CUSTOM_COLUMNS, rows: CUSTOM_ROWS }),
		// There is no terminal to hand over; run inline.
		suspend: run => run(),
	};
	const finish = (settle: () => void) => {
		if (closed) return;
		closed = true;
		signal?.removeEventListener("abort", onAbort);
		view?.dispose?.();
		settle();
	};
	const onAbort = () => finish(() => reject(signal?.reason ?? new DOMException("Dialog aborted", "AbortError")));
	if (signal?.aborted) {
		onAbort();
		return promise;
	}
	signal?.addEventListener("abort", onAbort, { once: true });
	Promise.try(() =>
		factory(ui, currentExtensionTheme(), KeybindingsManager.inMemory(), result => finish(() => resolve(result))),
	)
		.then(created => {
			// `nodeRows` (via the channel) has already turned a node view into rows.
			const rows = isExtensionRows(created) ? created : undefined;
			if (closed) {
				rows?.dispose?.();
				return;
			}
			view = rows;
			ui.requestRender();
		})
		.catch(err => finish(() => reject(err)));
	return promise;
}

/** The UI of a headless omp: dialogs go to the host alone, presentation calls become frames. */
function hostUi(channel: HostChannel, session: AgentSession): ExtensionUIContext {
	const { presenter } = channel;
	return {
		...presenter,
		supportsEditor: true,
		select: (...args) => channel.dialog("select", args, () => undefined),
		confirm: (...args) => channel.dialog("confirm", args, () => false),
		input: (...args) => channel.dialog("input", args, () => undefined),
		editor: (...args) => channel.dialog("editor", args, () => undefined),
		askDialog: (...args) =>
			channel.dialog("askDialog", args, timedOut => (timedOut ? timedOutAskDialogResult(args[0]) : undefined)),
		formDialog: async (html, dialogOptions) => {
			const inlined = await inlineFormImages(html, {
				cwd: session.sessionManager.getCwd(),
				signal: dialogOptions?.signal,
			});
			return channel.dialog("formDialog", [inlined, dialogOptions], () => undefined);
		},
		approve: (...args) => channel.dialog("approve", args, () => "deny" as const),
		custom: (factory, options) =>
			channel.custom(factory, mirrored => showCustom(mirrored, options?.signal), nodeRows),
		// There is no local editor to paste into.
		pasteToEditor: text => presenter.setEditorText(text),
		getEditorText: () => "",
		onTerminalInput: () => () => {},
		rerenderMessage: () => {},
		refreshTranscript: () => {},
		getLinkClicksAvailable: () => false,
		setFooter: () => {},
		setHeader: () => {},
		addAutocompleteProvider: () => {},
		get theme() {
			return currentExtensionTheme();
		},
		getAllThemes: async () => [],
		getTheme: async () => undefined,
		setTheme: async () => ({ success: false, error: "Theme switching is not supported in headless omp" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
}

/** `runRootCommand`'s session host for `--headless`: serve the host on stdio until stdin ends, then exit. */
export async function runHeadless(session: AgentSession, host: SessionHostContext): Promise<void> {
	if (!stdin) throw new Error("runHeadless needs enterHeadless first");
	// Terminal notifications write BEL/OSC to the terminal, which is the channel here.
	process.env.PI_NOTIFICATIONS = "off";
	const channel = HostChannel.stdio(session, host.subagentEventBus, writeChannel);
	const ui = hostUi(channel, session);
	host.setToolUIContext(ui, true);
	// Read now: `session_start` handlers may wait on a dialog only the host can answer.
	const reading = channel.read(stdin);
	const exit = async (): Promise<never> => {
		await session.dispose().catch(err => logger.error("headless omp: dispose failed", { error: String(err) }));
		process.exit(0);
	};
	await initializeExtensions(session, {
		// What extensions see: a UI-capable remote client, as they did under rpc-ui.
		mode: "rpc",
		uiContext: ui,
		reportSendError: (action, err) => writeFrame({ t: "extension_error", action, error: err.message }),
		reportRuntimeError: err =>
			writeFrame({ t: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error }),
		// shortcut: exits without waiting for a running command's `res`; queue behind it if a host needs that.
		onShutdown: () => void exit(),
	});
	channel.release();
	session.scheduledPrompts.start();
	await reading.catch(err => logger.warn("headless omp: stdin failed", { error: String(err) }));
	await exit();
}

function writeFrame(frame: { t: string } & Record<string, unknown>): void {
	writeChannel(`${JSON.stringify(frame)}\n`);
}
