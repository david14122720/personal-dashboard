import test from "node:test";
import assert from "node:assert/strict";

import {
  EXERCEMUS_COMMIT,
  EXERCEMUS_DATA_URL,
  EXERCEMUS_FALLBACK_LICENSE,
  FREE_EXERCISE_DB_COMMIT,
  FREE_EXERCISE_DB_IMAGE_BASE_URL,
  FREE_IMAGE_LICENSE,
  REPDB_ATTRIBUTION,
  REPDB_COMMIT,
  REPDB_DATA_URL,
  REPDB_LICENSE,
  buildEnrichment,
  canonicalEquipmentTokens,
  canonicalMuscleSet,
  equipmentCompatible,
  exercemusLicenseInfo,
  isHomeEligible,
  normalizeFreeImageUrl,
  normalizeFreeImages,
  normalizeMatchName,
  normalizeName,
  normalizeRepdbImagePath,
  normalizeYouTubeUrl,
  primaryMuscleOverlap,
  tokenSimilarity,
} from "./enrich-exercise-media.mjs";

function freeExercise(overrides = {}) {
  return {
    id: "Free_Exercise",
    name: "Free Exercise",
    equipment: "body only",
    primaryMuscles: ["quadriceps"],
    secondaryMuscles: [],
    instructions: ["Step one."],
    category: "strength",
    images: ["Free_Exercise/0.jpg"],
    ...overrides,
  };
}

function repdbExercise(overrides = {}) {
  return {
    id: "rep-exercise",
    name_en: "Free Exercise",
    name_es: "Ejercicio Libre",
    instructions_es: ["Paso uno.", "Paso dos."],
    is_bodyweight: true,
    primary_muscles: ["quadriceps"],
    images: {
      flat: {
        start: "images/flat/rep-exercise-start.webp",
        peak: "images/flat/rep-exercise-peak.webp",
      },
    },
    ...overrides,
  };
}

function exercemusExercise(overrides = {}) {
  return {
    name: "Free Exercise",
    equipment: ["none"],
    primary_muscles: ["quadriceps"],
    video: "https://www.youtube.com/watch?v=abcDEF12345",
    ...overrides,
  };
}

test("normalizeName strips accents/symbols and token similarity is deterministic", () => {
  assert.equal(normalizeName("  Jumping   Jacks "), "jumping jacks");
  assert.equal(normalizeName("Sentadilla Búlgara / 90°"), "sentadilla bulgara 90");
  assert.equal(normalizeName("EZ-Bar Curl (Rope)"), "ez bar curl rope");
  assert.equal(normalizeName(""), "");
  assert.equal(normalizeName(null), "");

  assert.equal(tokenSimilarity("Jumping Jacks", "jumping jacks"), 1);
  assert.equal(tokenSimilarity("Close Grip EZ Bar Press", "close grip ez bar bench press"), 10 / 11);
  assert.equal(tokenSimilarity("Jumping Jacks", "Squats"), 0);
  assert.ok(tokenSimilarity("Close-Grip EZ-Bar Press", "Close-Grip EZ-Bar Bench Press") >= 0.9);
});

test("match aliases equate Fan Bike/Air Bike and Triceps/Tricep without changing normalizeName", () => {
  assert.equal(normalizeName("Fan Bike"), "fan bike");
  assert.equal(normalizeName("Air Bike"), "air bike");
  assert.equal(normalizeMatchName("Fan Bike"), "air bike");
  assert.equal(normalizeMatchName("Fan Bike"), normalizeMatchName("Air Bike"));

  assert.equal(normalizeName("Kettlebell Overhead Tricep Extension"), "kettlebell overhead tricep extension");
  assert.equal(
    normalizeMatchName("Kettlebell Overhead Tricep Extension"),
    normalizeMatchName("Kettlebell Overhead Triceps Extension"),
  );
  assert.equal(
    normalizeMatchName("Kettlebell Overhead Tricep Extension"),
    "kettlebell overhead triceps extension",
  );
});

