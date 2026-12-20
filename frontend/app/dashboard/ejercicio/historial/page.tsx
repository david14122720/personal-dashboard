"use client";

import HistoryScreen from "@/components/exercise/HistoryScreen";
import AppShell from "@/components/layout/AppShell";
import SessionGate from "../../SessionGate";

export default function ExerciseHistoryPage() {
  return (
    <SessionGate>
      <AppShell>
        <HistoryScreen />
      </AppShell>
    </SessionGate>
  );
}
