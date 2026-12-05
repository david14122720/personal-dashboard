"use client";

import SettingsScreen from "@/components/settings/SettingsScreen";
import SessionGate from "../../SessionGate";

/** The unified Ajustes hub; this route opens the sessions tab. */
export default function SessionsPage() {
  // S3(f): the shell mounts only after the `pd_session` probe answers.
  return (
    <SessionGate>
      <SettingsScreen active="sessions" />
    </SessionGate>
  );
}
