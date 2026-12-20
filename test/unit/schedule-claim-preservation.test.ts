import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { syncBuiltinESMExports } from 'node:module';
import { createScheduledRunManager, scheduledRunStorePath } from '../../src/runs/background/scheduled-runs.ts';
// Each test lets another session change the store while this session sits between reading a schedule and changing it.
const t0 = Date.parse('2030-01-01T00:00:00Z');
async function setup(trigger, action) {
    // The native realpath, as withFileLease resolves the lease path: on Windows it expands 8.3 short names
    // such as RUNNER~1, which the JS realpath keeps, so a hook matching the short spelling never fires.
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-claim-boundary-')));
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    const storeRoot = path.join(root, 'stores');
    const clock = { now: t0 };
    const context = (name) => ({ cwd: project, sessionManager: { getSessionId: () => name, getSessionFile: () => path.join(project, `${name}.jsonl`) } });
    const ctx = context('probe');
    const timers = new Map();
    let timerId = 0;
    let launches = 0;
    let id = 0;
    const session = () => createScheduledRunManager({ config: { scheduledRuns: { enabled: true } }, storeRoot, now: () => clock.now, randomId: () => `probe-${++id}`,
        timers: { setTimeout: (callback, delay) => { const key = ++timerId; timers.set(key, { callback, delay }); return key; }, clearTimeout: key => timers.delete(key) },
        launch: async () => { launches++; return { content: [], details: { asyncId: `async-${launches}` } }; }
    });
    const manager = session();
    const original = { mkdirSync: fs.mkdirSync, renameSync: fs.renameSync };
    // Runs `change` once: before the first mkdirSync in the store, or after the first matching renameSync.
    const interleave = (method, match, change) => {
        let done = false;
        fs[method] = function (target, ...args) {
            const inStore = !done && String(target).startsWith(storeRoot);
            if (inStore && method === 'mkdirSync' && match(String(target), ...args)) { done = true; change(); }
            const result = original[method].call(fs, target, ...args);
            if (inStore && method === 'renameSync' && match(String(target), ...args)) { done = true; change(); }
            return result;
        };
        syncBuiltinESMExports();
    };
    try {
        manager.bindSession(ctx);
        const create = await manager.handleToolCall({ action: 'schedule.create', id: 'check', workflowScript: 'return 1', ...trigger }, ctx);
        assert.equal(create.isError, undefined);
        const dir = path.join(scheduledRunStorePath(project, undefined, storeRoot), 'check');
        const file = path.join(dir, 'schedule.json');
        clock.now = t0 + 3600000;
        const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
        const write = (changes) => fs.writeFileSync(file, JSON.stringify({ ...read(), ...changes }));
        await action({ manager, session, context, ctx, dir, file, read, write, clock, timers, interleave, launches: () => launches });
    }
    finally {
        Object.assign(fs, original);
        syncBuiltinESMExports();
        manager.stop();
        fs.rmSync(root, { recursive: true, force: true });
    }
}
const anyMkdir = () => true;
for (const [kind, trigger] of [['interval', { every: '1h' }], ['calendar', { every: 'day', at: '09:00', timezone: 'Asia/Taipei' }], ['once', { at: '+1h' }]])
    it(`keeps another session's claim made after this session read the schedule: ${kind}`, async () => setup(trigger, async (h) => {
        let current;
        h.interleave('mkdirSync', anyMkdir, () => {
            h.write({ activeRunId: 'winner', lastRunId: 'winner', name: 'Edited by owner', paused: true });
            current = h.read();
        });
        const result = await h.manager.handleToolCall({ action: 'schedule.run-due' }, h.ctx);
        assert.equal(result.isError, undefined);
        assert.deepEqual(h.read(), current);
        assert.equal(h.launches(), 0);
        assert.equal(h.timers.size, 0);
    }));
