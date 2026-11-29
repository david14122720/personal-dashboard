"use client";

import { useEffect } from "react";
import { ReportsScreensShell } from "@/components/containers/ReportsScreens";
import { checkSession } from "@/lib/api/client";

export default function ReportesPage() {
  useEffect(() => {
    // S5: the browser session lives in the HttpOnly `pd_session` cookie;
    // `GET /me` is the only gate, and a 401 redirects to /login/ centrally.
    void checkSession();
  }, []);

  return <ReportsScreensShell />;
}
