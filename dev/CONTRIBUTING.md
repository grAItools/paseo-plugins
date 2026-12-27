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
CI runs `npm run check` on Linux and on macOS for every pull request and push to `main`. Only the Linux job, `check`, is
a required check; a pull request should not be merged while the macOS one fails.
`validate-plugins` checks:

- manifest and package identity and the shared lock entry;
- required documents, the current-version changelog section, entrypoints and the plugin-root layout;
- the `typecheck`, `test` and `coverage` scripts, package `files` entries, build steps for runtime dependencies and
  import boundaries.

## Test coverage

`npm run coverage` runs each plugin's tests with Node's built-in coverage (`--experimental-test-coverage`, still
experimental in Node 24) and prints a table per plugin. CI runs it as the `coverage` job, which is not a required
check. It is a report, not a gate: no threshold fails it, and a falling number is a reason to look, not to block.

The table lists only the files the tests load. The entries (`index.server.ts`, `index.client.tsx`), the client UI in
`.tsx` files, and modules no test imports or that are imported only for their types are missing, so "all files" is not
the coverage of the whole plugin. The opt-in Review Relay real-binary test, which also exercises `watcher.ts`, does
not run under coverage.

Baseline on 2026-12-19, from CI on Node 24.24.0, for the plugin sources at commit 30ffe1b:

| Plugin | Lines | Branches | Functions | Source files no test loads |
| --- | --- | --- | --- | --- |
| claude-enhancements | 91.46% | 92.87% | 91.49% | `index.*`, `client/settings-screen.tsx`, `shared/guard.ts` |
| review-relay | 95.41% | 84.96% | 91.11% | `index.*`, `client/*.tsx`, `client/web.ts` |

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
   `package.json`, set `"private": true` and the root's `license`, and add the `typecheck`, `test` and `coverage`
   scripts.
3. Add a `CHANGELOG.md` like the other plugins', with an `Unreleased` section and a dated section for its first version.
4. Run `npm install` at the root and commit `package-lock.json`; `npm ci` fails without it.
5. Add `dev/docs/<id>/README.md`, with an empty list of decision records, and list the plugin in
   [dev/docs/README.md](docs/README.md). Its decision records go in `dev/docs/<id>/adr/`.
6. Add the plugin to the table in the root `README.md`, and run `npm run check`.

## Supported platforms

The plugins support Linux and macOS, and CI tests both. CI's macOS runners are Apple silicon, so Intel Macs are not
tested. Review Relay's download also pins Windows builds, and its code handles `.exe` names, but nothing tests Windows.

## Review Relay real-binary test

`REVIEW_RELAY_INTEGRATION=1 npm test` also runs Review Relay's opt-in test against the real `review-relay`: the one in
`REVIEW_RELAY_BINARY` when set, otherwise the release pinned in `server/pin.ts`, downloaded from GitHub through the
plugin's own installer into a temporary folder. CI runs it on Linux and macOS for every pull request, as the
`real binary` jobs. They are not required checks, but a pull request that bumps the pin should not be merged while
they fail.

## Review Relay end-to-end tests

