#!/usr/bin/env node
// Runs `npm audit` on the lock file and fails on any advisory that dev/audit-allowlist.json does not list, or lists
// past its review date. Advisories listed but no longer reported only warn, so the entry can be removed.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The advisories in an `npm audit --json` report, one entry per advisory id. */
export function reportedAdvisories(report) {
  const found = new Map();
  for (const [pkg, vulnerability] of Object.entries(report.vulnerabilities ?? {})) {
    for (const via of vulnerability.via ?? []) {
      if (typeof via !== "object" || typeof via.url !== "string") continue;
      const id = via.url.split("/").pop();
      if (!found.has(id)) found.set(id, { id, package: via.name ?? pkg, severity: via.severity, title: via.title });
    }
  }
  return [...found.values()];
}

/** Compares a report with the allowlist on a given day (YYYY-MM-DD). */
export function checkAudit(report, allowlist, today) {
  const allowed = new Map((allowlist.advisories ?? []).map((entry) => [entry.id, entry]));
  const reported = reportedAdvisories(report);
  const errors = [];
  const warnings = [];
  for (const advisory of reported) {
    const entry = allowed.get(advisory.id);
    const label = `${advisory.id} (${advisory.package}, ${advisory.severity}): ${advisory.title}`;
    if (!entry) errors.push(`not triaged: ${label}`);
    else if (!(typeof entry.reviewBy === "string" && entry.reviewBy >= today)) {
      errors.push(`triage expired on ${entry.reviewBy}: ${label}`);
    }
  }
  const reportedIds = new Set(reported.map((advisory) => advisory.id));
  for (const entry of allowed.values()) {
    if (!reportedIds.has(entry.id)) warnings.push(`no longer reported, remove it from the allowlist: ${entry.id}`);
  }
  return { reported, errors, warnings };
}

function main() {
  const root = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
  let output;
  try {
    output = execFileSync("npm", ["audit", "--json"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  } catch (error) {
    // npm audit exits non-zero when it finds anything; the report is still on stdout.
    if (typeof error.stdout !== "string" || error.stdout === "") throw error;
    output = error.stdout;
  }
  const report = JSON.parse(output);
  if (report.error) throw new Error(`npm audit failed: ${JSON.stringify(report.error)}`);
  const allowlist = JSON.parse(readFileSync(join(root, "dev", "audit-allowlist.json"), "utf8"));
  const today = new Date().toISOString().slice(0, 10);
  const { reported, errors, warnings } = checkAudit(report, allowlist, today);
  for (const warning of warnings) console.log(`warning: ${warning}`);
  for (const error of errors) console.error(`error: ${error}`);
  const triaged = reported.length - errors.length;
  console.log(`npm audit: ${reported.length} advisories, ${triaged} triaged, ${errors.length} to triage.`);
  if (errors.length > 0) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
