"use client";

import LibraryScreen from "@/components/exercise/LibraryScreen";
import AppShell from "@/components/layout/AppShell";
import SessionGate from "../../SessionGate";

export default function ExerciseLibraryPage() {
  return (
    <SessionGate>
      <AppShell>
        <LibraryScreen />
      </AppShell>
    </SessionGate>
  );
}
