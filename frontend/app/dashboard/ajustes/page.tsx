"use client";

import { useEffect } from "react";
import SettingsScreen from "@/components/settings/SettingsScreen";
import { checkSession } from "@/lib/api/client";

/** The unified Ajustes hub; this route opens the general tab. */
export default function AjustesPage() {
  useEffect(() => {
    // S5: the browser session lives in the HttpOnly `pd_session` cookie;
    // `GET /me` is the only gate, and a 401 redirects to /login/ centrally.
    void checkSession();
  }, []);

  return <SettingsScreen active="general" />;
}
