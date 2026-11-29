"use client";

import { useEffect } from "react";
import { ProgressScreensShell } from "@/components/containers/ProgressScreens";
import { checkSession } from "@/lib/api/client";

export default function ProgresoPage() {
  useEffect(() => {
    // S5: the browser session lives in the HttpOnly `pd_session` cookie;
    // `GET /me` is the only gate, and a 401 redirects to /login/ centrally.
    void checkSession();
  }, []);

  return <ProgressScreensShell />;
}
