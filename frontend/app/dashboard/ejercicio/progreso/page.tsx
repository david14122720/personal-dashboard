"use client";

import ProgressScreen from "@/components/exercise/ProgressScreen";
import AppShell from "@/components/layout/AppShell";
import SessionGate from "../../SessionGate";

export default function ExerciseProgressPage() {
  return (
    <SessionGate>
      <AppShell>
        <ProgressScreen />
      </AppShell>
    </SessionGate>
  );
}
