import { once } from "node:events";
import { createConnection } from "node:net";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ChildSessionLaunch } from "./child-session.ts";

/** A cooperating ACP adapter opts in through an inherited, per-process endpoint. */
export function childConfirmationUi(launch: ChildSessionLaunch, defaultUi: ExtensionUIContext): ExtensionUIContext | undefined {
	const endpoint = process.env.PI_ACP_CHILD_CONFIRM;
	const { runId, childIndex } = launch.runtime;
	if (!endpoint || !runId || childIndex === undefined || !Number.isSafeInteger(childIndex) || childIndex < 0) return undefined;
	const match = /^(\d+):([a-f0-9-]{36})$/.exec(endpoint);
	if (!match) return undefined;
	const port = Number(match[1]);
	if (port < 1 || port > 65535) return undefined;
	const token = match[2];
	return {
		...defaultUi,
		async confirm(title, message, options) {
			if (options?.signal?.aborted || launch.signal?.aborted) return false;
			const socket = createConnection({ host: "127.0.0.1", port });
			const closed = once(socket, "close");
			const deny = () => {
				socket.destroy();
			};
			const budget = options?.timeout && options.timeout > 0 ? Math.min(60_000, options.timeout) : 60_000;
			const timeout = setTimeout(deny, budget);
			options?.signal?.addEventListener("abort", deny, { once: true });
			launch.signal?.addEventListener("abort", deny, { once: true });
			socket.once("connect", () => socket.write(`${JSON.stringify({ token, runId, index: childIndex, title, message })}\n`));
			socket.setEncoding("utf8");
			let response = "";
			let accepted = false;
			socket.on("data", (chunk: string) => {
				response += chunk;
				if (response.length > 6) deny();
				else if (response.endsWith("\n")) {
					accepted = response === "true\n";
					socket.destroy();
				}
			});
			try {
				await closed;
				return accepted && !options?.signal?.aborted && !launch.signal?.aborted;
			} catch {
				return false;
			} finally {
				clearTimeout(timeout);
				options?.signal?.removeEventListener("abort", deny);
				launch.signal?.removeEventListener("abort", deny);
			}
		},
	};
}
