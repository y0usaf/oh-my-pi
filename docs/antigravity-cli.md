# Antigravity CLI

The `antigravity-cli` provider runs Google's Antigravity CLI (`agy acp`) as a local subprocess over the [Agent Client Protocol](https://agentclientprotocol.com). Sign in with `/login antigravity-cli`; `omp` installs and updates its own copy of `agy` under `~/.omp/antigravity-cli` (set `PI_AGY_PATH` to use another binary) and keeps one isolated agy configuration directory per Google account.

The provider has two modes, chosen by `providers.antigravity-cli.agent`:

| Mode | Who runs the agent | Prompt and tools | History |
| --- | --- | --- | --- |
| `bridge` (default) | omp | omp's system prompt and tools, offered to agy over an MCP bridge | omp's transcript; agy's conversation is reseeded or rewound to match it |
| `native` | Google's Antigravity agent, unmodified | Google's system prompt and tools (file edits, terminal, search, subagents), skills and MCP servers | Google's own session; omp shows it and never replays it |

## Bridge mode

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
- Subagents always use bridge mode for `antigravity-cli` models (with omp's tools and compaction): their task contract needs omp's tools.
- Side requests (titles, commit messages, memories) and cache warming keep bridge mode.

omp shows a notice the first time a session hands a request to Google's agent. omp's own slash commands (`/compact`, `/plan`, …) keep their omp meaning and are not forwarded to Google's agent.

### Choosing a mode

Use `bridge` to keep omp's tools, approvals, compaction, subagents and model switching with agy's models. Use `native` to get Google's agent as Google ships it, including its tools, skills, planning and its own context management, with omp as the front end.
