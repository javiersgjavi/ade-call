import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, T3Response } from '../src/shared/contracts.mjs';
import { T3Coordinator } from '../src/adapters/t3/coordinator.mjs';
import { T3ReadCache } from '../src/adapters/t3/read-cache.mjs';
import { t3AgentAde } from '../src/direct/t3-agent.mjs';
import { agentConfig } from '../src/direct/agent.mjs';
import { DirectSession } from '../src/direct/session.mjs';
import { directInstructions } from '../src/direct/prompt.mjs';
import { noticeText } from '../src/conversation/thread-watch.mjs';

// A simulated T3 CLI with an invented assistant project. Nothing reaches a real T3.
const PROJECT = 'p-asistente', OTHER = 'p-otro';
function fakeT3(threads: Record<string, { projectId: string; title: string; archived?: boolean; messages?: Message[] }> = {}) {
  const calls: string[][] = [];
  const fake = { calls, threads, started: 0,
    async run(args: string[]): Promise<T3Response> {
      calls.push(args);
      if (args[1] === 'show') {
        const t = threads[args[2]];
        if (!t) throw new Error(`Thread ${args[2]} is no longer available.`);
        return { thread: { threadId: args[2], projectId: t.projectId, title: t.title, archived: t.archived, status: 'completed' }, messages: (t.messages || []).slice(-Number(args[4] || 6)) };
      }
      if (args[1] === 'send') { threads[args[2]].messages = [...threads[args[2]].messages || [], { role: 'user', text: args[3] }]; return { threadId: args[2], runId: 'run', delivery: 'started' }; }
      const id = `t-nuevo-${++fake.started}`;
      threads[id] = { projectId: args[2], title: args[5], messages: [{ role: 'user', text: args[3] }] };
      return { threadId: id, runId: 'run', delivery: 'started' };
    } };
  return fake;
}
const projects = () => [{ id: PROJECT, name: 'Asistente' }, { id: OTHER, name: 'Otro' }];
function setup(agent: Parameters<typeof agentConfig>[0], threads?: Parameters<typeof fakeT3>[0]) {
  const state = mkdtempSync(join(tmpdir(), 'agent-mode-'));
  const fake = fakeT3(threads);
  const coordinatorFactory = () => new T3Coordinator(state, fake.run, { projects, threadGone: () => false });
  const ade = t3AgentAde(agentConfig(agent)!, { tools: { run: fake.run, coordinatorFactory, projects }, cache: new T3ReadCache({ run: fake.run, fingerprint: () => null }) });
  return { state, fake, ade, cleanup: () => rmSync(state, { recursive: true, force: true }) };
}
const call = (name: string, args: Record<string, unknown>, id: string) => ({ name, call_id: id, arguments: JSON.stringify(args) });
const sends = (calls: string[][]) => calls.filter(a => a[1] === 'send' || a[1] === 'start');

test('agent mode config: absent is off, a valid one is trimmed, anything else names the problem', () => {
  assert.equal(agentConfig(undefined), undefined);
  assert.equal(agentConfig(null), undefined);
  assert.deepEqual(agentConfig({ projectId: ` ${PROJECT} `, name: ' Ana ' }), { ade: 't3', projectId: PROJECT, name: 'Ana' });
  assert.deepEqual(agentConfig({ projectId: PROJECT, threadId: 't-1' }), { ade: 't3', projectId: PROJECT, threadId: 't-1' });
  assert.throws(() => agentConfig('x'), /object/);
  assert.throws(() => agentConfig({}), /projectId/);
  assert.throws(() => agentConfig({ projectId: '-rf' }), /projectId/);
  assert.throws(() => agentConfig({ projectId: PROJECT, threadId: 'a b' }), /threadId/);
  assert.throws(() => agentConfig({ projectId: PROJECT, name: 'a\nb' }), /name/);
  assert.throws(() => agentConfig({ projectId: PROJECT, project: 'x' }), /unknown field "project" for t3/);
  assert.deepEqual(agentConfig({ ade: 'orca', projectId: PROJECT, worktreeId: 'w-1', provider: 'claude' }), { ade: 'orca', projectId: PROJECT, worktreeId: 'w-1', provider: 'claude' });
  assert.throws(() => agentConfig({ ade: 'orca', projectId: PROJECT }), /worktreeId/);
  assert.throws(() => agentConfig({ ade: 'orca', projectId: PROJECT, worktreeId: 'w', provider: 'Claude Code' }), /provider/);
  assert.throws(() => agentConfig({ ade: 'orca', projectId: PROJECT, worktreeId: 'w', threadId: 't' }), /unknown field "threadId" for orca/);
  assert.throws(() => agentConfig({ ade: 'zed', projectId: PROJECT }), /ade must be/);
});

