import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createDefaultChildSessionFactory,
	type ChildSessionLaunch,
	type ParentProviderRegistry,
	type PiCodingAgentModule,
} from "../../src/runs/shared/child-session.ts";

function stubPiModule(logs: string[][]): () => PiCodingAgentModule {
	return () => {
		const events: string[] = [];
		logs.push(events);
		return {
			ModelRuntime: { create: async () => ({ refresh: async () => {} }) },
			SettingsManager: { create: () => ({}) },
			DefaultResourceLoader: class { async reload() {} getExtensions() { return { extensions: [], errors: [], runtime: { pendingProviderRegistrations: [], pendingNativeProviderRegistrations: [] } }; } },
			SessionManager: { inMemory: () => ({}) },
			resolveCliModel: () => ({}),
			createAgentSession: async () => ({
				session: {
					bindExtensions: async () => {},
					dispose() { events.push("dispose"); },
					extensionRunner: { hasHandlers: () => false },
					subscribe: () => () => {},
					prompt: async () => {},
					abort: async () => { events.push("abort"); },
					steer: async () => {},
					followUp: async () => {},
					messages: [],
					sessionId: `child-${logs.length}`,
				},
			}),
		} as unknown as PiCodingAgentModule;
	};
}

function launchFor(parentSessionFile: string | undefined): ChildSessionLaunch {
	return {
		cwd: process.cwd(),
		storage: { kind: "memory" },
		parentSessionFile,
		extensionPaths: [],
		ambientExtensions: false,
		hooks: [],
		noSkills: true,
		noContextFiles: true,
		runtime: { fanoutChild: false, depth: 1 },
	};
}

describe("disposeForParent scopes child disposal to one session", () => {
	it("disposes only the given parent's children, file-less parents included, and dispose() takes the rest", async () => {
		const logs: string[][] = [];
		const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: stubPiModule(logs) });
		const parentA = "/tmp/sessions/parent-a.jsonl";
		await factory.create(launchFor(parentA));
		await factory.create(launchFor("/tmp/sessions/parent-b.jsonl"));
		await factory.create(launchFor(undefined));

		await factory.disposeForParent(parentA);
		assert.deepEqual(logs, [["abort", "dispose"], [], []]);

		await factory.disposeForParent(undefined);
		assert.deepEqual(logs, [["abort", "dispose"], [], ["abort", "dispose"]]);

		await factory.dispose();
		assert.deepEqual(logs, [["abort", "dispose"], ["abort", "dispose"], ["abort", "dispose"]]);
	});

	it("a launch waiting for its MCP tools fails only when its own parent is disposed", async () => {
		let entered!: () => void;
		let release!: () => void;
		let released!: Promise<void>;
		const tool = { name: "mcp__selected__t", label: "selected/t" };
		const pi = {
			...stubPiModule([])(),
			createMcpExtension: () => (api: { registerTool(tool: object): void; on(event: string, handler: (event: unknown, ctx: { signal: AbortSignal }) => Promise<void>): void }) => {
				api.registerTool(tool);
				api.on("tool_call", async (_event, ctx) => {
					entered();
					await Promise.race([released, new Promise((resolve) => ctx.signal.addEventListener("abort", resolve))]);
				});
			},
			DefaultResourceLoader: class {
				handlers = new Map<string, Array<(event: unknown, ctx: object) => unknown>>();
				tools: object[] = [];
				options: { extensionFactories: Array<{ factory(api: object): unknown }> };
				constructor(options: { extensionFactories: Array<{ factory(api: object): unknown }> }) { this.options = options; }
				async reload() {
					const api = { on: (event: string, handler: (event: unknown, ctx: object) => unknown) => this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]), registerTool: (tool: object) => this.tools.push(tool), getAllTools: () => this.tools };
					for (const { factory } of this.options.extensionFactories) await factory(api);
				}
				getExtensions() { return { extensions: [], errors: [], runtime: { pendingProviderRegistrations: [] } }; }
			},
			createAgentSession: async ({ resourceLoader }: { resourceLoader: { handlers: Map<string, Array<(event: unknown, ctx: object) => unknown>>; tools: object[] } }) => {
				for (const handler of resourceLoader.handlers.get("session_start") ?? []) await handler({}, {});
				return { session: { bindExtensions: async () => {}, dispose() {}, extensionRunner: { hasHandlers: () => false }, abort: async () => {}, sessionId: "mcp-child", getAllTools: () => resourceLoader.tools, getActiveToolNames: () => [tool.name] } };
			},
		} as unknown as PiCodingAgentModule;
		const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: () => pi });
		const launch = (parent: string) => {
			const waiting = new Promise<void>((resolve) => { entered = resolve; });
			released = new Promise<void>((resolve) => { release = resolve; });
			return { waiting, child: factory.create({ ...launchFor(parent), builtinMcpTools: [{ name: tool.name, selector: "selected/t" }] }) };
		};

		const a = launch("/tmp/sessions/parent-a.jsonl");
		await a.waiting;
		await factory.disposeForParent("/tmp/sessions/parent-b.jsonl");
		release();
		await assert.doesNotReject(a.child, "another parent's disposal does not fail this launch");

		const a2 = launch("/tmp/sessions/parent-a.jsonl");
		await a2.waiting;
		await factory.disposeForParent("/tmp/sessions/parent-a.jsonl");
		await assert.rejects(a2.child, /disposed while the child waited for its MCP tools/);
	});
});

