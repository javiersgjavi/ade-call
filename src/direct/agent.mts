// Agent mode (docs/agent-mode.md): the settings that pin an installation to
// one agent of one ADE. ADE-agnostic: each ADE builds its own tools from it.

export interface AgentConfig {
  // Which ADE the agent lives in; "t3" when omitted.
  ade: 't3' | 'orca';
  projectId: string;
  // T3: the thread used as the conversation (else the project's main thread).
  threadId?: string;
  // Orca: the workspace where the agent's terminal lives, and the provider
  // (claude, codex…) to start one there when none is running.
  worktreeId?: string; provider?: string;
  name?: string;
}

const ID = /^[^\s-]\S*$/;
const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value.trim()) && !/\p{Cc}/u.test(value);
const FIELDS = { t3: ['ade', 'projectId', 'threadId', 'name'], orca: ['ade', 'projectId', 'worktreeId', 'provider', 'name'] };

// The "agent" of config.json, or an error that names the problem. Absent or
// null: no agent mode.
export function agentConfig(value: unknown): AgentConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('must be an object with projectId (see docs/agent-mode.md).');
  const v = value as Record<string, unknown>;
  const ade = v.ade ?? 't3';
  if (ade !== 't3' && ade !== 'orca') throw new Error('ade must be "t3" or "orca".');
  const unknown = Object.keys(v).filter(k => !FIELDS[ade].includes(k));
  if (unknown.length) throw new Error(`unknown field ${unknown.map(k => JSON.stringify(k)).join(', ')} for ${ade}; expected ${FIELDS[ade].join(', ')}.`);
  if (!isId(v.projectId)) throw new Error(`projectId must be the full ID of ${ade === 't3' ? 'a T3' : 'an Orca'} project.`);
  const optional = (field: string, valid: (x: unknown) => boolean, what: string) => {
    if (v[field] !== undefined && v[field] !== null && !valid(v[field])) throw new Error(`${field} must be ${what}.`);
    return typeof v[field] === 'string' ? { [field]: (v[field] as string).trim() } : {};
  };
  if (ade === 'orca' && !isId(v.worktreeId)) throw new Error('worktreeId must be the full ID of the Orca workspace where the agent works.');
  return { ade, projectId: (v.projectId as string).trim(),
    ...optional('threadId', isId, 'the full ID of a T3 thread'),
    ...optional('worktreeId', isId, 'the full ID of an Orca workspace'),
    ...optional('provider', x => typeof x === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(x.trim()), 'an Orca agent provider in lowercase, such as "claude" or "codex"'),
    ...optional('name', x => typeof x === 'string' && !!x.trim() && x.trim().length <= 60 && !/\p{Cc}/u.test(x), 'a short single-line text (up to 60 characters)') } as AgentConfig;
}
