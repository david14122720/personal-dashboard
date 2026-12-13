"use client";

import { useEffect, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { probeSession } from "@/lib/api/client";
import { ME_KEY, type MeWire } from "@/lib/api/dashboard";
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
 *
 * S6 (hardening round 5): the probe's `GET /me` body is the same payload the
 * shell's preferences store needs, so the gate seeds `ME_KEY` with it before
 * rendering. A dashboard navigation therefore costs one request instead of two,
 * and a probe that brought nothing seeds nothing — the shell keeps its own
 * fetch and retry. The seed uses the config-scoped `mutate` so it writes to the
 * cache this tree actually reads.
 */
export default function SessionGate({ children }: { children: React.ReactNode }) {
  const [sessionResolved, setSessionResolved] = useState(false);
  const { mutate } = useSWRConfig();
  // The effect below must run once per mount and never re-probe when a config
  // value changes, so `mutate` is reached through a ref refreshed by its own
  // effect instead of through the probe effect's dependency list.
  const mutateRef = useRef(mutate);
  useEffect(() => {
    mutateRef.current = mutate;
  }, [mutate]);

  useEffect(() => {
    let active = true;
    // `probeSession` bounds itself and resolves `null` on 401/network errors; it
    // is not supposed to reject. Settling on both outcomes keeps the gate from
    // parking the placeholder forever if it ever does.
    const settle = () => {
      if (active) setSessionResolved(true);
    };
    const resolveSession = async () => {
      try {
        const payload = await probeSession();
        if (payload === null) return;
        // Seed before settling: the shell (and its preferences hook) mounts only
        // after `setSessionResolved(true)`, so it finds the identity cached.
        await mutateRef.current(ME_KEY, payload as MeWire, { revalidate: false });
      } catch {
        // A seed failure (or an unforeseen probe throw) still renders the page;
        // the shell's own fetch remains the fallback.
      } finally {
        settle();
      }
    };
    void resolveSession();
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
