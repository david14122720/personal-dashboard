"use client";

import { useEffect, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { t } from "@/lib/i18n";
import { ApiError, serverMessage } from "@/lib/api/client";
import { SUBSCRIPTIONS_KEY } from "@/lib/api/keys";
import { useAccounts } from "@/lib/api/dashboard";
import {
  deleteSubscription,
  patchSubscription,
  paySubscription,
  type SubscriptionWire,
} from "@/lib/api/finance";
import {
  formatMovementDate,
  isPaidThisCycle,
  toAccountOptions,
  todayInBogota,
} from "@/lib/finance/finance";
import { formatMoney, toNumber } from "@/lib/api/money";

const inputClass =
  "min-h-11 w-full rounded-md border border-hair bg-deck px-3 text-sm text-instrument transition-colors placeholder:text-slate-500 focus:border-signal focus:outline-none focus:ring-2 focus:ring-signal/30";
const btnClass =
  "inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-hair px-4 py-2 font-display text-sm transition-colors hover:border-signal hover:text-signal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:opacity-50";

/**
 * Finance subscription row: price + due + paid state, cancel/reactivate via
 * the widened `PATCH`, delete with explicit confirmation (movements survive
 * as audit via `ON DELETE SET NULL` — the row just disappears), and the Pay
 * action behind an account-pick modal. Paid state is derived during render
 * (`isPaidThisCycle`) — no effects, no timers. Pay is hidden for free
 * (`price = 0.00`) rows. The create/edit form lives in Settings
 * (`components/settings/SubscriptionsSection.tsx`), not here.
 */
export function SubscriptionRow({ sub }: { sub: SubscriptionWire }) {
  const { mutate } = useSWRConfig();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const payButtonRef = useRef<HTMLButtonElement>(null);

  // Render-derived paid state: stamped `last_paid_on` + `next_billing_on`
  // still in the future means this cycle is covered.
  const paid = isPaidThisCycle(
    { last_paid_on: sub.last_paid_on ?? null, next_billing_on: sub.next_billing_on },
    todayInBogota(),
  );
  const priceNumber = toNumber(sub.price);
  const payable = sub.is_active && !paid && priceNumber > 0;
  const isFree = priceNumber === 0;

  async function revalidate(): Promise<void> {
    await mutate(SUBSCRIPTIONS_KEY);
    await mutate("dashboard/accounts");
    // Paying mints a movement, so the unfiltered ledger and the ranged period
    // reads are stale too (F1).
    await mutate((key) => typeof key === "string" && key.startsWith("finance/movements"));
  }

  async function toggle(): Promise<void> {
    setPending(true);
    setError(null);
    try {
      await patchSubscription(sub.id, { is_active: !sub.is_active });
      await revalidate();
    } catch {
      setError(t("finance.saveFailed"));
    } finally {
      setPending(false);
    }
  }

  async function remove(): Promise<void> {
    if (!window.confirm(t("finance.confirmDeleteSub"))) return;
    setPending(true);
    setError(null);
    try {
      await deleteSubscription(sub.id);
      await revalidate();
    } catch {
      setError(t("finance.deleteFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-1 rounded-lg border border-hair px-3 py-2">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{sub.name}</p>
          <p className="font-mono text-sm tabular-nums">
            {formatMoney(sub.price, { currency: sub.currency ?? "COP" })}
            {sub.next_billing_on ? ` · ${formatMovementDate(sub.next_billing_on)}` : null}
          </p>
          {paid ? (
            <p className="mt-0.5 text-xs text-signal">{t("finance.paidThisCycle")}</p>
          ) : isFree ? (
            <p className="mt-0.5 text-xs text-instrument/60">{t("finance.subscriptionFreeNoPay")}</p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">
          {payable ? (
            <button
              ref={payButtonRef}
              type="button"
              disabled={pending}
              onClick={() => setPayOpen(true)}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-signal px-4 py-2 font-display text-sm font-bold text-deck transition-colors hover:bg-signal-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:opacity-50"
            >
              {t("finance.subscriptionPay")}
            </button>
          ) : null}
          <button type="button" disabled={pending} onClick={() => void toggle()} className={btnClass}>{sub.is_active ? t("finance.cancelSub") : t("finance.reactivateSub")}</button>
          <button type="button" disabled={pending} onClick={() => void remove()} className={btnClass}>{t("productivity.delete")}</button>
        </div>
      </div>
      {error ? (<p role="alert" className="text-xs text-alert">{error}</p>) : null}
      {payOpen ? (
        <PaySubscriptionModal
          sub={sub}
          openerRef={payButtonRef}
          onClose={() => setPayOpen(false)}
          onPaid={() => {
            setPayOpen(false);
            void revalidate();
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * Account-pick modal for the pay action. Sends only `{account_id}` to
 * `POST /subscriptions/{id}/pay`, then closes at once: the parent
 * revalidates the subscription row, the account card and the movements
 * history, and the row's "Pagado este ciclo" badge is the CSS-only
 * confirmation (no toast library). A 409 (already paid this cycle) keeps
 * the modal open with the Spanish `subscriptionPaidThisCycle` message.
 */
export function PaySubscriptionModal({
  sub,
  openerRef,
  onClose,
  onPaid,
}: {
  sub: SubscriptionWire;
  openerRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onPaid: () => void;
}) {
  const accounts = useAccounts();
  const [accountId, setAccountId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const selectRef = useRef<HTMLSelectElement>(null);
  const closedRef = useRef(false);

  // Same-currency rule: the server answers 422 for a mismatched pay, so the
  // picker only offers accounts the payment can actually succeed from
  // (mirrors the transfer modal, which blocks cross-currency pairs).
  const options = toAccountOptions(
    (accounts.data ?? [])
      .filter((row) => row.currency === sub.currency)
      .map((row) => ({ id: row.id, name: row.name })),
  );

  function close(): void {
    if (closedRef.current) return;
    closedRef.current = true;
    onClose();
    openerRef?.current?.focus();
  }

  // Focus the account picker on open; Esc closes without sending a request.
  useEffect(() => {
    selectRef.current?.focus();
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function confirm(): Promise<void> {
    if (!accountId) {
      setError(t("finance.requiredFieldError"));
      return;
    }
    setPending(true);
    setError(null);
    try {
      await paySubscription(sub.id, accountId);
      // Close first: the parent revalidates every affected key and the
      // row badge confirms. Awaiting the revalidations here would leave
      // the success state lingering for seconds.
      onPaid();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setError(t("finance.subscriptionPaidThisCycle"));
      } else {
        setError(serverMessage(err, t("finance.saveFailed")));
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <div role="dialog" aria-modal="true" aria-label={t("finance.subscriptionPayTitle")} className="mt-2 rounded-xl border border-hair bg-panel/90 p-4 sm:p-5">
      <h3 className="font-display text-sm font-semibold">{t("finance.subscriptionPayTitle")}</h3>
      <p className="mt-1 break-words font-mono text-sm tabular-nums">
        {sub.name} · {formatMoney(sub.price, { currency: sub.currency ?? "COP" })}
      </p>
      {error ? (<p role="alert" className="mt-2 text-xs text-alert">{error}</p>) : null}
      <label className="mt-3 flex flex-col gap-1 text-xs text-instrument/60">
        {t("finance.selectAccount")}
        <select
          ref={selectRef}
          aria-label={t("finance.selectAccount")}
          className={inputClass}
          value={accountId}
          onChange={(e) => setAccountId(e.target.value)}
        >
          <option value="">{t("finance.selectAccount")}</option>
          {options.map((o) => (<option key={o.id} value={o.id}>{o.name}</option>))}
        </select>
      </label>
      {options.length === 0 ? (
        <p role="status" className="mt-1 text-xs text-instrument/60">
          {t("finance.payNoAccountInCurrency", { currency: sub.currency ?? "COP" })}
        </p>
      ) : null}
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <button
          type="button"
          disabled={pending}
          onClick={() => void confirm()}
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md bg-signal px-4 py-2 font-display text-sm font-bold text-deck transition-colors hover:bg-signal-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:opacity-50"
        >
          {pending ? t("finance.saving") : t("finance.subscriptionPayConfirm")}
        </button>
        <button type="button" onClick={close} className={btnClass}>{t("finance.cancel")}</button>
      </div>
    </div>
  );
}
