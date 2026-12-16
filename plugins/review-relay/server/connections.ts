// Per-root chains, restore, connect/disconnect, the send path and notifications.
// Plan sections: "State kept on the agent", "Starting up lazily", "The send path",
// "Connecting and disconnecting", "Notifications", "Concurrency".
import type { ReviewStatus } from "../shared/contracts.ts";
import type { ConnectionsDeps } from "./types.ts";

export interface ConnectResult {
  ok: boolean;
  root?: string;
  movedFrom?: string;
  error?: string;
}

export class Connections {
  constructor(private readonly deps: ConnectionsDeps) {}

  /** The scan. One shared promise; cleared on failure so the next caller retries. */
  ensureRestored(): Promise<void> {
    throw new Error("not implemented");
  }

  connect(agentId: string): Promise<ConnectResult> {
    throw new Error("not implemented");
  }

  disconnect(agentId: string): Promise<{ ok: boolean; error?: string }> {
    throw new Error("not implemented");
  }

  /** Delivers every waiting thread now, skipping the quiet timer. */
  sendNow(agentId: string): Promise<{ ok: boolean; sent: number; error?: string }> {
    throw new Error("not implemented");
  }

  status(agentId: string): Promise<Omit<ReviewStatus, "tmpdir">> {
    throw new Error("not implemented");
  }

  /** agent.archive.after: forget the agent without writing to it. */
  forgetAgent(agentId: string): Promise<void> {
    throw new Error("not implemented");
  }

  /** workspace.archive.after: forget every connected agent stored with this workspace. */
  forgetWorkspace(workspaceId: string): Promise<void> {
    throw new Error("not implemented");
  }

  /** Settings changed: a switch to auto mode makes connected agents due for a retry. */
  settingsChanged(): void {
    throw new Error("not implemented");
  }

  /** Plugin cleanup: cancel timers, stop the tick and every watcher. */
  stop(): Promise<void> {
    throw new Error("not implemented");
  }
}
