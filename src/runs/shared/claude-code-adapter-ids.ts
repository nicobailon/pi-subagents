export const CLAUDE_CODE_ADAPTER_ID = "claude-code" as const;
export const CLAUDE_CODE_WRITER_ADAPTER_ID = "claude-code-writer" as const;

/** True for the two code-owned adapters that launch the Claude Code CLI. */
export function isClaudeCodeAdapterId(value: unknown): value is typeof CLAUDE_CODE_ADAPTER_ID | typeof CLAUDE_CODE_WRITER_ADAPTER_ID {
	return value === CLAUDE_CODE_ADAPTER_ID || value === CLAUDE_CODE_WRITER_ADAPTER_ID;
}
