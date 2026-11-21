/**
 * User input and what steers it: prompts, the steering/follow-up queue, aborts, queue modes,
 * handoff, goal mode, todos and `!` bash. Prompt outcomes are `../prompt-results`, goal mode `../goal`.
 *
 * Unsolicited frames (omp → host):
 *   {t:"prompt_result", id, agentInvoked, status, error?, sessionSettled}
 *       once per accepted `prompt`/`abort_and_prompt` (`id` = its cmd id), after its work yields
 *   {t:"prompt_error", id, command, error}      a prompt failed after its cmd was answered
 *   {t:"bash_output", id, chunk}                output of the running `bash` cmd `id`
 *   {t:"command_output", text}                  a builtin slash command's output
 *   {t:"available_commands_update", commands}   a builtin changed the slash command list
 *   {t:"session_info_update", title, sessionId} a builtin renamed the session
 *   {t:"config_update", model, thinkingLevel}   a builtin changed model or thinking level
 */
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import {
	clearPluginRootsAndCaches,
	resolveActiveProjectRegistryPath,
} from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { loadSkillPrompt, parseSkillInvocation } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SKILL_PROMPT_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { buildAvailableSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import { logger } from "@oh-my-pi/pi-utils";
import { type ClientMessageClaim, claimClientMessage, submitCorrelated } from "../correlation";
import { checkSettled, scheduledTurnProbe } from "../events";
import { GOAL_OPS, GoalController } from "../goal";
import { PromptResults, type PromptTicket, reportPromptResult } from "../prompt-results";
import type { CommandContext, CommandTable, FrameTable } from "./types";

type ImageContent = NonNullable<Parameters<AgentSession["steer"]>[1]>[number];
type TodoPhase = Parameters<AgentSession["commitTodoPhases"]>[0][number];
type StreamingBehavior = "steer" | "followUp";
type InputOutcome = "local" | "cancelled" | "admitted" | "builtin-agent";

interface UserInput {
	op: "prompt" | "steer" | "follow_up" | "abort_and_prompt";
	id: number | undefined;
	message: string;
	images: ImageContent[] | undefined;
	streamingBehavior: StreamingBehavior | undefined;
	/** Accept order; an abort or session change accepted later voids input not yet dispatched. */
	sequence: number;
	ticket?: PromptTicket;
	claim?: ClientMessageClaim;
}

/** Per-session prompting state: prompt results, goal mode, and the ordered user-input gate. */
export class Prompting {
	readonly results: PromptResults;
	readonly goals: GoalController;
	/** Builtin commands whose work outlives the prompt (`/mcp reauth`); aborts tear them down. */
	readonly builtinAborts = new Set<AbortController>();
	#tail: Promise<void> = Promise.resolve();
	#sequence = 0;
	#validFrom = 0;

	constructor(session: AgentSession, send: CommandContext["send"]) {
		this.goals = new GoalController(session, () => checkSettled(session));
		this.results = new PromptResults(
			session,
			send,
			scheduledTurnProbe(session, () => this.goals.continuationPending),
			() => checkSettled(session),
		);
		session.subscribe(event => {
			// Goal first: a continuation decided at this agent_end is pending before results read settlement.
			this.goals.observe(event);
			this.results.observe(event);
		});
	}

	/** Take an accept-order slot; call synchronously when the command arrives. */
	accept(): number {
		return ++this.#sequence;
	}

	/** Void user input accepted before `sequence` (an abort, or a session change that succeeded). */
	invalidateBefore(sequence: number): void {
		if (sequence > this.#validFrom) this.#validFrom = sequence;
	}

	isCurrent(sequence: number): boolean {
		return sequence >= this.#validFrom;
	}

	/** Run user-input work in accept order; the tail releases when `work` settles, not when a turn ends. */
	enqueue<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#tail.then(work, work);
		this.#tail = run.then(
			() => {},
			() => {},
		);
		return run;
	}

	abortBuiltins(reason: string): void {
		for (const controller of this.builtinAborts) controller.abort(reason);
		this.builtinAborts.clear();
	}
}

const states = new WeakMap<AgentSession, Prompting>();

/** The session's prompting state; session changes use it to void input and close open prompts. */
export function prompting({ session, send }: CommandContext): Prompting {
	let state = states.get(session);
	if (!state) {
		state = new Prompting(session, send);
		states.set(session, state);
	}
	return state;
}

