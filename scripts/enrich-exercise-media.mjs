#!/usr/bin/env node
// Deterministic exercise catalog enrichment plan for T11 (S2/S3).
//
// Reads the vendored free-exercise-db catalog and fetches ONLY the two pinned
// upstream JSON documents (never scrapes, never downloads images/videos):
//
//   * free-exercise-db images: remote URLs pinned to
//     d050df22ecb2f202e73363c6d0059d8a478de055 (same rule as
//     backend/src/bin/import_exercise_catalog.rs).
//   * RepDB free tier: JSON + relative WebP paths pinned to
//     240f80216db18050f19d9cd8402ca126476d2b96. Only remote raw URLs are
//     emitted; the dataset itself is never vendored or redistributed.
//     License: RepDB Free Tier License v1.0, attribution required.
//   * exercemus/exercises: minified-exercises.json pinned to
//     8286156245c1ad0536e17e74e04d89036ab83876. Only YouTube embed URLs are
//     emitted (normalized exactly like backend/src/exercise/media.rs), with
//     per-exercise license/author attribution when present.
//
// Forbidden sources (hasaneyldrm/Gym visual, ExerciseDB, search engines) are
// never consulted. Output JSON goes to stdout for import_exercise_media; the
// human-readable matching plan goes to stderr.
//
// Matching is deliberately conservative:
//   * names are normalized: NFKD -> strip accents -> lowercase -> non
//     alphanumeric becomes a space -> collapse whitespace. Match-only aliases
//     are explicit: fan bike -> air bike and token tricep -> triceps.
//   * equipment must be compatible after token normalization; upstream
//     `body only` / `none` / RepDB bodyweight (missing equipment with
//     is_bodyweight=true) all mean "no equipment". A few exact synonyms are
//     mapped (kettlebells -> kettlebell, resistance/loop band -> bands,
//     e-z curl bar/ez_bar -> ez bar, stability_ball -> exercise ball,
//     air_bike -> machine, machine-specific names -> machine, ...).
//     Unknown/missing equipment is never treated as compatible.
//   * primary muscles are mapped to free-exercise-db's 17-muscle vocabulary
//     (for example abs/rectus_abdominis/obliques -> abdominals,
//     quads -> quadriceps, gluteus_maximus -> glutes, lateral_deltoid ->
//     shoulders).
//   * confidence:
//       exact = normalized name equal AND equipment compatible AND primary
//               muscle overlap;
//       high  = normalized name equal AND equipment compatible (muscle sets
//               differ; documented muscle mismatch), OR token Dice similarity
//               >= 0.9 AND equipment compatible AND primary muscle overlap.
//   * anything ambiguous (two equally good candidates for one entry or for
//     one free exercise within the same source) is skipped, never guessed.
//   * home-eligible exercises (no equipment, bands, dumbbells only) are
//     ordered first in output/report.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FREE_EXERCISE_DB_COMMIT = "d050df22ecb2f202e73363c6d0059d8a478de055";
export const FREE_EXERCISE_DB_IMAGE_BASE_URL =
  `https://raw.githubusercontent.com/yuhonas/free-exercise-db/${FREE_EXERCISE_DB_COMMIT}/exercises/`;

export const REPDB_COMMIT = "240f80216db18050f19d9cd8402ca126476d2b96";
export const REPDB_RAW_BASE_URL =
  `https://raw.githubusercontent.com/RepDB/exercise-dataset/${REPDB_COMMIT}/`;
export const REPDB_DATA_URL = `${REPDB_RAW_BASE_URL}exercises.json`;
export const REPDB_LICENSE = "RepDB Free Tier License v1.0";
export const REPDB_ATTRIBUTION = "Exercise data by RepDB (repdb.co)";

export const EXERCEMUS_COMMIT = "8286156245c1ad0536e17e74e04d89036ab83876";
export const EXERCEMUS_DATA_URL =
  `https://raw.githubusercontent.com/exercemus/exercises/${EXERCEMUS_COMMIT}/minified-exercises.json`;
export const EXERCEMUS_FALLBACK_LICENSE = "MIT (exercemus/exercises) + términos de la fuente original";
export const EXERCEMUS_SOURCE_NOTE = `exercemus/exercises @ ${EXERCEMUS_COMMIT}`;

export const FREE_IMAGE_LICENSE =
  "Unlicense (datos); licencia de imágenes poco clara — solo uso personal, no redistribuir";
export const FREE_IMAGE_ATTRIBUTION =
  `Imágenes de yuhonas/free-exercise-db @ ${FREE_EXERCISE_DB_COMMIT}; ` +
  "derechos de imagen del upstream poco claros — solo uso personal, sin redistribución";

export const SIMILARITY_THRESHOLD = 0.9;
export const DEFAULT_TIMEOUT_MS = 30_000;

