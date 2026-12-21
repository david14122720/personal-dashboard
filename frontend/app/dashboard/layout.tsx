"use client";

import AppShell from "@/components/layout/AppShell";
import DashboardNavigation from "@/components/layout/DashboardNavigation";
import DashboardWorkspace from "@/components/layout/DashboardWorkspace";
import SessionGate from "./SessionGate";

/**
 * Single persistent mount for every dashboard route. Next's route pages are
 * empty placeholders; the shell, session gate and keep-alive workspace live
 * here so they survive navigation between sections.
 */
export default function DashboardLayout() {
  return (
    <SessionGate>
      <DashboardNavigation>
        <AppShell>
          <DashboardWorkspace />
        </AppShell>
      </DashboardNavigation>
    </SessionGate>
  );
}
