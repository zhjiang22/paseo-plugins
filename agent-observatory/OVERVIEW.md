Agent Observatory is a dashboard for every Paseo agent and subagent on a host. Each session opens on its result, timeline, subtasks, diagnostics and execution review. It adds a sidebar count of what needs you (with reasons), in-place approvals and quick replies, an unread queue, usage statistics, local token counts (Claude Code, Codex, Grok CLI, Pi, Kimi Code, ZCode, DeepSeek Harness, Antigravity CLI, Command Code, Factory Droid and more), every scheduled run, and optional AI reviews and turn summaries. Optional alerts: a chime, workspace labels for what needs you, a prompt-cache countdown and scheduled sends.

Pages: Agent Observatory, Archived sessions and Scheduled runs, plus workspace and agent panels, Command Center items and `/observe`. With more than one host in the app, the board adds All hosts: what needs you and what runs on every connected host, each row with its host, and a Setup view of the providers, plugins and usage of each host and where they differ. Clients get a small stub; the rest loads when first opened.

## Setup

Requires Paseo 0.11.1+. AI reviews and turn summaries need the Grok CLI (signed in on the daemon host) or an enabled Paseo provider.

## Languages

English, Simplified Chinese, Traditional Chinese (Taiwan), Korean and Russian are built in. The device language is used unless Settings → Plugins → Agent Observatory → Language picks one; English fills gaps. A translated copy of the template in `~/.paseo/plugin-data/agent-observatory/locales/` adds a language. Reviews and summaries use it too.

## Colors

States, categories and charts use the plugin's own bright palette, Vivid. Display → Colors (in the board's settings or under Settings → Plugins → Agent Observatory) offers others, each shown as a small board drawn in its colours on your theme:

- **Use Paseo theme**: the active theme's own success, warning and danger colors for done, needs you and error, its accent where it fits, and the other hues made to match.
- **Pastel**: the rainbow at low chroma. **Earth tones**: brick, clay, ochre, olive, moss, slate and plum. **Colorblind-safe**: Okabe–Ito, tuned so the states stay apart with any common color-vision deficiency. **Mono**: greys, with color only for running, done, needs you and errors.

Colored text stays at 4.5:1 contrast or better and marks at 3:1, and every state keeps its own icon and label. Any choice but Vivid draws hero cards, badges and the selected tab as tints of the theme. The sidebar badge follows the choice.

## What it reads

- From the daemon: agent events, attention notifications, the agent list (archived included; background-workspace agents only with "Show agents in background workspaces" on), pending permissions of an agent you open, profiles and providers, usage windows (`providers.listUsage()`, only while shown), and timelines of what you open. In the background it reads only loaded agents.
- Token logs: `$CLAUDE_CONFIG_DIR/projects` (default `~/.claude/projects`), `~/.config/claude/projects`, `$CODEX_HOME/sessions` and `archived_sessions` (default `~/.codex`), each Grok CLI session's `usage.json` only and Pi's sessions (default `~/.pi/agent/sessions`), Kimi Code wire logs under `$KIMI_CODE_HOME/sessions` (default `~/.kimi-code/sessions`) and the read-only ZCode SQLite database and WAL under `$ZCODE_HOME/cli/db` (default `~/.zcode/cli/db`), and DeepSeek Harness session logs under `$DSH_HOME/sessions` (default `~/.dsh/sessions`, Zstandard frames decoded in memory) beside its cost ledger, and Antigravity CLI transcripts at `~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript.jsonl` (from its `conversation_summaries.db`, opened read-only, only each conversation's workspace and parent), and Command Code session logs at `~/.commandcode/projects/<project>/<session>.jsonl` (never the `.checkpoints.jsonl` or `.prompts.jsonl` beside them), without following symlinks. Factory Droid keeps no token counts: when a turn of a `droid-native` agent completes, the agent's last usage (input, cache read, output) is read back from the daemon into the plugin's own `turn-usage.jsonl`, the one file of its data folder read as a log. ZCode ACP ids are resolved through `v2/acp-lazy-sessions.json`. Only counters, model names, working directories and session ids are kept, never prompts or output.
- For custom providers based on these: a literal `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME`, `KIMI_CODE_HOME`, `ZCODE_HOME`, `DSH_HOME`, `PI_CODING_AGENT_SESSION_DIR` or `PI_CODING_AGENT_DIR` in the provider's `env`, command line or launcher script (read as text, at most 64 KB, never run), Pi's `sessionDir` setting, and a literal session folder in the `cordis.patch.yml` of DeepSeek Harness profiles (`$DSH_HOME/profiles/*`, read as text).
- To confirm a resume, the agent's own Claude Code, Codex or Pi log is searched for that run's ids (compared, not kept); the cache countdown reads a Claude-based session's last cache write and TTL from its log.
- Scheduled runs (read only): `$PASEO_HOME/schedules/*.json`, `projects/workspaces.json` and records of agents the daemon no longer lists.
- The daemon config's provider list (which providers take mid-turn messages or share a usage limit).
- Other hosts in the app, only while All hosts is open: their agents that need you or are running, read through the app's own connection to each (Paseo's agent list and its live updates), never stored. Those hosts need no plugin; a row from one opens that session in Paseo on its host.
- Only while All hosts → Setup is open: every connected host's provider list, provider usage and daemon config, of which only the plugin ids and their on/off switches are kept. Never stored or written.