// Mirrors backend/src/exercise/media.rs ALLOWED_MEDIA_HOSTS exactly.
const ALLOWED_MEDIA_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
  "cdn.jsdelivr.net",
  "raw.githubusercontent.com",
  "upload.wikimedia.org",
]);

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

const MAX_MEDIA_URL_LEN = 1000;

const BODYWEIGHT_TOKENS = new Set([
  "",
  "body only",
  "body-only",
  "bodyonly",
  "bodyweight",
  "body weight",
  "body-weight",
  "none",
  "no equipment",
  "no-equipment",
]);

const EQUIPMENT_ALIASES = new Map(
  Object.entries({
    kettlebells: "kettlebell",
    kettlebell: "kettlebell",
    dumbbells: "dumbbell",
    dumbbell: "dumbbell",
    barbells: "barbell",
    barbell: "barbell",
    bands: "bands",
    band: "bands",
    "resistance band": "bands",
    "loop band": "bands",
    "ez bar": "ez bar",
    "ez curl bar": "ez bar",
    "e z curl bar": "ez bar",
    "e-z curl bar": "ez bar",
    "exercise ball": "exercise ball",
    "stability ball": "exercise ball",
    "swiss ball": "exercise ball",
    "medicine ball": "medicine ball",
    "med ball": "medicine ball",
    "foam roll": "foam roll",
    "foam roller": "foam roll",
    "flat bench": "bench",
    bench: "bench",
    "pull up bar": "pull up bar",
    "pullup bar": "pull up bar",
    "ab wheel": "ab wheel",
    rollers: "foam roll",
    cable: "cable",
    machine: "machine",
    "air bike": "machine",
  }),
);

// Explicit, conservative match-only aliases on top of normalizeName. Public
// normalizeName output stays unchanged.
const MATCH_NAME_ALIASES = new Map(
  Object.entries({
    "fan bike": "air bike",
  }),
);

const MATCH_NAME_TOKEN_ALIASES = new Map(
  Object.entries({
    tricep: "triceps",
  }),
);

const MACHINE_ALIASES = new Set([
  "elliptical",
  "elliptical trainer",
  "leg press",
  "leg curl",
  "leg extension",
  "hack squat",
  "pec deck",
  "machine",
]);

const MUSCLE_ALIASES = new Map(
  Object.entries({
    abs: "abdominals",
    abdominals: "abdominals",
    abdominal: "abdominals",
    "rectus abdominis": "abdominals",
    "transverse abdominis": "abdominals",
    "transversus abdominis": "abdominals",
    obliques: "abdominals",
    quadriceps: "quadriceps",
    quadricep: "quadriceps",
    quads: "quadriceps",
    quad: "quadriceps",
    shoulders: "shoulders",
    shoulder: "shoulders",
    deltoids: "shoulders",
    deltoid: "shoulders",
    "anterior deltoid": "shoulders",
    "lateral deltoid": "shoulders",
    "posterior deltoid": "shoulders",
    "infraspinatus teres minor": "shoulders",
    infraspinatus: "shoulders",
    "teres minor": "shoulders",
    chest: "chest",
    pectorals: "chest",
    pectoralis: "chest",
    "pectoralis major": "chest",
    "pec major": "chest",
    triceps: "triceps",
    "triceps brachii": "triceps",
    biceps: "biceps",
    "biceps brachii": "biceps",
    brachialis: "biceps",
    forearms: "forearms",
    forearm: "forearms",
    "forearm flexors": "forearms",
    "forearm extensors": "forearms",
    brachioradialis: "forearms",
    lats: "lats",
    lat: "lats",
    "latissimus dorsi": "lats",
    "middle back": "middle back",
    rhomboids: "middle back",
    rhomboid: "middle back",
    "lower back": "lower back",
    "erector spinae": "lower back",
    "quadratus lumborum": "lower back",
    traps: "traps",
    trapezius: "traps",
    glutes: "glutes",
    glute: "glutes",
    "gluteus maximus": "glutes",
    "gluteus medius": "glutes",
    "gluteus minimus": "glutes",
    hamstrings: "hamstrings",
    hamstring: "hamstrings",
    calves: "calves",
    calf: "calves",
    gastrocnemius: "calves",
    soleus: "calves",
    adductors: "adductors",
    adductor: "adductors",
    abductors: "abductors",
    abductor: "abductors",
    neck: "neck",
  }),
);

function cleanText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function cleanStringArray(values) {
  if (!Array.isArray(values)) return [];
  return values
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter((value) => value.length > 0);
}

function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

