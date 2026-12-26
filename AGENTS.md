# paseo-plugins

## Purpose and layout

- Independent Paseo plugins live in npm workspaces under `plugins/<id>/`.
- Keep each plugin self-contained: relative runtime imports cannot leave its folder.
- Paseo reads each plugin's `paseo-plugin.json`, `README.md`, and `OVERVIEW.md`.
- A plugin's entries are `index.client.tsx` (the app) and `index.server.ts` (the daemon); it needs at least one. Put
  other code modules only in `client/`, `server/`, or `shared/`.
- A plugin with runtime dependencies needs a `build` step in `paseo-plugin.json`, since Paseo installs none itself.

## Commands

Run from the repository root:

```bash
npm ci --ignore-scripts
npm run check
```

`npm run check` validates plugins, runs typecheck, and runs all tests. Run it before opening a PR.

Review Relay's end-to-end tests are manual; see [its README](plugins/review-relay/README.md#end-to-end-test).

## Documentation

- Plugin usage: the plugin's Paseo-owned `README.md` and `OVERVIEW.md`.
- Changelogs: `plugins/<id>/CHANGELOG.md`.
- Design, decision records (ADRs), facts and history: `dev/docs/<id>/`, indexed in
  [dev/docs/README.md](dev/docs/README.md). Record a design decision as a new ADR there, in the same pull request.
- Contributor workflow, dependencies, repository settings and releases: [dev/CONTRIBUTING.md](dev/CONTRIBUTING.md).
- Harness support: [.agents/README.md](.agents/README.md).

## Git and releases

- Commit subjects and PR titles use Conventional Commits. Use the plugin ID as the scope, for example
  `feat(review-relay): …`; use no scope for repository-wide changes such as `docs: …`.
- Paseo takes every commit on `main` as a new version of every plugin here, and ignores the tags unless a user passes
  one with `--ref`. Every commit on `main` must therefore leave all plugins fully working; see
  [dev/CONTRIBUTING.md](dev/CONTRIBUTING.md#every-commit-on-main-is-a-version).
- Always squash-merge pull requests, so that each one is a single commit on `main`. Never merge half of a change that
  needs a later pull request to work.
- Plugins release independently. Create an annotated `<id>-v<version>` tag on the merge commit and never move a pushed
  tag.
- There are no GitHub releases.
