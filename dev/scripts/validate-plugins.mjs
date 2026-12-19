import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const CLIENT_ENTRY = "index.client.tsx";
const SERVER_ENTRY = "index.server.ts";
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[\da-z-]*[a-z-][\da-z-]*)(?:\.(?:0|[1-9]\d*|[\da-z-]*[a-z-][\da-z-]*))*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;

function displayPath(root, file) {
  return path.relative(root, file) || ".";
}

function readJson(file, root, problems) {
  const display = displayPath(root, file);
  if (!existsSync(file)) {
    problems.push(`${display}: file is missing`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    problems.push(`${display}: invalid JSON (${error.message})`);
    return null;
  }
}

export function listPluginIds(root) {
  const pluginsDir = path.join(root, "plugins");
  if (!existsSync(pluginsDir)) return [];
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function isWithin(parent, candidate) {
  return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
}

function packageFileExists(pluginDir, entry) {
  const file = path.resolve(pluginDir, entry);
  if (existsSync(file) || /[*?[\]{}]/.test(path.basename(entry))) return true;
  if ([".ts", ".tsx"].includes(path.extname(entry))) {
    const alternative = file.slice(0, -path.extname(entry).length) + (path.extname(entry) === ".ts" ? ".tsx" : ".ts");
    return existsSync(alternative);
  }
  return false;
}

function sourceFiles(pluginDir) {
  const files = [];
  if (existsSync(path.join(pluginDir, CLIENT_ENTRY))) {
    files.push({ file: path.join(pluginDir, CLIENT_ENTRY), side: "client" });
  }
  if (existsSync(path.join(pluginDir, SERVER_ENTRY))) {
    files.push({ file: path.join(pluginDir, SERVER_ENTRY), side: "server" });
  }

  for (const side of ["client", "server", "shared"]) {
    const directory = path.join(pluginDir, side);
    if (!existsSync(directory)) continue;
    const pending = [directory];
    while (pending.length > 0) {
      const current = pending.pop();
      const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const file = path.join(current, entry.name);
        if (entry.isDirectory()) pending.push(file);
        if (!entry.isFile() || entry.name.includes(".test.") || !CODE_EXTENSIONS.has(path.extname(entry.name))) {
          continue;
        }
        files.push({ file, side });
      }
    }
  }
  return files;
}

function importSpecifiers(text) {
  const specifiers = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?[^;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) specifiers.push(match[1]);
  }
  return specifiers;
}

function checkImports(pluginDir, root, problems) {
  for (const { file, side } of sourceFiles(pluginDir)) {
    const display = displayPath(root, file);
    for (const specifier of importSpecifiers(readFileSync(file, "utf8"))) {
      const relative = /^\.\.?(?:\/|$)/.test(specifier);
      const resolved = relative ? path.resolve(path.dirname(file), specifier) : null;
      if (resolved !== null && !isWithin(pluginDir, resolved)) {
        problems.push(`${display}: relative import "${specifier}" resolves outside the plugin`);
      }
      if (side === "client" && specifier.startsWith("node:")) {
        problems.push(`${display}: client code cannot import Node module "${specifier}"`);
      }
      if (resolved !== null && side !== "server" && isWithin(path.join(pluginDir, "server"), resolved)) {
        problems.push(`${display}: ${side} code cannot import from server/`);
      }
      if (resolved !== null && side !== "client" && isWithin(path.join(pluginDir, "client"), resolved)) {
        problems.push(`${display}: ${side} code cannot import from client/`);
      }
      if (side === "server" && /^(?:react|react-native)(?:\/|$)/.test(specifier)) {
        problems.push(`${display}: server code cannot import "${specifier}"`);
      }
    }
  }
}