/// Normalize a display name: strip accents, lowercase, replace symbols with
/// spaces, collapse whitespace.
export function normalizeName(raw) {
  return String(raw ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/// Normalize a name for cross-source matching: applies explicit token and
/// full-name aliases (tricep -> triceps, fan bike -> air bike) without
/// changing the public normalizeName behavior.
export function normalizeMatchName(raw) {
  const normalized = normalizeName(raw);
  if (!normalized) return "";
  const tokenNormalized = normalized
    .split(" ")
    .map((token) => MATCH_NAME_TOKEN_ALIASES.get(token) || token)
    .join(" ");
  return MATCH_NAME_ALIASES.get(tokenNormalized) || tokenNormalized;
}

export function tokenizeName(raw) {
  const normalized = normalizeName(raw);
  return normalized ? normalized.split(" ") : [];
}

/// Sørensen–Dice similarity over the multiset of normalized name tokens.
/// 1.0 = identical token multiset, 0.0 = no shared tokens.
export function tokenSimilarity(a, b) {
  const tokensA = tokenizeName(a);
  const tokensB = tokenizeName(b);
  if (tokensA.length === 0 || tokensB.length === 0) return 0;
  const countsA = new Map();
  for (const token of tokensA) countsA.set(token, (countsA.get(token) || 0) + 1);
  let intersection = 0;
  for (const token of tokensB) {
    const remaining = countsA.get(token) || 0;
    if (remaining > 0) {
      intersection += 1;
      countsA.set(token, remaining - 1);
    }
  }
  return (2 * intersection) / (tokensA.length + tokensB.length);
}

function normalizeEquipmentToken(rawToken) {
  const token = String(rawToken ?? "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  if (BODYWEIGHT_TOKENS.has(token)) return "";
  if (EQUIPMENT_ALIASES.has(token)) return EQUIPMENT_ALIASES.get(token);
  if (MACHINE_ALIASES.has(token) || token.endsWith(" machine")) return "machine";
  return token;
}

/// Returns a sorted canonical equipment token array, or null when the source
/// explicitly lacks enough equipment information (unknown -> never compatible).
export function canonicalEquipmentTokens(rawValues) {
  if (rawValues == null) return [];
  const values = Array.isArray(rawValues) ? rawValues : [rawValues];
  if (values.length === 0) return [];
  const tokens = [];
  for (const raw of values) {
    if (raw == null) continue;
    const token = normalizeEquipmentToken(raw);
    if (token) tokens.push(token);
  }
  return uniqueStrings(tokens).sort();
}

function freeEquipmentTokens(raw) {
  const equipment = raw?.equipment;
  if (equipment == null || (typeof equipment === "string" && equipment.trim() === "")) {
    return [];
  }
  return canonicalEquipmentTokens([equipment]);
}

function repdbEquipmentTokens(raw) {
  const equipment = raw?.equipment;
  if (typeof equipment === "string" && equipment.trim() !== "") {
    return canonicalEquipmentTokens([equipment]);
  }
  // Pinned RepDB omits `equipment` for bodyweight movements and marks them
  // is_bodyweight=true. An explicit false without equipment is unknown.
  if (raw?.is_bodyweight === false) return null;
  return [];
}

function exercemusEquipmentTokens(raw) {
  const equipment = raw?.equipment;
  if (Array.isArray(equipment)) {
    if (equipment.length === 0) return [];
    return canonicalEquipmentTokens(equipment);
  }
  if (typeof equipment === "string" && equipment.trim() !== "") {
    return canonicalEquipmentTokens([equipment]);
  }
  return null;
}

export function compactEquipment(tokens) {
  if (!Array.isArray(tokens)) return null;
  return tokens.filter((token) => typeof token === "string" && token !== "").sort();
}

export function equipmentCompatible(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const left = canonicalEquipmentTokens(a);
  const right = canonicalEquipmentTokens(b);
  return left.length === right.length && left.every((token, index) => token === right[index]);
}

/// Home-eligible = no equipment, bands or dumbbells only.
export function isHomeEligible(tokens) {
  if (!Array.isArray(tokens)) return false;
  const canonical = canonicalEquipmentTokens(tokens);
  return canonical.every((token) => token === "bands" || token === "dumbbell");
}

export function normalizeMuscleToken(raw) {
  const token = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  return MUSCLE_ALIASES.get(token) || token;
}

export function canonicalMuscleSet(rawValues) {
  const values = Array.isArray(rawValues) ? rawValues : [];
  const out = new Set();
  for (const raw of values) {
    const token = normalizeMuscleToken(raw);
    if (token) out.add(token);
  }
  return out;
}

export function primaryMuscleOverlap(a, b) {
  if (!(a instanceof Set) || !(b instanceof Set)) return false;
  for (const muscle of a) {
    if (b.has(muscle)) return true;
  }
  return false;
}

function isAllowedMediaUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_MEDIA_URL_LEN ||
    trimmed !== rawUrl ||
    /[\s\p{C}\\]/u.test(trimmed)
  ) {
    return false;
  }
  if (trimmed.slice(0, 8).toLowerCase() !== "https://") return false;
  const rest = trimmed.slice(8);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  if (!authority || /[@:[\]]/.test(authority)) return false;
  const host = authority.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host)) return false;
  if (!ALLOWED_MEDIA_HOSTS.has(host)) return false;
  return true;
}

