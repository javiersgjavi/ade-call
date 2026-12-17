import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrcaResponse } from '../src/shared/contracts.mjs';
import { OrcaDispatch } from '../src/adapters/orca/dispatch.mjs';
import { OrcaReadCache } from '../src/direct/orca.mjs';
import { orcaAgentAde, orcaScreenReader } from '../src/direct/orca-agent.mjs';
import { agentConfig } from '../src/direct/agent.mjs';
import { DirectSession } from '../src/direct/session.mjs';
import { directInstructions } from '../src/direct/prompt.mjs';
import { ScreenWatch } from '../src/conversation/screen-watch.mjs';
import { noticeText, type ThreadNotice } from '../src/conversation/thread-watch.mjs';

// A simulated Orca CLI with an invented assistant workspace. Nothing reaches a real Orca.
const P = 'aaaa1111-0000-4000-8000-000000000001', W = `${P}::/srv/asistente`, OTHER = `${P}::/srv/otro`;
function fakeOrca(terminals: Record<string, unknown>[]) {
  const calls: string[][] = [];
  const screens = new Map<string, string[]>([['term_claude_1', ['╭ Claude ╮', 'Pedido recibido ayer.', '> ']]]);
  const fake = { calls, screens, terminals,
    async run(args: string[]): Promise<OrcaResponse> {
      calls.push(args);
      const key = args.slice(0, 2).join(' '), flag = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
      if (key === 'repo list') return { repos: [{ id: P, displayName: 'Asistente', path: '/srv/asistente' }] };
      if (key === 'worktree ps') return { worktrees: [{ worktreeId: W, repoId: P, displayName: 'main' }, { worktreeId: OTHER, repoId: P, displayName: 'otro' }] as unknown as OrcaResponse['worktrees'] };
      if (key === 'terminal list') return { terminals: fake.terminals as OrcaResponse['terminals'] };
      if (key === 'terminal read') return { terminal: { handle: flag('--terminal'), status: 'running', tail: screens.get(flag('--terminal')!) || [], source: 'screen', nextCursor: null } };
      if (key === 'terminal send') return { send: { accepted: true, handle: flag('--terminal'), prompt: { requestId: 'orca-1' } } };
      if (key === 'agent launch') {
        fake.terminals.push({ handle: 'term_new_5', worktreeId: W, agentIdentity: flag('--agent'), connected: true, writable: true, status: 'running' });
        return { outcome: { kind: 'terminal', handle: 'term_new_5' }, worktreeId: flag('--worktree')!.slice(3), receipt: { detail: 'terminal' }, prompt: { outcome: 'journaled' } };
      }
      throw new Error('unexpected command ' + args.join(' '));
    } };
  return fake;
}
const live = (handle: string, agent: string, worktreeId = W) => ({ handle, worktreeId, agentIdentity: agent, connected: true, writable: true, status: 'running' });
function setup(agent: Record<string, unknown>, terminals: Record<string, unknown>[]) {
  const fake = fakeOrca(terminals), state = mkdtempSync(join(tmpdir(), 'agent-orca-'));
  const run = (args: string[]) => fake.run(args);
  const ade = orcaAgentAde(agentConfig({ ade: 'orca', projectId: P, worktreeId: W, ...agent })!, { snapshot: () => ({ projects: [{ id: P, name: 'Asistente' }], threads: [] }) as never, run, cache: new OrcaReadCache({ run }), state });
  return { fake, ade, state, cleanup: () => rmSync(state, { recursive: true, force: true }) };
}
const call = (name: string, args: Record<string, unknown>, id: string) => ({ name, call_id: id, arguments: JSON.stringify(args) });
const opts = (id: string) => ({ requestId: `voice:call:${id}`, signal: AbortSignal.timeout(2000) });
const mutations = (calls: string[][]) => calls.filter(a => a[1] === 'send' || a[1] === 'launch');

