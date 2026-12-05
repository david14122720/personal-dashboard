"use client";

import { DashboardHomeShell } from "@/components/containers/DashboardHome";
import SessionGate from "./SessionGate";

export default function DashboardPage() {
  // S3(f): S5 moved the browser session into the HttpOnly `pd_session` cookie,
  // so `GET /me` is the only gate; the shell mounts after it answers, never
  // before (an unauthenticated visit must not flash the dashboard chrome).
  return (
    <SessionGate>
      <DashboardHomeShell />
    </SessionGate>
  );
}
