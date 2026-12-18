# .agents/

Harness-agnostic configuration following the [AGENTS.md](https://agents.md) convention.

## Supported harnesses

This repository is used with these harnesses. When adding or upgrading a harness, verify instruction loading and record
the tested version, adapters, and any limitations.

| Harness | Tested version | How it loads `AGENTS.md` | Adapters |
| --- | --- | --- | --- |
| Claude Code | 2.1.339 | Natively, when the project has no `CLAUDE.md` | None |
| oh-my-pi (omp) | None recorded yet | Natively | None |
| OpenCode | None recorded yet | Natively | None |

There are no shared Agent Skills or shared MCP servers in this repository.

## Layout

- [`AGENTS.md`](../AGENTS.md) — shared project instructions.
- `README.md` — this harness support record.

Keep shared guidance in `AGENTS.md` and harness-specific configuration in the harness's own files.

The repository has no `CLAUDE.md`. Claude Code reads `AGENTS.md` only when there is no `CLAUDE.md`, so a `CLAUDE.md`
added later must import it with `@AGENTS.md`. Checked on 2026-12-18 with Claude Code 2.1.339 in a checkout without
`CLAUDE.md`: a headless session quoted `AGENTS.md`.