function isRequiredYoutubeHost(host) {
  return YOUTUBE_HOSTS.has(host);
}

function isValidYoutubeId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{11}$/.test(id);
}

/// YouTube normalization matching backend/src/exercise/media.rs:
/// watch?v=, youtu.be/<id>, /embed/<id>, /shorts/<id> on allowed YouTube
/// hosts -> https://www.youtube-nocookie.com/embed/<id>. Returns null on any
/// invalid or non-YouTube input.
export function normalizeYouTubeUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  // media.rs trims the raw value before applying the strict host/path rules.
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_MEDIA_URL_LEN ||
    /[\s\p{C}\\]/u.test(trimmed)
  ) {
    return null;
  }
  if (trimmed.slice(0, 8).toLowerCase() !== "https://") return null;
  const rest = trimmed.slice(8);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  if (!authority || /[@:[\]]/.test(authority)) return null;
  const host = authority.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host) || !isRequiredYoutubeHost(host)) return null;
  const afterAuthority = rest.slice(authorityEnd === -1 ? rest.length : authorityEnd);
  const withoutFragment = afterAuthority.split("#")[0];
  const questionIndex = withoutFragment.indexOf("?");
  const pathPart = questionIndex === -1 ? withoutFragment : withoutFragment.slice(0, questionIndex);
  const query = questionIndex === -1 ? "" : withoutFragment.slice(questionIndex + 1);
  const trimmedPath = pathPart.replace(/\/+$/, "");

  let id;
  if (host === "youtu.be") {
    id = trimmedPath.replace(/^\/+/, "");
    if (!id || id.includes("/")) return null;
  } else if (trimmedPath === "/watch") {
    const pairs = query.split("&");
    id = "";
    for (const pair of pairs) {
      const eq = pair.indexOf("=");
      if (eq === -1) continue;
      if (pair.slice(0, eq) === "v") {
        id = pair.slice(eq + 1);
        break;
      }
    }
    if (!id) return null;
  } else if (trimmedPath.startsWith("/embed/")) {
    id = trimmedPath.slice("/embed/".length);
    if (!id || id.includes("/")) return null;
  } else if (trimmedPath.startsWith("/shorts/")) {
    id = trimmedPath.slice("/shorts/".length);
    if (!id || id.includes("/")) return null;
  } else {
    return null;
  }
  if (!isValidYoutubeId(id)) return null;
  return `https://www.youtube-nocookie.com/embed/${id}`;
}

function pinRelativePath(
  rawPath,
  baseUrl,
  { allowAbsolute = false, allowLeadingSlash = true } = {},
) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    return allowAbsolute ? trimmed : null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;
  if (!allowLeadingSlash && trimmed.startsWith("/")) return null;
  const relative = trimmed.replace(/^\/+/, "");
  if (!relative) return null;
  const segments = relative.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    return null;
  }
  return `${baseUrl}${relative}`;
}

export function normalizeFreeImageUrl(rawPath) {
  // Mirrors backend/src/bin/import_exercise_catalog.rs: relative paths are
  // pinned to the commit; absolute URLs are kept (then host-validated).
  return pinRelativePath(rawPath, FREE_EXERCISE_DB_IMAGE_BASE_URL, { allowAbsolute: true });
}

export function normalizeFreeImages(values) {
  if (!Array.isArray(values)) return [];
  const urls = [];
  for (const value of values) {
    const url = normalizeFreeImageUrl(value);
    if (url && isAllowedMediaUrl(url)) urls.push(url);
  }
  return uniqueStrings(urls);
}

export function normalizeRepdbImagePath(rawPath) {
  // RepDB paths are always relative to the pinned repository commit.
  const url = pinRelativePath(rawPath, REPDB_RAW_BASE_URL, {
    allowAbsolute: false,
    allowLeadingSlash: false,
  });
  return url && isAllowedMediaUrl(url) ? url : null;
}

function normalizeRepdbImages(images) {
  const flat = images && typeof images === "object" ? images.flat : null;
  if (!flat || typeof flat !== "object") return [];
  const paths = [];
  const start = normalizeRepdbImagePath(flat.start);
  const peak = normalizeRepdbImagePath(flat.peak);
  if (start || peak) {
    if (start) paths.push(start);
    if (peak) paths.push(peak);
  } else {
    const main = normalizeRepdbImagePath(flat.main);
    if (main) paths.push(main);
  }
  return uniqueStrings(paths);
}

