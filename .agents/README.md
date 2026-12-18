# .agents/

Harness-agnostic configuration following the [AGENTS.md](https://agents.md) convention.

## Supported harnesses

This repository is used with these harnesses. No tested version is recorded yet. When adding or upgrading a harness,
verify instruction loading and record the tested version, adapters, and any limitations.

| Harness | Tested version | How it loads `AGENTS.md` | Adapters |
| --- | --- | --- | --- |
| Claude Code | None recorded yet | Through `CLAUDE.md` | [`CLAUDE.md`](../CLAUDE.md) imports `AGENTS.md` |
| oh-my-pi (omp) | None recorded yet | Natively | None |
| OpenCode | None recorded yet | Natively | None |

There are no shared Agent Skills or shared MCP servers in this repository.

## Layout

- [`AGENTS.md`](../AGENTS.md) — shared project instructions.
- [`CLAUDE.md`](../CLAUDE.md) — Claude Code's import of the shared instructions.
- `README.md` — this harness support record.

Keep shared guidance in `AGENTS.md` and harness-specific configuration in the harness's own files.