function emptyParentRegistry(): ParentProviderRegistry {
	return {
		getRegisteredProviderIds: () => [],
		getRegisteredProviderConfig: () => undefined,
		getRegisteredNativeProvider: () => undefined,
	};
}

describe("ModelRuntime disposal", () => {
	it("disposes an isolated child runtime on child.dispose() and awaits async completion", async () => {
		const events: string[] = [];
		let releaseDispose!: () => void;
		const disposeGate = new Promise<void>((resolve) => { releaseDispose = resolve; });
		const pi = {
			...stubPiModule([])(),
			ModelRuntime: {
				create: async () => ({
					refresh: async () => {},
					dispose: async () => {
						events.push("runtime.dispose:start");
						await disposeGate;
						events.push("runtime.dispose:end");
					},
				}),
			},
			createAgentSession: async () => ({
				session: {
					bindExtensions: async () => {},
					dispose() { events.push("session.dispose"); },
					extensionRunner: { hasHandlers: () => false },
					subscribe: () => () => {},
					prompt: async () => {},
					abort: async () => {},
					steer: async () => {},
					followUp: async () => {},
					messages: [],
					sessionId: "isolated-child",
				},
			}),
		} as unknown as PiCodingAgentModule;
		const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi });
		const child = await factory.create({ ...launchFor("/tmp/sessions/p.jsonl"), parentProviderRegistry: emptyParentRegistry() });

		let settled = false;
		const disposing = child.dispose().then(() => { settled = true; });
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(settled, false, "child.dispose() must await modelRuntime.dispose()");
		assert.deepEqual(events, ["session.dispose", "runtime.dispose:start"]);

		releaseDispose();
		await disposing;
		assert.equal(settled, true);
		assert.deepEqual(events, ["session.dispose", "runtime.dispose:start", "runtime.dispose:end"]);

		await factory.dispose();
		assert.equal(events.filter((e) => e === "runtime.dispose:start").length, 1, "isolated runtime is disposed only once");
	});

	it("disposes an isolated child runtime when startup fails and keeps the original error", async () => {
		for (const stage of ["resolveCliModel", "bindExtensions", "refresh"] as const) {
			let disposeCalls = 0;
			const pi = {
				...stubPiModule([])(),
				ModelRuntime: {
					create: async () => ({
						registerProvider() {},
						registerNativeProvider() {},
						getModels: () => [],
						refresh: async () => {
							if (stage === "refresh") throw new Error("refresh boom");
						},
						dispose: async () => {
							disposeCalls += 1;
							throw new Error("dispose error should be swallowed");
						},
					}),
				},
				resolveCliModel: () => (stage === "resolveCliModel" ? { error: "resolve boom" } : {}),
				createAgentSession: async () => ({
					session: {
						bindExtensions: async () => {
							if (stage === "bindExtensions") throw new Error("bind boom");
						},
						dispose() {},
						extensionRunner: { hasHandlers: () => false },
						subscribe: () => () => {},
						sessionId: `fail-${stage}`,
					},
				}),
			} as unknown as PiCodingAgentModule;
			const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi });
			const parent = stage === "refresh"
				? {
					getRegisteredProviderIds: () => ["router"],
					getRegisteredProviderConfig: () => ({} as never),
					getRegisteredNativeProvider: () => undefined,
				}
				: emptyParentRegistry();
			const expected = stage === "resolveCliModel" ? /resolve boom/ : stage === "bindExtensions" ? /bind boom/ : /refresh boom/;
			await assert.rejects(() => factory.create({ ...launchFor("/tmp/sessions/p.jsonl"), model: "router/m", parentProviderRegistry: parent }), expected);
			assert.equal(disposeCalls, 1, `expected single runtime dispose when ${stage} fails`);
		}
	});

	it("disposes the shared runtime only once no live, detached, or in-flight users remain", async () => {
		const created: Array<{ id: number; disposed: number }> = [];
		let releaseInflight!: () => void;
		let inflightStarted!: () => void;
		const inflightGate = new Promise<void>((resolve) => { releaseInflight = resolve; });
		const inflightEntered = new Promise<void>((resolve) => { inflightStarted = resolve; });
		let blockNextSession = false;

		const pi = {
			...stubPiModule([])(),
			ModelRuntime: {
				create: async () => {
					const entry = { id: created.length + 1, disposed: 0 };
					created.push(entry);
					return {
						refresh: async () => {},
						dispose: async () => { entry.disposed += 1; },
					};
				},
			},
			createAgentSession: async () => {
				if (blockNextSession) {
					blockNextSession = false;
					inflightStarted();
					await inflightGate;
				}
				return {
					session: {
						bindExtensions: async () => {},
						dispose() {},
						extensionRunner: { hasHandlers: () => false },
						subscribe: () => () => {},
						abort: async () => {},
						sessionId: `shared-${created.length}`,
					},
				};
			},
		} as unknown as PiCodingAgentModule;

		const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => pi });
		await factory.create(launchFor("/tmp/sessions/a.jsonl"));
		const c2 = await factory.create(launchFor("/tmp/sessions/b.jsonl"));
		c2.detached = true;

		// Disposing parent a leaves detached c2 holding the shared runtime.
		await factory.disposeForParent("/tmp/sessions/a.jsonl");
		assert.equal(created.length, 1);
		assert.equal(created[0]!.disposed, 0);

		// Even factory.dispose() leaves detached c2 holding the shared runtime.
		await factory.dispose();
		assert.equal(created[0]!.disposed, 0);

		// An in-flight launch holding the shared runtime also prevents retirement.
		blockNextSession = true;
		const inflight = factory.create(launchFor("/tmp/sessions/c.jsonl"));
		await inflightEntered;
		await c2.dispose();
		await factory.dispose();
		assert.equal(created[0]!.disposed, 0);

		releaseInflight();
		const c3 = await inflight;
		assert.equal(created.length, 1);

		await factory.disposeForParent("/tmp/sessions/c.jsonl");
		assert.equal(c3.shutDown, true);
		assert.equal(created[0]!.disposed, 1);

		// A launch after retirement gets a fresh runtime.
		await factory.create(launchFor("/tmp/sessions/d.jsonl"));
		assert.equal(created.length, 2);
		assert.equal(created[1]!.disposed, 0);
	});

	it("remains compatible with runtimes without a dispose() method", async () => {
		const logs: string[][] = [];
		const factory = createDefaultChildSessionFactory({ loadPiCodingAgent: stubPiModule(logs) });
		const isolated = await factory.create({ ...launchFor("/tmp/sessions/a.jsonl"), parentProviderRegistry: emptyParentRegistry() });
		await isolated.dispose();
		await factory.create(launchFor("/tmp/sessions/b.jsonl"));
		await factory.dispose();
		assert.deepEqual(logs, [["dispose"], ["abort", "dispose"]]);
	});

	it("releases isolated and shared runtimes even when session.dispose() throws", async () => {
		const isolatedCreated: Array<{ disposed: number }> = [];
		const sharedCreated: Array<{ disposed: number }> = [];
		const makePi = (bucket: Array<{ disposed: number }>) => ({
			...stubPiModule([])(),
			ModelRuntime: {
				create: async () => {
					const entry = { disposed: 0 };
					bucket.push(entry);
					return {
						refresh: async () => {},
						dispose: async () => { entry.disposed += 1; },
					};
				},
			},
			createAgentSession: async () => ({
				session: {
					bindExtensions: async () => {},
					dispose() { throw new Error("session.dispose boom"); },
					extensionRunner: { hasHandlers: () => false },
					subscribe: () => () => {},
					abort: async () => {},
					sessionId: "throwing-child",
				},
			}),
		}) as unknown as PiCodingAgentModule;

		const isolatedFactory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => makePi(isolatedCreated) });
		const isolatedChild = await isolatedFactory.create({ ...launchFor("/tmp/sessions/a.jsonl"), parentProviderRegistry: emptyParentRegistry() });
		await assert.rejects(() => isolatedChild.dispose(), /session\.dispose boom/);
		assert.equal(isolatedCreated.length, 1);
		assert.equal(isolatedCreated[0]!.disposed, 1);

		const sharedFactory = createDefaultChildSessionFactory({ loadPiCodingAgent: async () => makePi(sharedCreated) });
		const sharedChild = await sharedFactory.create(launchFor("/tmp/sessions/b.jsonl"));
		await assert.rejects(() => sharedChild.dispose(), /session\.dispose boom/);
		assert.equal(sharedCreated.length, 1);
		assert.equal(sharedCreated[0]!.disposed, 0);
		await sharedFactory.dispose();
		assert.equal(sharedCreated[0]!.disposed, 1);
	});
});
