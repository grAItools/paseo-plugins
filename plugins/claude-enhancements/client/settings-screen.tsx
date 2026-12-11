import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { type GuardStatus, guardResumeRpc, guardStatusRpc } from "../shared/guard.ts";
import { type Settings, settingsDefinition } from "../shared/settings.ts";

const FIXED_OPTIONS = [70, 75, 80, 85, 90, 93, 95, 97].map((pct) => ({ label: `${pct}%`, value: String(pct) }));
const WEEKLY_OPTIONS = [
  ...[80, 85, 90, 95, 98].map((pct) => ({ label: `${pct}%`, value: String(pct) })),
  { label: "Never", value: "100" },
];

/** The options, plus a saved percentage they lack (the settings allow any whole percent). */
const withSaved = (options: { label: string; value: string }[], pct: number) =>
  options.some((option) => option.value === String(pct))
    ? options
    : [...options, { label: `${pct}%`, value: String(pct) }].sort((a, b) => Number(a.value) - Number(b.value));

const time = (iso: string) => new Date(iso).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
const windowName = (id: "five_hour" | "weekly") => (id === "five_hour" ? "5-hour window" : "Weekly window");

export function SettingsScreen(_props: PluginSurfaceProps) {
  const settings = useSettings(settingsDefinition);

  if (settings.status === "loading") return <SettingsRow label="Loading" />;
  if (settings.status !== "ready") {
    return (
      <SettingsCard>
        <SettingsAction
          label="Settings cannot be read"
          error={String(settings.error)}
          actionLabel={settings.status === "invalid" ? "Reset" : "Try again"}
          onPress={() => void (settings.status === "invalid" ? settings.reset() : settings.reload())}
        />
      </SettingsCard>
    );
  }

  const { values, revision } = settings;
  const save = (patch: Partial<Settings>) => void settings.save({ ...values, ...patch }, revision);
  return (
    <>
      {settings.saveError ? <SettingsRow label="Not saved" error={String(settings.saveError)} /> : null}
      <SettingsSection title="Entrypoint label">
        <SettingsCard>
          <SettingsSwitch
            label="Label sessions as Paseo"
            hint="Starts Claude Code with CLAUDE_CODE_ENTRYPOINT=Paseo. Changing this reopens each session before its next prompt."
            value={values.labelEnabled}
            disabled={settings.saving}
            onValueChange={(labelEnabled) => save({ labelEnabled })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Usage guard">
        <SettingsCard>
          <SettingsSwitch
            label="Pause agents before the usage limit"
            hint="Asks running Claude agents to wrap up, and to stop their background agents, before the 5-hour or weekly limit."
            value={values.guardEnabled}
            disabled={settings.saving}
            onValueChange={(guardEnabled) => save({ guardEnabled })}
          />
          <SettingsSelect
            label="Threshold"
            hint="Adaptive keeps in reserve what the running agents and subagents burn while they wind down, and one compaction each when the reset is over 50 minutes after they stop."
            value={values.thresholdMode}
            options={[
              { label: "Adaptive", value: "adaptive" },
              { label: "Fixed", value: "fixed" },
            ]}
            disabled={settings.saving}
            onValueChange={(thresholdMode) => save({ thresholdMode })}
          />
          {values.thresholdMode === "fixed" ? (
            <SettingsSelect
              label="Pause at"
              value={String(values.fixedThresholdPct)}
              options={withSaved(FIXED_OPTIONS, values.fixedThresholdPct)}
              disabled={settings.saving}
              onValueChange={(pct) => save({ fixedThresholdPct: Number(pct) })}
            />
          ) : null}
          <SettingsSwitch
            label="Wrap up new turns while paused"
            hint="Also asks turns that start during the pause to wrap up, your own prompts included."
            value={values.steerNewTurns}
            disabled={settings.saving}
            onValueChange={(steerNewTurns) => save({ steerNewTurns })}
          />
          <SettingsSwitch
            label="Wake idle agents with background subagents"
            hint="At a pause, an idle agent whose background subagents still run gets the wrap-up message too, which starts a short turn, so it stops them. Other idle agents are left alone."
            value={values.stopIdleWithSubagents}
            disabled={settings.saving}
            onValueChange={(stopIdleWithSubagents) => save({ stopIdleWithSubagents })}
          />
          <SettingsSwitch
            label="Compact before a long pause"
            hint="Sends /compact to a paused agent while its cache is warm, when the reset is over an hour away. The compaction uses some of the remaining usage."
            value={values.compactBeforePause}
            disabled={settings.saving}
            onValueChange={(compactBeforePause) => save({ compactBeforePause })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Restart">
        <SettingsCard>
          <SettingsSwitch
            label="Restart paused agents after the reset"
            hint="Sends the message below to each paused agent, 30 s apart."
            value={values.restartEnabled}
            disabled={settings.saving}
            onValueChange={(restartEnabled) => save({ restartEnabled })}
          />
          <SettingsSelect
            label="No restart when the weekly window is at"
            value={String(values.weeklyRestartBlockPct)}
            options={withSaved(WEEKLY_OPTIONS, values.weeklyRestartBlockPct)}
            disabled={settings.saving}
            onValueChange={(pct) => save({ weeklyRestartBlockPct: Number(pct) })}
          />
          <RestartMessage
            key={values.restartMessage}
            value={values.restartMessage}
            disabled={settings.saving}
            onSave={(restartMessage) => save({ restartMessage })}
          />
        </SettingsCard>
      </SettingsSection>
      {values.guardEnabled ? <GuardStatusSection /> : null}
    </>
  );
}

function RestartMessage({ value, disabled, onSave }: { value: string; disabled: boolean; onSave(text: string): void }) {
  const [draft, setDraft] = useState(value);
  const changed = draft.trim() !== value && draft.trim().length > 0;
  return (
    <>
      <SettingsInput label="Restart message" initialValue={value} onChangeText={setDraft} disabled={disabled} />
      {changed ? <SettingsAction label="Message changed" actionLabel="Save" onPress={() => onSave(draft.trim())} /> : null}
    </>
  );
}

function GuardStatusSection() {
  const readStatus = useRpc(guardStatusRpc);
  const resume = useRpc(guardResumeRpc);
  const status = useQuery({ queryKey: ["claude-enhancements", "guard-status"], queryFn: () => readStatus({}), refetchInterval: 30_000 });
  const resumeNow = useMutation({ mutationFn: () => resume({}), onSettled: () => void status.refetch() });

  if (!status.data) {
    return (
      <SettingsSection title="Status">
        <SettingsCard>
          <SettingsRow label={status.error ? "Status unavailable" : "Loading"} error={status.error ? String(status.error) : null} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  return (
    <SettingsSection title="Status">
      <SettingsCard>
        {statusRows(status.data).map((row) => (
          <SettingsRow key={row.label} label={row.label} hint={row.hint} />
        ))}
        {status.data.pause || status.data.pausedAgents > 0 ? (
          <SettingsAction
            label="Resume now"
            hint="Ends the pause and sends the restart message to every paused agent, also those left from earlier pauses, 30 s apart. No new pause before the reset unless the window is used up or an agent hits the limit."
            actionLabel={resumeNow.isPending ? "Resuming" : "Resume"}
            disabled={resumeNow.isPending}
            error={resumeNow.error ? String(resumeNow.error) : null}
            onPress={() => resumeNow.mutate()}
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function statusRows(status: GuardStatus): { label: string; hint: string }[] {
  const rows = status.windows.map((quota) => ({
    label: `${windowName(quota.id)}: ${quota.usedPct}%`,
    hint:
      `Pauses at ${quota.thresholdPct}%` +
      (quota.compactionPct > 0 ? ` (${quota.compactionPct}% kept for compactions)` : "") +
      `, resets ${time(quota.resetsAt)}. ` +
      (quota.runsOutAt
        ? `At ${quota.ratePctPerMin}%/min it runs out ${time(quota.runsOutAt)}.`
        : "Not growing."),
  }));
  rows.push({
    label: status.pause ? `Paused until ${time(status.pause.resetsAt)}` : "Not paused",
    hint:
      `${status.runningAgents} Claude agents running, ${status.runningSubagents} subagents, ` +
      `${status.pausedAgents} agents paused by the guard.`,
  });
  if (!status.connected) rows.push({ label: "Waiting", hint: "The guard starts with the next agent turn." });
  if (status.note) rows.push({ label: "Note", hint: status.note });
  if (status.readingAt) rows.push({ label: "Last reading", hint: time(status.readingAt) });
  return rows;
}
