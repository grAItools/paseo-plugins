/** What `/review-relay <args>` asks for. Kept apart from the entry so a unit test can load it. */
export type Command =
  | { kind: "connect" }
  | { kind: "disconnect" }
  | { kind: "review" }
  | { kind: "submit" }
  | { kind: "install" }
  | { kind: "view"; view: "branch" | "files" }
  | { kind: "usage"; arg: string };

export function parseCommand(args: string): Command {
  const trimmed = args.trim();
  const [arg = "", sub] = trimmed.split(/\s+/);
  if (arg === "") return { kind: "connect" };
  if (arg === "off") return { kind: "disconnect" };
  if (arg === "review") return { kind: "review" };
  if (arg === "submit") return { kind: "submit" };
  if (arg === "install") return { kind: "install" };
  if (arg === "view") return { kind: "view", view: sub === "files" ? "files" : "branch" };
  return { kind: "usage", arg: trimmed };
}
