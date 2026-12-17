/** Every field `subagent_resume` takes in `options`. Each resume route applies some and refuses the rest. */
export const RESUME_OPTION_KEYS = ["model", "timeoutMs", "output", "async", "worktree", "baseRef", "acceptance", "toolBudget", "usageBudget", "machine", "context", "skill", "agentScope", "artifacts", "maxOutput", "share", "agentContract", "fast", "control", "outputSchema", "outputMode", "lane"] as const;

export type ResumeOptionKey = typeof RESUME_OPTION_KEYS[number];
