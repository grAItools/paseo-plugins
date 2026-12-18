import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listPluginIds, validatePlugins } from "./validate-plugins.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

function git(root, args) {
  try {
    return {
      ok: true,
      stdout: execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(),
    };
  } catch (error) {
    if (typeof error.status !== "number") throw error;
    return { ok: false, stdout: "", stderr: String(error.stderr).trim() };
  }
}

function pluginVersion(root, id) {
  try {
    const version = JSON.parse(readFileSync(path.join(root, "plugins", id, "package.json"), "utf8")).version;
    return typeof version === "string" && version.length > 0 ? version : null;
  } catch {
    return null;
  }
}

export function releaseCheck(root, id, { tag = false } = {}) {
  if (!listPluginIds(root).includes(id)) {
    return { tagName: null, problems: [`Unknown plugin "${id}" under ${path.join(root, "plugins")}`] };
  }

  const problems = validatePlugins(root, id);
  const version = pluginVersion(root, id);
  const tagName = version === null ? `${id}-v<unknown>` : `${id}-v${version}`;

  const status = git(root, ["status", "--porcelain"]);
  if (!status.ok) problems.push("Could not check whether the working tree is dirty");
  if (status.ok && status.stdout.length > 0) problems.push("The working tree is dirty");

  if (!tag && version !== null) {
    const ancestry = git(root, ["merge-base", "--is-ancestor", "HEAD", "origin/main"]);
    if (!ancestry.ok) problems.push("HEAD is not on origin/main");
    if (git(root, ["cat-file", "-e", `refs/tags/${tagName}`]).ok) {
      problems.push(`Tag ${tagName} already exists`);
    }
  }

  if (tag && version !== null) {
    if (!git(root, ["cat-file", "-e", `refs/tags/${tagName}`]).ok) {
      problems.push(`Tag ${tagName} does not exist`);
    } else {
      const tagType = git(root, ["cat-file", "-t", `refs/tags/${tagName}`]);
      if (!tagType.ok || tagType.stdout !== "tag") problems.push(`Tag ${tagName} is not annotated`);
      const head = git(root, ["rev-parse", "--verify", "HEAD"]);
      const tagged = git(root, ["rev-parse", "--verify", `${tagName}^{commit}`]);
      if (!head.ok || !tagged.ok || head.stdout !== tagged.stdout) {
        problems.push(`Tag ${tagName} does not point at HEAD`);
      }
    }
  }

  return { tagName, problems };
}

function main(args) {
  if (args.length < 1 || args.length > 2 || (args.length === 2 && args[1] !== "--tag")) {
    console.error("Usage: node dev/scripts/release-check.mjs <id> [--tag]");
    process.exitCode = 1;
    return;
  }
  const [id] = args;
  const tag = args[1] === "--tag";
  const result = releaseCheck(REPO_ROOT, id, { tag });
  if (result.problems.length > 0) {
    console.error(`Release check failed for ${result.tagName ?? id}:`);
    console.error(result.problems.map((problem) => `- ${problem}`).join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log(`Release checks passed for ${result.tagName} (${tag ? "tag" : "candidate"} mode).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