Review Relay's daemon and UI end-to-end tests run by hand, not as part of `npm test`. Follow the [Review Relay
instructions](../plugins/review-relay/README.md#end-to-end-test). Run them before merging a
change to its behaviour, before each Review Relay release and after each Paseo update: they are the checks most likely
to catch a change in Paseo that the unit tests cannot see.

## Every commit on main is a version

Paseo has no notion of this repository's releases. For a plugin installed from Git, its update check compares the
installed commit with the head of the default branch, and offers an update when they differ. It does not read the tags,
the version in `package.json` or which folder a commit changed, and it does not keep the `--ref` used to install.
Checked on 2026-12-26 in Paseo 0.22.4 (`plugins/managed-source.js` in the daemon) and in
[its documentation](https://paseo.sh/docs/reference/plugins.md#plugin-sources).

So each commit on `main`, even one that changes only documentation or the other plugin, is offered to the users of every
plugin, and they get it as soon as they update without `--ref`. This is accepted: npm packages, Paseo's plugin registry
or one repository per plugin would give each plugin its own updates, but were turned down for now.

What follows for every pull request:

- It is squash-merged, always. Its intermediate commits, which may not work, never reach `main`.
- It leaves every plugin fully working on its own. Split a large change so that each part works without the next one.
- It passes its checks before the merge, not only before the release, including Review Relay's end-to-end tests when
  that plugin's behaviour changes.
- If something broken reaches `main`, revert or fix it at once: it is already being offered as an update.

A tag marks a version that is announced in the changelog and can be installed by name. It does not hold back what is on
`main`.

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

## Dependencies

The plugins have no runtime dependencies: Paseo supplies `@getpaseo/plugin`, React and React Native, and installs
nothing. Every package in `package-lock.json` is a dev dependency, used for types and tests.

- Dependabot opens grouped pull requests each week for npm and for GitHub Actions, for releases at least 7 days old.
  They are reviewed and merged like any other pull request, never automatically. A dependency update needs no
  changelog entry or release unless it changes what a plugin does.
- Dependabot leaves `@getpaseo/*`, `react` and `react-native` alone. Each plugin's SDK version matches the Paseo version
  in its `requirements.paseo`; move them together, by hand. It also offers no major updates of `@types/node`, which
  follows the Node version in Prerequisites, or of TypeScript, which gets a pull request of its own.
- The `audit` workflow runs `npm run audit:check` on pushes to `main`, every Monday, and on pull requests that change a
  `package.json`, the lock file or the allowlist. It fails on any advisory that
  [dev/audit-allowlist.json](audit-allowlist.json) does not list, or lists past its `reviewBy` date. To triage an
  advisory, add it there with the reason it does not affect the plugins and a review date at most three months away,
  or fix it. Remove an entry once the advisory is no longer reported.

## Workflows

The `workflows` workflow runs [actionlint](https://github.com/rhysd/actionlint) and [zizmor](https://docs.zizmor.sh/) on
pull requests and pushes to `main` that change `.github/`. It is not a required check, because it runs only for those
changes; a pull request that changes `.github/` should not be merged while it fails. Dependabot updates the actions it
uses, but not actionlint and zizmor: both are release binaries pinned in the workflow by version and SHA-256, and are
bumped by hand. Pin every action by its full commit SHA, with the version in a comment, and check out with
`persist-credentials: false`.

## Security

Vulnerability reports go through GitHub's private reporting, as [.github/SECURITY.md](../.github/SECURITY.md) says. Fix
them in the advisory's temporary private fork, then release the affected plugin as a patch.

## Repository settings

These are set on GitHub, not in files. Change them only together with this section.

- Pull requests can only be squash-merged, with the pull request title as the subject. Both the repository settings and
  the `main` ruleset enforce it; [every commit on `main` is a version](#every-commit-on-main-is-a-version).
- `main` cannot be pushed to directly, force-pushed or deleted. A pull request needs the `check` and
  `conventional commits` checks to pass, on a branch that is up to date with `main`, so what was tested is what
  lands. When `main` has moved, update the branch first (`gh pr update-branch`); the checks run again. No approval is
  required. The macOS, real-binary and coverage jobs are not required.
- Tags matching `*-v*` cannot be moved or deleted, by anyone, and only repository admins can create them.
- Private vulnerability reporting and Dependabot alerts are on.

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
4. Open a pull request, filling in the template; it is squash-merged.
5. Fetch and switch to the merge commit, then run `npm run release:check -- <id>`. Check that the `check` and `audit`
   workflows passed on that commit.
6. Create and push an annotated `<id>-v<version>` tag on that commit.
7. Run `npm run release:check -- <id> --tag`.

Never move a pushed tag; the repository's tag rules refuse it. There are no GitHub releases.