function isImage(value: unknown): value is ImageContent {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		value.type === "image" &&
		"data" in value &&
		typeof value.data === "string" &&
		"mimeType" in value &&
		typeof value.mimeType === "string"
	);
}

function isTodoPhase(value: unknown): value is TodoPhase {
	return (
		typeof value === "object" &&
		value !== null &&
		"name" in value &&
		typeof value.name === "string" &&
		"tasks" in value &&
		Array.isArray(value.tasks) &&
		value.tasks.every(
			(task: unknown) =>
				typeof task === "object" &&
				task !== null &&
				"content" in task &&
				typeof task.content === "string" &&
				"status" in task &&
				(task.status === "pending" ||
					task.status === "in_progress" ||
					task.status === "completed" ||
					task.status === "abandoned"),
		)
	);
}

/** Read the fields every user-input command shares; throws before anything is accepted. */
function readInput(ctx: CommandContext, op: UserInput["op"], args: Record<string, unknown>): UserInput {
	if (typeof args.message !== "string") throw new Error(`${op}: message must be a string`);
	const images = args.images;
	if (images !== undefined && !(Array.isArray(images) && images.every(isImage))) {
		throw new Error(`${op}: images must be an array of {type:"image", data, mimeType}`);
	}
	const streamingBehavior = op === "prompt" ? args.streamingBehavior : undefined;
	if (streamingBehavior !== undefined && streamingBehavior !== "steer" && streamingBehavior !== "followUp") {
		throw new Error(`${op}: streamingBehavior must be "steer" or "followUp"`);
	}
	// Throws on a malformed or reused id, before the input takes a slot.
	const claim = claimClientMessage(ctx.session, args.clientMessageId, args.origin);
	const state = prompting(ctx);
	const sequence = state.accept();
	// abort_and_prompt is itself an abort: it voids input accepted before it.
	if (op === "abort_and_prompt") state.invalidateBefore(sequence);
	return { op, id: ctx.id, message: args.message, images, streamingBehavior, sequence, claim };
}

const onPromptError = (ctx: CommandContext, input: { op: string; id: number | undefined }) => (error: Error) =>
	ctx.send({ t: "prompt_error", id: input.id, command: input.op, error: error.message });

/**
 * What `continue` sends. The advisor notes it refers to are already in the agent's context as
 * cards, so the directive only says how to treat them; it is never shown as the user's own words.
 */
const ADVISOR_CONTINUE_DIRECTIVE = `<system-notice>
The user asks you to act on the advisor notes above.

Advisor notes are advice, not orders: weigh each one on its merits.
Address what is valid; state in one line why you set any aside.
Then resume most recent intent; complete unfinished work.
NEVER ask whether to proceed; continue.
</system-notice>
`;

/**
 * RPC's `dispatchOrderedUserInput`: input hooks, then skills and builtins (`prompt` only), then the
 * agent. A `clientMessageId` claim is journaled as resolved when the input never reaches the agent
 * and freed when it is cancelled or fails; an admitted one is settled by `submitCorrelated`.
 */
