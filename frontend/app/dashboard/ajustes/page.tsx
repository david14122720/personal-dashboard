"use client";

import SettingsScreen from "@/components/settings/SettingsScreen";
import SessionGate from "../SessionGate";

/** The unified Ajustes hub; this route opens the general tab. */
export default function AjustesPage() {
  // S3(f): the shell mounts only after the `pd_session` probe answers.
  return (
    <SessionGate>
      <SettingsScreen active="general" />
    </SessionGate>
  );
}
