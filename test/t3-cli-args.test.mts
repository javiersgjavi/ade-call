import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotDispatchedError } from '../src/direct/contract.mjs';

// A simulated T3 CLI that records its arguments. The client reads T3_BIN and
// T3CODE_HOME when it is imported, so they are set before the import below.
const tmp = mkdtempSync(join(tmpdir(), 'ade-t3-args-'));
const log = join(tmp, 'argv.json');
const fake = join(tmp, 'fake-t3.mjs');
// A project named "refused" makes it exit 1 with T3's message for a project
// without a default model; "noproject", with its message for an unknown project;
// "crash", with any other message.
writeFileSync(fake, `#!${process.execPath}\nimport fs from 'node:fs'; const argv = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
if (argv.includes('refused')) { console.error('Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.'); process.exit(1); }
if (argv.includes('noproject')) { console.error("No T3 Code project matches 'noproject'. Pass a project id or a path inside a project."); process.exit(1); }
if (argv.includes('crash')) { console.error('Something else went wrong.'); process.exit(1); }
console.log(JSON.stringify({ thread: { projectId: 'p1', status: 'idle' }, messages: [] }));`, { mode: 0o700 });
process.env.T3_BIN = fake; process.env.T3CODE_HOME = join(tmp, 't3');
const { t3, cliId, t3StartModel, T3RefusedError } = await import('../src/adapters/t3/client.mjs');
const { T3Coordinator } = await import('../src/adapters/t3/coordinator.mjs');
const invocations = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]) : [];
test.after(() => rmSync(tmp, { recursive: true, force: true }));

test('thread show passes the thread ID after "--", behind every flag', async () => {
  rmSync(log, { force: true });
  await t3(['thread', 'show', 'abc-123', '--messages', '4']);
  assert.deepEqual(invocations(), [['thread', 'show', '--messages', '4', '--base-dir', join(tmp, 't3'), '--json', '--', 'abc-123']]);
});

test('an ID that starts with "-" or has spaces never reaches the T3 CLI', async () => {
  rmSync(log, { force: true });
  for (const args of [['thread', 'show', '-h'], ['thread', 'show', '--base-dir=/elsewhere', '--messages', '1'], ['thread', 'send', '--help', 'message'],
    ['thread', 'start', '-p', 'message', '--title', 'T'], ['thread', 'list', '--project', '--json'], ['thread', 'show', 'two words']])
    await assert.rejects(t3(args), /is not a valid ID.*Nothing was executed/, args.join(' '));
  assert.deepEqual(invocations(), [], 'the CLI was never invoked');
  assert.equal(cliId('thread:provider:codex:native-thread:0f0f0f0f-1111-4222-8333-444455556666'), true);
  for (const value of ['', '-x', ' x', 'x\ny', 'x\u0007', 42]) assert.equal(cliId(value), false, JSON.stringify(value));
});

test('a send to an ID the CLI would read as an option is refused before the journal and the CLI', async () => {
  const state = mkdtempSync(join(tmpdir(), 'ade-t3-args-journal-'));
  const calls: string[][] = [];
  const c = new T3Coordinator(state, async (args: string[]) => { calls.push(args); return { thread: { projectId: 'p1' } }; }, { projects: () => [{ id: 'p1', name: 'Demo' }] });
  try {
    await assert.rejects(c.dispatch({ requestId: 'r1', projectId: '--help', project: 'Demo', message: 'Hi' }), (error: unknown) => error instanceof NotDispatchedError && /projectId is not valid/.test(error.message));
    await assert.rejects(c.dispatch({ requestId: 'r2', projectId: 'p1', project: 'Demo', message: 'Hi', threadId: '-h' }), (error: unknown) => error instanceof NotDispatchedError && /threadId is not valid/.test(error.message));
    assert.deepEqual(calls, []);
    assert.equal(c.db.prepare('SELECT COUNT(*) AS n FROM dispatches').get()!.n, 0, 'no journal row: nothing can be left uncertain');
  } finally { c.close(); rmSync(state, { recursive: true, force: true }); }
});

