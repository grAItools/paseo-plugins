Connects a Paseo agent to a Review Relay review, so the comment threads you write in the middle of the code reach the
agent, and its answers appear in place. Needs Paseo 0.21.6 or later and Review Relay 0.11.0.

Review Relay keeps one review per workspace root, and every front end joins it:

- **Agent chat:** run `/review-relay` in an agent to connect it to the review of its working directory.
- **Review pane:** open **Review** from the workspace **+** or Ctrl+T tab menu, or run `/review-relay view`. Add `files`
  to show every file instead of the branch's changes. The pane names the branches it compares, can show
  only some of the commits, follows Paseo's theme, shows the connected agent and recovers after a viewer failure.
  Desktop also has an **Open in browser tab** fallback. Phones have no browser fallback and are untested.
- **VS Code:** in paseo-vscode's VS Code tab, the Review Relay extension shows the threads in the editor. Install its
  VSIX from Review Relay's GitHub releases, in the same version as the binary, with **Install from VSIX…**; Open VSX
  has only 0.4.3, which keeps a review of its own.

Each comment is then sent at once, as in GitHub's single comments; or you start a review, and comments are held until
you submit it. The agent reads threads with the `review-relay` command, changes code if asked, and replies in the same
threads. Messages are queued, so they never interrupt a running turn.

A pill above a connected agent's composer shows how many threads are waiting (or, in Review mode, not yet sent), whether
the review can be reached, whether a message is on hold, and whether a send failed. Its popover switches Immediate and
Review, submits and disconnects. `/review-relay review`, `/review-relay submit` and `/review-relay off` do the same.
Short chat rows confirm commands.

Setup: the plugin uses a path set in the settings, the binary of the Review Relay VS Code extension installed by
paseo-vscode, the newest version the plugin downloaded, or `review-relay` on the daemon's PATH. It downloads only when
you ask: `/review-relay install` or the settings button fetches the unmodified binary from Review Relay's GitHub
releases, checked against pinned SHA-256 hashes. Agents need permission to run that binary; an agent that must ask for
each run stops at a permission prompt until you answer it.

Settings: the binary path, and the lookup places with what each finds and which one is in use, so you can tell whether
you need the download.

The plugin runs `review-relay attach` for each connected root on the daemon machine. Only the daemon talks to Review
Relay. It stores which threads it has sent on the agent in Paseo. Agent writes go only through a connected agent's
tools, as that agent; the pane writes the comments you type there as human comments. One agent at a time is connected
to a review; connecting another moves it. Archived agents and
workspaces are never written to. Diffs, the viewer and reviewed marks stay in Review Relay's own front ends.