test("equipment compatibility canonicalizes bodyweight and exact synonyms only", () => {
  assert.deepEqual(canonicalEquipmentTokens(["body only"]), []);
  assert.deepEqual(canonicalEquipmentTokens(["none"]), []);
  assert.deepEqual(canonicalEquipmentTokens(["resistance_band"]), ["bands"]);
  assert.deepEqual(canonicalEquipmentTokens(["loop_band"]), ["bands"]);
  assert.deepEqual(canonicalEquipmentTokens(["kettlebells"]), ["kettlebell"]);
  assert.deepEqual(canonicalEquipmentTokens(["e-z curl bar"]), ["ez bar"]);
  assert.deepEqual(canonicalEquipmentTokens(["stability_ball"]), ["exercise ball"]);
  assert.deepEqual(canonicalEquipmentTokens(["leg_press"]), ["machine"]);
  assert.deepEqual(canonicalEquipmentTokens(["air_bike"]), ["machine"]);

  assert.equal(equipmentCompatible(["body only"], ["none"]), true);
  assert.equal(equipmentCompatible(["air_bike"], ["machine"]), true);
  assert.equal(equipmentCompatible(["e-z curl bar"], ["ez curl bar"]), true);
  assert.equal(equipmentCompatible(["dumbbell"], ["barbell"]), false);
  assert.equal(equipmentCompatible(["body only"], ["dumbbell"]), false);
  assert.equal(equipmentCompatible(null, []), false);
  assert.equal(equipmentCompatible([], ["machine"]), false);

  assert.equal(isHomeEligible([]), true);
  assert.equal(isHomeEligible(["bands"]), true);
  assert.equal(isHomeEligible(["dumbbell"]), true);
  assert.equal(isHomeEligible(["barbell"]), false);
  assert.equal(isHomeEligible(["machine"]), false);
  assert.equal(isHomeEligible(null), false);
});

test("primary muscle vocabulary maps to free-exercise-db tokens", () => {
  const repdbMuscles = canonicalMuscleSet([
    "rectus_abdominis",
    "obliques",
    "lateral_deltoid",
    "gluteus_maximus",
    "hip_flexors",
  ]);
  assert.equal(repdbMuscles.has("abdominals"), true);
  assert.equal(repdbMuscles.has("shoulders"), true);
  assert.equal(repdbMuscles.has("glutes"), true);
  assert.equal(repdbMuscles.has("hip flexors"), true);

  assert.equal(
    primaryMuscleOverlap(
      canonicalMuscleSet(["abs", "quads"]),
      canonicalMuscleSet(["quadriceps"]),
    ),
    true,
  );
  assert.equal(
    primaryMuscleOverlap(
      canonicalMuscleSet(["calves", "glutes"]),
      canonicalMuscleSet(["quadriceps"]),
    ),
    false,
  );
});

