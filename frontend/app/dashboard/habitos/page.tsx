"use client";

import { useEffect } from "react";
import AppShell from "@/components/layout/AppShell";
import HabitsDashboard from "@/components/habits/HabitsDashboard";
import { checkSession } from "@/lib/api/client";

export default function HabitosPage() {
  useEffect(() => {
    // S5: the browser session lives in the HttpOnly `pd_session` cookie;
    // `GET /me` is the only gate, and a 401 redirects to /login/ centrally.
    void checkSession();
  }, []);

  return (
    <AppShell>
      <HabitsDashboard />
    </AppShell>
  );
}