test('T3 refusing a start or send while validating it is a T3RefusedError; any other failure, and reads, keep the usual error', async () => {
  await assert.rejects(t3(['thread', 'start', 'refused', 'Hi', '--title', 'T']), (e: unknown) => e instanceof T3RefusedError && e.refusal === 'no_default_model' && !/orchestrator_capabilities/.test(e.message));
  await assert.rejects(t3(['thread', 'start', 'noproject', 'Hi', '--title', 'T']), (e: unknown) => e instanceof T3RefusedError && e.refusal === 'unknown_project');
  await assert.rejects(t3(['thread', 'start', 'crash', 'Hi', '--title', 'T']), (e: unknown) => !(e instanceof T3RefusedError) && /failed without a confirmed result/.test((e as Error).message));
  await assert.rejects(t3(['thread', 'list', '--project', 'noproject']), (e: unknown) => !(e instanceof T3RefusedError));
});

test('a new thread reuses the model of the latest thread only when the project has no default', () => {
  const base = mkdtempSync(join(tmpdir(), 'ade-t3-model-'));
  try {
    mkdirSync(join(base, 'userdata'));
    const db = new DatabaseSync(join(base, 'userdata/statev2.sqlite'));
    db.exec(`CREATE TABLE projection_projects(project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT, default_model_selection_json TEXT);
      CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT, project_id TEXT, title TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);`);
    const thread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES(?,?,?,?,?,NULL,?)');
    const selection = (instanceId: string, model: string) => JSON.stringify({ modelSelection: { instanceId, model } });
    db.prepare('INSERT INTO projection_projects VALUES(?,?,?,NULL,NULL,?)').run('p-default', 'A', '/a', JSON.stringify({ instanceId: 'codex', model: 'm-default' }));
    db.prepare('INSERT INTO projection_projects VALUES(?,?,?,NULL,NULL,NULL)').run('p-none', 'B', '/b');
    db.prepare('INSERT INTO projection_projects VALUES(?,?,?,NULL,NULL,NULL)').run('p-empty', 'C', '/c');
    db.prepare('INSERT INTO projection_projects VALUES(?,?,?,NULL,NULL,NULL)').run('p-override', 'D', '/d');
    thread.run('t1', 'p-none', 'Old', '2026-01-01T00:00:00Z', null, selection('codex', 'm-old'));
    thread.run('t2', 'p-none', 'New', '2026-02-01T00:00:00Z', null, selection('claudeAgent', 'm-new'));
    thread.run('t3', 'p-none', 'Deleted', '2026-03-01T00:00:00Z', '2026-03-02T00:00:00Z', selection('codex', 'm-deleted'));
    thread.run('t4', 'p-other', 'Elsewhere', '2026-01-15T00:00:00Z', null, selection('codex', 'm-elsewhere'));
    thread.run('t5', 'p-none', 'Bad', '2026-02-15T00:00:00Z', null, selection('-x', 'm-bad'));
    db.close();
    writeFileSync(join(base, 'userdata/settings.json'), JSON.stringify({ projectSettingsOverrides: { 'p-override': { defaultModelSelection: { instanceId: 'codex', model: 'm' } } } }));
    assert.equal(t3StartModel('p-default', base), null, 'the project default applies');
    assert.equal(t3StartModel('p-override', base), null, 'a default set in T3 settings applies');
    assert.deepEqual(t3StartModel('p-none', base), { provider: 'claudeAgent', model: 'm-new' }, 'its latest live thread, skipping deleted and invalid ones');
    assert.deepEqual(t3StartModel('p-empty', base), { provider: 'claudeAgent', model: 'm-new' }, 'without threads, the latest of any project');
    assert.equal(t3StartModel('p-none', join(base, 'missing')), null, 'an unreadable T3 leaves the choice to T3');
  } finally { rmSync(base, { recursive: true, force: true }); }
});
