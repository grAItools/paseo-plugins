# Development documentation

This folder is for people and agents who change the plugins. What a plugin does for its users is in its `README.md` and
`OVERVIEW.md` under `plugins/<id>/`.

| Plugin | Documents |
| --- | --- |
| Claude Enhancements | [claude-enhancements/](claude-enhancements/README.md) |
| Review Relay | [review-relay/](review-relay/README.md) |

Each plugin's folder has a `README.md` that lists its documents, an `adr/` folder of architecture decision records, and
topic documents: the current design, the facts it relies on, its tests and its history. Give each topic one home and
link to it rather than copying it.

## Architecture decision records

An ADR records one decision: what called for it, what was chosen, what was turned down, and what follows from it. The
design documents say how a plugin works now; ADRs say why.

- Name the file `adr/NNNN-short-title.md`, numbered per plugin in the order the decisions were made, and add it to the
  list in the plugin's `README.md`.
- Write a new ADR for each design decision that has real alternatives, in the same pull request as the change. Ordinary
  fixes need none.
- Once an ADR is accepted, change only its status, its links and plain mistakes. A decision that is reversed gets a new
  ADR, and the old one becomes "Superseded by NNNN". One that changes part of an earlier decision says so in its
  context, and the earlier one gets an "Amended by NNNN" line.
- Statuses: Proposed, Accepted, Accepted (not built yet), Superseded by NNNN.

Template:

```markdown
# NNNN. A short statement of the decision

- Status: Accepted
- Date: YYYY-MM-DD (the plugin version that shipped it)

## Context

What forced a decision: the problem, the constraints, and the facts it rests on.

## Decision

What was chosen, stated so it can be checked against the code.

## Alternatives

The options turned down, each with the reason. Leave the section out when there were none.

## Consequences

What follows: costs, limits, and what later work must keep in mind.
```
