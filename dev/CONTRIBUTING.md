# Contributing

## Prerequisites

- Node 24, the version used by CI.
- npm with support for `lockfileVersion` 3, the format of `package-lock.json`.

## Setup and checks

Run these commands from the repository root:

```bash
npm ci --ignore-scripts
npm run check
```

`npm run check` validates plugins, runs typecheck in every workspace and runs all tests. Run it before opening a PR.
CI runs `npm run check` on every pull request and on pushes to `main`.
`validate-plugins` checks:

- manifest and package identity and the shared lock entry;
- required documents, the current-version changelog section, entrypoints and the plugin-root layout;
- package `files` entries, build steps for runtime dependencies and import boundaries.

## Workspaces and plugin layout

The plugins are npm workspaces with one lock file at the root and a shared `tsconfig.base.json`. Each plugin has its own
version in `plugins/<id>/package.json`; the private root package has no release version. After changing a plugin's
version or dependencies, run `npm install` at the root and commit the updated `package-lock.json`.

A plugin must be self-contained under `plugins/<id>/`: Paseo's compiler rejects relative imports from outside its
folder. Paseo reads its `paseo-plugin.json`, `README.md`, and `OVERVIEW.md`. A plugin's entries are `index.client.tsx`
(the app) and `index.server.ts` (the daemon); it needs at least one. Put other code modules only in `client/`,
`server/`, or `shared/`.

A plugin with runtime dependencies needs a `build` step in its `paseo-plugin.json`, since Paseo installs none by itself:

```json
"build": [["npm", "ci", "--omit=dev", "--ignore-scripts"]]
```

## Add a plugin

1. Create it with `paseo plugin init plugins/<id>`.
2. Replace its `tsconfig.json` with one like the other plugins', which extends `../../tsconfig.base.json`. In its
   `package.json`, set `"private": true` and the root's `license`, and add the `typecheck` and `test` scripts.
3. Add a `CHANGELOG.md` like the other plugins', with an `Unreleased` section and a dated section for its first version.
4. Run `npm install` at the root and commit `package-lock.json`; `npm ci` fails without it.
5. Add `dev/docs/<id>/README.md`, with an empty list of decision records, and list the plugin in
   [dev/docs/README.md](docs/README.md). Its decision records go in `dev/docs/<id>/adr/`.
6. Add the plugin to the table in the root `README.md`, and run `npm run check`.

## Review Relay end-to-end tests

Review Relay's daemon and UI end-to-end tests run by hand, not as part of `npm test`. Follow the [Review Relay
instructions](../plugins/review-relay/README.md#end-to-end-test). Run them before each Review Relay release and after
each Paseo update: they are the checks most likely to catch a change in Paseo that the unit tests cannot see.

## Versions and changelogs

Each plugin's version in `plugins/<id>/package.json` is its only version authority. Versions use Semantic Versioning,
and plugins release independently. While a plugin is at 0.x, a minor release adds features and may change behaviour or
settings, or raise the minimum Paseo version; the changelog says so. A patch release contains fixes only.

Each pull request that changes a plugin's behaviour adds a line under `Unreleased` in `plugins/<id>/CHANGELOG.md`.
Repository-only changes need no entry.

## Design decisions

A pull request that makes a design decision with real alternatives adds an architecture decision record under
`dev/docs/<id>/adr/`, and keeps the plugin's design document current. The format and the rules for superseding a record
are in [dev/docs/README.md](docs/README.md#architecture-decision-records).

## Commit messages

Commit subjects and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).
Start with one of these types, an optional scope in parentheses, and an optional `!` for a breaking change:

| Type | Use for |
| --- | --- |
| `docs` | Documentation, plans, and contributor guidance |
| `feat` | New plugin features |
| `fix` | Bug fixes |
| `refactor` | Code restructuring without a behavior change |
| `test` | Test changes |
| `ci` | Workflows under `.github/` |
| `build`, `chore`, `perf`, `revert`, `style` | As defined by the convention |

Use the affected plugin's ID as the scope, for example `feat(review-relay): …` or `fix(claude-enhancements): …`.
Repository-wide changes need no scope, for example `docs: separate contributor and user documentation`. Use `!` only for
an actual breaking change and explain it in the commit body.

Earlier history is not rewritten. Pull requests are squash-merged, so the pull request title becomes the subject on
`main`. The `Commit messages` workflow checks each pull request's title and the subject of each of its commits, except
merge commits.

## Release

Each plugin is released on its own:

1. Raise `version` in the plugin's `package.json`, and run `npm install` at the root so `package-lock.json` follows.
2. Move the plugin's `Unreleased` changelog entries into a dated section for the new version.
3. Run `npm run check`. For review-relay, also run its [end-to-end
   test](../plugins/review-relay/README.md#end-to-end-test).
4. Open a pull request; it is squash-merged.
5. Fetch and switch to the merge commit, then run `npm run release:check -- <id>`.
6. Create and push an annotated `<id>-v<version>` tag on that commit.
7. Run `npm run release:check -- <id> --tag`.

Never move a pushed tag. There are no GitHub releases.
