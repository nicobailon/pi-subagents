/**
 * Pi slash commands a parent can run in a running child, as a user types them in Pi:
 * `/compact [instructions]`, `/model <provider/id>`, `/thinking <level>`, `/name <name>`, `/session`.
 * They map to the same AgentSession calls Pi's RPC mode uses.
 */

export const CHILD_SLASH_COMMANDS = ["compact", "model", "thinking", "name", "session"] as const;
export type ChildSlashName = typeof CHILD_SLASH_COMMANDS[number];
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface ChildSlashCommand {
	name: ChildSlashName;
	/** Everything after the command name, trimmed; empty when none. */
	args: string;
}

export interface ChildSlashResult {
	/** One line for the parent, e.g. "Model set to anthropic/claude-sonnet-4." */
	text: string;
	/** `/session` returns Pi's session statistics. */
	stats?: unknown;
}

const MAX_ARGS_CHARS = 4_096;

/** Parse `/name args`; throws with the supported list for anything else. */
export function parseChildSlashCommand(text: string): ChildSlashCommand {
	const trimmed = text.trim();
	const match = /^\/([a-z][a-z-]*)(?:\s+([\s\S]*))?$/u.exec(trimmed);
	const supported = CHILD_SLASH_COMMANDS.map((name) => `/${name}`).join(", ");
	if (!match) throw new Error(`A child command starts with "/": one of ${supported}.`);
	const name = match[1] as ChildSlashName;
	if (!(CHILD_SLASH_COMMANDS as readonly string[]).includes(name)) throw new Error(`/${match[1]} is not available for a child; supported: ${supported}.`);
	const args = (match[2] ?? "").trim();
	if (args.length > MAX_ARGS_CHARS) throw new Error(`/${name} arguments exceed ${MAX_ARGS_CHARS} characters.`);
	if ((name === "model" || name === "thinking" || name === "name") && !args) throw new Error(`/${name} needs an argument, e.g. ${name === "model" ? "/model anthropic/claude-sonnet-4" : name === "thinking" ? "/thinking high" : "/name review auth"}.`);
	if (name === "session" && args) throw new Error("/session takes no arguments.");
	if (name === "thinking" && !(THINKING_LEVELS as readonly string[]).includes(args)) throw new Error(`/thinking takes one of ${THINKING_LEVELS.join(", ")}.`);
	if (name === "model" && !/^[^\s/]+\/\S+$/u.test(args)) throw new Error("/model takes provider/id, e.g. /model anthropic/claude-sonnet-4.");
	return { name, args };
}

/** The parts of Pi's AgentSession a local child slash command uses. */
export interface SlashCapableSession {
	modelRuntime: { getAvailableSnapshot(): Array<{ provider: string; id: string }> };
	setModel(model: { provider: string; id: string }): Promise<unknown>;
	setThinkingLevel(level: string): unknown;
	readonly thinkingLevel?: string;
	setSessionName(name: string): unknown;
	getSessionStats(): unknown;
	compact(customInstructions?: string): Promise<unknown>;
}

function compactionText(result: unknown): string {
	const value = result as { tokensBefore?: unknown; tokensAfter?: unknown } | undefined;
	const before = typeof value?.tokensBefore === "number" ? value.tokensBefore : undefined;
	return before !== undefined ? `Compacted the child's context (was ${Math.round(before / 1000)}k tokens).` : "Compacted the child's context.";
}

/** Run a slash command in a local child session. `/compact` runs now: callers wait for a turn boundary first. */
export async function runLocalChildSlash(session: SlashCapableSession, command: ChildSlashCommand): Promise<ChildSlashResult> {
	switch (command.name) {
		case "model": {
			const [provider, ...rest] = command.args.split("/");
			const id = rest.join("/");
			const model = session.modelRuntime.getAvailableSnapshot().find((candidate) => candidate.provider === provider && candidate.id === id);
			if (!model) throw new Error(`Model not found in the child: ${command.args}.`);
			await session.setModel(model);
			return { text: `Model set to ${provider}/${id}; it applies from the child's next request.` };
		}
		case "thinking": {
			session.setThinkingLevel(command.args);
			const applied = session.thinkingLevel;
			return { text: applied && applied !== command.args ? `Thinking set to ${applied} (the model does not support ${command.args}).` : `Thinking set to ${command.args}.` };
		}
		case "name":
			session.setSessionName(command.args);
			return { text: `Child session named "${command.args}".` };
		case "session":
			return { text: "Child session statistics.", stats: session.getSessionStats() };
		case "compact":
			return { text: compactionText(await session.compact(command.args || undefined)) };
	}
}

/** The prompt that resumes a child's task after the parent compacted it between turns. */
export const PARENT_COMPACTION_CONTINUE = "Your context was compacted at your supervisor's request. Continue your task from where you left off.";

/** The extension API parts a Pi child's bridge uses for the same commands (a pane-placed child). */
export interface SlashCapableExtension {
	setModel(model: unknown): Promise<boolean>;
	setThinkingLevel(level: string): void;
	getThinkingLevel?(): string | undefined;
	setSessionName(name: string): void;
}
export interface SlashCapableContext {
	modelRegistry: { find(provider: string, id: string): unknown };
	model?: { provider?: string; id?: string };
	getContextUsage(): unknown;
	compact(options: { customInstructions?: string; onComplete?: (result: unknown) => void; onError?: (error: Error) => void }): void;
	sessionManager?: { getSessionId?(): string | undefined; getSessionFile?(): string | undefined; getSessionName?(): string | undefined };
}

/** Run a slash command inside a Pi child through its extension API. `/compact` resolves when the compaction finishes. */
export async function runExtensionChildSlash(pi: SlashCapableExtension, ctx: SlashCapableContext, command: ChildSlashCommand): Promise<ChildSlashResult> {
	switch (command.name) {
		case "model": {
			const [provider, ...rest] = command.args.split("/");
			const id = rest.join("/");
			const model = ctx.modelRegistry.find(provider!, id);
			if (!model) throw new Error(`Model not found in the child: ${command.args}.`);
			if (!await pi.setModel(model)) throw new Error(`The child has no credentials for ${command.args}.`);
			return { text: `Model set to ${provider}/${id}; it applies from the child's next request.` };
		}
		case "thinking": {
			pi.setThinkingLevel(command.args);
			const applied = pi.getThinkingLevel?.();
			return { text: applied && applied !== command.args ? `Thinking set to ${applied} (the model does not support ${command.args}).` : `Thinking set to ${command.args}.` };
		}
		case "name":
			pi.setSessionName(command.args);
			return { text: `Child session named "${command.args}".` };
		case "session":
			return {
				text: "Child session statistics.",
				stats: {
					sessionId: ctx.sessionManager?.getSessionId?.(),
					sessionFile: ctx.sessionManager?.getSessionFile?.(),
					sessionName: ctx.sessionManager?.getSessionName?.(),
					model: ctx.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
					thinkingLevel: pi.getThinkingLevel?.(),
					contextUsage: ctx.getContextUsage(),
				},
			};
		case "compact":
			return { text: compactionText(await new Promise<unknown>((resolve, reject) => ctx.compact({ ...(command.args ? { customInstructions: command.args } : {}), onComplete: resolve, onError: reject }))) };
	}
}
