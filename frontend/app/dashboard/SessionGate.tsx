"use client";

import { useEffect, useState } from "react";
import { checkSession } from "@/lib/api/client";
import { t } from "@/lib/i18n";

/**
 * S3(f): dashboard routes used to paint the whole shell before `GET /me`
 * answered, so an unauthenticated visitor briefly saw the sidebar, the nav and
 * the signed-in chrome before the 401 redirect left for /login/.
 *
 * The gate holds a neutral placeholder instead: no shell, no nav, no identity,
 * no data widgets — nothing worth flashing at someone who has no session. Once
 * the probe answers, the page renders. The outcome is deliberately not
 * inspected here: a 401 already navigates centrally (`apiFetch`), and a
 * transient probe failure must not turn a working page into a permanent blank.
 */
export default function SessionGate({ children }: { children: React.ReactNode }) {
  const [sessionResolved, setSessionResolved] = useState(false);

  useEffect(() => {
    let active = true;
    // `checkSession` bounds itself and resolves false on 401/network errors; it
    // is not supposed to reject. Settling on both outcomes keeps the gate from
    // parking the placeholder forever if it ever does.
    const settle = () => {
      if (active) setSessionResolved(true);
    };
    void checkSession().then(settle, settle);
    return () => {
      active = false;
    };
  }, []);

  if (!sessionResolved) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-deck text-instrument">
        <p role="status" className="font-mono text-sm opacity-70">
          {t("common.loading")}
        </p>
      </main>
    );
  }

  return <>{children}</>;
}
