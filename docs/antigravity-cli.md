# Antigravity CLI

The `antigravity-cli` provider runs Google's Antigravity CLI (`agy acp`) as a local subprocess over the [Agent Client Protocol](https://agentclientprotocol.com). Sign in with `/login antigravity-cli`; `omp` installs and updates its own copy of `agy` under `~/.omp/antigravity-cli` (set `PI_AGY_PATH` to use another binary) and keeps one isolated agy configuration directory per Google account.

The provider has two modes, chosen by `providers.antigravity-cli.agent`:

| Mode | Who runs the agent | Prompt and tools | History |
| --- | --- | --- | --- |
| `bridge` (default) | omp | omp's system prompt and tools, offered to agy over an MCP bridge | omp's transcript; agy's conversation is reseeded or rewound to match it |
| `native` | Google's Antigravity agent, unmodified | Google's system prompt and tools (file edits, terminal, search, subagents), skills and MCP servers | Google's own session; omp shows it and never replays it |

## Antigravity's terms

[Antigravity's Additional Terms](https://antigravity.google/terms/), §6, prohibit "modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend", and permit "running the unmodified Antigravity harness through its supported interfaces — such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization".

Native mode is the permitted pattern: omp is an ACP front end for Google's unmodified agent. Bridge mode replaces Google's agent with an empty one (`--agent bridge`), sends omp's system prompt and tools and replays omp's transcript, which makes agy a model behind omp's loop: the pattern §6 prohibits. Using bridge mode may violate the terms, and at least one account has been suspended for it. Prefer `native`.

## Bridge mode

> [!WARNING]
> Bridge mode drives agy as a model for omp's own agent loop, which Antigravity's Additional Terms §6 prohibit (see [above](#antigravitys-terms)). Your Google account may be suspended for it.

`agy` acts as a model behind omp's loop: omp sends its own system prompt, exposes its tools through a local MCP bridge, executes every tool call itself, and replays its transcript when agy's conversation no longer matches it. Everything omp does with other models works: omp tools and approvals, compaction, subagents, rewinds and model switches mid-session.

## Native mode

```yaml
# config.yml
providers:
  antigravity-cli:
    agent: native
```

omp becomes an ACP client of Google's agent, the way editors such as Zed use `agy acp`:

- Each message you send becomes one `session/prompt` (text and images). omp's system prompt, tools and automatic follow-ups are not sent.
- Google's replies, thinking and plan stream into the transcript. The tools it runs (edits, commands, searches) show as folded sections with their status, input, output and diffs; omp never executes them.
- When the agent asks before acting, omp answers through its own approval policy: `tools.approvalMode` and a `tools.approval.antigravity` entry (`allow`, `deny` or `prompt`) decide as for one of omp's tools. Reading, searching and fetching need the `read` tier, edits, moves and deletes `write`, everything else `exec`. A prompt offers Approve, Approve for the session (agy's "allow always") and Deny. Without an interactive UI (print mode, or RPC without one), a request that needs a prompt is rejected. The schema default `tools.approvalMode: yolo` allows everything, as it does for omp's tools. Questions the agent asks you open a select; without a UI they are cancelled.
- Esc sends `session/cancel` and the session stays usable for your next message.
- One agy session belongs to one omp session. When omp restarts, it reopens that session with `session/resume` (or `session/load`) instead of replaying the transcript; if agy can no longer reopen it, a new session starts.
- Quota errors surface as 429 provider errors, as in bridge mode, so credential rotation and fallbacks still apply. Each omp session uses the one account its request was routed to; agy itself never rotates accounts.

Skills and global MCP servers come from agy's configuration: project skills in `.gemini/skills` or `.agents/skills`, and global configuration under the account's agy directory (`~/.omp/antigravity-cli/gemini/<account>/config/`, for example `mcp_config.json`), not `~/.gemini`.

### What native mode turns off

Features that only work when omp owns the loop are off for `antigravity-cli` models in native mode:

- omp's tools, eval, todo, task subagents and extensions' tools: Google's agent uses its own.
- Compaction: Google's agent manages its own context. Auto-compaction does not run and `/compact` reports that it cannot compact.
- Transcript replay: rewinding, editing an earlier message or branching cannot rewrite Google's history, so the next message starts a new agy session. Turns answered by other models in the same omp session are not sent to it.
- Subagents never run on `antigravity-cli` models: their task contract needs omp's tools, and running omp's loop on agy is bridge mode. A subagent whose model list names one skips it for the next entry; one left with no other model (for example a `task` role or parent model on Antigravity) fails and says to set `modelRoles.task`, the agent's `model`, or `retry.fallbackChains.default` to another provider's model.
- Side requests never run on `antigravity-cli` models. Titles, commit messages, memories, judges, web search and other role-based requests use their role and fallback models from other providers, or are skipped when none is configured. Side turns on the session's own model do not run on it: composer predictions and forked titles are skipped, cache warming is off, and `/btw`, `/omfg`, recaps and branch summaries report that they need another provider's model. Advisors assigned an `antigravity-cli` model stay inactive.

While native mode is configured, the provider itself refuses any `antigravity-cli` request that does not ask for Google's agent, before it writes `bridge.md` or spawns `agy acp --agent bridge`, and reports which setting to change. Nothing in omp starts the bridge in native mode, including extensions and features added later.

omp shows a notice the first time a session hands a request to Google's agent. omp's own slash commands (`/compact`, `/plan`, …) keep their omp meaning and are not forwarded to Google's agent.

### Choosing a mode

Use `native`: it runs Google's agent as Google ships it, including its tools, skills, planning and its own context management, with omp as the front end, and it is the mode Antigravity's terms permit. Give subagents and side requests a model from another provider (`modelRoles`, `retry.fallbackChains`) to keep them working.

`bridge` keeps omp's tools, approvals, compaction, subagents and model switching with agy's models, but it uses agy as a raw model behind omp's loop, which the terms prohibit.