test("exact match: name equal + equipment compatible + primary muscle overlap", () => {
  const { payload, summary } = buildEnrichment({
    freeExercises: [
      freeExercise({
        id: "Barbell_Curl",
        name: "Barbell Curl",
        equipment: "barbell",
        primaryMuscles: ["biceps"],
        images: ["Barbell_Curl/0.jpg", "Barbell_Curl/1.jpg"],
      }),
    ],
    repdbExercises: [
      repdbExercise({
        id: "barbell-curl",
        name_en: "Barbell Curl",
        name_es: "Curl con Barra",
        instructions_es: ["Sostén la barra.", "Flexiona los codos."],
        is_bodyweight: false,
        equipment: "barbell",
        primary_muscles: ["biceps_brachii"],
      }),
    ],
    exercemusExercises: [],
  });

  assert.deepEqual(summary.repdb_matches, {
    total: 1,
    exact: 1,
    high: 0,
    home_eligible: 0,
    skipped_ambiguous_entries: 0,
    skipped_ambiguous_free_exercises: 0,
    skipped_dominated: 0,
  });
  const entry = payload.exercises.find((item) => item.exercise_id === "Barbell_Curl");
  assert.ok(entry);
  assert.equal(entry.home_eligible, false);
  assert.equal(entry.matches.repdb.confidence, "exact");
  assert.equal(entry.translations.name_es, "Curl con Barra");
  assert.deepEqual(entry.translations.instructions_es, [
    "Sostén la barra.",
    "Flexiona los codos.",
  ]);

  // Free images first, then RepDB images, with sequential positions.
  assert.deepEqual(
    entry.media.map((row) => [row.source, row.type, row.position]),
    [
      ["free-exercise-db", "image", 0],
      ["free-exercise-db", "image", 1],
      ["repdb", "image", 2],
      ["repdb", "image", 3],
    ],
  );
  const freeRow = entry.media[0];
  assert.equal(
    freeRow.url,
    `${FREE_EXERCISE_DB_IMAGE_BASE_URL}Barbell_Curl/0.jpg`,
  );
  assert.equal(freeRow.match_confidence, "exact");
  assert.equal(freeRow.license, FREE_IMAGE_LICENSE);
  assert.match(freeRow.attribution_text, /solo uso personal/i);
  assert.match(freeRow.attribution_text, /poco claros/i);

  const repdbRows = entry.media.filter((row) => row.source === "repdb");
  assert.deepEqual(
    repdbRows.map((row) => row.url),
    [
      `https://raw.githubusercontent.com/RepDB/exercise-dataset/${REPDB_COMMIT}/images/flat/rep-exercise-start.webp`,
      `https://raw.githubusercontent.com/RepDB/exercise-dataset/${REPDB_COMMIT}/images/flat/rep-exercise-peak.webp`,
    ],
  );
  for (const row of repdbRows) {
    assert.equal(row.type, "image");
    assert.equal(row.license, REPDB_LICENSE);
    assert.equal(row.attribution_text, REPDB_ATTRIBUTION);
    assert.equal(row.match_confidence, "exact");
  }
});

test("explicit aliases match Fan Bike and Kettlebell Overhead Triceps Extension to RepDB images", () => {
  const { payload, summary } = buildEnrichment({
    freeExercises: [
      freeExercise({
        id: "Fan_Bike",
        name: "Fan Bike",
        equipment: "machine",
        primaryMuscles: ["quadriceps"],
        images: [],
      }),
      freeExercise({
        id: "Kettlebell_Overhead_Triceps_Extension",
        name: "Kettlebell Overhead Triceps Extension",
        equipment: "kettlebells",
        primaryMuscles: ["triceps"],
        images: [],
      }),
      freeExercise({
        id: "Unrelated_Exercise",
        name: "Unrelated Exercise",
        equipment: "machine",
        primaryMuscles: ["quadriceps"],
        images: ["Unrelated_Exercise/0.jpg"],
      }),
    ],
    repdbExercises: [
      repdbExercise({
        id: "air-bike",
        name_en: "Air Bike",
        name_es: "Bicicleta de Aire",
        instructions_es: ["Paso uno.", "Paso dos."],
        is_bodyweight: false,
        equipment: "air_bike",
        primary_muscles: ["hamstrings", "quadriceps"],
        images: { flat: { main: "images/flat/air-bike-main.webp" } },
      }),
      repdbExercise({
        id: "kettlebell-overhead-tricep-extension",
        name_en: "Kettlebell Overhead Tricep Extension",
        name_es: "Extensión de tríceps por encima de la cabeza con pesa rusa",
        instructions_es: ["Paso uno.", "Paso dos."],
        is_bodyweight: false,
        equipment: "kettlebell",
        primary_muscles: ["triceps_brachii"],
        images: {
          flat: {
            start: "images/flat/kettlebell-overhead-tricep-extension-start.webp",
            peak: "images/flat/kettlebell-overhead-tricep-extension-peak.webp",
          },
        },
      }),
      repdbExercise({
        id: "unrelated-machine",
        name_en: "Completely Different Movement",
        name_es: "Movimiento distinto",
        instructions_es: ["No debería coincidir."],
        is_bodyweight: false,
        equipment: "machine",
        primary_muscles: ["quadriceps"],
        images: { flat: { main: "images/flat/unrelated-machine-main.webp" } },
      }),
    ],
    exercemusExercises: [],
  });

  assert.equal(summary.repdb_matches.total, 2);
  assert.equal(summary.repdb_matches.exact, 2);
  assert.equal(summary.repdb_matches.high, 0);

  const fanBike = payload.exercises.find((item) => item.exercise_id === "Fan_Bike");
  assert.ok(fanBike);
  assert.equal(fanBike.matches.repdb.id, "air-bike");
  assert.equal(fanBike.matches.repdb.confidence, "exact");
  assert.deepEqual(
    fanBike.media.map((row) => [row.source, row.url, row.position]),
    [
      [
        "repdb",
        `https://raw.githubusercontent.com/RepDB/exercise-dataset/${REPDB_COMMIT}/images/flat/air-bike-main.webp`,
        0,
      ],
    ],
  );

  const kettlebell = payload.exercises.find(
    (item) => item.exercise_id === "Kettlebell_Overhead_Triceps_Extension",
  );
  assert.ok(kettlebell);
  assert.equal(kettlebell.matches.repdb.id, "kettlebell-overhead-tricep-extension");
  assert.equal(kettlebell.matches.repdb.confidence, "exact");
  assert.deepEqual(
    kettlebell.media.map((row) => row.url),
    [
      `https://raw.githubusercontent.com/RepDB/exercise-dataset/${REPDB_COMMIT}/images/flat/kettlebell-overhead-tricep-extension-start.webp`,
      `https://raw.githubusercontent.com/RepDB/exercise-dataset/${REPDB_COMMIT}/images/flat/kettlebell-overhead-tricep-extension-peak.webp`,
    ],
  );
  assert.equal(
    kettlebell.translations.name_es,
    "Extensión de tríceps por encima de la cabeza con pesa rusa",
  );

  const unrelated = payload.exercises.find((item) => item.exercise_id === "Unrelated_Exercise");
  assert.ok(unrelated);
  assert.equal(unrelated.matches.repdb, undefined);
  assert.equal(unrelated.translations, null);
  assert.deepEqual(unrelated.media.map((row) => row.source), ["free-exercise-db"]);
});