function dispatchInput(ctx: CommandContext, input: UserInput): Promise<InputOutcome> {
	const { session } = ctx;
	const state = prompting(ctx);
	const run = state.enqueue(async (): Promise<InputOutcome> => {
		const sessionId = session.sessionId;
		const isCurrent = () => state.isCurrent(input.sequence) && session.sessionId === sessionId;
		if (!isCurrent()) return "cancelled";
		let text = input.message;
		let images = input.images;
		const runner = session.extensionRunner;
		if (runner?.hasHandlers("input")) {
			const result = await runner.emitInput(text, images, "rpc");
			if (!isCurrent()) return "cancelled";
			if (result.handled) return "local";
			if (result.text !== undefined) text = result.text;
			if (result.images !== undefined) images = result.images;
		}
		if (!text.trim() && !images?.length) return "local";
		if (input.op === "steer") {
			await submitCorrelated(input.claim, undefined, hooks => session.steer(text, images, hooks));
			return "admitted";
		}
		if (input.op === "follow_up") {
			await submitCorrelated(input.claim, undefined, hooks => session.followUp(text, images, hooks));
			return "admitted";
		}
		const ticket = input.ticket;
		if (!ticket) return "cancelled";
		const report = (startPrompt: (onPromptAdmitted: () => void) => Promise<boolean>) =>
			reportPromptResult(ticket, state.results, onPromptError(ctx, input), startPrompt);
		if (input.op === "prompt") {
			const parsed = session.skillsSettings?.enableSkillCommands ? parseSkillInvocation(text) : undefined;
			const skill = parsed && session.skills.find(candidate => candidate.name === parsed.name);
			if (parsed && skill) {
				// Read the skill before answering so a missing SKILL.md fails the command itself.
				const loaded = await loadSkillPrompt(skill, session);
				if (!isCurrent()) return "cancelled";
				const built = await session.renderUserSkillPrompt(loaded.skill, parsed, loaded.body);
				const content = images?.length
					? [{ type: "text" as const, text: built.message }, ...images]
					: built.message;
				await report(onPromptAdmitted =>
					submitCorrelated(input.claim, onPromptAdmitted, hooks =>
						session.promptCustomMessage(
							{
								customType: SKILL_PROMPT_MESSAGE_TYPE,
								content,
								display: true,
								details: built.details,
								attribution: "user",
							},
							{ streamingBehavior: input.streamingBehavior ?? "steer", queueChipText: text, ...hooks },
						),
					),
				);
				return "admitted";
			}
			const builtin = await runBuiltin(ctx, state, text);
			if (!isCurrent()) return "cancelled";
			if (builtin !== false) {
				if (!("prompt" in builtin)) {
					if (builtin.agentInvoked !== true) return "local";
					void session.waitForIdle().then(
						() => state.results.settle(ticket),
						(error: unknown) =>
							state.results.fail(ticket, error instanceof Error ? error.message : String(error)),
					);
					return "builtin-agent";
				}
				text = builtin.prompt;
			}
		}
		if (!isCurrent()) return "cancelled";
		await report(onPromptAdmitted =>
			submitCorrelated(
				input.claim,
				onPromptAdmitted,
				hooks =>
					session.prompt(text, {
						images,
						streamingBehavior: input.streamingBehavior,
						userInitiated: true,
						...hooks,
					}),
				// prompt() resolving false means the input was handled locally.
				true,
			),
		);
		return "admitted";
	});
	return run.then(
		outcome => {
			if (outcome === "local" || outcome === "builtin-agent") input.claim?.consumed();
			else if (outcome === "cancelled") input.claim?.release();
			return outcome;
		},
		(error: unknown) => {
			input.claim?.release();
			throw error;
		},
	);
}

/** A builtin slash command (`/compact`, `/model`, …) as RPC runs them; `false` when `text` is not one. */
async function runBuiltin(ctx: CommandContext, state: Prompting, text: string) {
	const { session, send } = ctx;
	const refreshCommands = async () => {
		send({ t: "available_commands_update", commands: await buildAvailableSlashCommands(session) });
	};
	const abort = new AbortController();
	state.builtinAborts.add(abort);
	let backgrounded = false;
	try {
		return await executeAcpBuiltinSlashCommand(text, {
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
			cwd: session.sessionManager.getCwd(),
			signal: abort.signal,
			output: text => send({ t: "command_output", text }),
			refreshCommands,
			reloadPlugins: async () => {
				const projectPath = await resolveActiveProjectRegistryPath(session.sessionManager.getCwd());
				clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
				await session.refreshSkillsAndCommands();
				await refreshCommands();
			},
			runCommandInBackground: task => {
				backgrounded = true;
				void task()
					.catch((error: unknown) =>
						logger.warn("ompweb: background slash command failed", { error: String(error) }),
					)
					.finally(() => state.builtinAborts.delete(abort));
			},
			notifyTitleChanged: () =>
				send({ t: "session_info_update", title: session.sessionName, sessionId: session.sessionId }),
			notifyConfigChanged: () =>
				send({ t: "config_update", model: session.model, thinkingLevel: session.thinkingLevel }),
		});
	} finally {
		if (!backgrounded) state.builtinAborts.delete(abort);
	}
}

/** What RPC's `abort` does before aborting: stop goal continuation and builtin work, void queued input. */
function stopForAbort(ctx: CommandContext): void {
	const state = prompting(ctx);
	state.invalidateBefore(state.accept());
	state.goals.stopForHostAbort();
	state.abortBuiltins("Command aborted by host");
}

