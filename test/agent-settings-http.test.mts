import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';

// Settings → agent mode against an isolated server with simulated T3 and Orca
// CLIs and no provider key: nothing here reaches a real ADE or a provider.
test('agent mode settings: authenticated, checked against the ADE, saved, applied without a restart and cleared', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'ade-agent-http-'));
  const listener = net.createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const port = (listener.address() as net.AddressInfo).port; await new Promise(resolve => listener.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const fakeT3 = join(tmp, 'fake-t3.mjs');
  writeFileSync(fakeT3, `#!${process.execPath}\nconsole.log(JSON.stringify([{threadId:'test-thread',projectId:'test-project',title:'Principal',status:'idle'}]));`, { mode: 0o700 });
  const t3Base = join(tmp, 't3'); mkdirSync(join(t3Base, 'userdata'), { recursive: true });
  const t3db = new DatabaseSync(join(t3Base, 'userdata/statev2.sqlite'));
  t3db.exec("CREATE TABLE projection_projects(project_id,title,workspace_root,deleted_at,archived_at); INSERT INTO projection_projects VALUES('test-project','Proyecto T3','/demo',NULL,NULL)"); t3db.close();
  const fakeOrca = join(tmp, 'fake-orca.mjs');
  writeFileSync(fakeOrca, `#!${process.execPath}\nconsole.log(JSON.stringify({ok:true,result:{repos:[{id:'orca-project',displayName:'Orca project',path:'/demo-orca'}],worktrees:[{worktreeId:'orca-project::/demo-orca',repoId:'orca-project',displayName:'main'}],terminals:[]}}));`, { mode: 0o700 });
  const configDir = join(tmp, 'config'), configPath = join(configDir, 'config.json');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify({ otherTool: 'kept' }), { mode: 0o600 });
  const env = { ...process.env, PORT: String(port), ADE_CALL_HOST: '127.0.0.1', ADE_CALL_CONFIG: configDir, ADE_CALL_STATE: join(tmp, 'state'), ORCA_BIN: fakeOrca, T3_BIN: fakeT3, T3CODE_HOME: t3Base, OPENAI_API_KEY: '', GEMINI_API_KEY: '', GOOGLE_API_KEY: '' };
  let child: ChildProcess | undefined, output = '';
  const stop = async () => { if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); } };
  const start = async () => {
    output = '';
    child = spawn(process.execPath, ['dist/src/server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
    await Promise.race([once(child.stdout!, 'data'), once(child, 'exit'), new Promise((_, reject) => setTimeout(() => reject(new Error('Startup failed')), 5000).unref())]);
  };
  t.after(async () => { await stop(); rmSync(tmp, { recursive: true, force: true }); });
  await start();
  const token = readFileSync(join(configDir, 'access-token'), 'utf8');
  const bearer = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(base + path, init); const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const post = (data: unknown, headers: Record<string, string> = bearer) => call('/api/settings/agent', { method: 'POST', headers, body: JSON.stringify(data) });
  const config = () => JSON.parse(readFileSync(configPath, 'utf8'));
  const status = async (backend = 't3') => (await call(`/api/status?backend=${backend}`, { headers: bearer })).body;
  const voices = async () => (await call('/api/settings/voice', { headers: bearer })).body;
  const setVoice = (data: unknown) => call('/api/settings/voice', { method: 'POST', headers: bearer, body: JSON.stringify(data) });
  const activeVoices = async () => Promise.all(['t3', 'orca', 'agent'].map(async id => (await status(id)).voiceModel.voice));

  // Authentication and origin, as for every other API route.
  assert.equal((await call('/api/settings/agent')).status, 401);
  assert.equal((await post({ agent: null }, { 'Content-Type': 'application/json' })).status, 401);
  assert.equal((await post({ agent: null }, { ...bearer, Origin: 'https://attacker.invalid' })).status, 403);

  // What can be chosen, by name, for each ADE with a voice.
  const initial = await call('/api/settings/agent', { headers: bearer });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.agent, null);
  assert.deepEqual(initial.body.options.t3.projects.map((p: { id: string; name: string }) => [p.id, p.name]), [['test-project', 'Proyecto T3']]);
  assert.deepEqual(initial.body.options.orca.projects[0].workspaces, [{ id: 'orca-project::/demo-orca', name: 'main' }]);
  assert.equal((await status()).agent, null);
  assert.deepEqual((await status()).ades.map((a: { id: string }) => a.id), ['t3', 'orca']);
  const missing = await call('/api/status?backend=agent', { headers: bearer });
  assert.deepEqual([missing.status, missing.body.reason], [404, 'no_agent']);

  // Invalid or unknown choices change nothing.
  assert.equal((await post({ agent: { projectId: '-rf' } })).status, 400);
  assert.equal((await post({ agent: { ade: 't3', projectId: 'other-project' } })).status, 400);
  assert.equal((await post({ agent: { ade: 'orca', projectId: 'orca-project', worktreeId: 'orca-project::/gone' } })).status, 400);
  assert.equal((await post({ agent: null, extra: 1 })).status, 400);
  assert.deepEqual(config(), { otherTool: 'kept' });

  // A T3 agent: saved, and the next call speaks as it, with no restart.
  const saved = await post({ agent: { ade: 't3', projectId: 'test-project', name: 'Ana' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.agent, { ade: 't3', projectId: 'test-project', name: 'Ana' });
  assert.equal(saved.body.name, 'Ana');
  assert.deepEqual(config(), { otherTool: 'kept', agent: { ade: 't3', projectId: 'test-project', name: 'Ana' } });
  assert.deepEqual((await status()).agent, { ade: 't3', name: 'Ana' });
  // The agent joins the switch by its name, with its ADE's palette; the ADEs stay.
  assert.deepEqual((await status()).ades.map((a: { id: string; name: string; theme: string; agent?: boolean }) => [a.id, a.name, a.theme, !!a.agent]),
    [['t3', 'T3', 't3', false], ['orca', 'Orca', 'orca', false], ['agent', 'Ana', 't3', true]]);
  const own = await status('agent');
  assert.equal(own.backend, 'agent');
  // The actual engines behind status start with the shared defaults. The
  // personal agent can use a different voice even when it runs in T3.
  const destinations = (await voices()).destinations;
  assert.deepEqual(destinations.map((d: { name: string }) => d.name), ['T3', 'Orca', 'Ana']);
  const destination = destinations[2].id;
  assert.deepEqual(await activeVoices(), ['marin', 'marin', 'marin']);
  const choice = { destination, provider: 'realtime', voice: 'cedar' };
  for (const bad of [{ ...choice, voice: 'Puck' }, { ...choice, provider: 'gemini' }, { ...choice, provider: 'other' },
    { ...choice, destination: '__proto__' }, { ...choice, destination: 'agent' }, { ...choice, voice: 1 }, { ...choice, model: 'gemini-3.8-live' }])
    assert.equal((await setVoice(bad)).status, 400, JSON.stringify(bad));
  assert.equal(config().destinationVoices, undefined);
  assert.equal((await setVoice(choice)).status, 200);
  assert.deepEqual(await activeVoices(), ['marin', 'marin', 'cedar']);
  assert.equal((await setVoice({ destination: 't3', provider: 'realtime', voice: 'marin' })).status, 200);
  await setVoice({ voice: 'cedar' });
  assert.deepEqual(await activeVoices(), ['marin', 'cedar', 'cedar'], 'only the inheriting ADE follows the default');
  await setVoice({ model: 'gemini-3.8-live' });
  assert.deepEqual(await activeVoices(), ['Kore', 'Kore', 'Kore']);
  await setVoice({ destination, provider: 'gemini', voice: 'Puck' });
  await setVoice({ destination: 't3', provider: 'gemini', voice: 'Charon' });
  assert.deepEqual(await activeVoices(), ['Charon', 'Kore', 'Puck']);
  assert.deepEqual(config().destinationVoices[destination], { realtime: 'cedar', gemini: 'Puck' });
  assert.equal((await status('agent')).conversation.id, own.conversation.id);
  // A new name keeps the agent's conversation; another agent starts its own.
  assert.equal((await post({ agent: { ade: 't3', projectId: 'test-project', name: 'Bea' } })).status, 200);
  assert.equal((await status('agent')).conversation.id, own.conversation.id);
  assert.equal((await voices()).destinations[2].id, destination);
  assert.deepEqual(await activeVoices(), ['Charon', 'Kore', 'Puck']);

  // An Orca agent replaces it; its name defaults to the project's.
  const orca = await post({ agent: { ade: 'orca', projectId: 'orca-project', worktreeId: 'orca-project::/demo-orca', provider: 'claude' } });
  assert.equal(orca.status, 200, JSON.stringify(orca.body));
  assert.equal((await status()).agent.ade, 'orca');
  assert.notEqual((await status('agent')).conversation.id, own.conversation.id);
  assert.equal((await status()).ades.at(-1).name, 'Orca project', 'the project name by default');
  assert.deepEqual(await activeVoices(), ['Charon', 'Kore', 'Kore']);
  assert.equal((await setVoice(choice)).status, 400, 'a stale page cannot write to a different agent');
  const orcaId = (await voices()).destinations[2].id;
  await setVoice({ destination: orcaId, provider: 'gemini', voice: 'Leda' });

  // It survives a restart.
  await stop(); await start();
  assert.equal((await status()).agent.ade, 'orca');
  assert.deepEqual(await activeVoices(), ['Charon', 'Kore', 'Leda']);
  await setVoice({ destination: orcaId, provider: 'gemini', voice: null });
  assert.equal((await status('agent')).voiceModel.voice, 'Kore');
  assert.equal(config().destinationVoices[orcaId], undefined);
  await post({ agent: saved.body.agent });
  assert.deepEqual(await activeVoices(), ['Charon', 'Kore', 'Puck'], 'pinning the original agent restores its voice');
  await setVoice({ destination, provider: 'gemini', voice: null });
  await setVoice({ destination: 't3', provider: 'gemini', voice: null });
  await setVoice({ model: 'gpt-realtime-2.1', voice: 'marin' });
  assert.deepEqual(await activeVoices(), ['marin', 'marin', 'cedar'], 'the Realtime selection survives independent Gemini changes');
  await setVoice({ ...choice, voice: null });
  await setVoice({ ...choice, destination: 't3', voice: null });
  assert.equal(config().destinationVoices, undefined);

  // Off, even from a page that is on the agent: it leaves the switch.
  const off = await call('/api/settings/agent?backend=agent', { method: 'POST', headers: bearer, body: JSON.stringify({ agent: null }) });
  assert.equal(off.status, 200);
  assert.equal(off.body.agent, null);
  assert.deepEqual(config(), { otherTool: 'kept', realtimeModel: 'gpt-realtime-2.1', realtimeVoice: 'marin' });
  assert.equal((await status()).agent, null);
  assert.equal((await call('/api/status?backend=agent', { headers: bearer })).status, 404);

  // A hand-written invalid value stops startup with an error that names it.
  await stop();
  writeFileSync(configPath, JSON.stringify({ agent: { ade: 'orca', projectId: 'orca-project' } }), { mode: 0o600 });
  await start();
  if (child!.exitCode === null) await once(child!, 'exit');
  assert.notEqual(child!.exitCode, 0);
  assert.match(output, /config\.json agent: worktreeId/);
});