test("Jumping Jacks special case: RepDB high match with Spanish translation and pinned images", () => {
  const { payload, summary } = buildEnrichment({
    freeExercises: [
      freeExercise({
        id: "Jumping_Jacks",
        name: "Jumping Jacks",
        equipment: "body only",
        primaryMuscles: ["quadriceps"],
        images: [],
      }),
    ],
    repdbExercises: [
      repdbExercise({
        id: "jumping-jacks",
        name_en: "Jumping Jacks",
        name_es: "Saltos de Tijera",
        instructions_es: [
          "Ponte de pie con los pies juntos.",
          "Salta abriendo piernas y brazos.",
        ],
        is_bodyweight: true,
        primary_muscles: ["gastrocnemius", "gluteus_medius", "lateral_deltoid"],
        images: {
          flat: {
            start: "images/flat/jumping-jacks-start.webp",
            peak: "images/flat/jumping-jacks-peak.webp",
          },
        },
      }),
    ],
    exercemusExercises: [],
  });

  assert.equal(summary.repdb_matches.total, 1);
  assert.equal(summary.repdb_matches.exact, 0);
  assert.equal(summary.repdb_matches.high, 1);
  assert.equal(summary.repdb_matches.home_eligible, 1);

  const entry = payload.exercises.find((item) => item.exercise_id === "Jumping_Jacks");
  assert.ok(entry);
  assert.equal(entry.home_eligible, true);
  assert.equal(entry.matches.repdb.id, "jumping-jacks");
  assert.equal(entry.matches.repdb.confidence, "high");
  assert.match(entry.matches.repdb.reason, /primary_muscle_mismatch/);
  assert.deepEqual(entry.translations, {
    name_es: "Saltos de Tijera",
    instructions_es: [
      "Ponte de pie con los pies juntos.",
      "Salta abriendo piernas y brazos.",
    ],
  });
  assert.deepEqual(entry.media, [
    {
      type: "image",
      url: `https://raw.githubusercontent.com/RepDB/exercise-dataset/${REPDB_COMMIT}/images/flat/jumping-jacks-start.webp`,
      source: "repdb",
      license: "RepDB Free Tier License v1.0",
      attribution_text: "Exercise data by RepDB (repdb.co)",
      match_confidence: "high",
      position: 0,
    },
    {
      type: "image",
      url: `https://raw.githubusercontent.com/RepDB/exercise-dataset/${REPDB_COMMIT}/images/flat/jumping-jacks-peak.webp`,
      source: "repdb",
      license: "RepDB Free Tier License v1.0",
      attribution_text: "Exercise data by RepDB (repdb.co)",
      match_confidence: "high",
      position: 1,
    },
  ]);
});

