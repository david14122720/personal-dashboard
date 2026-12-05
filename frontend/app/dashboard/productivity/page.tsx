"use client";

import { ProductivityScreensShell } from "@/components/containers/ProductivityScreens";
import SessionGate from "../SessionGate";

export default function ProductivityPage() {
  // S9: same `pd_session` gate as /dashboard/ — the deck mounts only after
  // `GET /me` answers, so an anonymous visit never flashes the shell.
  return (
    <SessionGate>
      <ProductivityScreensShell />
    </SessionGate>
  );
}
