# 0029. Review a part of the branch by overriding the diff per request

- Status: Accepted
- Date: 2026-12-24 (unreleased)

## Context

The pane's branch view always showed everything since the merge base. After an agent adds two commits to a branch
already reviewed, the user wants to see those two, as GitHub's commit filter allows.

Measured on Review Relay 0.12.0, and read in the source of 0.11.0, the oldest supported version:

- `/v1/files`, `/v1/view` and `/v1/reviewed` take `args`, a JSON array that replaces the viewer's own diff arguments for
  that request. One commit compares with the files on disk, untracked ones included; two compare with each other.
- `args` reach `git diff` as they are: `["--output=<path>"]` writes that file. The pane's bridge matched paths without
  their query, so in 0.5.0 a page could send them.
- Reviewed marks are kept per `args`.
- A comment stores a path and a line of the file on disk, and no commit. Drawn on, or written from, an older version of
  the file, it lands on another line.

## Decision

**Choose commits** in the pane opens a picker: all changes, the uncommitted ones only, or commits. One press on a commit
shows everything from it up to now; a second press, on the same or a newer commit, ends the range there.

The panel holds the choice and sends it as `range: { base, head }` with each request: what came after `base`, up to
`head`, or up to the files on disk when `head` is null. `base` is the parent of the oldest picked commit, so a range up
to now survives an amend of that commit. The server accepts only full commit ids, or `HEAD` as the base, and builds
`args` from them. It refuses any query key from the page but `path` and `full`, the two it uses.

A range that ends at an older commit is read-only. The server hides the comments and answers writes of comments with
409, which the page shows in its error bar. Reviewed marks, the layout and the overall comment name no line and still
work.

Changing the range reloads the page. The choice outlives reloads and viewer restarts, but not the pane.

The list follows first parents since the merge base, newest first, at most 200 commits, and is read each time the picker
opens. When a rebase drops the picked commits, the line above the pane says so and the diff stays.

## Alternatives

- **One viewer process per range.** Rejected: a process and a lease for each choice, for what one query does.
- **Comments on older commits.** Not possible without a commit in Review Relay's comments.
- **Go back to all changes when the picked commits are gone.** Rejected: agents rebase while the user reads, and the
  diff would change under them without a word.
- **Refuse only `args` and `scope` from the page.** Rejected: it holds only while Node and Go read a query the same way.

## Consequences

- A range that starts before a merge of the target includes what the merge brought in, and its commit count, which
  counts merged commits, can exceed the number of commits picked.
- The page still offers its composer on older commits. The text stays in it when the 409 comes back, but changing the
  range reloads the page and drops any comment not yet submitted.
- The browser-tab fallback has no picker.