test("high token-similarity match requires equipment compatibility and muscle overlap", () => {
  const { payload, summary } = buildEnrichment({
    freeExercises: [
      freeExercise({
        id: "Close_Grip_EZ_Bar_Press",
        name: "Close-Grip EZ-Bar Press",
        equipment: "e-z curl bar",
        primaryMuscles: ["triceps"],
        images: [],
      }),
    ],
    repdbExercises: [
      repdbExercise({
        id: "close-grip-ez-bar-bench-press",
        name_en: "Close-Grip EZ-Bar Bench Press",
        equipment: "ez_bar",
        is_bodyweight: false,
        primary_muscles: ["triceps_brachii"],
        images: { flat: { main: "images/flat/close-grip-ez-bar-bench-press-main.webp" } },
      }),
    ],
    exercemusExercises: [],
  });

  assert.equal(summary.repdb_matches.high, 1);
  const entry = payload.exercises[0];
  assert.equal(entry.matches.repdb.confidence, "high");
  assert.match(entry.matches.repdb.reason, /^token_similarity=/);
  assert.equal(entry.media.length, 1);
  assert.match(entry.media[0].url, /close-grip-ez-bar-bench-press-main\.webp$/);
});

test("ambiguous or incompatible matches are skipped, never invented", () => {
  const { payload, summary } = buildEnrichment({
    freeExercises: [
      freeExercise({
        id: "Equip_Mismatch",
        name: "Bench Press",
        equipment: "barbell",
        primaryMuscles: ["chest"],
        images: ["Bench_Press/0.jpg"],
      }),
      freeExercise({
        id: "Similar_No_Muscle",
        name: "One Two Three Four Five Six Seven Eight Nine",
        equipment: "body only",
        primaryMuscles: ["quadriceps"],
        images: [],
      }),
      freeExercise({
        id: "Ambiguous_Free",
        name: "Push Up",
        equipment: "body only",
        primaryMuscles: ["chest"],
        images: [],
      }),
      freeExercise({
        id: "Ambiguous_Entry_A",
        name: "Row Machine",
        equipment: "machine",
        primaryMuscles: ["lats"],
        images: [],
      }),
      freeExercise({
        id: "Ambiguous_Entry_B",
        name: "Row-Machine",
        equipment: "machine",
        primaryMuscles: ["lats"],
        images: [],
      }),
    ],
    repdbExercises: [
      // Equipment mismatch: free barbell vs source bodyweight.
      repdbExercise({
        id: "bench-press-bw",
        name_en: "Bench Press",
        is_bodyweight: true,
        equipment: undefined,
        primary_muscles: ["pectoralis_major"],
      }),
      // Similarity >= 0.9 but no muscle overlap -> skipped.
      repdbExercise({
        id: "similar-no-muscle",
        name_en: "One Two Three Four Five Six Seven Eight Nine Ten",
        is_bodyweight: true,
        primary_muscles: ["calves"],
      }),
      // Two equally good RepDB entries for one free exercise -> ambiguous free.
      repdbExercise({
        id: "push-up-a",
        name_en: "Push Up",
        is_bodyweight: true,
        primary_muscles: ["pectoralis_major"],
      }),
      repdbExercise({
        id: "push-up-b",
        name_en: "Push-Up",
        is_bodyweight: true,
        primary_muscles: ["pectoralis_major"],
      }),
      // One RepDB entry matching two free exercises -> ambiguous entry.
      repdbExercise({
        id: "row-machine",
        name_en: "Row Machine",
        is_bodyweight: false,
        equipment: "machine",
        primary_muscles: ["latissimus_dorsi"],
      }),
    ],
    exercemusExercises: [],
  });

  assert.equal(summary.repdb_matches.total, 0);
  assert.equal(summary.repdb_matches.exact, 0);
  assert.equal(summary.repdb_matches.high, 0);
  assert.equal(summary.repdb_matches.skipped_ambiguous_free_exercises, 1);
  assert.equal(summary.repdb_matches.skipped_ambiguous_entries, 1);
  // No RepDB media or translations leaked onto any exercise.
  for (const entry of payload.exercises) {
    assert.equal(entry.media.some((row) => row.source === "repdb"), false);
    assert.equal(entry.translations, null);
  }
  assert.equal(
    payload.exercises.some((entry) => entry.exercise_id === "Ambiguous_Free"),
    false,
  );
});

