"use client";

import ExerciseScreen from "@/components/exercise/ExerciseScreen";
import AppShell from "@/components/layout/AppShell";
import SessionGate from "../SessionGate";

export default function ExercisePage() {
  // Same `pd_session` gate as the other dashboard routes: the shell and the
  // exercise context read mount only after `GET /me` answers.
  return (
    <SessionGate>
      <AppShell>
        <ExerciseScreen />
      </AppShell>
    </SessionGate>
  );
}
