# Agent mode

In agent mode an installation adds one agent, in T3 or in Orca, to the switch at
the top of the page, next to the ADEs and under the name it speaks as. Calling it,
the voice speaks as that agent; calling an ADE, it is the usual messenger that
reaches every project. It suits someone who always talks to the same assistant,
such as a personal agent whose identity, memory and rules live in its workspace
(`AGENTS.md`, `IDENTITY.md` and similar files that T3 loads). The caller talks to
"their assistant"; they never pick a project or a thread, and the voice never says
it will consult anyone.

The voice is only a bridge. Everything substantive comes from the agent itself: what it knows, remembers and decides, and its tone. The voice
adds no reasoning or knowledge of its own.

## Turning it on

In **Settings → Voice → Agent mode**, choose the ADE, then the project and either
the conversation (T3) or the workspace and, optionally, the agent to start when
none is running (Orca). You can also set the name the voice speaks as. Then save.
Everything is chosen by name from what the ADE has now. It applies from the next
call, without a restart, and cannot be changed while a call is active or
connecting. The agent then appears in the switch at the top, with the first letter
of its name and its ADE's colors, and its call screen shows "Agent: <name>".
Choosing "None" removes it from the switch; a page that was on it returns to the
first ADE.

The agent has its own conversation (history, calls and notices), separate from the
ADE's. Renaming it keeps that conversation; choosing another project, thread,
workspace or ADE starts a new one.

In **Settings → Voice → Voices by destination**, the pinned agent and its ADE
each have a voice selector. For example, set the agent to Cedar and T3 to Marin
to hear who you called. **Default** follows the shared voice for that provider.
Renaming the agent keeps its choice. Pinning a different conversation or
workspace gives it a separate choice. Pin the original agent again to restore
its voice. OpenAI and Gemini remember their choices independently.

The `agent` object of `config.json` selects the pinned agent. Editing it by hand
requires a restart.

```json
{
  "agent": { "projectId": "3f9a1c2e-5b7d-4e1a-9c3f-2a8b6d4e0f17", "name": "Ana" }
}
```

For an agent in Orca:

```json
{
  "agent": { "ade": "orca", "projectId": "…", "worktreeId": "…", "provider": "claude", "name": "Ana" }
}
```

| Field | ADE | Required | Meaning |
| --- | --- | --- | --- |
| `ade` | both | no | `"t3"` (the default) or `"orca"`. |
| `projectId` | both | yes | Full ID of the project: `t3 project list`, or the repository ID of `orca-ide repo list --json`. |
| `threadId` | T3 | no | Full ID of an existing thread of that project to use as the conversation. Without it, the project's main voice thread is used, and the first request creates it. |
| `worktreeId` | Orca | yes | Full ID of the workspace where the agent works (`orca-ide worktree ps --json`). |
| `provider` | Orca | no | The agent to start in that workspace (`claude`, `codex`…) when none is running. Without it, a request with no agent running sends nothing. |
| `name` | both | no | The name the voice speaks as. Defaults to the project's name. |

An invalid value stops startup with an error that names the field. The page also
checks that the project (and, for Orca, the workspace) exists in the ADE before
saving. The ADEs always keep the usual messenger mode; the agent is one more entry
(`backend=agent` in the API). Removing the field removes it.

## Orca

An Orca agent is a program in a terminal, so its conversation is the terminal of
the agent running in the configured workspace: the one this installation last
talked to while it is alive, else one of the configured `provider`, else any agent
there. Shells and other workspaces are never used. With no agent running, the first
request starts `provider` there with that request as its first message.

`agent_read` reads the agent's current screen (or, if the model asks, its
accumulated output). Orca does not say when an agent has finished, so a screen
watch takes its place: after a send it polls the screen every few seconds, and when
the screen has changed and then stays still for about nine seconds it tells the
voice, with the screen's last lines, which then says the answer. This is a
heuristic. An agent waiting on something slow can look still, and the voice can
then read again; a screen that never changes after a send gives no notice.

## What changes

| | Messenger mode | Agent mode |
| --- | --- | --- |
| Instructions | [system_prompt_voice.txt](../resources/system_prompt_voice.txt) | [system_prompt_agent.txt](../resources/system_prompt_agent.txt) |
| Tools | Search, list, read, send, documents, release | `agent_read`, `agent_send`, `agent_release_uncertain`; none takes an ID |
| Destination | Chosen by the model from the user's words | Always the one conversation (T3) or the workspace's agent (Orca) |
| Before a send | The voice proposes it and waits for a yes | The user's request is sent in the same turn |
| What the agent receives | [main](../resources/t3_delivery_prompt_main.txt) or [existing thread](../resources/t3_delivery_prompt_existing.txt) prompt; in Orca, the message as written | T3: [agent prompt](../resources/t3_delivery_prompt_agent.txt), the reference line, one sentence saying the reply will be read aloud, and the user's words. Orca: [one line](../resources/orca_delivery_prompt_agent.txt) with the same sentence and the user's words |
| Start of a call | Catalog of projects and threads | T3: the latest four messages of the conversation. Orca: the agent's screen |
| Notices | T3: "The T3 agent has finished…"; Orca: none | Said in the agent's name, in first person; in Orca from the screen watch. T3 progress lines at most every 20 seconds instead of 40, and the agent prompt asks for a short spoken line before each slow step. An end the voice read with `agent_read` before it could be announced comes with a note not to repeat it |
| What the voice hears after a send | The full receipt: thread, link, delivery mode | One line saying it has the request and is on it (or will be, after what it is doing), with no thread, link or queue, so the voice never speaks of passing work on; an uncertain or refused send keeps the full receipt |

## Sending without a proposal

In messenger mode a request to an agent needs the user's yes to a concrete
proposal, because the voice chooses where it goes and what it says. In agent mode
there is a single destination and talking to the voice is talking to the agent, so
the prompt tells the model to pass each request on in the turn the user says it,
in the user's own words.

The server rule is unchanged ([delivery safety](delivery-safety.md#the-send-rule)):
a send runs only after new transcribed words from the user since the previous send,
at most once per call ID, and an uncertain delivery is never retried. Noise, a half
sentence or a lone word is not a request; the prompt tells the model to ask the
user to repeat instead.

## Corrections

Anything sent can be corrected by saying so ("no, wait, forget that", "better make
it Thursday"). The voice sends the correction at once as a new message. Neither CLI
can interrupt the agent: T3 either adds the message to the turn in progress or
queues it as the next one, and in Orca it is typed into the agent's terminal, where
the agent takes it as its next input. Either way the agent may finish its current
step first. The voice says so if asked.

## Uncertain deliveries

An uncertain send to another known T3 thread or Orca workspace stays in
the journal without blocking this agent. This applies to both an explicit
T3 conversation and the default main thread. The agent cannot release
another destination's block. A send to its own destination or an unknown
one still blocks it. See [delivery safety](delivery-safety.md#uncertain-deliveries).

## Limits

- In T3, the conversation is one thread. If it is archived, sends fail until
  `threadId` points to another thread (or is removed, so the main thread is used).
- Without `threadId`, creating the main thread needs a model: the project's default
  model, or else the model of its most recent thread ([T3](t3.md#main-thread)).
- Agent mode has not been through the paid [conversation evaluations](evals.md).
  The Gemini-specific send steps are not used in this mode.
