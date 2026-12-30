import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Declares a tool to the model but keeps it out of codemode scripts and other `ctx.executeTool()`
 * callers. These tools need model-issued calls: nested calls hide their progress, block the script
 * on supervisor replies, and drop `terminate`. Pi 0.99 reads `exposure`; the pinned SDK types
 * predate it and older hosts ignore it.
 */
export const MODEL_ONLY_TOOL = { exposure: "model-only" } as const;

const STALE_EXTENSION_CONTEXT_TEXT = /extension ctx is stale|extension context no longer active|stale after session replacement or reload/i;

/**
 * Pi exposes replaced extension contexts as ordinary Errors without a stable code.
 * A tool result captured while the context was being replaced carries the same text as its
 * message, so both shapes count.
 */
export function isStaleExtensionContextError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	return STALE_EXTENSION_CONTEXT_TEXT.test(message);
}

/**
 * Whether the host can render a `ctx.ui.custom()` component. Stock Pi RPC defines `custom` as a
 * no-op stub, so a non-TUI host must declare that it implements the custom-UI contract itself.
 */
export function canRenderComponents(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" || process.env.PI_SUBAGENTS_COMPONENT_UI === "1";
}

/** Pi throws this from action methods while extensions are still loading, before it binds the runtime. */
export function isUnboundExtensionRuntimeError(error: unknown): boolean {
	return error instanceof Error && /extension runtime not initialized/i.test(error.message);
}

/** Run a synchronous operation against a cached UI context without leaking replacement errors. */
export function withCachedUiContext<T>(
	ctx: ExtensionContext | null | undefined,
	onStale: () => void,
	run: (ctx: ExtensionContext) => T,
): T | undefined {
	if (!ctx) return undefined;
	try {
		if (!ctx.hasUI) return undefined;
		return run(ctx);
	} catch (error) {
		if (!isStaleExtensionContextError(error)) throw error;
		onStale();
		return undefined;
	}
}
