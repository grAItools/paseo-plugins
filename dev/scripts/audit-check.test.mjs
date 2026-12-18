import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAudit, reportedAdvisories } from "./audit-check.mjs";

const advisory = (id, name) => ({ source: 1, name, title: `${name} issue`, severity: "moderate", url: `https://github.com/advisories/${id}` });
const report = {
  vulnerabilities: {
    semver: { via: [advisory("GHSA-aaaa", "semver")] },
    "@getpaseo/protocol": { via: ["semver"] },
    glob: { via: [advisory("GHSA-bbbb", "glob"), advisory("GHSA-aaaa", "semver")] },
  },
};

test("advisories are collected once each, ignoring the packages that only pull them in", () => {
  assert.deepEqual(reportedAdvisories(report).map((a) => a.id).sort(), ["GHSA-aaaa", "GHSA-bbbb"]);
});

test("an empty report passes", () => {
  const result = checkAudit({ vulnerabilities: {} }, { advisories: [] }, "2026-12-18");
  assert.deepEqual(result.errors, []);
});

test("an advisory missing from the allowlist fails", () => {
  const result = checkAudit(report, { advisories: [{ id: "GHSA-aaaa", reviewBy: "2027-01-01" }] }, "2026-12-18");
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /not triaged: GHSA-bbbb/);
});

test("a triage past its review date fails, and one due today passes", () => {
  const allowlist = { advisories: [{ id: "GHSA-aaaa", reviewBy: "2026-12-17" }, { id: "GHSA-bbbb", reviewBy: "2026-12-18" }] };
  const result = checkAudit(report, allowlist, "2026-12-18");
  assert.deepEqual(result.errors.length, 1);
  assert.match(result.errors[0], /expired on 2026-12-17: GHSA-aaaa/);
});

test("an entry without a review date fails", () => {
  const allowlist = { advisories: [{ id: "GHSA-aaaa" }, { id: "GHSA-bbbb", reviewBy: "2027-01-01" }] };
  assert.equal(checkAudit(report, allowlist, "2026-12-18").errors.length, 1);
});

test("an allowlisted advisory no longer reported only warns", () => {
  const allowlist = { advisories: [{ id: "GHSA-gone", reviewBy: "2027-01-01" }] };
  const result = checkAudit({ vulnerabilities: {} }, allowlist, "2026-12-18");
  assert.deepEqual(result.errors, []);
  assert.match(result.warnings[0], /GHSA-gone/);
});