function readQueueMode(op: string, mode: unknown): "all" | "one-at-a-time" {
	if (mode !== "all" && mode !== "one-at-a-time") throw new Error(`${op}: mode must be "all" or "one-at-a-time"`);
	return mode;
}

export const promptingCommands: CommandTable = {
	async prompt(ctx, args) {
		const input = readInput(ctx, "prompt", args);
		const { results } = prompting(ctx);
		// Taken before dispatch so a builtin that schedules a turn (`/retry`) cannot run ahead of it.
		const ticket = results.begin(input.id);
		input.ticket = ticket;
		try {
			// Answered after admission, so a queue edit sent after the answer finds the message.
			const outcome = await dispatchInput(ctx, input);
			if (outcome === "local") {
				results.discard(ticket);
				return { agentInvoked: false };
			}
			if (outcome === "builtin-agent") return { agentInvoked: true };
			if (outcome === "cancelled") results.settle(ticket);
			return undefined;
		} catch (error) {
			results.discard(ticket);
			throw error;
		}
	},
	async steer(ctx, args) {
		await dispatchInput(ctx, readInput(ctx, "steer", args));
		return undefined;
	},
	async follow_up(ctx, args) {
		await dispatchInput(ctx, readInput(ctx, "follow_up", args));
		return undefined;
	},
	/**
	 * Resume the agent on the advisor notes in its context, without a user message: the directive is
	 * a synthetic developer message, so a host renders it as a resume marker rather than a bubble.
	 * Idle it starts a turn and reports like `prompt`; while streaming it queues as a synthetic
	 * follow-up, which runs after the live turn ends instead of steering or aborting it.
	 * `reason` is the host's label for the resume and is only logged.
	 */
	async continue(ctx, args) {
		const { session } = ctx;
		const reason = args.reason;
		if (reason !== undefined && typeof reason !== "string") throw new Error("continue: reason must be a string");
		const state = prompting(ctx);
		const ticket = state.results.begin(ctx.id);
		logger.debug("ompweb: continue", { reason, streaming: session.isStreaming });
		await reportPromptResult(
			ticket,
			state.results,
			onPromptError(ctx, { op: "continue", id: ctx.id }),
			async onPromptAdmitted => {
				if (!session.isStreaming) {
					try {
						return await session.prompt(ADVISOR_CONTINUE_DIRECTIVE, {
							synthetic: true,
							userInitiated: true,
							expandPromptTemplates: false,
							onPromptAdmitted,
						});
					} catch (error) {
						// A turn started between the check and the dispatch: queue behind it.
						if (!(error instanceof AgentBusyError)) throw error;
					}
				}
				await session.followUp(ADVISOR_CONTINUE_DIRECTIVE, undefined, {
					synthetic: true,
					expandPromptTemplates: false,
				});
				return true;
			},
		);
		return undefined;
	},
	async remove_queued_message({ session }, args) {
		if (typeof args.message !== "string") throw new Error("remove_queued_message: message must be a string");
		if (args.queue !== "steering" && args.queue !== "followUp") {
			throw new Error('remove_queued_message: queue must be "steering" or "followUp"');
		}
		const removed = session.takeQueuedMessage(args.message, args.queue);
		// RPC drops images past its frame limit; the channel has none.
		return removed?.images ? { removed: true, images: removed.images } : { removed: removed !== undefined };
	},
	async promote_queued_message({ session }, args) {
		if (typeof args.message !== "string") throw new Error("promote_queued_message: message must be a string");
		return { promoted: session.promoteQueuedMessage(args.message) };
	},
	async abort(ctx) {
		stopForAbort(ctx);
		await ctx.session.abort({ reason: USER_INTERRUPT_LABEL });
		return undefined;
	},
	async abort_and_restore_queue(ctx) {
		// The TUI's Esc restore: withdraw queued user input (including input the run dequeued but never
		// recorded) before aborting, so neither the aborted turn nor abort()'s queue drain runs it.
		const restored = ctx.session.clearQueue({ forInterrupt: true });
		stopForAbort(ctx);
		await ctx.session.abort({ reason: USER_INTERRUPT_LABEL });
		return restored;
	},
	async abort_and_prompt(ctx, args) {
		const input = readInput(ctx, "abort_and_prompt", args);
		const state = prompting(ctx);
		state.goals.stopForHostAbort();
		state.abortBuiltins("Command aborted by host");
		try {
			await ctx.session.abort({ reason: USER_INTERRUPT_LABEL });
		} catch (error) {
			// Never dispatched: free the id so the host can resend it.
			input.claim?.release();
			throw error;
		}
		const ticket = state.results.begin(input.id);
		input.ticket = ticket;
		void dispatchInput(ctx, input).then(
			outcome => {
				if (outcome === "cancelled") state.results.settle(ticket);
				else if (outcome === "local") state.results.completeLocal(ticket);
			},
			(cause: unknown) => {
				// Already answered: owe a prompt_error and a failed prompt_result.
				const error = cause instanceof Error ? cause : new Error(String(cause));
				onPromptError(ctx, input)(error);
				state.results.fail(ticket, error.message);
			},
		);
		return undefined;
	},
	// Queue modes apply to this session only (`persist: false`), as in RPC.
	async set_steering_mode({ session }, args) {
		session.setSteeringMode(readQueueMode("set_steering_mode", args.mode), false);
		return undefined;
	},
	async set_follow_up_mode({ session }, args) {
		session.setFollowUpMode(readQueueMode("set_follow_up_mode", args.mode), false);
		return undefined;
	},
	async set_interrupt_mode({ session }, args) {
		if (args.mode !== "immediate" && args.mode !== "wait") {
			throw new Error('set_interrupt_mode: mode must be "immediate" or "wait"');
		}
		session.setInterruptMode(args.mode, false);
		return undefined;
	},
	async handoff({ session }, args) {
		if (args.customInstructions !== undefined && typeof args.customInstructions !== "string") {
			throw new Error("handoff: customInstructions must be a string");
		}
		// Since omp 19 a handoff is a manual compaction; it no longer interrupts a live turn.
		await session.compact(args.customInstructions, { mode: "handoff" });
		return {};
	},
	async goal(ctx, args) {
		const op = GOAL_OPS.find(candidate => candidate === args.op);
		if (!op) throw new Error(`goal: op must be one of ${GOAL_OPS.join(", ")}`);
		if (args.objective !== undefined && typeof args.objective !== "string") {
			throw new Error("goal: objective must be a string");
		}
		if (args.token_budget !== undefined && typeof args.token_budget !== "number") {
			throw new Error("goal: token_budget must be a number");
		}
		return prompting(ctx).goals.handle({ op, objective: args.objective, token_budget: args.token_budget });
	},
	async set_todos({ session }, args) {
		const phases = args.phases;
		if (!Array.isArray(phases) || !phases.every(isTodoPhase)) {
			throw new Error("set_todos: phases must be an array of {name, tasks: [{content, status}]}");
		}
		session.commitTodoPhases(phases);
		return { todoPhases: session.getTodoPhases() };
	},
	async bash({ session, send, id }, args) {
		if (typeof args.command !== "string") throw new Error("bash: command must be a string");
		// Reject rather than coerce: a falsy non-boolean such as `null` would silently share the output.
		if (args.excludeFromContext !== undefined && typeof args.excludeFromContext !== "boolean") {
			throw new Error("bash: excludeFromContext must be a boolean");
		}
		return session.executeBash(args.command, chunk => send({ t: "bash_output", id, chunk }), {
			excludeFromContext: args.excludeFromContext,
		});
	},
	async abort_bash({ session }) {
		session.abortBash();
		return undefined;
	},
	async cancel_scheduled_prompt({ session }, args) {
		if (!Number.isSafeInteger(args.id)) throw new Error("cancel_scheduled_prompt: id must be an integer");
		return { cancelled: session.scheduledPrompts.cancel(args.id as number) };
	},
	async send_scheduled_prompt_now({ session }, args) {
		if (!Number.isSafeInteger(args.id)) throw new Error("send_scheduled_prompt_now: id must be an integer");
		const scheduler = session.scheduledPrompts;
		const prompt = scheduler.prompts.find(candidate => candidate.id === args.id);
		if (!prompt || !scheduler.cancel(prompt.id)) return { sent: false };
		scheduler.add(prompt.text, Date.now());
		return { sent: true };
	},
};

export const promptingFrames: FrameTable = {};