It makes no network requests of its own. Imports and scans are capped (for example 20,000 token logs).

## What it writes

Everything goes to `$PASEO_HOME/plugin-data/agent-observatory` (folder 0700; files 0600, bounded, replaced atomically): telemetry, statistics, token counts, Factory Droid's per-turn usage (60 days), usage-limit history, read receipts, preferences, review settings, reports and suggestions, turn summaries, the schedule and resume ledgers, which scheduled-run failures you acknowledged, the device's time zone name, the send ledger (messages on their way, with any scheduled time, then a week of short previews), its own workspace labels and pins, language state and translation templates.

The schedule ledger keeps run times, status, ids, host errors (300 characters), links without credentials, schedule names and cadences, never replies or prompts. Usage-limit history hashes account names. Telemetry keeps why a turn stopped, never the reply. Reports and summaries can quote sessions.

## Actions

The plugin acts on the daemon only when you ask:

- marking a result, question or error read; archiving agents (bulk needs a second tap); restoring a workspace or an archived session;
- answering one permission request with the provider's own options, never in bulk or automatically;
- sending a quick reply (the button's words), AI suggestion or review finding to an agent: steered into the running turn where supported, else after you confirm the interruption or when the turn ends; a retry is delivered at most once;
- scheduling a one-off heartbeat, at a time you confirm, that resumes an agent after its usage limit resets; it is never resent when delivery cannot be proven, and only the plugin's own resume heartbeats are deleted;
- handing a stopped agent to another profile, or starting one from a suggestion;
- sending a scheduled message at the time you picked;
- with Sidebar labels on (off by default), adding and removing its own workspace labels and pins.

Some use daemon messages the plugin API lacks, over its own connection. It can open http(s) links.

## AI reviews and turn summaries

Nothing is reviewed until you start one; automatic reviews are off by default. A review sends a bounded session excerpt (prompts, replies, tool calls and output; at most 180 entries, about 120,000 characters) with project and agent metadata to the chosen model. Common credential formats are masked, not exhaustively. Suggestions send recent report summaries the same way.

- Grok CLI: `grok` runs in a fresh temporary directory with every built-in tool removed, tool calls denied, web search, memory and session search off and no other providers' keys; the excerpt passes through a temporary file. Its directory, saved session and session-search record are deleted afterwards. It is the only subprocess the plugin starts.
- A Paseo profile or provider: a temporary sub-agent of the reviewed agent in its workspace, in a read-only mode or Claude Code's Always Ask, where approvals are denied but actions needing none (reading files) still run, unmasked. It is archived afterwards; its conversation stays in the host's and provider's logs and uses that provider's quota.
- Automatic choice (the default): the Grok CLI when found, otherwise an enabled Claude Code or Codex provider.

Turn summaries are off by default too. When on, 10 seconds after a top-level agent's turn ends, the runner (default: Grok CLI, low effort) reads that turn and up to 8 earlier ones (messages only, masked, at most 32 KB) and writes a one-line goal, progress and next step, optionally with a suggested reply. Turning them off deletes them. They can also be written by an OpenAI-compatible `/chat/completions` endpoint you enter (base URL, model, key): no tools and no sub-agent, plain HTTP only to localhost, 127.x or ::1 and HTTPS otherwise, no redirects followed. Its key stays on the host in a 0600 file, bound to that URL, and is only ever shown as its last 4 characters.

The scheduled runs page is modeled on the schedule-runs plugin by panrafal.