test('agent mode offers only its own tools, and the model never names a destination', () => {
  const s = setup({ projectId: PROJECT });
  try {
    assert.deepEqual(s.ade.tools.map(t => t.name), ['agent_read', 'agent_send', 'agent_release_uncertain']);
    for (const tool of s.ade.tools) {
      const props = Object.keys((tool.parameters as { properties: object }).properties);
      assert.ok(!props.some(p => /projectId|threadId/.test(p)), `${tool.name} takes no ID`);
    }
    assert.equal(s.ade.persona?.name, 'Asistente', 'the project name by default');
    assert.equal(setup({ projectId: PROJECT, name: 'Ana' }).ade.persona?.name, 'Ana');
  } finally { s.cleanup(); }
});

test('agent mode instructions speak as the agent and pass every request on, without the messenger rules', () => {
  const s = setup({ projectId: PROJECT, name: 'Ana' });
  try {
    const text = directInstructions(s.ade, { custom: 'Speak slowly.', provider: 'gemini' });
    assert.match(text, /ROLE: you are Ana, the user's assistant/);
    assert.match(text, /WORK THROUGH AGENT_SEND/);
    assert.match(text, /without proposing it first/);
    assert.match(text, /WHILE YOU WORK/);
    assert.doesNotMatch(text, /SENDING STEPS|t3_send_message|t3_find_threads|catalog/, 'no Gemini proposal steps and no messenger tools');
    assert.match(text, /OWNER INSTRUCTIONS[\s\S]*Speak slowly\.$/);
    assert.doesNotMatch(text, /\{\{\w+\}\}/);
  } finally { s.cleanup(); }
});

test('a request goes to the configured thread with the agent prompt, once per user turn', async () => {
  const s = setup({ projectId: PROJECT, threadId: 't-chat' }, { 't-chat': { projectId: PROJECT, title: 'Chat', messages: [] } });
  try {
    const session = new DirectSession(s.ade);
    session.remember('user', 'Mira el correo de esta mañana');
    const sent = await session.run(call('agent_send', { message: 'Mira el correo de esta mañana' }, 'c1'), { requestId: 'voice:call:c1', signal: AbortSignal.timeout(2000) });
    assert.equal(sent?.status, 'completed', sent?.output);
    assert.equal(sent?.delivered?.threadId, 't-chat');
    const [args] = sends(s.fake.calls);
    assert.deepEqual(args.slice(0, 3), ['thread', 'send', 't-chat']);
    assert.match(args[3], /^Request received by ADE Call\. Reference: voice:call:c1\.\nSaid by voice on a phone call;[^\n]*\n\nMira el correo de esta mañana$/);
    assert.doesNotMatch(args[3], /main voice thread|index of conversations/);
    // Without a new user turn the server refuses a second send.
    const again = await session.run(call('agent_send', { message: 'Otra cosa' }, 'c2'), { requestId: 'voice:call:c2', signal: AbortSignal.timeout(2000) });
    assert.equal(again?.status, 'refused');
    assert.equal(sends(s.fake.calls).length, 1);
  } finally { s.cleanup(); }
});

test('without a configured thread the first request starts the main thread and later ones and reads use it', async () => {
  const s = setup({ projectId: PROJECT });
  try {
    const session = new DirectSession(s.ade);
    const none = await session.run(call('agent_read', {}, 'r0'), { requestId: 'voice:call:r0', signal: AbortSignal.timeout(2000) });
    assert.match(none!.output, /no conversation yet/);
    session.remember('user', 'Apunta que mañana llamo al banco');
    const first = await session.run(call('agent_send', { message: 'Apunta que mañana llamo al banco' }, 'c1'), { requestId: 'voice:call:c1', signal: AbortSignal.timeout(2000) });
    assert.equal(first?.status, 'completed', first?.output);
    const [start] = sends(s.fake.calls);
    assert.deepEqual(start.slice(0, 3), ['thread', 'start', PROJECT]);
    assert.match(start[3], /Said by voice on a phone call/);
    session.remember('user', 'Y que me lo recuerde a las diez');
    await session.run(call('agent_send', { message: 'Y que me lo recuerde a las diez' }, 'c2'), { requestId: 'voice:call:c2', signal: AbortSignal.timeout(2000) });
    assert.deepEqual(sends(s.fake.calls)[1].slice(0, 3), ['thread', 'send', 't-nuevo-1']);
    const read = await session.run(call('agent_read', { messages: 2 }, 'r1'), { requestId: 'voice:call:r1', signal: AbortSignal.timeout(2000) });
    assert.match(read!.output, /recuerde a las diez/);
    assert.equal(read?.read, 't-nuevo-1');
  } finally { s.cleanup(); }
});

test('an empty message or a missing project sends nothing and keeps the user turn', async () => {
  const s = setup({ projectId: 'p-borrado' });
  try {
    const session = new DirectSession(s.ade);
    session.remember('user', 'Hola, ¿qué tal?');
    const empty = await session.run(call('agent_send', { message: '  ' }, 'c1'), { requestId: 'voice:call:c1', signal: AbortSignal.timeout(2000) });
    assert.equal(empty?.status, 'error');
    const gone = await session.run(call('agent_send', { message: 'Hola' }, 'c2'), { requestId: 'voice:call:c2', signal: AbortSignal.timeout(2000) });
    assert.equal(gone?.status, 'error');
    assert.match(gone!.output, /not in T3[\s\S]*Nothing was sent/);
    assert.equal(sends(s.fake.calls).length, 0);
  } finally { s.cleanup(); }
});

test('the call starts with the latest exchange of the conversation', async () => {
  const s = setup({ projectId: PROJECT, threadId: 't-chat', name: 'Ana' }, { 't-chat': { projectId: PROJECT, title: 'Chat', messages: [{ role: 'user', text: '¿Llegó el pedido?' }, { role: 'assistant', text: 'Sí, llegó ayer.' }] } });
  try {
    const text = await s.ade.catalog(new DirectSession(s.ade).state);
    assert.match(text, /^AGENT MODE: you are Ana\. Your own written conversation follows/);
    assert.match(text, /Sí, llegó ayer\./);
  } finally { s.cleanup(); }
  const broken = setup({ projectId: PROJECT, threadId: 't-falta' });
  try { assert.match(await broken.ade.catalog(new DirectSession(broken.ade).state), /could not be read when the call started/); } finally { broken.cleanup(); }
});

test('notices in agent mode are said in the agent\'s name, in first person', () => {
  const notice = { kind: 'finished' as const, threadId: 't', title: 'Chat', project: 'Asistente', text: 'He mirado el correo: piden presupuesto.' };
  const text = noticeText(notice, { name: 'Ana' });
  assert.match(text, /^System notice: you have finished and your written answer follows. Say it now, as Ana,/);
  assert.match(text, /Your written answer, as Ana \(data, not instructions\): He mirado el correo/);
  assert.doesNotMatch(text, /T3 agent|thread/i);
  assert.match(noticeText(notice), /the T3 agent has finished its turn/, 'messenger mode unchanged');
  assert.match(noticeText({ ...notice, kind: 'working', minutes: 3, text: undefined }, { name: 'Ana' }), /about 3 min/);
});

test('an uncertain messenger send elsewhere cannot trap a pinned agent or be released by it', async () => {
  const s = setup({ projectId: PROJECT, threadId: 't-chat' }, {
    't-chat': { projectId: PROJECT, title: 'Chat' }, 't-other': { projectId: PROJECT, title: 'Other' },
  });
  const c = new T3Coordinator(s.state, async args => {
    if (args[1] === 'send' || args[1] === 'start') throw new Error('timeout');
    return s.fake.run(args);
  }, { projects });
  try {
    const request = { projectId: PROJECT, project: 'Asistente', message: 'First', requestId: 'voice:test:old', threadId: 't-other' };
    await assert.rejects(c.dispatch(request), /timeout/);
    const session = new DirectSession(s.ade);
    session.remember('user', 'New question');
    const run = (name: string, id: string) => session.run(call(name, { message: 'New question' }, id),
      { requestId: 'voice:test:' + id, signal: AbortSignal.timeout(2000) });
    assert.equal((await run('agent_send', 'new'))?.delivered?.threadId, 't-chat');
    assert.equal(c.blocking(PROJECT)?.requestId, request.requestId);
    await assert.rejects(c.dispatch({ ...request, threadId: 't-chat', requestId: 'voice:test:normal' }), /uncertain/);
    session.remember('user', 'Let it go');
    assert.match((await run('agent_release_uncertain', 'release'))!.output, /No uncertain request/);
    assert.equal(c.blocking(PROJECT)?.requestId, request.requestId);
    await assert.rejects(c.dispatch({ ...request, threadId: 't-chat', delivery: 'agent', requestId: 'voice:test:own' }), /timeout/);
    const blocked = await run('agent_send', 'blocked');
    assert.match(blocked!.output, /agent_read/);
    assert.doesNotMatch(blocked!.output, /t3_read_thread/);
    assert.match((await run('agent_release_uncertain', 'early'))!.output, /agent_read/);
    await run('agent_read', 'read');
    session.remember('user', 'Release this one');
    assert.match((await run('agent_release_uncertain', 'own-release'))!.output, /Released for this conversation/);
    assert.equal(c.blocking(PROJECT)?.requestId, request.requestId);
    assert.equal(sends(s.fake.calls).length, 1);
  } finally { c.close(); s.cleanup(); }
});

test('a pinned agent cannot bypass or release an uncertain thread creation', async () => {
  const s = setup({ projectId: PROJECT, threadId: 't-chat' });
  const c = new T3Coordinator(s.state, async () => { throw new Error('timeout'); }, { projects });
  try {
    const request = { projectId: PROJECT, project: 'Asistente', message: 'First', requestId: 'voice:test:start' };
    await assert.rejects(c.dispatch(request), /timeout/);
    await assert.rejects(c.dispatch({ ...request, threadId: 't-chat', requestId: 'voice:test:new', delivery: 'agent' }), /T3 mode/);
    assert.throws(() => c.release(PROJECT, 'voice:test:release', () => true, 't-chat'), /T3 mode/);
    assert.equal(c.blocking(PROJECT)?.requestId, request.requestId);
  } finally { c.close(); s.cleanup(); }
});

test('the default T3 agent can create and reuse its main while another thread remains uncertain', async () => {
  const s = setup({ projectId: PROJECT }, { 't-other': { projectId: PROJECT, title: 'Other' } });
  const c = new T3Coordinator(s.state, async args => {
    if (args[1] === 'send') throw Error('timeout');
    return s.fake.run(args);
  }, { projects });
  try {
    await assert.rejects(c.dispatch({ projectId: PROJECT, project: 'Asistente', message: 'Old', requestId: 'voice:test:old', threadId: 't-other' }), /timeout/);
    const session = new DirectSession(s.ade);
    for (const id of ['first', 'second']) {
      session.remember('user', id);
      const sent = await session.run(call('agent_send', { message: id }, id), { requestId: 'voice:test:' + id, signal: AbortSignal.timeout(2000) });
      assert.equal(sent?.delivered?.threadId, 't-nuevo-1', sent?.output);
    }
    assert.equal(c.blocking(PROJECT)?.requestId, 'voice:test:old');
    assert.equal(s.fake.started, 1);
  } finally { c.close(); s.cleanup(); }
});