test('Orca agent mode speaks as the agent with tools that take no IDs', () => {
  const s = setup({ name: 'Ana' }, []);
  try {
    assert.deepEqual(s.ade.tools.map(t => t.name), ['agent_read', 'agent_send', 'agent_release_uncertain']);
    for (const tool of s.ade.tools) assert.ok(!Object.keys((tool.parameters as { properties: object }).properties).some(p => /projectId|terminal|worktreeId/.test(p)), tool.name);
    assert.match(directInstructions(s.ade), /ROLE: you are Ana, the user's assistant/);
    assert.equal(setup({}, []).ade.persona?.name, 'Asistente', 'the project name by default');
  } finally { s.cleanup(); }
});

test('a request is typed into the live agent of the workspace, never a shell or another workspace', async () => {
  const s = setup({}, [live('term_other_3', 'claude', OTHER), { handle: 'term_shell_2', worktreeId: W, agent: 'shell', connected: true, writable: true }, live('term_claude_1', 'claude')]);
  try {
    const session = new DirectSession(s.ade);
    session.remember('user', '¿Llegó el pedido?');
    const sent = await session.run(call('agent_send', { message: '¿Llegó el pedido?' }, 'c1'), opts('c1'));
    assert.equal(sent?.status, 'completed', sent?.output);
    assert.equal(sent?.delivered?.threadId, 'term_claude_1');
    const [args] = mutations(s.fake.calls);
    assert.equal(args[args.indexOf('--terminal') + 1], 'term_claude_1');
    assert.match(args[args.indexOf('--text') + 1], /^\[Said by voice on a phone call: [^\]]+\] ¿Llegó el pedido\?$/);
    const again = await session.run(call('agent_send', { message: 'Otra' }, 'c2'), opts('c2'));
    assert.equal(again?.status, 'refused', 'one send per user turn');
    const read = await session.run(call('agent_read', {}, 'r1'), opts('r1'));
    assert.match(read!.output, /Pedido recibido ayer/);
    assert.equal(read?.read, 'term_claude_1');
  } finally { s.cleanup(); }
});

test('with no agent running, the configured provider is started with the message; without one nothing is sent', async () => {
  const s = setup({ provider: 'claude' }, []);
  try {
    const session = new DirectSession(s.ade);
    assert.match((await session.run(call('agent_read', {}, 'r0'), opts('r0')))!.output, /next message starts one/);
    session.remember('user', 'Buenos días');
    const started = await session.run(call('agent_send', { message: 'Buenos días' }, 'c1'), opts('c1'));
    assert.equal(started?.status, 'completed', started?.output);
    assert.equal(started?.delivered?.threadId, 'term_new_5');
    const [launch] = mutations(s.fake.calls);
    assert.deepEqual(launch.slice(0, 6), ['agent', 'launch', '--worktree', 'id:' + W, '--agent', 'claude']);
    session.remember('user', 'Y mira el correo');
    await session.run(call('agent_send', { message: 'Y mira el correo' }, 'c2'), opts('c2'));
    const second = mutations(s.fake.calls)[1];
    assert.deepEqual(second.slice(0, 4), ['terminal', 'send', '--terminal', 'term_new_5'], 'later requests go to the agent it started');
  } finally { s.cleanup(); }
  const none = setup({}, []);
  try {
    const session = new DirectSession(none.ade);
    session.remember('user', 'Hola');
    const refused = await session.run(call('agent_send', { message: 'Hola' }, 'c1'), opts('c1'));
    assert.equal(refused?.status, 'error');
    assert.match(refused!.output, /No agent is running[\s\S]*Nothing was sent/);
    assert.equal(mutations(none.fake.calls).length, 0);
  } finally { none.cleanup(); }
});

test('the screen reader returns the screen lines and status', async () => {
  const s = setup({}, [live('term_claude_1', 'claude')]);
  try { assert.deepEqual(await orcaScreenReader(args => s.fake.run(args))('term_claude_1'), { lines: ['╭ Claude ╮', 'Pedido recibido ayer.', '>'], status: 'running' }); }
  finally { s.cleanup(); }
});

