"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { checkSession } from "@/lib/api/client";
import { t } from "@/lib/i18n";

export default function HomePage() {
  const router = useRouter();

  useEffect(() => {
    // S5: the session is the HttpOnly `pd_session` cookie, so the only way to
    // know whether one is live is `GET /me`; JS storage is never consulted.
    let cancelled = false;
    void checkSession().then((authenticated) => {
      if (!cancelled) router.replace(authenticated ? "/dashboard/" : "/login/");
    });
    return () => {
      cancelled = true;
    };
  }, [router]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-deck text-instrument">
      <p className="font-mono text-sm opacity-70">{t("common.loading")}</p>
    </main>
  );
}
