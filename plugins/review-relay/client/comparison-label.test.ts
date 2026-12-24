import assert from "node:assert/strict";
import test from "node:test";
import type { ViewerComparison } from "../shared/contracts.ts";
import { comparisonLabel, sameComparison } from "./comparison-label.ts";

const comparison = (source: Partial<ViewerComparison["source"]> = {}, commits = 3): ViewerComparison => ({
  target: { name: "origin/main", commit: "2c0c91199e9aa9911cd60bf142c096a60c100638" },
  source: { branch: "feat/x", commit: "292cf186e2522099a47a2fad1db33c439e881d60", uncommitted: false, ...source },
  commits,
  gone: false,
});

test("the label names target, source and what lies between", () => {
  assert.deepEqual(comparisonLabel(comparison({ uncommitted: true })), {
    target: "origin/main",
    source: "feat/x",
    detail: "3 commits + uncommitted changes since 2c0c911",
    spoken: "Comparing feat/x with origin/main: 3 commits + uncommitted changes since 2c0c911",
  });
});

test("the detail counts one commit, only uncommitted changes, and nothing", () => {
  assert.equal(comparisonLabel(comparison({}, 1)).detail, "1 commit since 2c0c911");
  assert.equal(comparisonLabel(comparison({ uncommitted: true }, 0)).detail, "uncommitted changes since 2c0c911");
  assert.equal(comparisonLabel(comparison({}, 0)).detail, "no changes since 2c0c911");
});

test("a detached HEAD shows its commit", () => {
  assert.equal(comparisonLabel(comparison({ branch: null })).source, "detached HEAD 292cf18");
});

test("a part of the branch says so, and older commits say what they lack", () => {
  const base = "2c0c91199e9aa9911cd60bf142c096a60c100638";
  const since = { base, head: null };
  const dirty = comparison({ uncommitted: true }, 2);
  assert.equal(comparisonLabel(dirty, since).detail, "only 2 commits + uncommitted changes since 2c0c911");
  assert.equal(
    comparisonLabel(dirty, { base, head: "d".repeat(40) }).detail,
    "only 2 commits since 2c0c911 up to ddddddd · read-only, comments hidden",
  );
  assert.equal(comparisonLabel(comparison({}, 0), { base: "HEAD", head: null }).detail, "no changes since 2c0c911");
  assert.equal(
    comparisonLabel({ ...comparison({}, 2), gone: true }, since).detail,
    "only 2 commits since 2c0c911 · no longer on this branch",
  );
});

test("only a different comparison counts as a change", () => {
  assert.ok(sameComparison(comparison(), comparison()));
  assert.ok(!sameComparison(comparison(), comparison({ uncommitted: true })));
  assert.ok(!sameComparison(comparison(), null));
});