/// Extract exercemus license/author/source metadata. Per-exercise license
/// (usually CC-BY-SA with license_author) wins; otherwise the repository MIT
/// fallback + upstream terms note is used. Attribution always includes source.
export function exercemusLicenseInfo(raw) {
  const author =
    cleanText(raw?.license_author) ||
    cleanText(raw?.author) ||
    cleanText(raw?.licenseAuthor) ||
    null;
  const rawLicense = raw?.license;
  let label = null;
  let url = null;
  let fallback = false;

  if (rawLicense && typeof rawLicense === "object") {
    const fullName =
      cleanText(rawLicense.full_name) ||
      cleanText(rawLicense.name) ||
      cleanText(rawLicense.short_name);
    const shortName = cleanText(rawLicense.short_name);
    if (fullName) {
      label = shortName && !fullName.includes(shortName) ? `${fullName} (${shortName})` : fullName;
    }
    url = cleanText(rawLicense.url) || cleanText(rawLicense.license_url) || null;
  } else if (typeof rawLicense === "string" && rawLicense.trim()) {
    label = rawLicense.trim();
    url = cleanText(raw?.license_url) || cleanText(raw?.licenseUrl) || null;
  }

  if (!label) {
    fallback = true;
    label = EXERCEMUS_FALLBACK_LICENSE;
  }

  const license = url ? `${label} — ${url}` : label;
  const attributionParts = [];
  if (author) attributionParts.push(`Video de ${author}`);
  if (fallback) {
    attributionParts.push(
      "Sin metadatos de licencia por ejercicio; aplica la licencia MIT de exercemus/exercises y los términos de la fuente original",
    );
  } else {
    attributionParts.push(`Licencia: ${label}${url ? ` — ${url}` : ""}`);
  }
  attributionParts.push(`Fuente: ${EXERCEMUS_SOURCE_NOTE}`);
  const attribution = attributionParts.join("; ");

  return { license, attribution, author, label, url, fallback };
}

function extractExerciseArray(payload, label) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.exercises)) return payload.exercises;
  throw new Error(`${label} JSON must be an array or an object with an exercises array`);
}

export function normalizeFreeExercise(raw) {
  const id = cleanText(raw?.id);
  const name = cleanText(raw?.name);
  if (!id) throw new Error("free-exercise-db exercise is missing an id");
  if (!name) throw new Error(`free-exercise-db exercise ${id} is missing a name`);
  const equipment = freeEquipmentTokens(raw);
  const primaryMuscles = canonicalMuscleSet(raw?.primaryMuscles ?? raw?.primary_muscles ?? []);
  return {
    kind: "free",
    id,
    name,
    normalizedName: normalizeMatchName(name),
    equipmentTokens: equipment,
    primaryMuscles,
    homeEligible: isHomeEligible(equipment),
    images: normalizeFreeImages(raw?.images ?? []),
  };
}

export function normalizeRepdbExercise(raw) {
  const id = cleanText(raw?.id);
  const name = cleanText(raw?.name_en);
  const nameEs = cleanText(raw?.name_es);
  const instructionsEs = cleanStringArray(raw?.instructions_es);
  const equipment = repdbEquipmentTokens(raw);
  const primaryMuscles = canonicalMuscleSet(raw?.primary_muscles ?? raw?.primaryMuscles ?? []);
  const images = normalizeRepdbImages(raw?.images);
  return {
    kind: "repdb",
    id: id || null,
    name,
    normalizedName: normalizeMatchName(name),
    nameEs,
    instructionsEs,
    equipmentTokens: equipment,
    primaryMuscles,
    images,
  };
}

export function normalizeExercemusExercise(raw) {
  const name = cleanText(raw?.name);
  const videoUrl = normalizeYouTubeUrl(raw?.video);
  const licenseInfo = exercemusLicenseInfo(raw);
  const equipment = exercemusEquipmentTokens(raw);
  const primaryMuscles = canonicalMuscleSet(raw?.primary_muscles ?? raw?.primaryMuscles ?? []);
  return {
    kind: "exercemus",
    name,
    normalizedName: normalizeMatchName(name),
    videoUrl,
    equipmentTokens: equipment,
    primaryMuscles,
    licenseInfo,
  };
}

function confidenceRank(confidence) {
  return confidence === "exact" ? 2 : 1;
}

