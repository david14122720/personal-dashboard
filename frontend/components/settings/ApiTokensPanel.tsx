"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import DeckCard, { DeckEmptyState } from "@/components/dashboard/DeckCard";
import { VerifiedIcon } from "@/components/dashboard/icons";
import { deck } from "@/components/ui/deckStyles";
import { t } from "@/lib/i18n";
import { checkSession } from "@/lib/api/client";
import {
  createToken,
  listTokens,
  revokeAllTokens,
  revokeToken,
  type ApiToken,
  type CreatedToken,
  type TokenScope,
} from "@/lib/api/tokens";

// F-13: the backend caps `expires_in_days` at 180, so the picker never offers a
// lifetime the API would reject with 422. There is no "never expires" option:
// an unbounded credential is exactly what F-01/A6 closed, and omission already
// means the 180-day ceiling.
const EXPIRY_OPTIONS = ["30", "90", "180"] as const;
const DEFAULT_EXPIRY = "180";
const SCOPE_OPTIONS: readonly TokenScope[] = ["read", "write"];

/** S3(e): the one-shot raw secret is the only copy the user will ever get, but
 * it must not stay in component state (or in the DOM) longer than it takes to
 * copy it. 60 seconds after it is shown the panel drops it and hides the card;
 * the token stays usable through its name and prefix in the list. */
export const TOKEN_AUTO_CLEAR_MS = 60_000;

function formatDate(value: string | null): string {
  if (!value) return t("tokens.never");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("es-CO", { dateStyle: "medium" }).format(date);
}

function statusOf(token: ApiToken): "revoked" | "expired" | "active" {
  if (token.revoked_at) return "revoked";
  if (token.expires_at && new Date(token.expires_at).getTime() < Date.now()) return "expired";
  return "active";
}

function scopeLabel(scope: string): string {
  if (scope === "read") return t("tokens.scopeRead");
  if (scope === "write") return t("tokens.scopeWrite");
  return scope;
}

function formatScopes(scopes: TokenScope[] | undefined): string {
  if (!Array.isArray(scopes) || scopes.length === 0) return t("tokens.noScopes");
  return scopes.map(scopeLabel).join(", ");
}

