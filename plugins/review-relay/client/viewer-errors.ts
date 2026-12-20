export interface ViewerErrorAdvice {
  title: string;
  action: string;
}

/** Turns a daemon/viewer error into the only recovery guidance a phone user may see. */
export function viewerErrorAdvice(message: string): ViewerErrorAdvice {
  if (/no review-relay binary found/i.test(message)) {
    return {
      title: "No Review Relay binary was found.",
      action: "Run /review-relay install in an agent, or set Binary path in the Review Relay settings; then retry.",
    };
  }
  if (/names unknown files|was not fetched|fetching .* from the viewer/i.test(message)) {
    return {
      title: "The viewer page has an unsupported asset layout.",
      action: "The pane will not render a partial page. Use compatible Review Relay and plugin versions; on desktop you can open the browser viewer instead.",
    };
  }
  if (/not a git repository|no upstream branch|base branch|rev-parse|review root:/i.test(message)) {
    return {
      title: "Review Relay could not open this repository.",
      action: "Open the pane in a Git worktree with a usable upstream and default branch, fix the repository, then retry.",
    };
  }
  if (/printed no URL|viewer exited|did not start|spawn .* ENOENT/i.test(message)) {
    return {
      title: "The viewer process did not start.",
      action: "Check the binary, repository and its upstream in the plugin settings and the daemon log; then retry.",
    };
  }
  if (/no answer|timed out|timeout/i.test(message)) {
    return {
      title: "The viewer RPC timed out.",
      action: "Check that this app is connected to the daemon and that the plugin is running, then retry.",
    };
  }
  return {
    title: "The review viewer could not be reached.",
    action: "Check the daemon connection, binary and repository, then retry. On desktop you can try the browser viewer.",
  };
}
