# Contributing

Thanks for helping build paseo-im — a [Paseo](https://paseo.sh) plugin that bridges 12 IM channels to Paseo agents. Human and agent contributors are equally welcome (agent rules live in [AGENTS.md](./AGENTS.md); see the Chinese summary at the bottom).

## Setup

- Node ≥ 22.18 (the project runs TypeScript directly in strip-only mode)
- `npm install`
- A local Paseo daemon reachable via `paseo daemon status`; live channel verification needs the corresponding channel credentials

## Gates (required for every PR)

```sh
npm run check:all   # typecheck + test (incl. redaction/docs-link guards) + check:package + check:runtime + check:docs
```

You can also run them individually: `npm run typecheck`, `npm test`, `npm run check:package`, `npm run check:runtime`, `npm run check:docs`.

Suggestion: for runtime-behavior changes run `npm test` twice (parallel full runs can hit a load-related WhatsApp pairing timing flake; see gotchas §7 "附带坑"; the state-store tmp-cleanup race has been fixed).

## Branches and commits

- Branch from `main`; commits follow Conventional Commits (`fix:` / `feat:` / `test:` / `docs:` / `chore:`). Subject and body must say what changed and why (Chinese or English both fine).
- Live bug fixes require three pieces: code + regression test + a `docs/gotchas.md` section (symptom / root cause / fix / verification).
- Add a row to the fix index in `docs/status.md` §2 (symptom / root cause / commit / details link).

## PR checklist

- [ ] `npm run check:all` is green
- [ ] Channel behavior changes update `docs/channel-test-matrix.md`
- [ ] Live acceptance records are appended to `docs/acceptance-log.md`
- [ ] No real IDs or local absolute paths in docs/examples (the guard blocks known patterns, but review the meaning yourself)
- [ ] Status and indexes are synced (`docs/status.md` / `docs/gotchas.md`)
- [ ] **Agent participation disclosure** (required, see PR template): none / assisted / autonomous+reviewed, plus model (`provider/model`)

## Live acceptance (new channel)

Without credentials: exhaust the credential-free items in `docs/channel-test-matrix.md` and add tests. With credentials: follow the matrix "K 实机联调" checklist and append results to `docs/acceptance-log.md` (checklist in `docs/webui-acceptance.md`). For failures, use the `docs/gotchas.md` §6 debugging workflow.

## Documentation language

- Public entry points are English-first: `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `OVERVIEW.md`, and the issue/PR templates. A Chinese README lives at `README.zh-CN.md`.
- Deep engineering docs under `docs/` keep Chinese canonical text; `docs/en/README.md` maps them in English.
- English entries are welcome in append-only records (`docs/acceptance-log.md`, `docs/gotchas.md`); maintainers may lightly harmonize style.

## Maintainer conventions

- `docs/status.md` is the living status document: update the channel table and fix index whenever a PR changes channel state or fixes a defect.
- Documentation map and living/historical split: `docs/README.md`. Keep each fact in one place (version in `paseo-plugin.json`, state in `docs/status.md`, live log in `docs/acceptance-log.md`); other places link instead of repeating.
- Use generic paths in public commands/docs (`$HOME`, `$PASEO_HOME`, `git rev-parse --show-toplevel`); never write contributor-local paths; use placeholders in docs/logs.
- Before release: `npm run check:all` green + `check-redaction` clean; the npm/registry `files` whitelist excludes `docs/` and `tests/` (historical plan archived at `docs/archive/plan.md`, not shipped).

## Code of Conduct

Participation means agreeing to [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).

## 中文摘要

- 门禁：`npm run check:all`（typecheck + test + check:package + check:runtime + check:docs）必须全绿。
- 实机 bug 三件套：代码 + 回归测试 + `docs/gotchas.md` 对应节；同步 `docs/status.md` 修复索引。
- 验收记录追加到 `docs/acceptance-log.md`，检查清单在 `docs/webui-acceptance.md`。
- 对外文档（README/CONTRIBUTING/SECURITY/OVERVIEW/模板）英文为默认；`docs/` 深度文档中文母版，英文地图见 `docs/en/README.md`；append-only 记录允许英文条目。
- 维护约定与单一事实源见 `docs/README.md`；提交/PR 需填 agent 参与披露。
