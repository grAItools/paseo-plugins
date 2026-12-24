import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { branchCommits, Comparisons, parseStatus, targetOf } from "./comparison.ts";

const OID = "2c0c91199e9aa9911cd60bf142c096a60c100638";

test("the target is the base of a file list, and nothing else passes for one", () => {
  assert.deepEqual(targetOf({ files: [], diff: { args: [], base: { name: "origin/main", commit: OID } } }), {
    name: "origin/main",
    commit: OID,
  });
  const none = [
    null,
    "text",
    { error: "a failure" },
    { files: [], diff: null },
    { diff: { base: null } },
    { diff: { base: { name: "main" } } },
    { diff: { base: { name: "main", commit: "--output=x" } } },
  ];
  for (const body of none) assert.equal(targetOf(body), null, JSON.stringify(body));
});

test("a branch without commits has no source", () => {
  assert.equal(parseStatus("# branch.oid (initial)\n# branch.head main\n? a.txt\n"), null);
});

/** A repository on `feature`, two commits past `main`, with a clean work tree. */
async function repository(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "review-relay-comparison-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  git("checkout", "-qb", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("checkout", "-qb", "feature");
  git("commit", "-q", "--allow-empty", "-m", "one");
  git("commit", "-q", "--allow-empty", "-m", "two");
  return { root, git, target: { name: "main", commit: git("rev-parse", "main") } };
}

test("a real branch is compared by name, commits and uncommitted work", async (t) => {
  const { root, git, target } = await repository(t);
  const comparisons = new Comparisons(undefined, 10_000);
  const read = async () => {
    const comparison = await comparisons.read(root, target);
    assert.ok(comparison);
    return comparison;
  };
  const commit = git("rev-parse", "HEAD");
  assert.deepEqual(await read(), { target, source: { branch: "feature", commit, uncommitted: false }, commits: 2, gone: false });

  // An untracked file counts, as it does in the viewer's list; committing it moves the count.
  await writeFile(path.join(root, "new.txt"), "new\n");
  assert.equal((await read()).source.uncommitted, true);
  git("add", "new.txt");
  assert.equal((await read()).source.uncommitted, true);
  git("commit", "-qm", "three");
  const after = await read();
  assert.equal(after.source.uncommitted, false);
  assert.equal(after.commits, 3);

  git("checkout", "-q", "--detach");
  assert.equal((await read()).source.branch, null);
});

test("a range compares from its base, and tells when a rebase dropped it", async (t) => {
  const { root, git, target } = await repository(t);
  const comparisons = new Comparisons(undefined, 10_000);
  const [one, two] = [git("rev-parse", "HEAD~1"), git("rev-parse", "HEAD")];
  await writeFile(path.join(root, "new.txt"), "new\n");
  const read = async (base: string, head: string | null) => {
    const comparison = await comparisons.read(root, target, { base, head });
    assert.ok(comparison);
    assert.equal(comparison.target.name, "main");
    return { from: comparison.target.commit, commits: comparison.commits, gone: comparison.gone };
  };
  assert.deepEqual(await read(one, null), { from: one, commits: 1, gone: false });
  assert.deepEqual(await read("HEAD", null), { from: two, commits: 0, gone: false });
  assert.deepEqual(await read(target.commit, one), { from: target.commit, commits: 1, gone: false });

  // Amending the last commit leaves what came before it on the branch, but not the commit itself.
  git("commit", "-q", "--amend", "--allow-empty", "-m", "two, amended");
  assert.equal((await read(one, null)).gone, false);
  assert.equal((await read(one, two)).gone, true);
  assert.equal((await read(two, null)).gone, true);
});

test("the branch's commits are listed newest first, with the parent a range starts from", async (t) => {
  const { root, git, target } = await repository(t);
  // Commits merged in from another branch come as the one merge.
  git("checkout", "-qb", "side", "main");
  git("commit", "-q", "--allow-empty", "-m", "side work");
  git("checkout", "-q", "feature");
  git("merge", "-q", "--no-ff", "-m", "merge side", "side");
  // A signature check would print lines of its own into the list.
  git("config", "log.showSignature", "true");
  const { commits, more } = await branchCommits(root, target.commit);
  assert.equal(more, false);
  assert.deepEqual(commits.map(({ subject }) => subject), ["merge side", "two", "one"]);
  assert.deepEqual(commits.map(({ parent }) => parent), [commits[1]!.commit, commits[2]!.commit, target.commit]);
  assert.ok(!Number.isNaN(Date.parse(commits[0]!.date)));

  const capped = await branchCommits(root, target.commit, undefined, 2);
  assert.deepEqual([capped.commits.length, capped.more], [2, true]);
  assert.deepEqual(await branchCommits(root, git("rev-parse", "HEAD")), { commits: [], more: false });
});

const TARGET = { name: "main", commit: OID };
const status = (commit: string, change = "") => `# branch.oid ${commit}\n# branch.head feature\n${change}`;

test("commits are counted again only when the range moves", async () => {
  let printed = status("b".repeat(40));
  let counts = 0;
  const comparisons = new Comparisons(async (_root, args) => {
    if (args[0] !== "rev-list") return printed;
    counts += 1;
    return "2\n";
  }, 10_000);
  await comparisons.read("/repo", TARGET);
  printed = status("b".repeat(40), "? new.txt\n");
  assert.equal((await comparisons.read("/repo", TARGET))?.source.uncommitted, true);
  assert.equal(counts, 1);
  printed = status("c".repeat(40));
  await comparisons.read("/repo", TARGET);
  assert.equal(counts, 2);
  await comparisons.read("/repo", { ...TARGET, commit: "d".repeat(40) });
  assert.equal(counts, 3);
});

test("panes showing different ranges of one root do not get each other's answer", async () => {
  const comparisons = new Comparisons(async (_root, args) => (args[0] === "rev-list" ? "0\n" : status("b".repeat(40))), 10_000);
  const base = "c".repeat(40);
  const [all, part] = await Promise.all([
    comparisons.read("/repo", TARGET),
    comparisons.read("/repo", TARGET, { base, head: null }),
  ]);
  assert.deepEqual([all?.target.commit, part?.target.commit], [OID, base]);
});

test("a slow git delays no poll, runs once at a time, and its answer reaches a later poll", async () => {
  const waiting: ((stdout: string) => void)[] = [];
  const comparisons = new Comparisons(async (_root, args) => {
    if (args[0] === "rev-list") return "1\n";
    return new Promise<string>((resolve) => waiting.push(resolve));
  }, 5);
  assert.equal(await comparisons.read("/repo", TARGET), undefined);
  assert.equal(await comparisons.read("/repo", TARGET), undefined);
  assert.equal(waiting.length, 1, "the second poll joined the read under way");

  waiting[0]!(status("b".repeat(40)));
  await new Promise((resolve) => setImmediate(resolve));
  // The next read is slow too, so this poll gets the finished one.
  assert.equal((await comparisons.read("/repo", TARGET))?.commits, 1);
  assert.equal(waiting.length, 2);
});

test("a failed git rejects, and leaves no old answer for later polls", async () => {
  let answer: () => Promise<string> = async () => status("b".repeat(40));
  const comparisons = new Comparisons(async (_root, args) => (args[0] === "rev-list" ? "1\n" : answer()), 5);
  assert.ok(await comparisons.read("/repo", TARGET));
  answer = async () => Promise.reject(new Error("git is gone"));
  await assert.rejects(comparisons.read("/repo", TARGET), /git is gone/);
  answer = () => new Promise(() => undefined);
  assert.equal(await comparisons.read("/repo", TARGET), undefined);
});
