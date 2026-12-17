# paseo-plugins

Plugins for [Paseo](https://paseo.sh).

| Plugin | What it does |
|---|---|
| [claude-enhancements](plugins/claude-enhancements) | Can label Claude Code sessions as Paseo, and pause Claude agents before the usage limit |
| [review-relay](plugins/review-relay) | Sends review comments written in VS Code or the Review Relay viewer to a Paseo agent, which answers them in place |

## Install

Each plugin is a folder below `plugins/`, named after its plugin ID, and has its own tags, `<id>-v<version>`:

```bash
paseo plugin install git:grAItools/paseo-plugins:plugins/<id> --ref <id>-v<version>
paseo plugin update <id> --ref <id>-v<version>
```

A plain `paseo plugin update <id>` follows the latest commit on `main`, whichever plugin that commit changed.

## Develop

```bash
npm ci
npm run typecheck
npm test
```

The plugins are npm workspaces with one lock file at the root and a shared `tsconfig.base.json`. A plugin must be
self-contained: Paseo's compiler rejects relative imports from outside its folder.

A plugin with runtime dependencies needs a `build` step in its `paseo-plugin.json`, since Paseo installs none by itself:
`"build": [["npm", "ci", "--omit=dev", "--ignore-scripts"]]`.

To add a plugin:

1. Create it with `paseo plugin init plugins/<id>`.
2. Replace its `tsconfig.json` with one like the other plugins', which extends `../../tsconfig.base.json`, and give its
   `package.json` the `typecheck` and `test` scripts.
3. Run `npm install` at the root and commit `package-lock.json`; `npm ci` fails without it.
4. Add a row to the table above.

## Release

Each plugin is released on its own:

1. Raise `version` in the plugin's `package.json`, and run `npm install` at the root so `package-lock.json` follows.
2. Run `npm run typecheck` and `npm test`. For review-relay, also run its [end-to-end test](plugins/review-relay/README.md#end-to-end-test).
3. Open a pull request; it is squash-merged.
4. Tag the merge commit with an annotated tag `<id>-v<version>` and push the tag. There are no GitHub releases.

After updating Paseo, run review-relay's end-to-end test again: it is the check most likely to catch a change in
Paseo that the unit tests can't see.

Before 2026-12-02 this repository was `paseo-claude-enhancements`, with that plugin at its root. An install from then
cannot update past the move: remove it, which deletes its settings, and install it again from the new source.
