/** Adds the truthful client label to Claude Code's environment and leaves other providers alone. */
export function labelRequest<T extends { provider: string; env: Record<string, string> }>(request: T): T | undefined {
  if (request.provider !== "claude") return undefined;
  return { ...request, env: { ...request.env, CLAUDE_CODE_ENTRYPOINT: "Paseo" } };
}