test("RepDB image paths are pinned, main-only works, and traversal is rejected", () => {
  assert.equal(
    normalizeRepdbImagePath("images/flat/example-main.webp"),
    `https://raw.githubusercontent.com/RepDB/exercise-dataset/${REPDB_COMMIT}/images/flat/example-main.webp`,
  );
  assert.equal(normalizeRepdbImagePath("../secret.webp"), null);
  assert.equal(normalizeRepdbImagePath("/etc/passwd"), null);
  assert.equal(normalizeRepdbImagePath("https://evil.example/x.webp"), null);

  const { payload, summary } = buildEnrichment({
    freeExercises: [
      freeExercise({
        id: "Burpees",
        name: "Burpees",
        equipment: "body only",
        primaryMuscles: ["quadriceps"],
        images: [],
      }),
    ],
    repdbExercises: [
      repdbExercise({
        id: "burpees",
        name_en: "Burpees",
        images: {
          flat: {
            main: "images/flat/burpees-main.webp",
            start: "../secret.webp",
          },
        },
      }),
    ],
    exercemusExercises: [],
  });

  assert.equal(summary.repdb_media_rows, 1);
  const entry = payload.exercises[0];
  assert.equal(entry.media.length, 1);
  assert.equal(
    entry.media[0].url,
    `https://raw.githubusercontent.com/RepDB/exercise-dataset/${REPDB_COMMIT}/images/flat/burpees-main.webp`,
  );
  assert.equal(entry.media[0].position, 0);
});

test("exercemus maps CC-BY-SA author/license and normalizes YouTube to nocookie embed", () => {
  const { payload, summary } = buildEnrichment({
    freeExercises: [
      freeExercise({
        id: "Dumbbell_Skullcrusher",
        name: "Dumbbell Skullcrusher",
        equipment: "dumbbell",
        primaryMuscles: ["triceps"],
        images: [],
      }),
    ],
    repdbExercises: [],
    exercemusExercises: [
      {
        name: "Dumbbell Skullcrusher",
        equipment: ["dumbbell"],
        primary_muscles: ["triceps"],
        video: "https://www.youtube.com/watch?v=abcDEF12345&t=42s",
        license: {
          full_name: "Creative Commons Attribution Share Alike 3",
          short_name: "CC-BY-SA 3",
          url: "https://creativecommons.org/licenses/by-sa/3.0/deed.en",
        },
        license_author: "wger.de",
      },
    ],
  });

  assert.equal(summary.exercemus_matches.total, 1);
  assert.equal(summary.exercemus_matches.exact, 1);
  const entry = payload.exercises.find((item) => item.exercise_id === "Dumbbell_Skullcrusher");
  assert.ok(entry);
  assert.equal(entry.matches.exercemus.confidence, "exact");
  assert.deepEqual(entry.media, [
    {
      type: "youtube",
      url: "https://www.youtube-nocookie.com/embed/abcDEF12345",
      source: "exercemus",
      license:
        "Creative Commons Attribution Share Alike 3 (CC-BY-SA 3) — https://creativecommons.org/licenses/by-sa/3.0/deed.en",
      attribution_text:
        "Video de wger.de; Licencia: Creative Commons Attribution Share Alike 3 (CC-BY-SA 3) — https://creativecommons.org/licenses/by-sa/3.0/deed.en; " +
        `Fuente: exercemus/exercises @ ${EXERCEMUS_COMMIT}`,
      match_confidence: "exact",
      position: 0,
    },
  ]);
  assert.match(entry.media[0].attribution_text, /wger\.de/);
  assert.match(entry.media[0].attribution_text, /CC-BY-SA 3/);

  const fallback = exercemusLicenseInfo({
    video: "https://youtu.be/abcDEF12345",
  });
  assert.equal(fallback.license, EXERCEMUS_FALLBACK_LICENSE);
  assert.match(fallback.attribution, /MIT/);
  assert.match(fallback.attribution, new RegExp(EXERCEMUS_COMMIT));
  assert.match(fallback.license, /MIT/);
});

