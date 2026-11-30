# DeepSeek Harness (dsh) session-log token source

Issue #25: with the npm CLI `@deepseek-ai/dsh` (0.2.2-rc.5, also 0.2.3-alpha.x) the Token page showed no DeepSeek Harness row. The dsh source only read `~/.dsh/storages/cost-meter/ledger.json`, and no published dsh writes that file. Neither the 245 packages in dsh's own dependency catalog nor its configuration catalog have a cost meter. The ledger comes from a build that was never published. This change reads the record every published dsh keeps, its session logs, and keeps the ledger reader as it was.

## Where the usage is

The evidence comes from the published tarballs of `@deepseek-ai/dsh`, `dsh-base`, `dsh-web-app`, `dsh-session`, `dsh-session-persistence-jsonl`, `dsh-token-meter`, `dsh-llm` and `dsh-llm-retry` at 0.2.2-rc.5 and 0.2.3-alpha.3. They were read as files and never run.

- `dsh-base` mounts `@deepseek-ai/dsh-session-persistence-jsonl` with `root: dshHomePath('sessions')`.
  - Every profile shares that root, whether it is the npm CLI's `dsh --profile <name>` or Desktop's `desktop`, including the reporter's `paseo` profile (dsh-base + dsh-web-app).
  - A profile moves it only by giving that row another `config.root` in a patch layer.
- The path is `$DSH_HOME/sessions/--<cwd>--/<session id, ~XXXX-escaped>/session.v4.jsonl.zstd`.
  - The file is concatenated, checksummed Zstandard frames: the header in a frame of its own, then one frame per durable append.
  - With `compression: none` it is `session.v4.jsonl`.
  - Node's one-shot decoder stops after one frame, so frames are found from their headers (RFC 8878) and decoded one at a time.
- Session format 4 has been current from dsh 0.1.7 (September 2026) to 0.2.3-alpha.3 (28 November 2026). The upgrade guides note it as unchanged ("The Session format stays V4").
  - Each generation has its own file name (`session.vN.*`).
  - dsh migrates an older session into a new v4 file the next time it opens it.
  - So only `session.v4.*` is read: a later format is never misread, it is just not counted until supported.
- Usage is `TokenUsage` on `assistant/message` (`data.usage`, else the last `usage` chunk of `data.stream`) and on `assistant/attempt` (stream only).
  - Its counts are disjoint: `inputTokens` is uncached input, cache reads and writes are reported apart, and `reasoningTokens` is part of `outputTokens`.
  - The route is `data.message.source.{provider, model}`, for attempts the latest `request/header` / `request/context`.

## How it is counted

- The reader follows `@deepseek-ai/dsh-token-meter`'s `tokenUsage` fold.
  - A later report for the same turn and step replaces the earlier one (the same call key, corrected in the ledger).
  - `llm/retry-started` begins another billed attempt.
  - `compaction/summary` usage, which that fold leaves out, is counted as the summarizing call it is.
- The response time runs from the step's start, refined by its request header or a retry start, to the settlement.
- A fork (`isSeeded`) starts with a copy of its source's events up to a tagged `session/end-seed` marker, all of them older than the fork itself. A usage report counts only after the marker and from the fork's `createdAt` on, which also excludes an ancestor's marker in the copy.
- A subagent's session (`origin: "subagent"`) is linked to its `parentSession`, which it counts for, as Codex subagent threads do. A 0.2.3 side conversation (`origin: "side"`) stays a session of its own.
- The model is `provider:model`, as the ledger names routes. The project is the header's cwd.
- dsh stays a whole-turn source on the live card, because a closed ledger day still arrives as one record.
- Only counters, the route, times, session ids and the cwd are kept. Prompts, output, reasoning and tool text are never parsed into the ledger.

## Ledger and logs together

Where both records exist, each session counts from exactly one of them.

- The first reader to count a session claims it. The claim is a key in the dedupe index, dated by the session's newest call and pruned with the call keys.
- The ledger is read before the logs. Its state from before this change is parsed once more to record its claims.
- So sessions the ledger already counted are not counted again from their logs, even when the new logs root is imported past the dedupe window. A subagent log of such a session is left to the ledger too.
- A session counted live from its log is skipped when the ledger lists it after its day closes.
- Without Node's Zstandard support (Node < 22.15), the compressed logs are not read and the root shows `ZSTD_UNAVAILABLE`. A ledger, where one exists, then keeps counting every session.

## Where it is read

- `$DSH_HOME/sessions` (daemon environment) and `~/.dsh/sessions` are default roots. The ledger keeps its fixed path.
- A Paseo provider that sets `DSH_HOME` adds its home's `sessions`. An ACP provider running `dsh` is recognized by its command.
- Some profiles move their sessions. Discovery reads the `cordis.patch.yml` of `$DSH_HOME` and of up to 32 of its profiles as text (64 KB at most, never run), at startup and with provider discovery.
  - A literal `root:` of the `session-persistence-jsonl` row adds a root: a path (`~` expands) or `!!js dshHomePath('…')` with string arguments.

## Not covered

- Sessions only in format v0–v3, which a dsh before 0.1.7 wrote and no newer dsh has opened since.
- Usage dsh never records: the title request's usage is not logged.
- Paseo agents whose persisted id is a plugin envelope, which are not unwrapped for dsh. Their sessions still count, under the harness's row.
- No real dsh installation was available, so the fixtures follow the published types (`docs/persistence-catalog.md`, the JSONL backend's format code).
