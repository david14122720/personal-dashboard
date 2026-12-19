/**
 * MFA TOTP enrollment and lifecycle over the shared cookie-session client.
 *
 * Every endpoint is authenticated by the same HttpOnly `pd_session` cookie as
 * the rest of the dashboard; no bearer credential is involved.
 */

import { apiGet, apiPost } from "@/lib/api/client";

export interface MfaStatus {
  enabled: boolean;
}

export interface MfaSetup {
  secret: string;
  otpauth_uri: string;
}

export interface MfaEnableResult {
  /** Single-use recovery codes; only returned once, at enable time. */
  recovery_codes: string[];
}

export interface MfaDisableResult {
  disabled: true;
}

export function getMfaStatus(): Promise<MfaStatus> {
  return apiGet<MfaStatus>("/mfa/status");
}

export function setupMfa(): Promise<MfaSetup> {
  return apiPost<MfaSetup>("/mfa/setup", {});
}

export function enableMfa(code: string): Promise<MfaEnableResult> {
  return apiPost<MfaEnableResult>("/mfa/enable", { code });
}

export function disableMfa(password: string, code: string): Promise<MfaDisableResult> {
  return apiPost<MfaDisableResult>("/mfa/disable", { password, code });
}
