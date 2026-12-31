import { declarationsEqual, getCurrentSystemMessage, toToolDeclaration, type Message, type SystemMessage, type Tool } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

// Pi records each declared tool definition in the session transcript and re-declares any
// difference before the next request. A changed tool makes the provider re-read the whole
// conversation without its prompt cache, so a session keeps the pi-subagents definitions it
// already declared. Only a session that never declared a tool gets its current definition.
// Setting `pinToolDeclarations` to false turns this off, so a resumed session gets the current
// definitions at the cost of one prompt-cache miss. (#2852)

type PinnableTool = ToolDefinition<TSchema, unknown>;

interface Pins {
	current: Map<string, PinnableTool>;
	declared: Map<string, Tool>;
	registered: Map<string, string>;
	/** Names the transcript declares, pinned or not, in its order. */
	recorded: Set<string>;
	/** False when the session should get the current definitions instead of the recorded ones. */
	pinned: boolean;
}

const pinsByApi = new WeakMap<ExtensionAPI, Pins>();

/**
 * A recorded description without the text a host appends to each declared tool, such as Pi's
 * codemode note on script-callable tools. The host decorates whatever is registered, so reusing a
 * decorated description would add the note again on every session start (#2889). Drops a repeated
 * trailing paragraph, then a trailing paragraph added after the current description.
 */
function undecorated(recorded: string, current: string): string {
	const paragraphs = recorded.split("\n\n");
	while (paragraphs.length > 1 && paragraphs.at(-1) === paragraphs.at(-2)) paragraphs.pop();
	const stripped = paragraphs.join("\n\n");
	return stripped.startsWith(`${current}\n\n`) ? current : stripped;
}

function pinnedDefinition(tool: PinnableTool, declared: Tool | undefined): PinnableTool {
	const { constrainedSampling, ...rest } = tool;
	// An unchanged declaration keeps the registered schema object rather than its JSON copy.
	const recorded = declared ? { ...declared, description: undecorated(declared.description, rest.description) } : undefined;
	const declaration = recorded && !declarationsEqual(recorded, tool) ? recorded : undefined;
	const definition: PinnableTool = { ...rest, description: declaration?.description ?? rest.description, parameters: declaration?.parameters ?? rest.parameters };
	const sampling = declaration ? declaration.constrainedSampling : constrainedSampling;
	if (sampling !== undefined) definition.constrainedSampling = sampling;
	return definition;
}

function register(pi: ExtensionAPI, pins: Pins, name: string): void {
	const definition = pinnedDefinition(pins.current.get(name)!, pins.declared.get(name));
	const key = JSON.stringify(toToolDeclaration(definition));
	if (pins.registered.get(name) === key) return;
	pins.registered.set(name, key);
	pi.registerTool(definition);
}

function recordedSystemMessage(ctx: ExtensionContext | undefined): SystemMessage | undefined {
	// SAFETY: Pi's session manager exposes buildSessionContext, but its read-only extension type omits it.
	const sessionManager = ctx?.sessionManager as (ExtensionContext["sessionManager"] & { buildSessionContext?(): { messages: Message[] } }) | undefined;
	// A host without a readable transcript, such as a test double, declares nothing to keep.
	if (typeof sessionManager?.buildSessionContext !== "function") return undefined;
	return getCurrentSystemMessage(sessionManager.buildSessionContext().messages);
}

function pinsFor(pi: ExtensionAPI): Pins {
	const existing = pinsByApi.get(pi);
	if (existing) return existing;
	const pins: Pins = { current: new Map(), declared: new Map(), registered: new Map(), recorded: new Set(), pinned: true };
	pinsByApi.set(pi, pins);
	// Pi restores the transcript's active tools before both events, so handler order does not matter.
	const refresh = (ctx: ExtensionContext | undefined) => {
		const recorded = recordedSystemMessage(ctx)?.toolsAdded ?? [];
		pins.recorded = new Set(recorded.map((declaration) => declaration.name));
		pins.declared = new Map(pins.pinned ? recorded.map((declaration) => [declaration.name, declaration]) : []);
		for (const name of pins.current.keys()) register(pi, pins, name);
	};
	pi.on("session_start", (_event, ctx) => refresh(ctx));
	pi.on("session_tree", (_event, ctx) => refresh(ctx));
	return pins;
}

/** The tools the transcript declares, read at session startup, in transcript order. */
export function recordedTools(pi: ExtensionAPI): ReadonlySet<string> | undefined {
	return pinsByApi.get(pi)?.recorded;
}

/**
 * Register a pi-subagents tool so a session keeps the definition its transcript already declared.
 * Only a session that never declared the tool gets this definition.
 */
export function registerPinnedTool<TParams extends TSchema, TDetails>(pi: ExtensionAPI, tool: ToolDefinition<TParams, TDetails>): void {
	const pins = pinsFor(pi);
	// SAFETY: Pinning reads only model-facing fields and re-registers every runtime field unchanged.
	pins.current.set(tool.name, tool as PinnableTool);
	pins.registered.delete(tool.name);
	register(pi, pins, tool.name);
}

/**
 * Choose whether this session keeps the pi-subagents definitions its transcript declared (the
 * default) or gets the current ones. Call before registering any pinned tool.
 */
export function setDeclarationPinning(pi: ExtensionAPI, pinned: boolean): void {
	pinsFor(pi).pinned = pinned;
}
