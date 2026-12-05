"use client";

import { ProgressScreensShell } from "@/components/containers/ProgressScreens";
import SessionGate from "../SessionGate";

export default function ProgresoPage() {
  // S9: same `pd_session` gate as /dashboard/ — the deck mounts only after
  // `GET /me` answers, so an anonymous visit never flashes the shell.
  return (
    <SessionGate>
      <ProgressScreensShell />
    </SessionGate>
  );
}
