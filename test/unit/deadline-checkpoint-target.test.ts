import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deadlineCheckpointTarget } from "../../src/runs/background/deadline-checkpoint.ts";

describe("deadline checkpoint steer target", () => {
	it("delivers to the live child when any step is running", () => {
		assert.equal(deadlineCheckpointTarget([{ status: "running" }]), "deliver");
		assert.equal(deadlineCheckpointTarget([{ status: "completed" }, { status: "running" }]), "deliver");
		// A running child outranks a pending sibling: the steer can be applied right now.
		assert.equal(deadlineCheckpointTarget([{ status: "pending" }, { status: "running" }]), "deliver");
	});

	it("queues the checkpoint while the run is parked between steps", () => {
		assert.equal(deadlineCheckpointTarget([{ status: "pending" }]), "queue");
		assert.equal(deadlineCheckpointTarget([{ status: "completed" }, { status: "pending" }]), "queue");
	});

	it("drops the checkpoint when no step can receive it", () => {
		assert.equal(deadlineCheckpointTarget([]), "drop");
		assert.equal(deadlineCheckpointTarget([{ status: "completed" }]), "drop");
		assert.equal(deadlineCheckpointTarget([{ status: "failed" }, { status: "detached" }]), "drop");
	});
});
