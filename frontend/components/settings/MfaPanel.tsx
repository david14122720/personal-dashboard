"use client";

import { useEffect, useRef, useState } from "react";
import DeckCard from "@/components/dashboard/DeckCard";
import { deck } from "@/components/ui/deckStyles";
import { t } from "@/lib/i18n";
import { ApiError, checkSession, serverMessage } from "@/lib/api/client";
import {
  disableMfa,
  enableMfa,
  getMfaStatus,
  setupMfa,
  type MfaSetup,
} from "@/lib/api/mfa";

/** S8: TOTP enrollment, one-time recovery codes and the disable form.
 *
 * The panel fetches `/mfa/status` on mount. When disabled it starts setup,
 * shows the secret + otpauth URI, and enables with a 6-digit code. The
 * recovery codes returned by enable are kept in local state only so they are
 * shown once. When enabled it offers the password + current code disable form.
 */
export default function MfaPanel() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [setupPending, setSetupPending] = useState(false);
  const [code, setCode] = useState("");
  const [enablePending, setEnablePending] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [password, setPassword] = useState("");
  const [disableCode, setDisableCode] = useState("");
  const [disablePending, setDisablePending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const retryRef = useRef(false);
  const setupRef = useRef(false);
  const enableRef = useRef(false);
  const disableRef = useRef(false);

  useEffect(() => {
    // S5: session lives in the HttpOnly cookie; GET /me is the shared gate.
    void checkSession();
  }, []);

  useEffect(() => {
    let active = true;
    getMfaStatus()
      .then((result) => {
        if (!active) return;
        setEnabled(result.enabled);
        setLoadError(false);
      })
      .catch(() => {
        if (active) setLoadError(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  function onRetry() {
    if (retryRef.current) return;
    retryRef.current = true;
    setLoading(true);
    setLoadError(false);
    void getMfaStatus()
      .then((result) => {
        setEnabled(result.enabled);
        setLoadError(false);
      })
      .catch(() => setLoadError(true))
      .finally(() => {
        retryRef.current = false;
        setLoading(false);
      });
  }

  async function onStartSetup() {
    if (setupRef.current) return;
    setupRef.current = true;
    setSetupPending(true);
    setActionError(null);
    setStatusMessage(null);
    try {
      const result = await setupMfa();
      setSetup(result);
      setCode("");
    } catch (err) {
      if (err instanceof ApiError && (err.code === "MFA_NOT_CONFIGURED" || err.status === 503)) {
        setActionError(t("settings.mfaNotConfigured"));
      } else if (err instanceof ApiError && err.status === 409) {
        setActionError(t("settings.mfaAlreadyEnabled"));
      } else {
        setActionError(t("settings.mfaSetupFailed"));
      }
    } finally {
      setupRef.current = false;
      setSetupPending(false);
    }
  }

  async function onEnable(event: React.FormEvent) {
    event.preventDefault();
    if (enableRef.current) return;
    const trimmed = code.trim();
    if (!trimmed) {
      setActionError(t("settings.mfaCodeRequired"));
      return;
    }
    enableRef.current = true;
    setEnablePending(true);
    setActionError(null);
    setStatusMessage(null);
    try {
      const result = await enableMfa(trimmed);
      setEnabled(true);
      setSetup(null);
      setCode("");
      setRecoveryCodes(result.recovery_codes);
      setStatusMessage(t("settings.mfaEnabledStatus"));
    } catch (err) {
      setActionError(serverMessage(err, t("settings.mfaEnableFailed")));
    } finally {
      enableRef.current = false;
      setEnablePending(false);
    }
  }

  function onCancelSetup() {
    setSetup(null);
    setCode("");
    setActionError(null);
  }

  async function onDisable(event: React.FormEvent) {
    event.preventDefault();
    if (disableRef.current) return;
    if (!password || !disableCode.trim()) {
      setActionError(t("settings.mfaDisableRequired"));
      return;
    }
    disableRef.current = true;
    setDisablePending(true);
    setActionError(null);
    setStatusMessage(null);
    try {
      await disableMfa(password, disableCode.trim());
      setEnabled(false);
      setPassword("");
      setDisableCode("");
      setRecoveryCodes(null);
      setSetup(null);
      setStatusMessage(t("settings.mfaDisabledStatus"));
    } catch (err) {
      setActionError(serverMessage(err, t("settings.mfaDisableFailed")));
    } finally {
      disableRef.current = false;
      setDisablePending(false);
    }
  }

  return (
    <section aria-label={t("settings.mfaTitle")} className="flex flex-col gap-6">
      <header>
        <h2 className={deck.pageTitle}>{t("settings.mfaTitle")}</h2>
        <p className="mt-1 text-sm text-muted">{t("settings.mfaHint")}</p>
      </header>

      {actionError ? (
        <p role="alert" className={deck.alertBanner}>
          {actionError}
        </p>
      ) : null}

      {statusMessage ? (
        <p role="status" className={deck.successBanner}>
          {statusMessage}
        </p>
      ) : null}

      {recoveryCodes ? (
        <DeckCard title={t("settings.mfaRecoveryTitle")}>
          <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            {t("settings.mfaRecoveryWarning")}
          </p>
          <ul className="mt-3 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {recoveryCodes.map((recoveryCode) => (
              <li
                key={recoveryCode}
                className="rounded-lg border border-hair bg-deck px-3 py-2 font-mono text-sm text-signal"
              >
                {recoveryCode}
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => setRecoveryCodes(null)}
            className={`mt-3 ${deck.headerAction}`}
          >
            {t("settings.mfaRecoveryDismiss")}
          </button>
        </DeckCard>
      ) : null}

      <DeckCard title={t("settings.mfaStatusTitle")}>
        {loading ? (
          <p role="status" className="text-sm text-faint">
            {t("common.loading")}
          </p>
        ) : loadError ? (
          <div className="flex flex-col gap-3">
            <p role="alert" className="text-sm text-alert">
              {t("settings.mfaLoadFailed")}
            </p>
            <button
              type="button"
              onClick={onRetry}
              className={`w-fit ${deck.headerAction}`}
            >
              {t("common.retry")}
            </button>
          </div>
        ) : enabled ? (
          <form onSubmit={(e) => void onDisable(e)} className="flex flex-col gap-4">
            <p className="text-sm text-muted">{t("settings.mfaEnabledHint")}</p>
            <label className="flex flex-col gap-1.5">
              <span className={deck.fieldLabel}>{t("settings.mfaPassword")}</span>
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className={deck.fieldInput}
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className={deck.fieldLabel}>{t("settings.mfaDisableCode")}</span>
              <input
                type="text"
                autoComplete="one-time-code"
                value={disableCode}
                onChange={(e) => setDisableCode(e.target.value)}
                placeholder={t("settings.mfaCodePlaceholder")}
                className={deck.fieldInput}
              />
            </label>
            <button type="submit" disabled={disablePending} className={`w-fit ${deck.dangerAction}`}>
              {disablePending ? t("settings.mfaDisabling") : t("settings.mfaDisable")}
            </button>
          </form>
        ) : setup ? (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted">{t("settings.mfaSetupHint")}</p>
            <div>
              <p className={deck.fieldLabel}>{t("settings.mfaSecret")}</p>
              <code className="mt-1 block break-all rounded-lg border border-hair bg-deck px-3 py-2 font-mono text-sm text-signal">
                {setup.secret}
              </code>
            </div>
            <div>
              <p className={deck.fieldLabel}>{t("settings.mfaOtpauthUri")}</p>
              <code className="mt-1 block break-all rounded-lg border border-hair bg-deck px-3 py-2 font-mono text-xs text-muted">
                {setup.otpauth_uri}
              </code>
            </div>
            <form onSubmit={(e) => void onEnable(e)} className="flex flex-col gap-4">
              <label className="flex flex-col gap-1.5">
                <span className={deck.fieldLabel}>{t("settings.mfaCodeLabel")}</span>
                <input
                  type="text"
                  inputMode="text"
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder={t("settings.mfaCodePlaceholder")}
                  className={deck.fieldInput}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <button type="submit" disabled={enablePending} className={deck.signalAction}>
                  {enablePending ? t("settings.mfaEnabling") : t("settings.mfaEnable")}
                </button>
                <button
                  type="button"
                  onClick={onCancelSetup}
                  disabled={enablePending}
                  className={deck.headerAction}
                >
                  {t("settings.mfaCancel")}
                </button>
              </div>
            </form>
          </div>
        ) : (
          <div className="flex flex-col items-start gap-3">
            <p className="text-sm text-muted">{t("settings.mfaDisabledHint")}</p>
            <button
              type="button"
              disabled={setupPending}
              onClick={() => void onStartSetup()}
              className={deck.signalAction}
            >
              {setupPending ? t("settings.mfaStarting") : t("settings.mfaStart")}
            </button>
          </div>
        )}
      </DeckCard>
    </section>
  );
}
