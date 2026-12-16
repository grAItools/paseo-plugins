Connects a Paseo agent to a Review Relay review, so the comment threads you write in the middle of the code reach the agent, and its answers appear in place. Needs Paseo 0.21.3 or later and Review Relay 0.11.0.

Review Relay keeps one review per workspace root. VS Code (through the Review Relay extension, for example in paseo-vscode), the Review Relay web viewer and the `review-relay` command line all join the same review. Run `/review-relay` in an agent to connect it to the review of its working directory. From then on, when you add or edit comments, the plugin waits for 30 seconds without changes and then queues one message to the agent, listing the threads that wait for an answer. The agent reads the threads with the `review-relay` command, changes the code if asked, and replies in the same threads. Messages are queued, so they never interrupt a running turn.

A pill above the composer of a connected agent shows how many threads are waiting, whether the review can be reached, and when a thread has had no answer for more than 10 minutes. Its popover has "Send now" and "Disconnect". `/review-relay send` and `/review-relay off` do the same. Short rows in the agent's chat confirm what happened.

Setup: the plugin uses the `review-relay` binary of the Review Relay VS Code extension installed by paseo-vscode, the `review-relay` on the daemon's PATH, or a path set in the settings. It does not download anything. Agents need permission to run that binary; an agent that has to ask for each run stops at a permission prompt until you answer it.

Settings: the binary path, automatic or manual sending, the quiet time, and the longest wait before a message is sent.

The plugin runs `review-relay attach` for each connected root, on the daemon machine, and talks to the review only through it. It reads the review's comments and stores which threads it has already sent on the agent, in Paseo. It sends nothing anywhere else. One agent at a time is connected to a review; connecting another moves it. Archived agents and workspaces are never written to. Diffs, the viewer and the "reviewed" marks stay in Review Relay's own front ends.