test("exercemus video match fallback license/attribution and invalid video skip", () => {
  const { payload, summary } = buildEnrichment({
    freeExercises: [
      freeExercise({
        id: "Barbell_Curl",
        name: "Barbell Curl",
        equipment: "barbell",
        primaryMuscles: ["biceps"],
        images: [],
      }),
      freeExercise({
        id: "Invalid_Video",
        name: "Invalid Video",
        equipment: "barbell",
        primaryMuscles: ["biceps"],
        images: [],
      }),
    ],
    repdbExercises: [],
    exercemusExercises: [
      {
        name: "Barbell Curl",
        equipment: ["barbell"],
        primary_muscles: ["biceps"],
        video: "https://youtu.be/xyz987XYZ_-",
      },
      {
        name: "Invalid Video",
        equipment: ["barbell"],
        primary_muscles: ["biceps"],
        video: "https://www.youtube.com/channel/not-a-video",
      },
    ],
  });

  assert.equal(summary.exercemus_matches.total, 1);
  assert.equal(summary.exercemus_matches.entries_without_usable_video, 1);
  const entry = payload.exercises.find((item) => item.exercise_id === "Barbell_Curl");
  assert.equal(entry.media.length, 1);
  const row = entry.media[0];
  assert.equal(row.type, "youtube");
  assert.equal(row.url, "https://www.youtube-nocookie.com/embed/xyz987XYZ_-");
  assert.equal(row.source, "exercemus");
  assert.equal(row.license, EXERCEMUS_FALLBACK_LICENSE);
  assert.match(row.attribution_text, /MIT/);
  assert.match(row.attribution_text, new RegExp(EXERCEMUS_COMMIT));
  assert.equal(
    payload.exercises.some((item) => item.exercise_id === "Invalid_Video"),
    false,
  );
});

test("normalizeYouTubeUrl matches media.rs variants and rejects invalid URLs", () => {
  const valid = [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com/watch?v=dQw4w9WgXcQ&t=30s",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ?si=abcdef",
    "https://www.youtube.com/embed/dQw4w9WgXcQ?rel=0",
    "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "  https://www.youtube.com/watch?v=dQw4w9WgXcQ  ",
  ];
  for (const url of valid) {
    assert.equal(
      normalizeYouTubeUrl(url),
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
      url,
    );
  }
  const invalid = [
    "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtu.be/short",
    "https://www.youtube.com/watch",
    "https://www.youtube.com/watch?v=bad id",
    "https://www.youtube.com/channel/abc",
    "https://www.youtube.com/embed/",
    "https://evil.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ bad",
    "not a url",
    "",
  ];
  for (const url of invalid) {
    assert.equal(normalizeYouTubeUrl(url), null, url);
  }
});

test("free-exercise-db images pin relative paths, drop traversal, and keep order", () => {
  assert.equal(
    normalizeFreeImageUrl("3_4_Sit-Up/0.jpg"),
    `${FREE_EXERCISE_DB_IMAGE_BASE_URL}3_4_Sit-Up/0.jpg`,
  );
  assert.equal(normalizeFreeImageUrl("../secret.jpg"), null);
  assert.equal(normalizeFreeImageUrl(""), null);
  assert.deepEqual(
    normalizeFreeImages([
      "A/0.jpg",
      "A/1.jpg",
      "A/0.jpg",
      "../bad.jpg",
      "https://evil.example/x.jpg",
    ]),
    [
      `${FREE_EXERCISE_DB_IMAGE_BASE_URL}A/0.jpg`,
      `${FREE_EXERCISE_DB_IMAGE_BASE_URL}A/1.jpg`,
    ],
  );
});

