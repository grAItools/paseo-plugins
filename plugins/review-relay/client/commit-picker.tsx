// The pane's commit picker (ADR 0029): all changes, the uncommitted ones, or a run of commits. The
// list is read each time the picker opens, since the agent keeps committing.
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import * as ui from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type BranchCommit, viewerCommitsRpc, type ViewerRange } from "../shared/contracts.ts";
import { describePick, isPicked, pick, pickedOf, rangeOf, type Picked } from "./commit-range.ts";

type List =
  | { status: "loading" }
  | { status: "ok"; commits: BranchCommit[]; more: boolean }
  | { status: "error"; error: string };

export function CommitPicker({
  theme,
  workspaceId,
  range,
  onPick,
  onClose,
}: {
  theme: PluginWorkspacePanelProps["theme"];
  workspaceId: string;
  /** What the pane shows now; null for all changes. */
  range: ViewerRange | null;
  onPick(range: ViewerRange | null): void;
  onClose(): void;
}) {
  const [list, setList] = useState<List>({ status: "loading" });
  const [picked, setPicked] = useState<Picked | null>(null);
  const read = useRpc(viewerCommitsRpc);
  const readRef = useRef(read);
  readRef.current = read;
  const rangeRef = useRef(range);

  useEffect(() => {
    let active = true;
    readRef.current({ workspaceId }).then(
      (answer) => {
        if (!active) return;
        if (!answer.ok) {
          setList({ status: "error", error: answer.error ?? "no commits returned" });
          return;
        }
        const commits = answer.commits ?? [];
        setList({ status: "ok", commits, more: answer.more ?? false });
        setPicked(pickedOf(commits, rangeRef.current));
      },
      (error: unknown) => {
        if (active) setList({ status: "error", error: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [workspaceId]);

  const colors = theme.colors;
  const size = theme.fontSize?.base ?? 14;
  const small = theme.fontSize?.sm ?? 12;
  const styles = useMemo(() => {
    const row = {
      borderColor: colors.border,
      borderRadius: 6,
      borderWidth: 1,
      paddingHorizontal: 12,
      paddingVertical: 8,
      gap: 2,
    };
    return {
      list: { gap: 6 },
      row,
      chosen: { ...row, borderColor: colors.accent, backgroundColor: colors.surface2 },
      title: { color: colors.foreground, fontSize: size },
      detail: { color: colors.foregroundMuted, fontSize: small },
      error: { color: colors.statusDanger, fontSize: small },
      show: { ...row, alignSelf: "flex-start" as const, backgroundColor: colors.surface2 },
      showText: { color: colors.foreground, fontSize: small, fontWeight: "600" as const },
      showOff: { color: colors.foregroundMuted, fontSize: small, fontWeight: "600" as const },
    };
  }, [colors, size, small]);

  const choice = (title: string, value: ViewerRange | null, chosen: boolean) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: chosen }}
      onPress={() => onPick(value)}
      style={chosen ? styles.chosen : styles.row}
    >
      <Text style={styles.title}>{title}</Text>
    </Pressable>
  );

  const pickedRange = list.status === "ok" && picked ? rangeOf(list.commits, picked) : null;

  return (
    <ui.Modal title="Choose what to review" open onOpenChange={(open) => !open && onClose()}>
      <ui.Modal.Content>
        <View style={styles.list}>
          {choice("All changes", null, !picked && range === null)}
          {choice("Uncommitted changes only", { base: "HEAD", head: null }, !picked && range?.base === "HEAD")}
        </View>
        {list.status === "loading" && <ui.Loading />}
        {list.status === "error" && <Text selectable style={styles.error}>Could not list the commits: {list.error}</Text>}
        {list.status === "ok" && list.commits.length === 0 && (
          <Text style={styles.detail}>This branch has no commits of its own.</Text>
        )}
        {list.status === "ok" && list.commits.length > 0 && (
          <View style={styles.list}>
            <Text style={styles.detail}>
              Or press a commit to see everything from it up to now. Press a second one to stop there: older commits are
              read-only, without comments.
            </Text>
            {/* Always here: if it came with the first press, the rows would move under the second. */}
            <Text style={styles.title} numberOfLines={1}>
              {picked ? describePick(list.commits, picked) : "No commit picked"}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: !pickedRange }}
              disabled={!pickedRange}
              onPress={() => pickedRange && onPick(pickedRange)}
              style={styles.show}
            >
              <Text style={pickedRange ? styles.showText : styles.showOff}>Show these changes</Text>
            </Pressable>
            {list.commits.map((commit, index) => (
              <Pressable
                key={commit.commit}
                accessibilityRole="button"
                accessibilityState={{ selected: isPicked(picked, index) }}
                onPress={() => setPicked((current) => pick(current, index))}
                style={isPicked(picked, index) ? styles.chosen : styles.row}
              >
                <Text style={styles.title} numberOfLines={2}>{commit.subject || "(no message)"}</Text>
                <Text style={styles.detail}>{commit.commit.slice(0, 7)} · {new Date(commit.date).toLocaleString()}</Text>
              </Pressable>
            ))}
            {list.more && <Text style={styles.detail}>Older commits are not listed.</Text>}
          </View>
        )}
      </ui.Modal.Content>
    </ui.Modal>
  );
}
