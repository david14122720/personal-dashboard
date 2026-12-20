"use client";

import WeekScreen from "@/components/exercise/WeekScreen";
import AppShell from "@/components/layout/AppShell";
import SessionGate from "../../SessionGate";

export default function ExerciseWeekPage() {
  return (
    <SessionGate>
      <AppShell>
        <WeekScreen />
      </AppShell>
    </SessionGate>
  );
}
