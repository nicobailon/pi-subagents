/**
 * Route for the pre-deadline checkpoint steer, derived from the run's step states.
 *
 * - `deliver`: a child is running, so the checkpoint reaches a live session.
 * - `queue`: the run is parked between steps (nothing running, a step still pending), so the
 *   request waits for the next step start; dropping it would lose the handoff the parent needs.
 * - `drop`: no step can ever receive it, so no request is recorded.
 */
export type DeadlineCheckpointTarget = "deliver" | "queue" | "drop";

export function deadlineCheckpointTarget(steps: ReadonlyArray<{ status: string }>): DeadlineCheckpointTarget {
	if (steps.some((step) => step.status === "running")) return "deliver";
	if (steps.some((step) => step.status === "pending")) return "queue";
	return "drop";
}