export default function ApiTokensPanel() {
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [expiry, setExpiry] = useState<string>(DEFAULT_EXPIRY);
  const [scopes, setScopes] = useState<Record<TokenScope, boolean>>({
    read: true,
    write: true,
  });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedToken | null>(null);
  const [copied, setCopied] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [revokingAll, setRevokingAll] = useState(false);
  const [revokeAllError, setRevokeAllError] = useState(false);
  const [revokedAll, setRevokedAll] = useState<number | null>(null);
  const creatingRef = useRef(false);
  const deletingRef = useRef(false);
  const revokingAllRef = useRef(false);
  const copyingRef = useRef(false);

  useEffect(() => {
    // S5: the session is the HttpOnly `pd_session` cookie; `GET /me` is the
    // gate and a 401 redirects to /login/ centrally.
    void checkSession();
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      setTokens(await listTokens());
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // S3(e): a pending raw secret is a plaintext credential in page memory, so it
  // is dropped on a 60s deadline and the deadline is cancelled on unmount (a
  // token created twice never keeps two live timers, only the newest).
  useEffect(() => {
    if (!created) return;
    const timer = setTimeout(() => {
      setCreated(null);
      setCopied(false);
    }, TOKEN_AUTO_CLEAR_MS);
    return () => clearTimeout(timer);
  }, [created]);

  async function onCreate(e: React.FormEvent) {
    e.preventDefault();
    if (creatingRef.current) return;
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 80) {
      setActionError(t("tokens.nameRequired"));
      return;
    }
    const selectedScopes = SCOPE_OPTIONS.filter((scope) => scopes[scope]);
    if (selectedScopes.length === 0) {
      setActionError(t("tokens.scopesRequired"));
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    setActionError(null);
    setCopied(false);
    setRevokedAll(null);
    let createdResult: CreatedToken | null = null;
    try {
      createdResult = await createToken(trimmed, Number(expiry), selectedScopes);
      setCreated(createdResult);
      setName("");
      setExpiry(DEFAULT_EXPIRY);
      setScopes({ read: true, write: true });
    } catch {
      setActionError(t("tokens.createFailed"));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
    if (!createdResult) return;
    // The token was created and shown; refresh the list separately so a
    // failed list read can never surface as a failed creation.
    try {
      setTokens(await listTokens());
    } catch {
      // Keep the one-shot token card visible and the last known list intact.
    }
  }

  async function onCopy() {
    if (!created || copyingRef.current) return;
    copyingRef.current = true;
    try {
      await navigator.clipboard.writeText(created.token);
      setCopied(true);
    } catch {
      // Clipboard unavailable (permissions): the raw stays visible for manual copy.
    } finally {
      copyingRef.current = false;
    }
  }

  async function onDelete(token: ApiToken) {
    if (deletingRef.current) return;
    if (!window.confirm(t("tokens.confirmDelete", { name: token.name }))) return;
    deletingRef.current = true;
    setDeletingId(token.id);
    setActionError(null);
    setRevokedAll(null);
    try {
      await revokeToken(token.id);
      setTokens(await listTokens());
    } catch {
      setActionError(t("tokens.deleteFailed"));
    } finally {
      deletingRef.current = false;
      setDeletingId(null);
    }
  }

  // F-13 revoke-all: one confirm, one call, then the list is re-read so the
  // UI shows exactly what the server now holds. The count comes from the
  // response, not from the pre-call list, so it stays truthful when another
  // tab revoked something in between.
  async function onRevokeAll() {
    if (revokingAllRef.current) return;
    if (!window.confirm(t("tokens.confirmRevokeAll"))) return;
    revokingAllRef.current = true;
    setRevokingAll(true);
    setRevokeAllError(false);
    setRevokedAll(null);
    try {
      const { revoked } = await revokeAllTokens();
      setRevokedAll(revoked);
      await refresh();
    } catch {
      setRevokeAllError(true);
    } finally {
      revokingAllRef.current = false;
      setRevokingAll(false);
    }
  }

  const liveCount = tokens.filter((token) => token.revoked_at === null).length;

  return (
    <section aria-label={t("tokens.title")} className="flex flex-col gap-6">
      <header>
        <h2 className={`flex flex-wrap items-center gap-3 ${deck.pageTitle}`}>
          {t("tokens.title")}
          <span className={deck.signalPill}>
            {t("tokens.activeBadge", { n: tokens.length })}
          </span>
        </h2>
        <p className="mt-1 text-sm text-muted">{t("tokens.subtitle")}</p>
      </header>

        {actionError ? (
          <p role="alert" className={deck.alertBanner}>
            {actionError}
          </p>
        ) : null}

        {revokeAllError ? (
          <p role="alert" className={deck.alertBanner}>
            {t("tokens.revokeAllFailed")}
          </p>
        ) : null}

        {revokedAll !== null ? (
          <p role="status" className={deck.successBanner}>
            {t("tokens.revokeAllDone", { n: revokedAll })}
          </p>
        ) : null}

        {created ? (
          <DeckCard title={t("tokens.createdTitle")}>
            <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              {t("tokens.createdOnce")}
            </p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
              <code className="min-w-0 flex-1 break-all rounded-lg border border-hair bg-deck px-3 py-2 text-sm text-signal">
                {created.token}
              </code>
              <div className="flex shrink-0 gap-2">
                <button
                  type="button"
                  onClick={() => void onCopy()}
                  className={deck.signalAction}
                >
                  {copied ? t("tokens.copied") : t("tokens.copy")}
                </button>
                <button
                  type="button"
                  onClick={() => setCreated(null)}
                  className={deck.headerAction}
                >
                  {t("tokens.dismiss")}
                </button>
              </div>
            </div>
          </DeckCard>
        ) : null}

        <DeckCard title={t("tokens.createTitle")}>
          <form onSubmit={(e) => void onCreate(e)} className="flex flex-col gap-4">
            <label className="flex flex-col gap-1.5">
              <span className={deck.fieldLabel}>{t("tokens.name")}</span>
              <input
                type="text"
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("tokens.namePlaceholder")}
                className={deck.fieldInput}
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className={deck.fieldLabel}>{t("tokens.expiry")}</span>
              <select
                value={expiry}
                onChange={(e) => setExpiry(e.target.value)}
                className={deck.fieldInput}
              >
                {EXPIRY_OPTIONS.map((days) => (
                  <option key={days} value={days}>
                    {t("tokens.expiryDays", { n: days })}
                  </option>
                ))}
              </select>
            </label>
            <fieldset className="flex flex-col gap-2">
              <legend className={deck.fieldLabel}>{t("tokens.scopesLabel")}</legend>
              <div className="flex flex-wrap gap-4">
                {SCOPE_OPTIONS.map((scope) => (
                  <label
                    key={scope}
                    className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-instrument"
                  >
                    <input
                      type="checkbox"
                      checked={scopes[scope]}
                      onChange={(e) =>
                        setScopes((prev) => ({ ...prev, [scope]: e.target.checked }))
                      }
                      className="h-4 w-4 shrink-0 cursor-pointer rounded border-hair bg-deck accent-sky-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
                    />
                    <span>{scopeLabel(scope)}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <button
              type="submit"
              disabled={creating}
              className={deck.signalAction}
            >
              {creating ? t("tokens.creating") : t("tokens.create")}
            </button>
          </form>
        </DeckCard>

        <DeckCard
          title={t("tokens.listTitle")}
          headerClassName={deck.sectionHeaderWrap}
          action={
            <button
              type="button"
              disabled={revokingAll || liveCount === 0}
              onClick={() => void onRevokeAll()}
              className={deck.dangerAction}
            >
              {revokingAll ? t("tokens.revokingAll") : t("tokens.revokeAll")}
            </button>
          }
        >
          {loading ? (
            <p role="status" className="text-sm text-faint">
              {t("tokens.loading")}
            </p>
          ) : loadError ? (
            <div className="flex flex-col gap-3">
              <p role="alert" className="text-sm text-alert">
                {t("tokens.loadFailed")}
              </p>
              <button
                type="button"
                onClick={() => void refresh()}
                className={`w-fit ${deck.headerAction}`}
              >
                {t("common.retry")}
              </button>
            </div>
          ) : tokens.length === 0 ? (
            <DeckEmptyState
              icon={<VerifiedIcon className="h-5 w-5" />}
              title={t("tokens.empty")}
              hint={t("tokens.emptyHint")}
            />
          ) : (
            <ul className="flex flex-col gap-2">
              {tokens.map((token) => {
                const status = statusOf(token);
                return (
                  <li
                    key={token.id}
                    className={deck.listRow}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-instrument">{token.name}</p>
                      <dl className="mt-1 grid grid-cols-1 gap-1 text-xs text-muted sm:grid-cols-2">
                        <div className="flex gap-1">
                          <dt className={deck.accountCaption}>{t("tokens.prefix")}:</dt>
                          <dd className="font-mono">{token.prefix}</dd>
                        </div>
                        <div className="flex gap-1">
                          <dt className={deck.accountCaption}>{t("tokens.created")}:</dt>
                          <dd>{formatDate(token.created_at)}</dd>
                        </div>
                        <div className="flex gap-1">
                          <dt className={deck.accountCaption}>{t("tokens.expires")}:</dt>
                          <dd>{formatDate(token.expires_at)}</dd>
                        </div>
                        <div className="flex gap-1">
                          <dt className={deck.accountCaption}>{t("tokens.lastUsed")}:</dt>
                          <dd>{formatDate(token.last_used_at)}</dd>
                        </div>
                        <div className="flex gap-1">
                          <dt className={deck.accountCaption}>{t("tokens.scopes")}:</dt>
                          <dd>{formatScopes(token.scopes)}</dd>
                        </div>
                        <div className="flex gap-1">
                          <dt className={deck.accountCaption}>{t("tokens.status")}:</dt>
                          <dd>{t(`tokens.${status}`)}</dd>
                        </div>
                      </dl>
                    </div>
                    <button
                      type="button"
                      disabled={deletingId === token.id || token.revoked_at !== null}
                      onClick={() => void onDelete(token)}
                      aria-label={`${t("tokens.delete")}: ${token.name}`}
                      className={deck.dangerAction}
                    >
                      {deletingId === token.id ? t("tokens.deleting") : t("tokens.delete")}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </DeckCard>
    </section>
  );
}
