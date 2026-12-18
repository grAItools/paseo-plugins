// Harness for the end-to-end tests: a temporary Paseo daemon in its own home, port and Review Relay
// folders, and cleanup that leaves nothing running. Plan: docs/plans/review-relay-e2e.md.
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO = path.resolve(PLUGIN_DIR, "..", "..");
const { createHostClient } = await import(
  path.join(REPO, "node_modules/@getpaseo/client/dist/node/index.js")
);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `check` until it returns a truthy value, or throws after `ms`. */
export async function until(what, check, ms, every = 500) {
  const end = performance.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (performance.now() >= end) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    await sleep(every);
  }
}

/** The CLI bundled in the running Paseo app: the only one that installs plugins. */
export function findPaseoCli() {
  const mounts = readdirSync("/tmp").filter((name) => name.startsWith(".mount_paseo"));
  let found = mounts.map((name) => `/tmp/${name}/resources/bin/paseo`).filter((file) => existsSync(file));
  // After an update the old mount can linger with nothing running from it: keep the running app's.
  if (found.length > 1) {
    const running = new Set();
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const exe = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0")[0];
        const mount = /^\/tmp\/(\.mount_paseo[^/]+)\/Paseo\.bin$/.exec(exe)?.[1];
        if (mount) running.add(mount);
      } catch {}
    }
    found = found.filter((file) => running.has(file.split("/")[2]));
  }
  if (found.length !== 1) throw new Error(`expected one running Paseo app mount, found ${found.length}`);
  return found[0];
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function procStat(pid) {
  try {
    const after = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return { ppid: Number(after[1]), start: after[19] };
  } catch {
    return null;
  }
}

/**
 * One test environment under a fresh temporary root T. Nothing outside T is written, and the
 * user's daemon is never addressed: every CLI call has --home, every client the test port.
 */
export class TestEnv {
  constructor() {
    this.cli = findPaseoCli(); // first: a failed lookup leaves no folder behind
    this.T = mkdtempSync(path.join(tmpdir(), "rr-e2e-"));
    this.home = path.join(this.T, "home");
    this.tmp = path.join(this.T, "tmp");
    this.config = path.join(this.T, "config");
    for (const dir of [this.home, this.tmp, this.config]) mkdirSync(dir);
    this.known = new Map(); // pid -> start time: the daemon and everything it started
    this.clients = [];
    this.daemon = null;
    this.listen = null;
    // What every process of the test gets: the daemon, and through it the plugin, watcher and
    // viewer; and each agent, through its creation env.
    this.agentEnv = { PASEO_HOME: this.home, TMPDIR: this.tmp, XDG_CONFIG_HOME: this.config };
    this.env = { ...process.env, ...this.agentEnv };
  }