test("JSON output shape is deterministic, home-first, and contains only allowed sources/hosts", () => {
  const inputs = {
    freeExercises: [
      freeExercise({
        id: "Jumping_Jacks",
        name: "Jumping Jacks",
        equipment: "body only",
        primaryMuscles: ["quadriceps"],
        images: [],
      }),
      freeExercise({
        id: "Barbell_Curl",
        name: "Barbell Curl",
        equipment: "barbell",
        primaryMuscles: ["biceps"],
        images: ["Barbell_Curl/0.jpg"],
      }),
    ],
    repdbExercises: [
      repdbExercise({
        id: "jumping-jacks",
        name_en: "Jumping Jacks",
        name_es: "Saltos de Tijera",
        instructions_es: ["Paso sintético."],
        primary_muscles: ["gastrocnemius", "gluteus_medius", "lateral_deltoid"],
      }),
    ],
    exercemusExercises: [
      {
        name: "Barbell Curl",
        equipment: ["barbell"],
        primary_muscles: ["biceps"],
        video: "https://www.youtube.com/watch?v=abcDEF12345",
      },
    ],
  };

  const first = buildEnrichment(inputs);
  const second = buildEnrichment(inputs);
  assert.deepEqual(first, second);
  assert.deepEqual(first.payload.upstream.repdb.source_url, REPDB_DATA_URL);
  assert.deepEqual(first.payload.upstream.exercemus.source_url, EXERCEMUS_DATA_URL);
  assert.equal(first.payload.upstream.repdb.license, REPDB_LICENSE);
  assert.equal(
    first.payload.upstream.free_exercise_db.commit,
    FREE_EXERCISE_DB_COMMIT,
  );

  const payload = JSON.parse(JSON.stringify(first.payload));
  assert.equal(payload.schema_version, 1);
  assert.equal(Array.isArray(payload.exercises), true);
  // Home-eligible Jumping_Jacks sorts before the barbell exercise.
  assert.deepEqual(
    payload.exercises.map((entry) => entry.exercise_id),
    ["Jumping_Jacks", "Barbell_Curl"],
  );

  const allowedSources = new Set(["free-exercise-db", "repdb", "exercemus"]);
  const allowedTypes = new Set(["image", "gif", "video", "youtube"]);
  const allowedConfidence = new Set(["exact", "high", "manual"]);
  const allowedHosts = new Set([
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

  for (const entry of payload.exercises) {
    assert.equal(typeof entry.exercise_id, "string");
    assert.equal(typeof entry.home_eligible, "boolean");
    assert.ok(entry.translations === null || typeof entry.translations === "object");
    assert.equal(typeof entry.matches, "object");
    assert.equal(Array.isArray(entry.media), true);
    entry.media.forEach((row, index) => {
      assert.equal(row.position, index);
      assert.equal(allowedTypes.has(row.type), true);
      assert.equal(allowedSources.has(row.source), true);
      assert.equal(allowedConfidence.has(row.match_confidence), true);
      assert.ok(row.url.startsWith("https://"));
      assert.equal(new URL(row.url).hostname, new URL(row.url).hostname.toLowerCase());
      assert.equal(allowedHosts.has(new URL(row.url).hostname), true);
      assert.equal(typeof row.license, "string");
      assert.ok(row.license.length > 0);
      assert.equal(typeof row.attribution_text, "string");
      assert.ok(row.attribution_text.length > 0);
      for (const forbidden of [
        "hasaneyldrm",
        "gym visual",
        "exercisedb",
        "google.",
        "bing.",
      ]) {
        assert.equal(row.url.toLowerCase().includes(forbidden), false);
        assert.equal(row.license.toLowerCase().includes(forbidden), false);
        assert.equal(row.attribution_text.toLowerCase().includes(forbidden), false);
      }
    });
  }
  assert.match(JSON.stringify(payload), /Exercise data by RepDB \(repdb\.co\)/);
  assert.match(JSON.stringify(payload), /Saltos de Tijera/);
});
