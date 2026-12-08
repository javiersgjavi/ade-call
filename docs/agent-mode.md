# Agent mode

In agent mode an installation is pinned to one T3 project and the voice speaks as
that project's agent. It suits someone who always talks to the same assistant,
such as a personal agent whose identity, memory and rules live in its workspace
(`AGENTS.md`, `IDENTITY.md` and similar files that T3 loads). The caller talks to
"their assistant"; they never pick a project or a thread, and the voice never says
it will consult anyone.

The voice is only a bridge. Everything substantive comes from the agent's
conversation in T3: what it knows, remembers and decides, and its tone. The voice
adds no reasoning or knowledge of its own.

## Turning it on

Add an `agent` object to `config.json` and restart the service:

```json
{
  "agent": { "projectId": "3f9a1c2e-5b7d-4e1a-9c3f-2a8b6d4e0f17", "name": "Ana" }
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `projectId` | yes | Full ID of the T3 project, as in `t3 project list`. |
| `threadId` | no | Full ID of an existing thread of that project to use as the conversation. Without it, the project's main voice thread is used, and the first request creates it. |
| `name` | no | The name the voice speaks as. Defaults to the project's title. |

An invalid value stops startup with an error that names the field. Agent mode
applies to T3 only; the Orca runtime, if available, is unchanged. Removing the
field returns the installation to the usual messenger mode.

## What changes

| | Messenger mode | Agent mode |
| --- | --- | --- |
| Instructions | [system_prompt_voice.txt](../resources/system_prompt_voice.txt) | [system_prompt_agent.txt](../resources/system_prompt_agent.txt) |
| Tools | Search, list, read, send, documents, release | `agent_read`, `agent_send`, `agent_release_uncertain`; none takes an ID |
| Destination | Chosen by the model from the user's words | Always the one conversation |
| Before a send | The voice proposes it and waits for a yes | The user's request is sent in the same turn |
| What the agent receives | [main](../resources/t3_delivery_prompt_main.txt) or [existing thread](../resources/t3_delivery_prompt_existing.txt) prompt | [agent prompt](../resources/t3_delivery_prompt_agent.txt): the reference line, one sentence saying the reply will be read aloud, and the user's words |
| Start of a call | Catalog of projects and threads | The latest four messages of the conversation |
| Notices | "The T3 agent has finished…" | Said in the agent's name, in first person |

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
it Thursday"). The voice sends the correction at once as a new message. T3's CLI
cannot interrupt a running turn: T3 either adds the message to the turn in progress
or queues it as the next one, so the agent may finish its current step first. The
voice says so if asked.

## Limits

- The conversation is one T3 thread. If it is archived, sends fail until
  `threadId` points to another thread (or is removed, so the main thread is used).
- Without `threadId`, creating the main thread needs a model: the project's default
  model, or else the model of its most recent thread ([T3](t3.md#main-thread)).
- Agent mode has not been through the paid [conversation evaluations](evals.md).
  The Gemini-specific send steps are not used in this mode.