  repo(name) {
    const dir = path.join(this.T, name);
    mkdirSync(dir);
    const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init", "-q");
    writeFileSync(path.join(dir, "example.ts"), "export const answer = 42;\n");
    git("add", ".");
    git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "init");
    return dir;
  }

  run(args, timeout = 60_000) {
    return execFileSync(this.cli, [...args, "--home", this.home], {
      env: this.env,
      timeout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  async writeConfig() {
    this.listen ??= `127.0.0.1:${await freePort()}`;
    const configFile = path.join(this.home, "config.json");
    const current = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : { version: 1 };
    current.daemon = {
      ...current.daemon,
      listen: this.listen,
      relay: { enabled: false },
      // Paseo tools on, for the plugin's review_relay_* tools, with every built-in group off.
      tools: { enabled: true, groups: { orchestration: false, schedules: false, changeRequests: false, browser: false } },
    };
    current.agents = { ...current.agents, resumeOnStartup: false };
    current.pluginsEnabled = true;
    writeFileSync(configFile, JSON.stringify(current, null, 2));
  }

  async startDaemon() {
    await this.writeConfig();
    const log = openSync(path.join(this.T, "daemon-run.log"), "a");
    this.daemon = spawn(this.cli, ["daemon", "run", "--home", this.home], {
      env: this.env,
      stdio: ["ignore", log, log],
    });
    closeSync(log);
    await until(
      "the test daemon",
      () => {
        this.snapshot();
        if (this.daemon.exitCode !== null) throw new Error(`daemon run exited with ${this.daemon.exitCode}`);
        try {
          const status = JSON.parse(this.run(["daemon", "status", "--json"], 15_000));
          return status.home === this.home && status.listen === this.listen && status.pid;
        } catch {
          return false;
        }
      },
      60_000,
      1000,
    );
    this.snapshot();
  }

  async client() {
    const client = createHostClient(this.listen, { clientId: `rr-e2e-${process.pid}-${this.clients.length}` });
    this.clients.push(client);
    await client.connect();
    return client;
  }

  async closeClients() {
    for (const client of this.clients.splice(0)) {
      try {
        await client.close();
      } catch {}
    }
  }

  /** Records the daemon and its descendants (parent chain, or cwd or PASEO_HOME in T) with start times. */
  snapshot() {
    const root = this.daemon?.pid;
    if (root && procStat(root)) this.known.set(root, procStat(root).start);
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      const stat = procStat(pid);
      if (!stat) continue;
      let ours = false;
      for (let p = pid, i = 0; root && p > 1 && i < 30; i++) {
        if (p === root) {
          ours = true;
          break;
        }
        p = procStat(p)?.ppid ?? 0;
      }
      if (!ours) {
        try {
          ours = readlinkSync(`/proc/${pid}/cwd`).startsWith(this.T + path.sep);
        } catch {}
      }
      if (!ours) {
        try {
          ours = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`PASEO_HOME=${this.home}`);
        } catch {}
      }
      if (ours) this.known.set(pid, stat.start);
    }
  }

  alive() {
    return [...this.known].filter(([pid, start]) => procStat(pid)?.start === start).map(([pid]) => pid);
  }

  async stopDaemon({ forget = false } = {}) {
    this.snapshot();
    await this.closeClients();
    try {
      this.run(["daemon", "stop"], 30_000);
    } catch {}
    const daemonGone = async (ms) => {
      try {
        await until("the daemon to exit", () => this.daemon.exitCode !== null || this.daemon.signalCode !== null, ms);
        return true;
      } catch {
        return false;
      }
    };
    if (!(await daemonGone(15_000))) {
      try {
        this.run(["daemon", "stop", "--force"], 30_000);
      } catch {}
      await daemonGone(10_000);
    }
    if (forget) this.daemon = null;
  }

  /** Stops everything this test started, then deletes T. Returns the pids left, if any. */
  /** Stops everything the test started; removes T unless `keep` (or a process is left). */
  async cleanup({ keep = false } = {}) {
    // Snapshot first, even if the daemon already exited: cwd and PASEO_HOME still find orphans.
    this.snapshot();
    if (this.daemon && this.daemon.exitCode === null) await this.stopDaemon();
    await this.closeClients();
    this.snapshot();
    try {
      await until("test processes to exit", () => this.alive().length === 0, 15_000);
    } catch {}
    for (const pid of this.alive()) {
      const start = this.known.get(pid);
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
      for (let i = 0; i < 25 && procStat(pid)?.start === start; i++) await sleep(200);
      if (procStat(pid)?.start === start) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    await sleep(300);
    this.snapshot();
    const left = this.alive();
    if (!keep && left.length === 0 && this.T.startsWith(path.join(tmpdir(), "rr-e2e-"))) {
      rmSync(this.T, { recursive: true, force: true });
    }
    return left;
  }

  /** The endpoint of the review server for `root`, from its descriptor under the test TMPDIR. */
  reviewEndpoint() {
    const dir = path.join(this.tmp, "review-relay", "sessions");
    const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
    return files.map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")));
  }

  /** The test's log files: the daemon's (rotated ones included) and the foreground `daemon run` output. */
  logFiles() {
    const files = existsSync(this.home)
      ? readdirSync(this.home).filter((name) => name.endsWith(".log")).map((name) => path.join(this.home, name))
      : [];
    const runLog = path.join(this.T, "daemon-run.log");
    if (existsSync(runLog)) files.push(runLog);
    return files;
  }

  /** The daemon's own log files in the test home, rotated ones included, oldest name first. */
  daemonLogFiles() {
    return existsSync(this.home)
      ? readdirSync(this.home).filter((name) => /^daemon.*\.log$/.test(name)).sort().map((name) => path.join(this.home, name))
      : [];
  }
}

export const REVIEW_RELAY_BINARY = path.join(homedir(), ".local", "bin", "review-relay");
