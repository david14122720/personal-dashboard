import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import playwrightConfig from "../playwright.config";
import {
  EVIDENCE_DIR_ENV,
  PLAYWRIGHT_OUTPUT_DIR_ENV,
  findRepositoryRoot,
  evidenceDir,
  playwrightOutputDir,
  redactSessionToken,
  sessionTokenLeaks,
  writeEvidenceFile,
} from "./e2e-evidence";

/**
 * S6: Playwright evidence and trace output must live outside the repository
 * (a screenshot of a logged-in dashboard belongs in os.tmpdir(), not next to
 * the sources) and must never carry the HttpOnly `pd_session` cookie.
 *
 * The repository root is derived the same way production code derives it, so
 * the "outside the repository" assertions cannot be satisfied by a test-only
 * path.
 */
const REPO_ROOT = findRepositoryRoot();

const createdDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-evidence-test-"));
  createdDirs.push(dir);
  return dir;
}

function isOutside(target: string, root: string): boolean {
  const relative = path.relative(root, path.resolve(target));
  return relative !== "" && (relative.startsWith("..") || path.isAbsolute(relative));
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("evidenceDir", () => {
  it("defaults to a directory outside the repository root", () => {
    const dir = evidenceDir();

    expect(isOutside(dir, REPO_ROOT)).toBe(true);
    expect(path.relative(REPO_ROOT, dir).startsWith("..")).toBe(true);
    expect(dir.startsWith(path.resolve(os.tmpdir()))).toBe(true);
  });

  it("honours an env-configured directory outside the repository", () => {
    const configured = path.join(tempDir(), "layout-evidence");

    const dir = evidenceDir({ env: { [EVIDENCE_DIR_ENV]: configured } });

    expect(dir).toBe(path.resolve(configured));
    expect(isOutside(dir, REPO_ROOT)).toBe(true);
  });

  it("refuses an env-configured directory inside the repository", () => {
    const inside = path.join(REPO_ROOT, "frontend", "e2e-evidence");

    expect(() => evidenceDir({ env: { [EVIDENCE_DIR_ENV]: inside } })).toThrow(
      /outside the repository/,
    );
  });

  it("refuses a default directory that would land inside the repository", () => {
    const tmpDir = path.join(REPO_ROOT, "frontend", ".tmp");

    expect(() => evidenceDir({ tmpDir })).toThrow(/outside the repository/);
  });
});

describe("playwrightOutputDir", () => {
  it("keeps traces and run artifacts outside the repository root", () => {
    const dir = playwrightOutputDir();

    expect(isOutside(dir, REPO_ROOT)).toBe(true);
    expect(dir.startsWith(path.resolve(os.tmpdir()))).toBe(true);
  });

  it("honours an env-configured output directory outside the repository", () => {
    const configured = path.join(tempDir(), "playwright-test-results");

    expect(playwrightOutputDir({ env: { [PLAYWRIGHT_OUTPUT_DIR_ENV]: configured } })).toBe(
      path.resolve(configured),
    );
  });

  it("refuses an env-configured output directory inside the repository", () => {
    const inside = path.join(REPO_ROOT, "frontend", "test-results");

    expect(() =>
      playwrightOutputDir({ env: { [PLAYWRIGHT_OUTPUT_DIR_ENV]: inside } }),
    ).toThrow(/outside the repository/);
  });
});

describe("redactSessionToken", () => {
  it("removes the cookie name and its value from text", () => {
    const redacted = redactSessionToken(
      'Cookie: pd_session=abc123; other=1\n{"pd_session": "abc123"}',
    );

    expect(redacted).not.toContain("pd_session");
    expect(redacted).not.toContain("abc123");
    expect(redacted).toContain("other=1");
  });
});

describe("writeEvidenceFile", () => {
  it("writes metrics evidence outside the repository without the session cookie", () => {
    const dir = tempDir();
    const env = { [EVIDENCE_DIR_ENV]: dir };

    const file = writeEvidenceFile(
      "metrics-after.json",
      JSON.stringify({
        cookie: "pd_session=abc123",
        headers: { cookie: "pd_session=abc123" },
        viewports: [],
      }),
      { env },
    );

    expect(isOutside(file, REPO_ROOT)).toBe(true);
    expect(path.dirname(file)).toBe(path.resolve(dir));

    const written = fs.readFileSync(file, "utf8");
    expect(written).not.toContain("pd_session");
    expect(written).not.toContain("abc123");
    expect(JSON.parse(written)).toEqual({ cookie: "[redacted-session]", headers: { cookie: "[redacted-session]" }, viewports: [] });
    expect(sessionTokenLeaks(dir)).toEqual([]);
  });

  it("writes screenshot bytes without the session cookie", () => {
    const dir = tempDir();

    const file = writeEvidenceFile("390-after.png", Buffer.from("not-a-real-png"), {
      env: { [EVIDENCE_DIR_ENV]: dir },
    });

    expect(path.dirname(file)).toBe(path.resolve(dir));
    expect(sessionTokenLeaks(dir)).toEqual([]);
  });

  it("refuses binary evidence that still contains the session cookie", () => {
    const dir = tempDir();
    const options = { env: { [EVIDENCE_DIR_ENV]: dir } };

    expect(() =>
      writeEvidenceFile("leak.png", Buffer.from("pd_session=abc123"), options),
    ).toThrow(/session cookie/);
    expect(fs.existsSync(path.join(dir, "leak.png"))).toBe(false);
  });

  it("rejects file names that would escape the evidence directory", () => {
    const dir = tempDir();
    const options = { env: { [EVIDENCE_DIR_ENV]: dir } };

    expect(() => writeEvidenceFile("../escape.json", "{}", options)).toThrow(/plain file name/);
  });
});

/**
 * S12 (review finding L2): the smoke suite logs in for real, so a trace records
 * the HttpOnly `pd_session` cookie in request headers and the login password in
 * the `/api/auth/login` request body. `retries: 0` alone does not prevent that:
 * `trace: "on-first-retry"` becomes active the moment a CLI or env override
 * enables retries, and the trace lands in `outputDir`. Tracing must therefore be
 * off outright, not conditional on the retry count.
 */
describe("playwright config", () => {
  it("disables traces so a retry can never persist cookies or credentials", () => {
    const use = playwrightConfig.use as { trace?: unknown } | undefined;

    expect(use?.trace).toBe("off");
  });
});

describe("sessionTokenLeaks", () => {
  it("reports an evidence file written outside the helper with the session cookie", () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "rogue-metrics.json"), '{"cookie":"pd_session=abc123"}');
    writeEvidenceFile("metrics-after.json", '{"cookie":"pd_session=abc123"}', {
      env: { [EVIDENCE_DIR_ENV]: dir },
    });

    expect(sessionTokenLeaks(dir)).toEqual([path.join(dir, "rogue-metrics.json")]);
  });

  it("reports nothing for a directory that does not exist yet", () => {
    expect(sessionTokenLeaks(path.join(tempDir(), "missing"))).toEqual([]);
  });
});
