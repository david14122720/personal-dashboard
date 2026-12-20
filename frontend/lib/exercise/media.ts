/**
 * Pure helpers for exercise visual media: URL allowlist validation matching
 * the backend (`backend/src/exercise/media.rs`), YouTube embed normalization,
 * ordering, and API input conversion.
 */

import type {
  ExerciseMediaInput,
  ExerciseMediaWire,
} from "@/lib/api/exercise";

/** Exact host allowlist kept in sync with the backend media validator. */
export const ALLOWED_EXERCISE_MEDIA_HOSTS = [
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
  "cdn.jsdelivr.net",
  "raw.githubusercontent.com",
  "upload.wikimedia.org",
] as const;

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

export type ExerciseMediaUrlError =
  | "required"
  | "tooLong"
  | "invalid"
  | "https"
  | "host";

/** Validate a manual media URL with the same rules as the backend:
 * https-only, exact host allowlist, no userinfo/port/IPv6/whitespace/backslashes,
 * max 1000 characters. */
export function validateExerciseMediaUrl(
  raw: string,
): ExerciseMediaUrlError | null {
  const trimmed = raw.trim();
  if (!trimmed) return "required";
  if (trimmed.length > 1000) return "tooLong";
  if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) return "invalid";
  if (trimmed.slice(0, 8).toLowerCase() !== "https://") return "https";
  const rest = trimmed.slice(8);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  if (
    !authority ||
    authority.includes("@") ||
    authority.includes(":") ||
    authority.includes("[") ||
    authority.includes("]")
  ) {
    return "invalid";
  }
  const host = authority.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host)) return "invalid";
  if (!(ALLOWED_EXERCISE_MEDIA_HOSTS as readonly string[]).includes(host)) {
    return "host";
  }
  return null;
}

/** Normalize YouTube watch/youtu.be/shorts/embed URLs to the privacy-friendly
 * youtube-nocookie embed URL. Returns null for unsupported/invalid URLs. */
export function normalizeYouTubeEmbedUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.has(host)) return null;
  const path = parsed.pathname.replace(/\/+$/, "");
  let id = "";
  if (host === "youtu.be") {
    id = path.replace(/^\/+/, "");
    if (!id || id.includes("/")) return null;
  } else if (path === "/watch") {
    id = parsed.searchParams.get("v") ?? "";
  } else if (path.startsWith("/embed/")) {
    id = path.slice("/embed/".length);
    if (!id || id.includes("/")) return null;
  } else if (path.startsWith("/shorts/")) {
    id = path.slice("/shorts/".length);
    if (!id || id.includes("/")) return null;
  } else {
    return null;
  }
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  return `https://www.youtube-nocookie.com/embed/${id}`;
}

/** Stable position ordering (backend already sorts; the UI sorts defensively). */
export function sortExerciseMedia(
  media: ExerciseMediaWire[],
): ExerciseMediaWire[] {
  return [...media].sort((a, b) => a.position - b.position);
}

/** Whether a visible media row belongs to the caller's manual list and can be
 * removed through the media delete endpoint. Global curated rows keep
 * `match_confidence` exact/high and non-manual sources. */
export function isCallerManualMedia(media: ExerciseMediaWire): boolean {
  return media.match_confidence === "manual" || media.source === "manual";
}

/** Convert a visible media wire row into the PUT input contract (strips id,
 * position, match_confidence and exercise_id). */
export function toExerciseMediaInput(
  media: ExerciseMediaWire,
): ExerciseMediaInput {
  const input: ExerciseMediaInput = {
    type: media.type,
    url: media.url,
    source: media.source,
  };
  if (media.license) input.license = media.license;
  if (media.attribution_text) input.attribution_text = media.attribution_text;
  return input;
}

/** YouTube search fallback used when no media is available. */
export function youTubeSearchUrl(name: string): string {
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(
    `${name} exercise how to`,
  )}`;
}
