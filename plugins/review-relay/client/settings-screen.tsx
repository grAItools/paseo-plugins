import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { type Settings, settingsDefinition } from "../shared/contracts.ts";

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
      <SettingsSection title="grAItools Review Relay">
        <SettingsCard>
          <TextField
            label="Binary path"
            hint="An explicit path to the review-relay binary. Empty: look in paseo-vscode's extensions, then on the daemon's PATH."
            placeholder="review-relay"
            value={values.binaryPath}
            disabled={settings.saving}
            onSave={(binaryPath) => save({ binaryPath })}
          />
          <SettingsSelect
            label="Mode"
            hint="auto: the agent is told about new comments after a quiet period. manual: only Send now sends."
            value={values.mode}
            options={[
              { label: "Auto", value: "auto" },
              { label: "Manual", value: "manual" },
            ]}
            disabled={settings.saving}
            onValueChange={(mode) => save({ mode })}
          />
          <NumberField
            label="Quiet seconds"
            hint="Seconds without comment changes before a notification is sent. 0 sends each change at once."
            min={0}
            max={600}
            value={values.quietSeconds}
            disabled={settings.saving}
            onSave={(quietSeconds) => save({ quietSeconds })}
          />
          <NumberField
            label="Max wait seconds"
            hint="Upper bound, from the first change, on how long the quiet timer can wait."
            min={10}
            max={1800}
            value={values.maxWaitSeconds}
            disabled={settings.saving}
            onSave={(maxWaitSeconds) => save({ maxWaitSeconds })}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

/** A text field with an explicit Save, like the reference plugin's restart message. */
function TextField({
  label,
  hint,
  placeholder,
  value,
  disabled,
  onSave,
}: {
  label: string;
  hint?: string;
  placeholder?: string;
  value: string;
  disabled?: boolean;
  onSave(text: string): void;
}) {
  const [draft, setDraft] = useState(value);
  const changed = draft !== value;
  return (
    <>
      <SettingsInput
        label={label}
        hint={hint}
        placeholder={placeholder}
        initialValue={value}
        onChangeText={setDraft}
        disabled={disabled}
      />
      {changed ? <SettingsAction label="Path changed" actionLabel="Save" onPress={() => onSave(draft.trim())} /> : null}
    </>
  );
}

/** A numeric field; saves only a whole number within the schema's bounds. */
function NumberField({
  label,
  hint,
  min,
  max,
  value,
  disabled,
  onSave,
}: {
  label: string;
  hint?: string;
  min: number;
  max: number;
  value: number;
  disabled?: boolean;
  onSave(n: number): void;
}) {
  const [draft, setDraft] = useState(String(value));
  const n = Number(draft);
  const valid = draft.trim() !== "" && Number.isInteger(n) && n >= min && n <= max;
  const changed = valid && n !== value;
  return (
    <>
      <SettingsInput label={label} hint={hint} initialValue={String(value)} onChangeText={setDraft} disabled={disabled} />
      {changed ? (
        <SettingsAction label={`${label} changed`} actionLabel="Save" onPress={() => onSave(n)} />
      ) : null}
    </>
  );
}