test('the screen watch reports an answer when the screen changes after a send and then settles', async () => {
  let now = 0, screen = ['> ¿Llegó?'];
  const notices: ThreadNotice[] = [];
  const watch = new ScreenWatch({ now: () => now, read: async () => ({ lines: screen, status: 'running' }), deliver: n => { notices.push(n); return true; }, pollMs: 1000, quietMs: 5000 });
  watch.add({ threadId: 'term_1', project: P, conversationId: 'c' });
  await watch.tick(true); // baseline
  now = 2000; screen = ['⠋ Working (2s)']; await watch.tick(true);
  now = 4000; screen = ['⠙ Working (4s)']; await watch.tick(true);
  now = 8000; await watch.tick(true);
  assert.equal(notices.length, 0, 'still within the quiet time');
  now = 10_000; screen = ['⠙ Working (4s)']; await watch.tick(true);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].kind, 'finished');
  assert.equal(notices[0].screen, true);
  assert.match(noticeText(notices[0], { name: 'Ana' }), /Your terminal screen as Ana, last lines/);
  assert.equal(watch.watches.size, 0);

  // A screen that never changes after the send is dropped without a notice.
  now = 0; screen = ['quieto'];
  watch.add({ threadId: 'term_2', project: P });
  for (now = 0; now <= 4 * 60_000; now += 30_000) await watch.tick(true);
  assert.equal(notices.length, 1);
  assert.equal(watch.watches.size, 0);

  // An exited terminal is reported as stopped.
  now = 0; watch.add({ threadId: 'term_3', project: P });
  watch.read = async () => ({ lines: ['bye'], status: 'exited' });
  await watch.tick(true);
  assert.equal(notices.at(-1)?.kind, 'stopped');
});

test('an answer the voice has already read is delivered as quiet', async () => {
  let now = 0, screen = ['a'];
  const notices: ThreadNotice[] = [];
  const watch = new ScreenWatch({ now: () => now, read: async () => ({ lines: screen }), deliver: n => { notices.push(n); return true; }, pollMs: 1000, quietMs: 3000 });
  watch.add({ threadId: 't', project: P });
  await watch.tick(true);
  now = 2000; screen = ['b']; await watch.tick(true);
  now = 4000; watch.markRead('t');
  now = 6000; await watch.tick(true);
  assert.equal(notices[0].quiet, true);
});

test('Orca agent isolates other workspaces but keeps uncertain local and missing terminals blocked', async () => {
  for (const [payload, allowed] of [
    [{ kind: 'send', terminal: 'term_other_3' }, true],
    [{ kind: 'launch', worktreeId: OTHER }, true],
    [{ kind: 'send', terminal: 'term_missing_2' }, false],
    [{ kind: 'send', terminal: 'term_claude_1' }, false],
    [{ kind: 'launch', worktreeId: W }, false],
  ] as const) {
    const s = setup({}, [live('term_other_3', 'claude', OTHER), live('term_claude_1', 'claude')]);
    const journal = new OrcaDispatch(s.state);
    try {
      await assert.rejects(journal.dispatch('voice:call:old', P, payload, async () => {}, async () => { throw Error('timeout'); }));
      const session = new DirectSession(s.ade);
      session.remember('user', 'Check my mail');
      const sent = await session.run(call('agent_send', { message: 'Check my mail' }, 'new'), opts('new'));
      assert.equal(sent?.status, allowed ? 'completed' : 'error', sent?.output);
      assert.equal(mutations(s.fake.calls).length, allowed ? 1 : 0);
      if (allowed || ('terminal' in payload && payload.terminal === 'term_missing_2')) {
        session.remember('user', 'Release this one');
        await session.run(call('agent_release_uncertain', {}, 'release'), opts('release'));
      }
      assert.equal(journal.blocking(P)?.id, 'voice:call:old');
    } finally { journal.close(); s.cleanup(); }
  }
});
