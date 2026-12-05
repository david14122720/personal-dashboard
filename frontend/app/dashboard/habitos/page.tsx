"use client";

import AppShell from "@/components/layout/AppShell";
import HabitsDashboard from "@/components/habits/HabitsDashboard";
import SessionGate from "../SessionGate";

export default function HabitosPage() {
  // S9: same `pd_session` gate as /dashboard/ — the shell and the habit grid
  // mount only after `GET /me` answers.
  return (
    <SessionGate>
      <AppShell>
        <HabitsDashboard />
      </AppShell>
    </SessionGate>
  );
}