/// Match one external source to free-exercise-db. Returns winners plus
/// ambiguity/skip counts. All resolution is deterministic and conservative.
export function matchSource(sourceName, entries, freeExercises) {
  const candidates = [];
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex];
    if (!entry.name || !entry.normalizedName) continue;
    if (!Array.isArray(entry.equipmentTokens)) continue; // unknown equipment never matches
    for (const free of freeExercises) {
      if (!Array.isArray(free.equipmentTokens)) continue;
      if (!equipmentCompatible(entry.equipmentTokens, free.equipmentTokens)) continue;
      const sameName = entry.normalizedName === free.normalizedName;
      const overlap = primaryMuscleOverlap(entry.primaryMuscles, free.primaryMuscles);
      if (sameName) {
        if (overlap) {
          candidates.push({
            entryKey: `${sourceName}:${entryIndex}`,
            entry,
            free,
            confidence: "exact",
            reason: "name_equal+equipment_compatible+primary_muscle_overlap",
          });
        } else {
          candidates.push({
            entryKey: `${sourceName}:${entryIndex}`,
            entry,
            free,
            confidence: "high",
            reason: "name_equal+equipment_compatible+primary_muscle_mismatch",
          });
        }
      } else {
        const similarity = tokenSimilarity(entry.normalizedName, free.normalizedName);
        if (similarity >= SIMILARITY_THRESHOLD && overlap) {
          candidates.push({
            entryKey: `${sourceName}:${entryIndex}`,
            entry,
            free,
            confidence: "high",
            reason:
              `token_similarity=${similarity.toFixed(4)}+equipment_compatible+` +
              "primary_muscle_overlap",
          });
        }
      }
    }
  }

  const stats = {
    candidates: candidates.length,
    ambiguousEntries: 0,
    ambiguousFreeExercises: 0,
    dominated: 0,
    matched: 0,
  };

  // Step 1: each external entry may have only one unique best free match.
  const byEntry = new Map();
  for (const candidate of candidates) {
    if (!byEntry.has(candidate.entryKey)) byEntry.set(candidate.entryKey, []);
    byEntry.get(candidate.entryKey).push(candidate);
  }
  const entryWinners = [];
  for (const group of byEntry.values()) {
    let bestRank = 0;
    for (const candidate of group) {
      bestRank = Math.max(bestRank, confidenceRank(candidate.confidence));
    }
    const best = group.filter((candidate) => confidenceRank(candidate.confidence) === bestRank);
    stats.dominated += group.length - best.length;
    if (best.length > 1) {
      stats.ambiguousEntries += 1;
      continue;
    }
    entryWinners.push(best[0]);
  }

  // Step 2: each free exercise may have only one unique best entry from this
  // source. Ties are ambiguous and skipped; lower-confidence candidates lose.
  const byFree = new Map();
  for (const candidate of entryWinners) {
    if (!byFree.has(candidate.free.id)) byFree.set(candidate.free.id, []);
    byFree.get(candidate.free.id).push(candidate);
  }
  const winners = [];
  for (const group of byFree.values()) {
    let bestRank = 0;
    for (const candidate of group) {
      bestRank = Math.max(bestRank, confidenceRank(candidate.confidence));
    }
    const best = group.filter((candidate) => confidenceRank(candidate.confidence) === bestRank);
    stats.dominated += group.length - best.length;
    if (best.length > 1) {
      stats.ambiguousFreeExercises += 1;
      continue;
    }
    winners.push(best[0]);
  }
  winners.sort((a, b) =>
    a.free.id < b.free.id ? -1 : a.free.id > b.free.id ? 1 : 0,
  );
  stats.matched = winners.length;
  return { winners, stats };
}

