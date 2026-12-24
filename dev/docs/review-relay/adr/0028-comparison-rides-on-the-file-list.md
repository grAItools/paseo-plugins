# 0028. Name the compared branches above the pane, read with each file list

- Status: Accepted
- Date: 2026-12-24 (unreleased)

## Context

The pane's branch view shows `git diff --merge-base <target>` against the files on disk, where Review Relay picks the
target itself: the default branch of a remote named `upstream`, then of `origin`, then local `main` or `master`. Its
page names that only in the document title, which a frame does not show. A user could not tell what they were reviewing,
and a stacked branch or a target that was not fetched showed other commits as the branch's own without a hint.

Review Relay's `GET /v1/files` answer names the target and the merge base, resolved again on each request. The page
asks for it every 1.5 seconds. It does not name the checked-out branch.

## Decision

The panel shows one line above the frame, target left and source right as on a GitHub pull request:
`origin/main ← feature`, then `3 commits + uncommitted changes since 2c0c911`. The commit is the merge base, where the
diff starts, not the target's tip.

The server adds `comparison` to its answer to the page's own `GET /v1/files`. The target comes from that answer; the
source from `git status`, without optional locks so it never blocks an agent's git command; the count from
`git rev-list`, run again only when the range moves.

The file list waits at most 300 ms for git, since `git status` took 1.6 s in a repository of about 10,000 files. After
that it goes out with the last comparison, or none before the first; one read runs per root at a time, and a later poll
carries its answer. If git fails, `comparison` is null, which hides the line.

## Alternatives

- **A separate RPC the panel polls.** Rejected: a second timer and a second file list per tick, and the line could
  disagree with the files below it.
- **Work out the target in the plugin.** Rejected: a copy of Review Relay's detection can drift from the diff shown.
- **Draw the line inside the viewer's page.** Rejected: the page is the binary's own (ADR 0019).

## Consequences

- An open branch pane runs one more `git status` per poll, and in a large repository the line can trail the file list by
  a poll or two.
- The line shows the target but does not fetch it or let the user change it.
- The browser-tab fallback has no such line.