export function validatePlugins(root, onlyId) {
  const problems = [];
  const availableIds = listPluginIds(root);
  if (onlyId !== undefined && !availableIds.includes(onlyId)) {
    return [`Unknown plugin "${onlyId}" under ${path.join(root, "plugins")}`];
  }
  const ids = onlyId === undefined ? availableIds : [onlyId];
  const rootPackage = readJson(path.join(root, "package.json"), root, problems);
  const lock = readJson(path.join(root, "package-lock.json"), root, problems);

  for (const id of ids) {
    const pluginDir = path.join(root, "plugins", id);
    const manifest = readJson(path.join(pluginDir, "paseo-plugin.json"), root, problems);
    const packageJson = readJson(path.join(pluginDir, "package.json"), root, problems);
    const display = `plugins/${id}`;

    if (manifest !== null) {
      if (manifest.id !== id) problems.push(`${display}: manifest id does not match the directory name`);
      if (typeof manifest.requirements?.paseo !== "string" || manifest.requirements.paseo.length === 0) {
        problems.push(`${display}: manifest has no requirements.paseo`);
      }
    }

    const version = typeof packageJson?.version === "string" ? packageJson.version : null;
    if (packageJson !== null) {
      if (packageJson.private !== true) problems.push(`${display}: package.json private must be true`);
      if (packageJson.license !== rootPackage?.license) {
        problems.push(`${display}: package.json license does not match the root package`);
      }
      if (version === null || !SEMVER.test(version)) problems.push(`${display}: package.json version is not SemVer`);
      for (const script of ["typecheck", "test", "coverage"]) {
        if (typeof packageJson.scripts?.[script] !== "string" || packageJson.scripts[script].length === 0) {
          problems.push(`${display}: package.json has no ${script} script`);
        }
      }
      if (Array.isArray(packageJson.files)) {
        for (const entry of packageJson.files) {
          if (typeof entry === "string" && !packageFileExists(pluginDir, entry)) {
            problems.push(`${display}: package.json files entry "${entry}" does not exist`);
          }
        }
      }
      if (Object.keys(packageJson.dependencies ?? {}).length > 0) {
        if (!Array.isArray(manifest?.build) || manifest.build.length === 0) {
          problems.push(`${display}: runtime dependencies require a manifest build step`);
        }
      }
    }

    const lockVersion = lock?.packages?.[`plugins/${id}`]?.version;
    if (lockVersion !== version) {
      problems.push(`${display}: lock version ${JSON.stringify(lockVersion)} does not match ${JSON.stringify(version)}`);
    }

    for (const file of ["README.md", "OVERVIEW.md", "CHANGELOG.md"]) {
      if (!existsSync(path.join(pluginDir, file))) problems.push(`${display}/${file}: file is missing`);
    }
    const changelogPath = path.join(pluginDir, "CHANGELOG.md");
    if (existsSync(changelogPath)) {
      const changelog = readFileSync(changelogPath, "utf8");
      if (!/^## \[Unreleased\]$/m.test(changelog)) problems.push(`${display}: changelog has no Unreleased section`);
      const escapedVersion = version?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const versionHeading = escapedVersion
        ? new RegExp(`^## \\[${escapedVersion}\\] - \\d{4}-\\d{2}-\\d{2}$`, "m")
        : null;
      if (versionHeading === null || !versionHeading.test(changelog)) {
        problems.push(`${display}: changelog has no dated section for version ${JSON.stringify(version)}`);
      }
    }

    const hasEntry = [CLIENT_ENTRY, SERVER_ENTRY].some((entry) => existsSync(path.join(pluginDir, entry)));
    if (!hasEntry) problems.push(`${display}: at least one client or server entry is required`);
    for (const entry of readdirSync(pluginDir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        CODE_EXTENSIONS.has(path.extname(entry.name)) &&
        entry.name !== CLIENT_ENTRY &&
        entry.name !== SERVER_ENTRY
      ) {
        problems.push(`${display}/${entry.name}: code modules are not allowed in the plugin root`);
      }
    }

    checkImports(pluginDir, root, problems);
  }
  return problems;
}

function main() {
  const root = REPO_ROOT;
  const problems = validatePlugins(root);
  if (problems.length > 0) {
    console.error(problems.map((problem) => `- ${problem}`).join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log(`Validated ${listPluginIds(root).length} plugins: no problems found.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