function confidenceBreakdown(winners) {
  let exact = 0;
  let high = 0;
  for (const winner of winners) {
    if (winner.confidence === "exact") exact += 1;
    else high += 1;
  }
  return { total: winners.length, exact, high };
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/// Pure enrichment builder used by the CLI and unit tests.
export function buildEnrichment({
  freeExercises,
  repdbExercises,
  exercemusExercises,
}) {
  if (!Array.isArray(freeExercises)) throw new Error("freeExercises must be an array");
  if (!Array.isArray(repdbExercises)) throw new Error("repdbExercises must be an array");
  if (!Array.isArray(exercemusExercises)) throw new Error("exercemusExercises must be an array");

  const normalizedFree = freeExercises.map(normalizeFreeExercise);
  const freeIds = new Set();
  for (const free of normalizedFree) {
    if (freeIds.has(free.id)) throw new Error(`duplicate free-exercise-db id: ${free.id}`);
    freeIds.add(free.id);
  }
  const normalizedRepdb = repdbExercises.map(normalizeRepdbExercise);
  const normalizedExercemus = exercemusExercises.map(normalizeExercemusExercise);

  const exercemusWithoutVideo = normalizedExercemus.filter((entry) => !entry.videoUrl && entry.name);
  const exercemusVideoEntries = normalizedExercemus.filter(
    (entry) => entry.name && entry.videoUrl,
  );

  const repdbResult = matchSource("repdb", normalizedRepdb, normalizedFree);
  const exercemusResult = matchSource("exercemus", exercemusVideoEntries, normalizedFree);

  const repdbByFree = new Map(
    repdbResult.winners.map((winner) => [winner.free.id, winner]),
  );
  const exercemusByFree = new Map(
    exercemusResult.winners.map((winner) => [winner.free.id, winner]),
  );

  let invalidMediaUrls = 0;
  let translationUpdates = 0;
  const mediaCounts = { "free-exercise-db": 0, repdb: 0, exercemus: 0 };
  const exercises = [];

  for (const free of normalizedFree) {
    const media = [];
    const matches = {};

    // 1) free-exercise-db images (always global, exact rows in source order).
    for (const url of free.images) {
      media.push({
        type: "image",
        url,
        source: "free-exercise-db",
        license: FREE_IMAGE_LICENSE,
        attribution_text: FREE_IMAGE_ATTRIBUTION,
        match_confidence: "exact",
      });
    }

    // 2) RepDB match: remote pinned WebP images + Spanish translations.
    let translations = null;
    const repdb = repdbByFree.get(free.id);
    if (repdb) {
      matches.repdb = {
        id: repdb.entry.id,
        name: repdb.entry.name,
        confidence: repdb.confidence,
        reason: repdb.reason,
      };
      for (const url of repdb.entry.images) {
        media.push({
          type: "image",
          url,
          source: "repdb",
          license: REPDB_LICENSE,
          attribution_text: REPDB_ATTRIBUTION,
          match_confidence: repdb.confidence,
        });
      }
      if (repdb.entry.nameEs || repdb.entry.instructionsEs.length > 0) {
        translations = {
          name_es: repdb.entry.nameEs,
          instructions_es:
            repdb.entry.instructionsEs.length > 0 ? repdb.entry.instructionsEs : null,
        };
        translationUpdates += 1;
      }
    }

    // 3) exercemus match with a YouTube video -> normalized nocookie embed.
    const exercemus = exercemusByFree.get(free.id);
    if (exercemus) {
      matches.exercemus = {
        name: exercemus.entry.name,
        confidence: exercemus.confidence,
        reason: exercemus.reason,
      };
      media.push({
        type: "youtube",
        url: exercemus.entry.videoUrl,
        source: "exercemus",
        license: exercemus.entry.licenseInfo.license,
        attribution_text: exercemus.entry.licenseInfo.attribution,
        match_confidence: exercemus.confidence,
      });
    }

    const validMedia = [];
    const seenKeys = new Set();
    for (const row of media) {
      if (!isAllowedMediaUrl(row.url)) {
        invalidMediaUrls += 1;
        continue;
      }
      const key = `${row.type}|${row.url}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const positioned = { ...row, position: validMedia.length };
      validMedia.push(positioned);
      mediaCounts[row.source] += 1;
    }

    if (validMedia.length > 0 || translations) {
      exercises.push({
        exercise_id: free.id,
        home_eligible: free.homeEligible,
        translations,
        matches,
        media: validMedia,
      });
    }
  }

  // Home-eligible exercises first, then id (locale-independent ordering).
  exercises.sort((a, b) => {
    if (a.home_eligible !== b.home_eligible) return a.home_eligible ? -1 : 1;
    return compareStrings(a.exercise_id, b.exercise_id);
  });

  const repdbMatches = confidenceBreakdown(repdbResult.winners);
  const exercemusMatches = confidenceBreakdown(exercemusResult.winners);
  const homeIds = new Set(
    normalizedFree.filter((free) => free.homeEligible).map((free) => free.id),
  );
  const repdbHomeMatches = repdbResult.winners.filter((w) => homeIds.has(w.free.id));
  const exercemusHomeMatches = exercemusResult.winners.filter((w) => homeIds.has(w.free.id));

  const summary = {
    total_free_exercises: normalizedFree.length,
    home_eligible_free_exercises: homeIds.size,
    free_media_rows: mediaCounts["free-exercise-db"],
    repdb_media_rows: mediaCounts.repdb,
    exercemus_media_rows: mediaCounts.exercemus,
    total_media_rows: mediaCounts["free-exercise-db"] + mediaCounts.repdb + mediaCounts.exercemus,
    translation_updates: translationUpdates,
    repdb_matches: {
      ...repdbMatches,
      home_eligible: repdbHomeMatches.length,
      skipped_ambiguous_entries: repdbResult.stats.ambiguousEntries,
      skipped_ambiguous_free_exercises: repdbResult.stats.ambiguousFreeExercises,
      skipped_dominated: repdbResult.stats.dominated,
    },
    exercemus_matches: {
      ...exercemusMatches,
      home_eligible: exercemusHomeMatches.length,
      skipped_ambiguous_entries: exercemusResult.stats.ambiguousEntries,
      skipped_ambiguous_free_exercises: exercemusResult.stats.ambiguousFreeExercises,
      skipped_dominated: exercemusResult.stats.dominated,
      entries_without_usable_video: exercemusWithoutVideo.length,
    },
    skipped_invalid_media_urls: invalidMediaUrls,
    actionable_exercises: exercises.length,
  };

  const payload = {
    schema_version: 1,
    generated_by: "scripts/enrich-exercise-media.mjs",
    upstream: {
      free_exercise_db: {
        commit: FREE_EXERCISE_DB_COMMIT,
        image_base_url: FREE_EXERCISE_DB_IMAGE_BASE_URL,
        license_note: FREE_IMAGE_LICENSE,
      },
      repdb: {
        commit: REPDB_COMMIT,
        source_url: REPDB_DATA_URL,
        license: REPDB_LICENSE,
        attribution: REPDB_ATTRIBUTION,
        redistribution: "remote URLs only; dataset is not vendored or redistributed",
      },
      exercemus: {
        commit: EXERCEMUS_COMMIT,
        source_url: EXERCEMUS_DATA_URL,
        fallback_license: EXERCEMUS_FALLBACK_LICENSE,
        source_note: EXERCEMUS_SOURCE_NOTE,
      },
    },
    summary,
    exercises,
  };

  return { payload, summary };
}

export function formatPlanReport(summary) {
  return [
    "Enrichment plan (no images/videos downloaded; remote URLs only):",
    `  free-exercise-db exercises: ${summary.total_free_exercises} ` +
      `(home-eligible: ${summary.home_eligible_free_exercises})`,
    `  RepDB matches: ${summary.repdb_matches.total} ` +
      `(exact=${summary.repdb_matches.exact}, high=${summary.repdb_matches.high}, ` +
      `home-eligible=${summary.repdb_matches.home_eligible}; ` +
      `skipped ambiguous=${summary.repdb_matches.skipped_ambiguous_entries + summary.repdb_matches.skipped_ambiguous_free_exercises})`,
    `  Exercemus video matches: ${summary.exercemus_matches.total} ` +
      `(exact=${summary.exercemus_matches.exact}, high=${summary.exercemus_matches.high}, ` +
      `home-eligible=${summary.exercemus_matches.home_eligible}; ` +
      `skipped ambiguous=${summary.exercemus_matches.skipped_ambiguous_entries + summary.exercemus_matches.skipped_ambiguous_free_exercises})`,
    `  Spanish translation updates prepared: ${summary.translation_updates}`,
    `  Media rows prepared: ${summary.total_media_rows} ` +
      `(free-exercise-db=${summary.free_media_rows}, repdb=${summary.repdb_media_rows}, ` +
      `exercemus=${summary.exercemus_media_rows})`,
    "  Coverage (DB) is printed by import_exercise_media after the upsert.",
  ].join("\n");
}

async function fetchJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "user-agent": "personal-dashboard-exercise-enrichment/1.0",
      },
    });
    if (!response.ok) {
      throw new Error(`GET ${url} failed with HTTP ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    if (error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      throw new Error(`GET ${url} timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function parseCliArgs(argv) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const args = {
    freeDataPath: path.resolve(scriptDir, "../backend/data/free-exercise-db/exercises.json"),
    repdbDataPath: null,
    exercemusDataPath: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextValue = () => {
      if (index + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      index += 1;
      return argv[index];
    };
    if (arg === "--free-data") args.freeDataPath = path.resolve(nextValue());
    else if (arg === "--repdb-data") args.repdbDataPath = path.resolve(nextValue());
    else if (arg === "--exercemus-data") args.exercemusDataPath = path.resolve(nextValue());
    else if (arg === "--timeout-ms") {
      const raw = nextValue();
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) throw new Error("--timeout-ms must be positive");
      args.timeoutMs = Math.floor(parsed);
    } else if (arg === "-h" || arg === "--help") args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

const USAGE = `usage: node scripts/enrich-exercise-media.mjs [options]

Options:
  --free-data <path>       Vendored free-exercise-db exercises.json
                           (default backend/data/free-exercise-db/exercises.json)
  --repdb-data <path>      Read a local RepDB exercises.json instead of fetching
                           the pinned GitHub raw URL (offline/testing only)
  --exercemus-data <path>  Read a local exercemus minified-exercises.json instead
                           of fetching the pinned GitHub raw URL (offline/testing only)
  --timeout-ms <ms>        Fetch timeout per upstream request (default ${DEFAULT_TIMEOUT_MS})
  -h, --help               Show this help

Output: enrichment JSON on stdout; matching plan on stderr.`;

async function readJsonFile(filePath, label) {
  const text = await readFile(filePath, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid JSON in ${label} file ${filePath}: ${error.message}`);
  }
}

async function main() {
  let args;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const freePayload = await readJsonFile(args.freeDataPath, "free-exercise-db");
  const freeExercises = extractExerciseArray(freePayload, "free-exercise-db");

  const repdbPayload = args.repdbDataPath
    ? await readJsonFile(args.repdbDataPath, "RepDB")
    : await fetchJson(REPDB_DATA_URL, args.timeoutMs);
  const repdbExercises = extractExerciseArray(repdbPayload, "RepDB");

  const exercemusPayload = args.exercemusDataPath
    ? await readJsonFile(args.exercemusDataPath, "exercemus")
    : await fetchJson(EXERCEMUS_DATA_URL, args.timeoutMs);
  const exercemusExercises = extractExerciseArray(exercemusPayload, "exercemus");

  const { payload, summary } = buildEnrichment({
    freeExercises,
    repdbExercises,
    exercemusExercises,
  });

  process.stderr.write(`${formatPlanReport(summary)}\n`);
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`enrich-exercise-media failed: ${error.message}\n`);
    process.exit(1);
  });
}
