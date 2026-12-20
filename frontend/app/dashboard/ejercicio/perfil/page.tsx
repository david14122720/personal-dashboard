"use client";

import ProfileScreen from "@/components/exercise/ProfileScreen";
import AppShell from "@/components/layout/AppShell";
import SessionGate from "../../SessionGate";

export default function ExerciseProfilePage() {
  return (
    <SessionGate>
      <AppShell>
        <ProfileScreen />
      </AppShell>
    </SessionGate>
  );
}
