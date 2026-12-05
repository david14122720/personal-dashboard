import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * S6: evidence and trace output for the Playwright smoke suite.
 *
 * Two invariants live here because both are easy to lose in a config edit:
 *
 * 1. Output never lands inside the repository. A layout screenshot shows a
 *    logged-in dashboard and a trace records request headers/bodies, so a
 *    stray `git add -A` must not be able to sweep session material into a
 *    commit. Everything defaults to a fresh `os.tmpdir()` directory and an
 *    explicit override that resolves inside the repository is rejected
 *    instead of silently redirected.
 * 2. `pd_session` (the HttpOnly session cookie) is never written. Text
 *    evidence is redacted before it hits disk and every written payload is
 *    scanned first, so binary screenshots are refused rather than leaked.
 */

/** Env var that overrides the layout-evidence directory (must be outside the repo). */
export const EVIDENCE_DIR_ENV = "E2E_EVIDENCE_DIR";

/** Env var that overrides Playwright's `outputDir` (traces/attachments). */
export const PLAYWRIGHT_OUTPUT_DIR_ENV = "PLAYWRIGHT_OUTPUT_DIR";

/** The HttpOnly session cookie name that must never reach the evidence. */
export const SESSION_TOKEN_MARKER = "pd_session";

/** Placeholder written in place of the cookie name and value. */
export const REDACTED_SESSION = "[redacted-session]";

const EVIDENCE_DIR_NAME = "personal-dashboard-e2e-evidence";
const PLAYWRIGHT_OUTPUT_DIR_NAME = "personal-dashboard-playwright";

export interface EvidencePathOptions {
  /** Environment map to read; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Repository root; defaults to the nearest ancestor containing `.git`. */
  repoRoot?: string;
  /** Temporary base directory; defaults to `os.tmpdir()`. */
  tmpDir?: string;
}

/**
 * Nearest ancestor of `start` containing a `.git` entry (directory or
 * worktree file). When no marker exists the start directory is treated as the
 * boundary, which is the conservative choice: paths below it count as inside.
 */
export function findRepositoryRoot(start: string = process.cwd()): string {
  const resolvedStart = path.resolve(start);
  let current = resolvedStart;
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return resolvedStart;
    current = parent;
  }
}

/** True only when `target` cannot be reached by a relative path from `repoRoot`. */
export function isOutsideRepository(target: string, repoRoot: string): boolean {
  const relative = path.relative(path.resolve(repoRoot), path.resolve(target));
  if (relative === "") return false;
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function resolveOptions(options: EvidencePathOptions): {
  env: Record<string, string | undefined>;
  repoRoot: string;
  tmpDir: string;
} {
  return {
    env: options.env ?? process.env,
    repoRoot: path.resolve(options.repoRoot ?? findRepositoryRoot()),
    tmpDir: path.resolve(options.tmpDir ?? os.tmpdir()),
  };
}

/**
 * Resolves a candidate directory and rejects it when it is inside the
 * repository. Rejecting (instead of falling back) keeps a misconfigured
 * override visible: the run fails before any artifact is mislaid.
 */
function outsideRepository(candidate: string, repoRoot: string, label: string): string {
  if (!isOutsideRepository(candidate, repoRoot)) {
    throw new Error(
      `${label} must be outside the repository (${repoRoot}); got ${candidate}. ` +
        `Set ${EVIDENCE_DIR_ENV}/${PLAYWRIGHT_OUTPUT_DIR_ENV} to a path outside the checkout.`,
    );
  }
  return candidate;
}

/**
 * Directory for layout screenshots and metrics. `E2E_EVIDENCE_DIR` may point
 * anywhere outside the repository; the default is a stable per-machine
 * `os.tmpdir()` directory.
 */
export function evidenceDir(options: EvidencePathOptions = {}): string {
  const { env, repoRoot, tmpDir } = resolveOptions(options);
  const configured = env[EVIDENCE_DIR_ENV]?.trim();
  const candidate = configured
    ? path.resolve(configured)
    : path.join(tmpDir, EVIDENCE_DIR_NAME);
  return outsideRepository(candidate, repoRoot, "Evidence directory");
}

/**
 * Playwright `outputDir` (traces, failure screenshots, attachments).
 * `PLAYWRIGHT_OUTPUT_DIR` may override it outside the repository.
 */
export function playwrightOutputDir(options: EvidencePathOptions = {}): string {
  const { env, repoRoot, tmpDir } = resolveOptions(options);
  const configured = env[PLAYWRIGHT_OUTPUT_DIR_ENV]?.trim();
  const candidate = configured
    ? path.resolve(configured)
    : path.join(tmpDir, PLAYWRIGHT_OUTPUT_DIR_NAME, "test-results");
  return outsideRepository(candidate, repoRoot, "Playwright output directory");
}

/**
 * Replaces the `pd_session` cookie name and its value with a placeholder.
 * Covers `Cookie: pd_session=...`, `"pd_session": "..."`, and a bare mention
 * (which is redacted too, so a scan for the marker cannot trip on the name).
 */
export function redactSessionToken(input: string): string {
  return input.replace(
    /pd_session["']?\s*[:=]?\s*(?:"[^"]*"|'[^']*'|[^\s"'`,;}]*)/gi,
    REDACTED_SESSION,
  );
}

function hasSessionMarker(bytes: Uint8Array): boolean {
  return Buffer.from(bytes).includes(SESSION_TOKEN_MARKER);
}

/**
 * Writes one evidence file into {@link evidenceDir}.
 *
 * String payloads are redacted first; every payload (text or binary) is
 * scanned for `pd_session` and refused without writing when the marker
 * survives. The file name must be a plain name so it cannot escape the
 * evidence directory. Returns the absolute path written.
 */
export function writeEvidenceFile(
  name: string,
  contents: string | Uint8Array,
  options: EvidencePathOptions = {},
): string {
  if (path.basename(name) !== name || name === "" || name === "." || name === "..") {
    throw new Error(`Evidence file name must be a plain file name: ${name}`);
  }

  const directory = evidenceDir(options);
  const target = path.join(directory, name);
  if (!isOutsideRepository(target, resolveOptions(options).repoRoot)) {
    throw new Error(`Evidence file must be outside the repository; got ${target}`);
  }

  const bytes =
    typeof contents === "string" ? Buffer.from(redactSessionToken(contents), "utf8") : Buffer.from(contents);
  if (hasSessionMarker(bytes)) {
    throw new Error(`Refusing to write evidence containing the session cookie: ${target}`);
  }

  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
}

/**
 * Absolute paths of files under `directory` whose bytes still contain
 * `pd_session`. The live spec asserts this is empty after writing, so a
 * regression in the redaction or a stray writer fails loudly.
 */
export function sessionTokenLeaks(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const leaks: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      leaks.push(...sessionTokenLeaks(entryPath));
    } else if (entry.isFile() && hasSessionMarker(fs.readFileSync(entryPath))) {
      leaks.push(entryPath);
    }
  }
  return leaks;
}