for (const [kind, trigger] of [['interval', { every: '1h' }], ['calendar', { every: 'day', at: '09:00', timezone: 'Asia/Taipei' }], ['once', { at: '+1h' }]])
    it(`waits for the next occurrence after losing the claim to a manual run: ${kind}`, async () => setup(trigger, async (h) => {
        // A manual run claims the schedule and moves its cursor only after its launch, so this occurrence stays due.
        h.interleave('mkdirSync', anyMkdir, () => h.write({ activeRunId: 'manual-run' }));
        const before = h.read();
        await h.manager.handleToolCall({ action: 'schedule.run-due' }, h.ctx);
        assert.deepEqual(h.read(), { ...before, activeRunId: 'manual-run' });
        assert.equal(h.launches(), 0);
        const delays = [...h.timers.values()].map(timer => timer.delay);
        if (kind === 'once')
            assert.deepEqual(delays, []);
        else
            assert.equal(delays.length === 1 && delays[0] > 0, true);
    }));
it('does not launch an occurrence another session already ran after this session read the schedule', async () => setup({ every: '1h' }, async (h) => {
    h.interleave('mkdirSync', anyMkdir, () => h.write({ trigger: { ...h.read().trigger, nextRunAt: '2030-01-01T02:00:00.000Z' }, lastRunId: 'other' }));
    await h.manager.handleToolCall({ action: 'schedule.run-due' }, h.ctx);
    assert.equal(h.launches(), 0);
    assert.equal(h.read().trigger.nextRunAt, '2030-01-01T02:00:00.000Z');
}));
it('launches a schedule whose claim file a crashed session left behind', async () => setup({ every: '1h' }, async (h) => {
    fs.writeFileSync(path.join(h.dir, 'active.lock'), '');
    const result = await h.manager.handleToolCall({ action: 'schedule.run-due' }, h.ctx);
    assert.equal(result.details.schedules.runs[0].state, 'running');
    assert.equal(h.launches(), 1);
}));
it("does not record a missed occurrence over another session's claim", async () => setup({ every: '1h', catchUp: 'none' }, async (h) => {
    h.clock.now += 60000;
    h.interleave('mkdirSync', anyMkdir, () => h.write({ activeRunId: 'winner', trigger: { ...h.read().trigger, nextRunAt: '2030-01-01T02:00:00.000Z' } }));
    await h.manager.handleToolCall({ action: 'schedule.run-due' }, h.ctx);
    assert.equal(h.read().activeRunId, 'winner');
    assert.equal(fs.existsSync(path.join(h.dir, 'runs')), false, 'no missed run is recorded');
}));
it('does not recreate a schedule another session removed', async () => setup({ every: '1h' }, async (h) => {
    h.interleave('mkdirSync', anyMkdir, () => fs.rmSync(h.dir, { recursive: true, force: true }));
    const result = await h.manager.handleToolCall({ action: 'schedule.run-due' }, h.ctx);
    assert.equal(result.isError, undefined);
    assert.equal(fs.existsSync(h.dir), false);
    assert.equal(h.timers.size, 0);
    assert.equal(h.launches(), 0);
}));
it('keeps a claim that another session restores while it is being saved', async () => setup({ every: '1h' }, async (h) => {
    const other = h.session();
    try {
        h.interleave('renameSync', (_from, to) => String(to) === h.file && JSON.parse(fs.readFileSync(h.file, 'utf8')).activeRunId === 'probe-1', () => other.bindSession(h.context('other')));
        await h.manager.handleToolCall({ action: 'schedule.run-due' }, h.ctx);
        assert.equal(h.read().activeRunId, 'probe-1');
        assert.equal(h.launches(), 1);
    }
    finally {
        other.stop();
    }
}));
it("leaves a newer run's claim alone when an older run's completion arrives late", async () => setup({ every: '1h' }, async (h) => {
    await h.manager.handleToolCall({ action: 'schedule.run-due' }, h.ctx);
    assert.equal(h.read().activeRunId, 'probe-1');
    // Another session released probe-1 as dead and claimed the schedule for its own run.
    h.write({ activeRunId: 'other-run' });
    h.manager.handleAsyncCompletion({ id: 'async-1', success: true });
    assert.equal(h.read().activeRunId, 'other-run');
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, 'runs', 'probe-1.json'), 'utf8')).state, 'completed');
}));
