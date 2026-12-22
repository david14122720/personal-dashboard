// Exercise module MCP tools (T3 / phase 2b, S6/S7/S8/S13).
//
// Every tool maps 1:1 to a backend route under /api/exercise (see
// backend/src/routes/exercise.rs). The caller's validated Bearer token is
// forwarded exactly like the rest of this server (per-request, no global
// state). Input schemas are strict Zod objects with field descriptions,
// examples and defaults; validation happens before any HTTP call so an LLM
// gets a short corrective error instead of a round-trip 422.

import { z } from "zod";
import {
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  apiPut,
  type RequestToken,
} from "./client.js";
import type { McpToolDef, ToolEntry } from "./tools.js";

const uuid = z.uuid();
const ConfirmSchema = z
  .literal(true)
  .describe("Must be true to confirm this destructive/full-replace action");

function fmt(data: unknown): string {
  if (data === undefined) return JSON.stringify({ ok: true }, null, 2);
  if (typeof data === "string") return data;
  return JSON.stringify(data, null, 2);
}

function omitKeys(
  args: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (keys.includes(key) || value === undefined) continue;
    out[key] = value;
  }
  return out;
}

function isRealCalendarDate(raw: string): boolean {
  const [year, month, day] = raw.split("-").map(Number);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const CalendarDate = z
  .string()
  .max(10, "date must be YYYY-MM-DD (10 characters)")
  .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
  .refine(isRealCalendarDate, "date must be a valid calendar date (YYYY-MM-DD)")
  .describe("Calendar date in America/Bogota, YYYY-MM-DD (e.g. \"2026-10-03\")");

const ExerciseId = z
  .string()
  .min(1)
  .max(128)
  .describe("Catalog exercise id (e.g. \"Push-Ups\" or a custom id)");

const MuscleToken = z
  .string()
  .min(1)
  .max(64)
  .describe("Muscle token, lowercase (e.g. \"chest\", \"quadriceps\", \"glutes\")");

const WeightInput = z
  .union([
    z.number().finite().min(0).max(10_000),
    z
      .string()
      .regex(
        /^\d+(\.\d{1,2})?$/,
        "weight must be a non-negative decimal string with up to 2 decimal places (e.g. \"12.5\")",
      ),
  ])
  .refine((value) => {
    const numeric = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(numeric) || numeric < 0 || numeric > 10_000) return false;
    return typeof value === "string" ? true : Number(value.toFixed(2)) === value;
  }, "weight must be between 0 and 10000 with at most 2 decimal places")
  .describe("Weight as a number or decimal string (e.g. 12.5 or \"12.50\"); 0-10000, max 2 decimals");

function boundedDecimal(min: number, max: number, label: string) {
  return z
    .union([
      z.number().finite().min(min).max(max),
      z
        .string()
        .regex(
          /^\d+(\.\d{1,2})?$/,
          `${label} must be a non-negative decimal string with up to 2 decimal places (e.g. "${min}")`,
        ),
    ])
    .refine((value) => {
      const numeric = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(numeric) || numeric < min || numeric > max) return false;
      return typeof value === "string" ? true : Number(value.toFixed(2)) === value;
    }, `${label} must be between ${min} and ${max} with at most 2 decimal places`);
}

const FeedbackFields = {
  rpe: z
    .number()
    .int()
    .min(1)
    .max(10)
    .describe("Perceived exertion 1-10 (optional)")
    .optional(),
  energy: z
    .number()
    .int()
    .min(1)
    .max(5)
    .describe("Energy level 1-5 (optional)")
    .optional(),
  discomfort: z
    .string()
    .max(2000)
    .describe("Discomfort or pain notes (optional, max 2000 chars)")
    .optional(),
  notes: z
    .string()
    .max(4000)
    .describe("Free-form notes (optional, max 4000 chars)")
    .optional(),
};

const EquipmentList = z
  .array(z.string().min(1).max(64))
  .max(32)
  .describe("Equipment tokens available/required (e.g. [\"mat\", \"bands\", \"dumbbell\"])");

const MuscleList = z
  .array(z.string().min(1).max(64))
  .max(32)
  .describe("Muscle tokens (e.g. [\"chest\", \"triceps\"])");

const instructionList = z
  .array(z.string().max(2000))
  .max(100)
  .describe("Step-by-step instruction lines, max 100 lines");

// --- Profile ---------------------------------------------------------------

const UpdateProfileSchema = z.strictObject({
  confirm: ConfirmSchema,
  equipment: EquipmentList.optional(),
  level: z
    .enum(["beginner", "intermediate", "expert"])
    .describe("Training level: beginner|intermediate|expert")
    .optional(),
  goals: z.string().max(4000).describe("Training goals (free text)").optional(),
  limitations: z
    .string()
    .max(4000)
    .describe("Injuries/limitations; use \"Ninguna\" when there are none so profile_complete becomes true")
    .optional(),
  days_per_week: z
    .number()
    .int()
    .min(1)
    .max(7)
    .describe("Training days per week, 1-7")
    .optional(),
  default_minutes: z
    .number()
    .int()
    .min(1)
    .max(600)
    .describe("Default session minutes, 1-600")
    .optional(),
  notes: z.string().max(4000).describe("Coach notes for the profile").optional(),
  height_cm: boundedDecimal(50, 250, "height_cm")
    .nullable()
    .describe("Height in cm (50-250, max 2 decimals); null clears on full replace")
    .optional(),
  birth_date: CalendarDate.describe(
    "Birth date YYYY-MM-DD (after 1900-01-01, not in the future); age is computed in America/Bogota",
  )
    .nullable()
    .describe("Birth date YYYY-MM-DD; null clears on full replace")
    .optional(),
  sex_for_formula: z
    .enum(["male", "female"])
    .nullable()
    .describe("Sex used ONLY in the Mifflin-St Jeor BMR formula: male|female (null clears)")
    .optional(),
  activity_level: z
    .enum(["sedentary", "light", "moderate", "high", "very_high"])
    .nullable()
    .describe(
      "Activity level for TDEE: sedentary 1.2, light 1.375, moderate 1.55, high 1.725, very_high 1.9 (null clears)",
    )
    .optional(),
  target_weight_kg: boundedDecimal(20, 500, "target_weight_kg")
    .nullable()
    .describe("Target weight in kg (20-500, max 2 decimals); null clears on full replace")
    .optional(),
  bmr_override_kcal: z
    .number()
    .int()
    .min(500)
    .max(10_000)
    .nullable()
    .describe("Manual BMR measurement in kcal (500-10000); overrides the formula and is labeled manual (null clears)")
    .optional(),
});

// --- Catalog ---------------------------------------------------------------

const SearchCatalogSchema = z
  .strictObject({
    search: z
      .string()
      .min(1)
      .max(200)
      .describe("Free-text search over English/Spanish name (case-insensitive substring)")
      .optional(),
    text: z
      .string()
      .min(1)
      .max(200)
      .describe("Alias of search; do not combine with search")
      .optional(),
    muscle: MuscleToken.optional(),
    equipment: z
      .string()
      .min(1)
      .max(64)
      .describe("Equipment token the exercise must require, e.g. \"dumbbell\" or \"bands\"")
      .optional(),
    level: z
      .enum(["beginner", "intermediate", "expert"])
      .describe("Catalog level filter")
      .optional(),
    category: z
      .string()
      .min(1)
      .max(64)
      .describe("Catalog category, e.g. \"strength\", \"stretching\", \"cardio\"")
      .optional(),
    home_only: z
      .boolean()
      .describe("Only exercises whose equipment fits the profile's available equipment (no-equipment exercises always qualify)")
      .optional(),
    include_inactive: z
      .boolean()
      .describe("Include inactive rows (default false)")
      .optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .describe("Maximum rows to return, 1-200 (default 50)")
      .optional(),
  })
  .refine(
    (args) => !(args.search !== undefined && args.text !== undefined),
    { message: "search and text are aliases and cannot be combined: pass only one" },
  );

const UpsertExerciseSchema = z
  .strictObject({
    id: z
      .string()
      .min(1)
      .max(128)
      .describe("Existing catalog id to patch; omit to create a new custom exercise (backend generates the id)")
      .optional(),
    name: z.string().min(1).max(200).describe("Exercise name (required when creating)").optional(),
    force: z
      .enum(["push", "pull", "static"])
      .nullable()
      .describe("Force pattern: push|pull|static (null clears on custom patch)")
      .optional(),
    level: z
      .enum(["beginner", "intermediate", "expert"])
      .nullable()
      .describe("Level: beginner|intermediate|expert (null clears on custom patch)")
      .optional(),
    mechanic: z
      .enum(["compound", "isolation"])
      .nullable()
      .describe("Mechanic: compound|isolation (null clears on custom patch)")
      .optional(),
    equipment: EquipmentList.optional(),
    primary_muscles: MuscleList.optional(),
    secondary_muscles: MuscleList.optional(),
    instructions: instructionList.optional(),
    category: z
      .string()
      .min(1)
      .max(64)
      .nullable()
      .describe("Category, e.g. \"strength\" (null clears on custom patch)")
      .optional(),
    images: z
      .array(
        z
          .string()
          .max(500)
          .refine(
            (url) => url.startsWith("https://") || url.startsWith("http://"),
            "images must be remote http(s) URLs",
          ),
      )
      .max(20)
      .describe("Remote image URLs (http/https only, max 20)")
      .optional(),
    name_es: z
      .string()
      .min(1)
      .max(200)
      .nullable()
      .describe("Spanish name; allowed on dataset and custom rows (null clears)")
      .optional(),
    instructions_es: instructionList
      .nullable()
      .describe("Spanish instructions; allowed on dataset and custom rows (null clears)")
      .optional(),
    active: z.boolean().describe("Whether the exercise is active (dataset rows allow this)").optional(),
  })
  .superRefine((args, ctx) => {
    if (args.id === undefined && (args.name === undefined || args.name.trim().length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["name"],
        message: "name is required when creating a custom exercise (omit id to create)",
      });
    }
    if (args.id !== undefined) {
      const editable = [
        "name",
        "force",
        "level",
        "mechanic",
        "equipment",
        "primary_muscles",
        "secondary_muscles",
        "instructions",
        "category",
        "images",
        "name_es",
        "instructions_es",
        "active",
      ] as const;
      if (!editable.some((field) => args[field] !== undefined)) {
        ctx.addIssue({
          code: "custom",
          message:
            "provide at least one field to patch: dataset rows accept name_es, instructions_es and active; custom rows accept every editable field",
        });
      }
    }
  });

// --- Workout items ---------------------------------------------------------

const WorkoutItemFields = {
  position: z
    .number()
    .int()
    .min(0)
    .max(100_000)
    .describe("Ordering position within the routine (>=0; omit to auto-assign)")
    .optional(),
  phase: z
    .enum(["warmup", "main", "cooldown"])
    .describe("Routine phase: warmup|main|cooldown (server default main)")
    .optional(),
  exercise_id: ExerciseId.describe("Catalog exercise id (required unless custom_name is set)").optional(),
  custom_name: z
    .string()
    .min(1)
    .max(200)
    .describe("Custom exercise name when not in the catalog (required unless exercise_id is set)")
    .optional(),
  sets: z.number().int().min(1).max(50).describe("Number of sets, 1-50 (server default 1)").optional(),
  reps: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .describe("Reps per set, 1-1000 (required unless duration_seconds is set)")
    .optional(),
  duration_seconds: z
    .number()
    .int()
    .min(1)
    .max(36_000)
    .describe("Seconds per set, 1-36000 (required unless reps is set)")
    .optional(),
  rest_seconds: z
    .number()
    .int()
    .min(0)
    .max(3600)
    .describe("Rest between sets in seconds, 0-3600 (server default 0)")
    .optional(),
  target_weight: WeightInput.optional(),
  notes: z.string().max(2000).describe("Item notes (max 2000 chars)").optional(),
};

const WorkoutItemCreateSchema = z
  .strictObject(WorkoutItemFields)
  .superRefine((item, ctx) => {
    if (
      (item.exercise_id === undefined || item.exercise_id.length === 0) &&
      (item.custom_name === undefined || item.custom_name.trim().length === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["exercise_id"],
        message: "each item needs exercise_id (catalog id) or custom_name",
      });
    }
    if (item.reps === undefined && item.duration_seconds === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reps"],
        message: "each item needs reps or duration_seconds (at least one)",
      });
    }
  });

const WorkoutItemsSchema = z
  .array(WorkoutItemCreateSchema)
  .max(100)
  .superRefine((items, ctx) => {
    const positions = new Set<number>();
    items.forEach((item, index) => {
      if (item.position === undefined) return;
      if (positions.has(item.position)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "position"],
          message: `position ${item.position} is duplicated; each item needs a unique position`,
        });
      }
      positions.add(item.position);
    });
  });

const WorkoutCreateSchema = z.strictObject({
  date: CalendarDate,
  title: z.string().min(1).max(200).describe("Routine title (1-200 chars)"),
  focus: z.string().max(200).describe("Short focus label, e.g. \"full body\" or \"movilidad\"").optional(),
  planned_minutes: z
    .number()
    .int()
    .min(1)
    .max(600)
    .describe("Minutes requested by the user, 1-600; estimated_minutes should be within ±15%")
    .optional(),
  estimated_minutes: z
    .number()
    .int()
    .min(1)
    .max(600)
    .describe("Estimated routine length, 1-600; the backend warns when it deviates >15% from planned_minutes")
    .optional(),
  equipment: EquipmentList.optional(),
  source: z
    .enum(["agent", "manual", "template"])
    .default("agent")
    .describe("Routine origin; MCP default is \"agent\""),
  coach_notes: z
    .string()
    .max(4000)
    .describe("Why the routine was built this way (S7 rule 10)")
    .optional(),
  user_notes: z.string().max(4000).describe("User feedback for the coach").optional(),
  items: WorkoutItemsSchema.optional(),
  replace: z
    .boolean()
    .describe("Required true to replace an existing routine on that date (refused if it has a session)")
    .optional(),
  confirm: ConfirmSchema.optional().describe(
    "Required true only when replace is true (ordinary creates do not need confirmation)",
  ),
}).superRefine((args, ctx) => {
  if (args.replace === true && args.confirm !== true) {
    ctx.addIssue({
      code: "custom",
      path: ["confirm"],
      message:
        "confirm: true is required when replace is true (replacing an existing routine on that date)",
    });
  }
});

const WorkoutListSchema = z
  .strictObject({
    from: CalendarDate.optional(),
    to: CalendarDate.optional(),
    status: z
      .enum(["planned", "in_progress", "done", "skipped"])
      .describe("Optional status filter")
      .optional(),
  })
  .refine((args) => args.from === undefined || args.to === undefined || args.from <= args.to, {
    message: "to must be after or equal to from",
  });

const WorkoutUpdateSchema = z
  .strictObject({
    workout_id: uuid.describe("Routine UUID to update"),
    date: CalendarDate.optional(),
    title: z.string().min(1).max(200).describe("Routine title (1-200 chars)").optional(),
    focus: z.string().max(200).describe("Focus label (pass null to clear)").nullable().optional(),
    planned_minutes: z
      .number()
      .int()
      .min(1)
      .max(600)
      .describe("Planned minutes 1-600 (pass null to clear)")
      .nullable()
      .optional(),
    estimated_minutes: z
      .number()
      .int()
      .min(1)
      .max(600)
      .describe("Estimated minutes 1-600 (pass null to clear)")
      .nullable()
      .optional(),
    equipment: EquipmentList.optional(),
    source: z.enum(["agent", "manual", "template"]).optional(),
    coach_notes: z
      .string()
      .max(4000)
      .describe("Coach rationale (pass null to clear)")
      .nullable()
      .optional(),
    user_notes: z
      .string()
      .max(4000)
      .describe("User feedback (pass null to clear)")
      .nullable()
      .optional(),
  })
  .superRefine((args, ctx) => {
    const editable = [
      "date",
      "title",
      "focus",
      "planned_minutes",
      "estimated_minutes",
      "equipment",
      "source",
      "coach_notes",
      "user_notes",
    ] as const;
    if (!editable.some((field) => args[field] !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "provide at least one routine field to update",
      });
    }
  });

const ReplaceItemsSchema = z.strictObject({
  confirm: ConfirmSchema,
  workout_id: uuid.describe("Routine UUID whose items are replaced"),
  items: WorkoutItemsSchema,
});

const AddItemSchema = z
  .strictObject({
    workout_id: uuid.describe("Routine UUID to add the item to"),
    ...WorkoutItemFields,
  })
  .superRefine((item, ctx) => {
    if (
      (item.exercise_id === undefined || item.exercise_id.length === 0) &&
      (item.custom_name === undefined || item.custom_name.trim().length === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["exercise_id"],
        message: "each item needs exercise_id (catalog id) or custom_name",
      });
    }
    if (item.reps === undefined && item.duration_seconds === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reps"],
        message: "each item needs reps or duration_seconds (at least one)",
      });
    }
  });

const WorkoutItemPatchFields = {
  workout_id: uuid.describe("Routine UUID that owns the item"),
  item_id: uuid.describe("Workout item UUID to update"),
  position: z
    .number()
    .int()
    .min(0)
    .max(100_000)
    .describe("New ordering position (>=0; must be free)")
    .optional(),
  phase: z.enum(["warmup", "main", "cooldown"]).describe("Routine phase").optional(),
  exercise_id: ExerciseId.describe("Catalog exercise id (pass null to clear; keep custom_name)")
    .nullable()
    .optional(),
  custom_name: z
    .string()
    .min(1)
    .max(200)
    .describe("Custom exercise name (pass null to clear; keep exercise_id)")
    .nullable()
    .optional(),
  sets: z.number().int().min(1).max(50).describe("Number of sets, 1-50").optional(),
  reps: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .describe("Reps per set, 1-1000 (pass null to clear; duration_seconds must remain)")
    .nullable()
    .optional(),
  duration_seconds: z
    .number()
    .int()
    .min(1)
    .max(36_000)
    .describe("Seconds per set, 1-36000 (pass null to clear; reps must remain)")
    .nullable()
    .optional(),
  rest_seconds: z
    .number()
    .int()
    .min(0)
    .max(3600)
    .describe("Rest between sets in seconds, 0-3600")
    .optional(),
  target_weight: WeightInput.nullable()
    .describe("Target weight (pass null to clear)")
    .optional(),
  notes: z
    .string()
    .max(2000)
    .describe("Item notes, max 2000 chars (pass null to clear)")
    .nullable()
    .optional(),
};

const UpdateItemSchema = z
  .strictObject(WorkoutItemPatchFields)
  .superRefine((args, ctx) => {
    const editable = [
      "position",
      "phase",
      "exercise_id",
      "custom_name",
      "sets",
      "reps",
      "duration_seconds",
      "rest_seconds",
      "target_weight",
      "notes",
    ] as const;
    if (!editable.some((field) => args[field] !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "provide at least one item field to update",
      });
    }
  });

const RemoveItemSchema = z.strictObject({
  confirm: ConfirmSchema,
  workout_id: uuid.describe("Routine UUID that owns the item"),
  item_id: uuid.describe("Workout item UUID to remove"),
});

const ReorderItemsSchema = z
  .strictObject({
    workout_id: uuid.describe("Routine UUID whose items are reordered"),
    ordered_item_ids: z
      .array(uuid)
      .describe("Every item UUID of the routine, in the desired order (no duplicates, no foreign ids)")
      .optional(),
    item_ids: z
      .array(uuid)
      .describe("Alias of ordered_item_ids; pass only one of the two")
      .optional(),
  })
  .superRefine((args, ctx) => {
    if (args.ordered_item_ids !== undefined && args.item_ids !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "pass only ordered_item_ids (item_ids is an alias)",
      });
      return;
    }
    const ids = args.ordered_item_ids ?? args.item_ids;
    if (ids === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["ordered_item_ids"],
        message: "ordered_item_ids is required (list every routine item UUID in the new order)",
      });
      return;
    }
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: "custom",
        path: ["ordered_item_ids"],
        message: "ordered_item_ids must not contain duplicates",
      });
    }
  });

const SetStatusSchema = z
  .strictObject({
    workout_id: uuid.describe("Routine UUID"),
    status: z
      .enum(["planned", "in_progress", "done", "skipped"])
      .describe("Target status; only planned|in_progress are accepted here (use workout_complete/workout_skip for done/skipped)"),
  })
  .superRefine((args, ctx) => {
    if (args.status === "done") {
      ctx.addIssue({
        code: "custom",
        path: ["status"],
        message:
          "workout_set_status cannot mark a routine done: use workout_complete (and only when the user explicitly asks)",
      });
    }
    if (args.status === "skipped") {
      ctx.addIssue({
        code: "custom",
        path: ["status"],
        message: "workout_set_status cannot skip a routine: use workout_skip",
      });
    }
  });

const WorkoutCompleteSchema = z.strictObject({
  workout_id: uuid.describe("Routine UUID to mark done"),
  ...FeedbackFields,
});

const WorkoutSkipSchema = z.strictObject({
  workout_id: uuid.describe("Routine UUID to mark skipped"),
});

const WorkoutDeleteSchema = z.strictObject({
  confirm: ConfirmSchema,
  workout_id: uuid.describe("Routine UUID to delete"),
});

const WorkoutDuplicateSchema = z.strictObject({
  workout_id: uuid.describe("Source routine UUID to duplicate"),
  new_date: CalendarDate.describe("Target date YYYY-MM-DD; must not already have a routine"),
});

const SaveAsTemplateSchema = z.strictObject({
  workout_id: uuid.describe("Routine UUID to save as a reusable dateless template"),
});

const CreateFromTemplateSchema = z.strictObject({
  template_id: uuid.describe("Template UUID (from list_templates)"),
  date: CalendarDate.describe("Date for the new routine YYYY-MM-DD"),
});

// --- Sessions --------------------------------------------------------------

const SessionStartSchema = z.strictObject({
  workout_id: uuid.describe(
    "Routine UUID the session belongs to (required: S13 has no ad-hoc sessions)",
  ),
});

const SessionLogSetSchema = z
  .strictObject({
    session_id: uuid.describe("Open session UUID"),
    workout_item_id: uuid.describe("Routine item UUID from the session's workout"),
    set_number: z.number().int().min(1).max(100).describe("1-based set number, 1-100"),
    reps: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .describe("Reps performed, 1-1000 (required unless duration_seconds is set)")
      .optional(),
    duration_seconds: z
      .number()
      .int()
      .min(1)
      .max(36_000)
      .describe("Seconds performed, 1-36000 (required unless reps is set)")
      .optional(),
    weight: WeightInput.optional(),
  })
  .superRefine((args, ctx) => {
    if (args.reps === undefined && args.duration_seconds === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reps"],
        message: "provide reps or duration_seconds (at least one) to log a set",
      });
    }
  });

const SessionFinishSchema = z.strictObject({
  session_id: uuid.describe("Open session UUID to finish"),
  ...FeedbackFields,
});

const SessionListSchema = z
  .strictObject({
    from: CalendarDate.optional(),
    to: CalendarDate.optional(),
  })
  .refine((args) => args.from === undefined || args.to === undefined || args.from <= args.to, {
    message: "to must be after or equal to from",
  });

const SessionGetSchema = z.strictObject({
  session_id: uuid.describe("Session UUID"),
});

const SetLogPatchSchema = z
  .strictObject({
    id: uuid.describe("Existing set-log UUID to correct").optional(),
    workout_item_id: uuid.describe("Workout item UUID (for lookup/insert by key)").optional(),
    set_number: z.number().int().min(1).max(100).describe("Set number 1-100").optional(),
    reps: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .describe("Corrected reps (pass null to clear; duration must remain)")
      .nullable()
      .optional(),
    duration_seconds: z
      .number()
      .int()
      .min(1)
      .max(36_000)
      .describe("Corrected seconds (pass null to clear; reps must remain)")
      .nullable()
      .optional(),
    weight: WeightInput.nullable().describe("Corrected weight (pass null to clear)").optional(),
    notes: z
      .string()
      .max(2000)
      .describe("Corrected set notes (pass null to clear)")
      .nullable()
      .optional(),
  })
  .superRefine((patch, ctx) => {
    if (patch.id === undefined) {
      if (patch.workout_item_id === undefined || patch.set_number === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["id"],
          message:
            "each set_logs entry needs either id, or workout_item_id + set_number",
        });
      }
    }
  });

const SessionUpdateSchema = z
  .strictObject({
    session_id: uuid.describe("Session UUID to correct"),
    rpe: z
      .number()
      .int()
      .min(1)
      .max(10)
      .describe("Corrected RPE 1-10 (pass null to clear)")
      .nullable()
      .optional(),
    energy: z
      .number()
      .int()
      .min(1)
      .max(5)
      .describe("Corrected energy 1-5 (pass null to clear)")
      .nullable()
      .optional(),
    discomfort: z
      .string()
      .max(2000)
      .describe("Corrected discomfort note (pass null to clear)")
      .nullable()
      .optional(),
    notes: z
      .string()
      .max(4000)
      .describe("Corrected notes (pass null to clear)")
      .nullable()
      .optional(),
    set_logs: z
      .array(SetLogPatchSchema)
      .min(1)
      .describe("Set-log corrections: match by id, or upsert by workout_item_id + set_number")
      .optional(),
  })
  .superRefine((args, ctx) => {
    if (
      args.rpe === undefined &&
      args.energy === undefined &&
      args.discomfort === undefined &&
      args.notes === undefined &&
      args.set_logs === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "provide at least one field to correct (rpe, energy, discomfort, notes or set_logs)",
      });
    }
  });

const SessionDeleteSchema = z.strictObject({
  confirm: ConfirmSchema,
  session_id: uuid.describe("Session UUID to delete explicitly"),
});

const HistoryByExerciseSchema = z.strictObject({
  exercise_id: z
    .string()
    .min(1)
    .max(200)
    .describe("Catalog exercise id (e.g. \"Push-Ups\")"),
});

const HistoryByMuscleSchema = z.strictObject({
  muscle: MuscleToken,
});

const StatsGetSchema = z.strictObject({
  range: z
    .string()
    .max(8, "range must be at most 8 characters (e.g. 7d, 30d)")
    .regex(/^\d+d$/i, "range must look like 7d, 14d, 30d, 90d (N followed by d)")
    .refine((value) => {
      const days = Number(value.slice(0, -1));
      return Number.isInteger(days) && days >= 1 && days <= 365;
    }, "range must be Nd with 1 <= N <= 365 (e.g. 7d, 30d, 90d)")
    .default("30d")
    .describe("Window in days, format Nd (1-365); default 30d"),
});

// --- Body data -------------------------------------------------------------

const GetBodySchema = z.strictObject({
  range: z
    .string()
    .max(8, "range must be at most 8 characters (e.g. 7d, 90d)")
    .regex(/^\d+d$/i, "range must look like 7d, 30d, 90d, 180d, 365d (N followed by d)")
    .refine((value) => {
      const days = Number(value.slice(0, -1));
      return Number.isInteger(days) && days >= 1 && days <= 365;
    }, "range must be Nd with 1 <= N <= 365 (e.g. 7d, 30d, 90d)")
    .default("90d")
    .describe("History window in days, format Nd (1-365; e.g. 7d, 30d, 90d, 180d, 365d); default 90d"),
});

const LogWeightSchema = z.strictObject({
  date: CalendarDate.describe(
    "Measurement date YYYY-MM-DD in America/Bogota; omit for today (Bogotá, backend default)",
  ).optional(),
  weight_kg: boundedDecimal(20, 500, "weight_kg").describe(
    "Weight in kg as a number or decimal string (e.g. 78.5 or \"78.50\"); 20-500 kg, max 2 decimals",
  ),
  body_fat_pct: boundedDecimal(1, 80, "body_fat_pct")
    .describe("Body fat percentage (1-80, max 2 decimals; optional)")
    .optional(),
  waist_cm: boundedDecimal(30, 300, "waist_cm")
    .describe("Waist circumference in cm (30-300, max 2 decimals; optional)")
    .optional(),
  notes: z.string().max(4000).describe("Free-form notes (optional, max 4000 chars)").optional(),
});

const ListMeasurementsSchema = z
  .strictObject({
    from: CalendarDate.describe("Inclusive start date YYYY-MM-DD (optional)").optional(),
    to: CalendarDate.describe("Inclusive end date YYYY-MM-DD (optional)").optional(),
  })
  .refine((args) => args.from === undefined || args.to === undefined || args.from <= args.to, {
    message: "to must be after or equal to from",
  });

const UpdateMeasurementSchema = z
  .strictObject({
    date: CalendarDate.describe("Measurement date YYYY-MM-DD (natural key) to patch"),
    weight_kg: boundedDecimal(20, 500, "weight_kg")
      .describe("Corrected weight in kg (20-500, max 2 decimals); cannot be null, omit to keep stored value")
      .optional(),
    body_fat_pct: boundedDecimal(1, 80, "body_fat_pct")
      .nullable()
      .describe("Corrected body fat percentage (1-80); pass null to clear, omit to keep (optional)")
      .optional(),
    waist_cm: boundedDecimal(30, 300, "waist_cm")
      .nullable()
      .describe("Corrected waist in cm (30-300); pass null to clear, omit to keep (optional)")
      .optional(),
    notes: z
      .string()
      .max(4000)
      .nullable()
      .describe("Corrected notes (max 4000 chars); pass null to clear, omit to keep (optional)")
      .optional(),
    source: z
      .enum(["manual", "agent", "import"])
      .describe("Optional source update: manual|agent|import; omit to keep the stored source")
      .optional(),
  })
  .superRefine((args, ctx) => {
    const editable = ["weight_kg", "body_fat_pct", "waist_cm", "notes", "source"] as const;
    if (!editable.some((field) => args[field] !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message:
          "provide at least one field to update (weight_kg, body_fat_pct, waist_cm, notes or source)",
      });
    }
  });

const DeleteMeasurementSchema = z.strictObject({
  confirm: ConfirmSchema,
  date: CalendarDate.describe("Measurement date YYYY-MM-DD to delete"),
});

// --- Exercise media --------------------------------------------------------

const MediaUrl = z
  .string()
  .min(1)
  .max(1000)
  .refine((url) => /^https:\/\//i.test(url), "url must be an https:// URL")
  .describe(
    "HTTPS URL on an allowed host (youtube.com, youtu.be, youtube-nocookie.com, cdn.jsdelivr.net, raw.githubusercontent.com, upload.wikimedia.org or own storage); backend normalizes YouTube URLs to embed form",
  );

const ExerciseMediaItemSchema = z.strictObject({
  type: z
    .enum(["image", "gif", "video", "youtube"])
    .describe("Media type: image|gif|video|youtube (optional; inferred from URL extension, YouTube URLs normalize to youtube)")
    .optional(),
  url: MediaUrl,
  source: z
    .string()
    .max(100)
    .nullable()
    .describe("Origin label, default \"manual\" (optional, max 100 chars; null -> manual)")
    .optional(),
  license: z
    .string()
    .max(200)
    .nullable()
    .describe("License text, e.g. \"CC BY-SA 4.0\" (optional, max 200 chars)")
    .optional(),
  attribution_text: z
    .string()
    .max(1000)
    .nullable()
    .describe("Attribution/author text shown with the media (optional, max 1000 chars)")
    .optional(),
});

const SetExerciseMediaSchema = z.strictObject({
  confirm: ConfirmSchema,
  exercise_id: ExerciseId.describe("Catalog exercise id to attach media to (e.g. \"Push-Ups\" or a custom id)"),
  media: z
    .array(ExerciseMediaItemSchema)
    .max(20)
    .describe(
      "Complete list of caller-owned manual media for the exercise (max 20); replaces the caller's manual list, preserves curated global rows; empty array clears caller manual media",
    ),
});

const RemoveExerciseMediaSchema = z.strictObject({
  confirm: ConfirmSchema,
  exercise_id: ExerciseId.describe("Catalog exercise id that owns the media"),
  media_id: uuid.describe("Caller-owned manual media UUID to remove (from get_exercise/search_catalog media[])"),
});

// --- JSON Schema helpers (advertised via tools/list) ------------------------

type JsonProp = Record<string, unknown>;

function s(description: string, extra: JsonProp = {}): JsonProp {
  return { type: "string", description, ...extra };
}

function i(description: string, extra: JsonProp = {}): JsonProp {
  return { type: "integer", description, ...extra };
}

function b(description: string, extra: JsonProp = {}): JsonProp {
  return { type: "boolean", description, ...extra };
}

function confirmProp(description: string): JsonProp {
  return { type: "boolean", const: true, description };
}

function enumProp(description: string, values: (string | null)[], extra: JsonProp = {}): JsonProp {
  return { type: "string", description, enum: values, ...extra };
}

function arrayProp(items: JsonProp, description: string, extra: JsonProp = {}): JsonProp {
  return { type: "array", items, description, ...extra };
}

function nullableStr(description: string, extra: JsonProp = {}): JsonProp {
  return { type: ["string", "null"], description, ...extra };
}

function nullableInt(description: string, extra: JsonProp = {}): JsonProp {
  return { type: ["integer", "null"], description, ...extra };
}

const jsonDate = (description = "Calendar date YYYY-MM-DD in America/Bogota"): JsonProp =>
  s(description, {
    pattern: "^\\d{4}-\\d{2}-\\d{2}$",
    maxLength: 10,
    examples: ["2026-10-03"],
  });

const jsonUuid = (description: string): JsonProp =>
  s(description, { format: "uuid" });

const jsonWeight: JsonProp = {
  anyOf: [
    { type: "number", minimum: 0, maximum: 10_000 },
    { type: "string", pattern: "^\\d+(\\.\\d{1,2})?$", examples: ["12.50"] },
  ],
  description:
    "Weight as a number or decimal string (e.g. 12.5 or \"12.50\"); 0-10000, max 2 decimals",
};

function jsonBoundedDecimal(
  min: number,
  max: number,
  description: string,
  examples: string[] = [],
): JsonProp {
  return {
    anyOf: [
      { type: "number", minimum: min, maximum: max },
      { type: "string", pattern: "^\\d+(\\.\\d{1,2})?$", examples },
    ],
    description,
  };
}

function jsonNullableBoundedDecimal(
  min: number,
  max: number,
  description: string,
  examples: string[] = [],
): JsonProp {
  return {
    anyOf: [
      { type: "number", minimum: min, maximum: max },
      { type: "string", pattern: "^\\d+(\\.\\d{1,2})?$", examples },
      { type: "null" },
    ],
    description,
  };
}

const jsonNullableDate = (description: string): JsonProp =>
  s(description, {
    type: ["string", "null"],
    pattern: "^\\d{4}-\\d{2}-\\d{2}$",
    maxLength: 10,
    examples: ["1996-05-10"],
  });

const jsonMediaItem: JsonProp = {
  type: "object",
  description:
    "One media item for the exercise. Example: {\"type\":\"youtube\",\"url\":\"https://www.youtube.com/watch?v=dQw4w9WgXcQ\",\"source\":\"manual\",\"license\":\"CC BY-SA 4.0\",\"attribution_text\":\"Demo\"}",
  properties: {
    type: enumProp(
      "Media type: image|gif|video|youtube (optional; inferred from URL when omitted; YouTube URLs become youtube)",
      ["image", "gif", "video", "youtube"],
    ),
    url: s(
      "HTTPS URL on an allowed host (youtube.com, youtu.be, youtube-nocookie.com, cdn.jsdelivr.net, raw.githubusercontent.com, upload.wikimedia.org or own storage)",
      {
        minLength: 1,
        maxLength: 1000,
        examples: [
          "https://raw.githubusercontent.com/yuhonas/free-exercise-db/d050/exercises/3_4_Sit-Up/0.jpg",
          "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        ],
      },
    ),
    source: nullableStr("Origin label, default \"manual\" (max 100 chars)", { maxLength: 100 }),
    license: nullableStr("License text, e.g. \"CC BY-SA 4.0\" (max 200 chars)", { maxLength: 200 }),
    attribution_text: nullableStr("Attribution/author text (max 1000 chars)", {
      maxLength: 1000,
    }),
  },
  required: ["url"],
};

const jsonEquipment: JsonProp = arrayProp(
  s("Equipment token, lowercase (e.g. \"mat\", \"bands\", \"dumbbell\")", {
    maxLength: 64,
  }),
  "Equipment tokens (max 32)",
  { maxItems: 32, examples: [["mat", "bands"]] },
);

const jsonMuscles: JsonProp = arrayProp(
  s("Muscle token, lowercase (e.g. \"chest\")", { maxLength: 64 }),
  "Muscle tokens (max 32)",
  { maxItems: 32, examples: [["chest", "triceps"]] },
);

const jsonInstructions: JsonProp = arrayProp(
  s("Instruction line", { maxLength: 2000 }),
  "Step-by-step instruction lines (max 100)",
  { maxItems: 100 },
);

const jsonFeedbackProps = {
  rpe: i("Perceived exertion 1-10 (optional)", { minimum: 1, maximum: 10 }),
  energy: i("Energy level 1-5 (optional)", { minimum: 1, maximum: 5 }),
  discomfort: s("Discomfort or pain notes (optional)", { maxLength: 2000 }),
  notes: s("Free-form notes (optional)", { maxLength: 4000 }),
};

const jsonWorkoutItemProperties = {
  position: i("Ordering position within the routine (>=0; omit to auto-assign)", {
    minimum: 0,
    maximum: 100_000,
  }),
  phase: enumProp("Routine phase: warmup|main|cooldown (server default main)", [
    "warmup",
    "main",
    "cooldown",
  ]),
  exercise_id: s("Catalog exercise id (required unless custom_name is set)", {
    maxLength: 128,
    examples: ["Push-Ups"],
  }),
  custom_name: s("Custom exercise name when not in the catalog (required unless exercise_id is set)", {
    maxLength: 200,
  }),
  sets: i("Number of sets, 1-50 (server default 1)", { minimum: 1, maximum: 50 }),
  reps: i("Reps per set, 1-1000 (required unless duration_seconds is set)", {
    minimum: 1,
    maximum: 1000,
    examples: [10],
  }),
  duration_seconds: i("Seconds per set, 1-36000 (required unless reps is set)", {
    minimum: 1,
    maximum: 36_000,
    examples: [30],
  }),
  rest_seconds: i("Rest between sets in seconds, 0-3600 (server default 0)", {
    minimum: 0,
    maximum: 3600,
  }),
  target_weight: jsonWeight,
  notes: s("Item notes (max 2000 chars)", { maxLength: 2000 }),
};

const jsonWorkoutItem: JsonProp = {
  type: "object",
  description:
    "One routine item: needs exercise_id or custom_name, and reps or duration_seconds. Example: {\"phase\":\"main\",\"exercise_id\":\"Push-Ups\",\"sets\":3,\"reps\":10,\"rest_seconds\":60}",
  properties: jsonWorkoutItemProperties,
  allOf: [
    { anyOf: [{ required: ["exercise_id"] }, { required: ["custom_name"] }] },
    { anyOf: [{ required: ["reps"] }, { required: ["duration_seconds"] }] },
  ],
};

const jsonWorkoutItemsArray: JsonProp = {
  type: "array",
  description: "Ordered routine items (max 100)",
  maxItems: 100,
  items: jsonWorkoutItem,
};

const jsonWorkoutItemPatchProperties = {
  position: i("New ordering position (>=0; must be free)", { minimum: 0, maximum: 100_000 }),
  phase: enumProp("Routine phase", ["warmup", "main", "cooldown"]),
  exercise_id: nullableStr("Catalog exercise id (null clears; keep custom_name)", {
    maxLength: 128,
  }),
  custom_name: nullableStr("Custom exercise name (null clears; keep exercise_id)", {
    maxLength: 200,
  }),
  sets: i("Number of sets, 1-50", { minimum: 1, maximum: 50 }),
  reps: nullableInt("Reps per set, 1-1000 (null clears; duration_seconds must remain)", {
    minimum: 1,
    maximum: 1000,
  }),
  duration_seconds: nullableInt(
    "Seconds per set, 1-36000 (null clears; reps must remain)",
    { minimum: 1, maximum: 36_000 },
  ),
  rest_seconds: i("Rest between sets in seconds, 0-3600", { minimum: 0, maximum: 3600 }),
  target_weight: {
    anyOf: [
      { type: "number", minimum: 0, maximum: 10_000 },
      { type: "string", pattern: "^\\d+(\\.\\d{1,2})?$" },
      { type: "null" },
    ],
    description: "Target weight (null clears)",
  },
  notes: nullableStr("Item notes, max 2000 chars (null clears)", { maxLength: 2000 }),
};

const jsonSetLogPatch: JsonProp = {
  type: "object",
  description:
    "Set-log correction. Match an existing row by id, or upsert by workout_item_id + set_number. At least one mutable field (reps, duration_seconds, weight, notes) should be supplied.",
  properties: {
    id: jsonUuid("Existing set-log UUID to correct"),
    workout_item_id: jsonUuid("Workout item UUID (for lookup/insert by key)"),
    set_number: i("Set number 1-100", { minimum: 1, maximum: 100 }),
    reps: nullableInt("Corrected reps (null clears; duration must remain)", {
      minimum: 1,
      maximum: 1000,
    }),
    duration_seconds: nullableInt(
      "Corrected seconds (null clears; reps must remain)",
      { minimum: 1, maximum: 36_000 },
    ),
    weight: {
      anyOf: [
        { type: "number", minimum: 0, maximum: 10_000 },
        { type: "string", pattern: "^\\d+(\\.\\d{1,2})?$" },
        { type: "null" },
      ],
      description: "Corrected weight (null clears)",
    },
    notes: nullableStr("Corrected set notes (null clears)", { maxLength: 2000 }),
  },
  anyOf: [
    { required: ["id"] },
    { required: ["workout_item_id", "set_number"] },
  ],
};

// --- Entries ---------------------------------------------------------------

function entry(
  name: string,
  description: string,
  inputSchema: McpToolDef["inputSchema"],
  schema: z.ZodTypeAny,
  run: (args: any, token?: RequestToken) => Promise<string>,
): ToolEntry {
  return {
    def: { name, description, inputSchema },
    schema,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    run: run as ToolEntry["run"],
  };
}

export const exerciseEntries: ToolEntry[] = [
  // ----- Context -----
  entry(
    "get_context",
    "GET /api/exercise/context. FIRST tool to call before planning or changing anything in the exercise module. Returns profile + profile_complete, additive body block (same body summary as get_body: height, age, current weight, BMI + category/null, BMR/TDEE with labels, trend, missing_fields, hints), recent finished sessions with snapshot set logs (exercise, muscles, sets/reps/weight, RPE, energy, discomfort, quick_complete), last_done_by_exercise, muscle_status (days since last work + 7-day volume), adherence, unconfirmed_past (past planned routines that must be confirmed with the user before planning, never auto-completed), planned_workouts and unconfirmed_past with per-item has_media boolean (use body to calibrate intensity/impact/rest; prefer exercises with visual aid when equivalent), user_notes and today's Bogota date. profile_complete requires height_cm, a current weight measurement, birth_date and (sex_for_formula OR bmr_override_kcal): if false, ask the user for the missing fields and save them. Defaults: days_back=14, days_ahead=3.",
    {
      type: "object",
      properties: {
        days_back: i("How many days back to include finished sessions (1-365, default 14)", {
          minimum: 1,
          maximum: 365,
          default: 14,
        }),
        days_ahead: i("How many days ahead to include planned routines (0-30, default 3)", {
          minimum: 0,
          maximum: 30,
          default: 3,
        }),
      },
    },
    z.strictObject({
      days_back: z
        .number()
        .int()
        .min(1)
        .max(365)
        .default(14)
        .describe("Lookback window in days (1-365, default 14)"),
      days_ahead: z
        .number()
        .int()
        .min(0)
        .max(30)
        .default(3)
        .describe("Upcoming window in days (0-30, default 3)"),
    }),
    async (args, token) =>
      fmt(
        await apiGet(
          "/exercise/context",
          { days_back: args.days_back, days_ahead: args.days_ahead },
          token,
        ),
      ),
  ),
  entry(
    "get_profile",
    "GET /api/exercise/profile. Returns the caller's exercise profile or null when no profile exists yet. Includes existing fields (equipment, level, goals, limitations, days_per_week, default_minutes, notes) and body-profile fields (height_cm, birth_date, sex_for_formula, activity_level, target_weight_kg, bmr_override_kcal). profile_complete requires height_cm, a current weight measurement, birth_date and (sex_for_formula OR bmr_override_kcal). Call this before update_profile to merge the full profile.",
    { type: "object", properties: {} },
    z.strictObject({}),
    async (_args, token) => fmt(await apiGet("/exercise/profile", undefined, token)),
  ),
  entry(
    "update_profile",
    "PUT /api/exercise/profile. CONFIRMATION REQUIRED: pass confirm:true because this PUT is a full-replace upsert that clears omitted fields. FULL-REPLACE upsert of the exercise profile: omitted fields are cleared/null (ALWAYS call get_profile first and send the complete merged profile, preserving existing fields). Extends the profile with body fields: height_cm (50-250 cm), birth_date (YYYY-MM-DD, after 1900-01-01 and not future), sex_for_formula (male|female; used ONLY in the Mifflin-St Jeor BMR formula; or provide bmr_override_kcal), activity_level (sedentary|light|moderate|high|very_high), target_weight_kg (20-500 kg), bmr_override_kcal (500-10000, manual BMR that overrides the formula and is labeled manual). Existing fields: equipment, level beginner|intermediate|expert, goals, limitations, days_per_week 1-7, default_minutes 1-600, notes. Nullable body fields accept null to clear. profile_complete now requires height_cm, a current weight measurement (log_weight), birth_date and (sex_for_formula OR bmr_override_kcal). Example: {\"equipment\":[\"mat\",\"bands\",\"dumbbell\"],\"level\":\"beginner\",\"goals\":\"fuerza en casa\",\"limitations\":\"Ninguna\",\"days_per_week\":4,\"default_minutes\":20,\"height_cm\":175,\"birth_date\":\"1996-05-10\",\"sex_for_formula\":\"male\",\"activity_level\":\"moderate\",\"target_weight_kg\":75,\"bmr_override_kcal\":null}.",
    {
      type: "object",
      properties: {
        confirm: confirmProp(
          "Must be true to confirm this full-replace profile update (omitted fields are cleared)",
        ),
        equipment: jsonEquipment,
        level: enumProp("Training level: beginner|intermediate|expert", [
          "beginner",
          "intermediate",
          "expert",
        ]),
        goals: s("Training goals (free text)", { maxLength: 4000 }),
        limitations: s(
          "Injuries/limitations; use \"Ninguna\" when there are none",
          { maxLength: 4000, examples: ["Ninguna"] },
        ),
        days_per_week: i("Training days per week, 1-7", { minimum: 1, maximum: 7 }),
        default_minutes: i("Default session minutes, 1-600", { minimum: 1, maximum: 600 }),
        notes: s("Coach notes for the profile", { maxLength: 4000 }),
        height_cm: jsonNullableBoundedDecimal(
          50,
          250,
          "Height in cm (50-250, max 2 decimals); null clears on full replace",
          ["175.50"],
        ),
        birth_date: jsonNullableDate(
          "Birth date YYYY-MM-DD (after 1900-01-01, not in the future); null clears on full replace",
        ),
        sex_for_formula: enumProp(
          "Sex used ONLY in the Mifflin-St Jeor BMR formula: male|female (null clears)",
          ["male", "female", null],
        ),
        activity_level: enumProp(
          "Activity level for TDEE: sedentary 1.2, light 1.375, moderate 1.55, high 1.725, very_high 1.9 (null clears)",
          ["sedentary", "light", "moderate", "high", "very_high", null],
        ),
        target_weight_kg: jsonNullableBoundedDecimal(
          20,
          500,
          "Target weight in kg (20-500, max 2 decimals); null clears on full replace",
          ["75.00"],
        ),
        bmr_override_kcal: nullableInt(
          "Manual BMR measurement in kcal (500-10000); overrides the formula and is labeled manual (null clears)",
          { minimum: 500, maximum: 10_000, examples: [1800] },
        ),
      },
      required: ["confirm"],
    },
    UpdateProfileSchema,
    async (args, token) =>
      fmt(await apiPut("/exercise/profile", omitKeys(args, ["confirm"]), token)),
  ),

  // ----- Catalog -----
  entry(
    "search_catalog",
    "GET /api/exercise/catalog. Searches the exercise catalog. Filters: free-text search (or alias text; mutually exclusive), muscle (primary or secondary), equipment token, level, category, home_only (computed against the profile's equipment; no-equipment exercises always qualify) and limit (1-200, default 50). Returns rows with id, name/name_es, equipment, muscles, instructions, images, media[] (each with id, type image|gif|video|youtube, url, position, source, license, attribution_text, match_confidence), source (free-exercise-db|custom) and home_only. Example: {\"search\":\"push\",\"muscle\":\"chest\",\"home_only\":true,\"limit\":20}.",
    {
      type: "object",
      properties: {
        search: s("Free-text search over English/Spanish name (case-insensitive substring)", {
          minLength: 1,
          maxLength: 200,
          examples: ["push up"],
        }),
        text: s("Alias of search; do not combine with search", {
          minLength: 1,
          maxLength: 200,
        }),
        muscle: s("Muscle token, lowercase (e.g. \"chest\", \"quadriceps\")", {
          maxLength: 64,
          examples: ["chest"],
        }),
        equipment: s("Equipment token the exercise must require, e.g. \"dumbbell\" or \"bands\"", {
          maxLength: 64,
          examples: ["dumbbell"],
        }),
        level: enumProp("Catalog level filter", ["beginner", "intermediate", "expert"]),
        category: s("Catalog category, e.g. \"strength\", \"stretching\", \"cardio\"", {
          maxLength: 64,
          examples: ["strength"],
        }),
        home_only: b(
          "Only exercises whose equipment fits the profile's available equipment (no-equipment exercises always qualify)",
        ),
        include_inactive: b("Include inactive rows (default false)"),
        limit: i("Maximum rows to return, 1-200 (default 50)", {
          minimum: 1,
          maximum: 200,
          default: 50,
        }),
      },
    },
    SearchCatalogSchema,
    async (args, token) => {
      const query: Record<string, string | number | boolean | undefined> = {
        muscle: args.muscle,
        equipment: args.equipment,
        level: args.level,
        category: args.category,
        home_only: args.home_only,
        include_inactive: args.include_inactive,
        limit: args.limit,
      };
      if (args.search !== undefined) query.q = args.search;
      else if (args.text !== undefined) query.text = args.text;
      return fmt(await apiGet("/exercise/catalog", query, token));
    },
  ),
  entry(
    "get_exercise",
    "GET /api/exercise/catalog/{id}. Fetches one catalog exercise by its opaque id (dataset ids look like \"3_4_Sit-Up\"; custom ids can be UUIDs). Includes home_only computed from the profile, remote image URLs and media[] (curated + caller-owned manual visual media: id, type image|gif|video|youtube, url, position, source, license, attribution_text, match_confidence).",
    {
      type: "object",
      properties: {
        id: s("Catalog exercise id (e.g. \"3_4_Sit-Up\")", {
          minLength: 1,
          maxLength: 128,
          examples: ["3_4_Sit-Up"],
        }),
      },
      required: ["id"],
    },
    z.strictObject({ id: ExerciseId }),
    async (args, token) =>
      fmt(await apiGet(`/exercise/catalog/${encodeURIComponent(args.id)}`, undefined, token)),
  ),
  entry(
    "upsert_exercise",
    "POST/PATCH /api/exercise/catalog. Creates or patches an exercise. Omit id to create a custom exercise (name required; backend generates the id; source='custom'). With id present it PATCHes: custom rows accept every editable field, dataset (free-exercise-db) rows accept ONLY name_es, instructions_es and active (translations/toggle; other fields are rejected 422). Nullable fields accept null to clear. Example create: {\"name\":\"Band Pull Apart\",\"equipment\":[\"bands\"],\"primary_muscles\":[\"shoulders\"],\"instructions\":[\"Tira la banda hasta el pecho\"]}. Example translation: {\"id\":\"3_4_Sit-Up\",\"name_es\":\"Abdominales 3/4\"}.",
    {
      type: "object",
      properties: {
        id: s("Existing catalog id to patch; omit to create a new custom exercise", {
          minLength: 1,
          maxLength: 128,
          examples: ["3_4_Sit-Up"],
        }),
        name: s("Exercise name (required when creating)", {
          minLength: 1,
          maxLength: 200,
          examples: ["Band Pull Apart"],
        }),
        force: enumProp("Force pattern: push|pull|static (null clears)", [
          "push",
          "pull",
          "static",
          null,
        ]),
        level: enumProp("Level: beginner|intermediate|expert (null clears)", [
          "beginner",
          "intermediate",
          "expert",
          null,
        ]),
        mechanic: enumProp("Mechanic: compound|isolation (null clears)", [
          "compound",
          "isolation",
          null,
        ]),
        equipment: jsonEquipment,
        primary_muscles: jsonMuscles,
        secondary_muscles: jsonMuscles,
        instructions: jsonInstructions,
        category: nullableStr("Category, e.g. \"strength\" (null clears)", { maxLength: 64 }),
        images: arrayProp(
          s("Remote image URL (http/https only)", { maxLength: 500 }),
          "Remote image URLs (max 20)",
          { maxItems: 20 },
        ),
        name_es: nullableStr("Spanish name; allowed on dataset and custom rows (null clears)", {
          maxLength: 200,
        }),
        instructions_es: {
          ...jsonInstructions,
          type: ["array", "null"],
          description: "Spanish instruction lines; allowed on dataset and custom rows (null clears)",
        },
        active: b("Whether the exercise is active (dataset rows allow this)"),
      },
    },
    UpsertExerciseSchema,
    async (args, token) => {
      if (args.id !== undefined) {
        const body = omitKeys(args, ["id"]);
        return fmt(
          await apiPatch(`/exercise/catalog/${encodeURIComponent(args.id)}`, body, token),
        );
      }
      return fmt(await apiPost("/exercise/catalog", omitKeys(args, ["id"]), token));
    },
  ),
  entry(
    "delete_exercise",
    "DELETE /api/exercise/catalog/{id}. Deletes a CUSTOM exercise only (source='custom', owned by caller). Dataset rows cannot be deleted: the backend rejects them with a corrective 422 — deactivate with upsert_exercise {id, active:false} instead. Items referencing the custom exercise keep history via snapshot/backfilled names. CONFIRMATION REQUIRED: pass confirm:true because this action is destructive and irreversible.",
    {
      type: "object",
      properties: {
        id: s("Custom catalog exercise id", { minLength: 1, maxLength: 128 }),
        confirm: confirmProp(
          "Must be true to confirm deleting this custom exercise (destructive and irreversible)",
        ),
      },
      required: ["id", "confirm"],
    },
    z.strictObject({ confirm: ConfirmSchema, id: ExerciseId }),
    async (args, token) =>
      fmt(await apiDelete(`/exercise/catalog/${encodeURIComponent(args.id)}`, token)),
  ),

  // ----- Workouts -----
  entry(
    "workout_create",
    "POST /api/exercise/workouts. Creates a day routine with its complete items[] (phase warmup/main/cooldown; each item needs exercise_id or custom_name, and reps or duration_seconds; sets 1-50). source defaults to \"agent\" for MCP calls. One routine per date: an occupied date requires replace=true (refused if the existing routine already has a session); when replace is true, confirm:true is also required (ordinary creates without replace need no confirm). Returns the routine with a warnings[] array (e.g. estimated_minutes deviating more than 15% from planned_minutes) — surface those warnings to the user. Example: {\"date\":\"2026-10-03\",\"title\":\"Hoy: cuerpo completo\",\"focus\":\"full body\",\"planned_minutes\":20,\"estimated_minutes\":20,\"equipment\":[\"mat\",\"bands\"],\"coach_notes\":\"Rotación según historial\",\"items\":[{\"phase\":\"warmup\",\"custom_name\":\"Movilidad\",\"sets\":1,\"duration_seconds\":180},{\"phase\":\"main\",\"exercise_id\":\"Push-Ups\",\"sets\":3,\"reps\":10,\"rest_seconds\":60}]}.",
    {
      type: "object",
      properties: {
        date: jsonDate("Routine date YYYY-MM-DD in America/Bogota (required)"),
        title: s("Routine title (1-200 chars)", {
          minLength: 1,
          maxLength: 200,
          examples: ["Hoy: cuerpo completo"],
        }),
        focus: s("Short focus label, e.g. \"full body\" or \"movilidad\"", { maxLength: 200 }),
        planned_minutes: i(
          "Minutes requested by the user, 1-600; estimated_minutes should be within ±15%",
          { minimum: 1, maximum: 600, examples: [20] },
        ),
        estimated_minutes: i(
          "Estimated routine length, 1-600; backend warns when it deviates >15% from planned_minutes",
          { minimum: 1, maximum: 600, examples: [20] },
        ),
        equipment: jsonEquipment,
        source: enumProp("Routine origin; MCP default is \"agent\"", [
          "agent",
          "manual",
          "template",
        ], { default: "agent" }),
        coach_notes: s("Why the routine was built this way (S7 rule 10)", {
          maxLength: 4000,
        }),
        user_notes: s("User feedback for the coach", { maxLength: 4000 }),
        items: jsonWorkoutItemsArray,
        replace: b("Required true to replace an existing routine on that date (refused if it has a session)"),
        confirm: confirmProp(
          "Required true only when replace is true; ordinary creates without replace do not require confirmation",
        ),
      },
      required: ["date", "title"],
    },
    WorkoutCreateSchema,
    async (args, token) => {
      const body = { ...omitKeys(args, ["confirm"]), source: args.source ?? "agent" };
      return fmt(await apiPost("/exercise/workouts", body, token));
    },
  ),
  entry(
    "workout_list",
    "GET /api/exercise/workouts. Lists non-template routines ordered by date, optionally bounded by from/to (YYYY-MM-DD, inclusive) and filtered by status planned|in_progress|done|skipped. Each routine includes items, phase_minutes, active_session and completion metadata.",
    {
      type: "object",
      properties: {
        from: jsonDate("Inclusive start date YYYY-MM-DD"),
        to: jsonDate("Inclusive end date YYYY-MM-DD"),
        status: enumProp("Status filter", ["planned", "in_progress", "done", "skipped"]),
      },
    },
    WorkoutListSchema,
    async (args, token) =>
      fmt(
        await apiGet(
          "/exercise/workouts",
          { from: args.from, to: args.to, status: args.status },
          token,
        ),
      ),
  ),
  entry(
    "workout_get",
    "GET /api/exercise/workouts/{id}. Fetches one routine with items ordered by phase/position, phase_minutes, active_session (open session if any), coach_notes, user_notes and completion metadata.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID"),
      },
      required: ["workout_id"],
    },
    z.strictObject({ workout_id: uuid.describe("Routine UUID") }),
    async (args, token) =>
      fmt(await apiGet(`/exercise/workouts/${args.workout_id}`, undefined, token)),
  ),
  entry(
    "workout_update",
    "PATCH /api/exercise/workouts/{id}. Partial update: only supplied fields change (date, title, focus, planned_minutes, estimated_minutes, equipment, source, coach_notes, user_notes). Nullable fields accept null to clear. Returns the routine plus warnings[] (estimated_minutes deviation >15%).",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID to update"),
        date: jsonDate("New date YYYY-MM-DD"),
        title: s("Routine title (1-200 chars)", { minLength: 1, maxLength: 200 }),
        focus: nullableStr("Focus label (null clears)", { maxLength: 200 }),
        planned_minutes: nullableInt("Planned minutes 1-600 (null clears)", {
          minimum: 1,
          maximum: 600,
        }),
        estimated_minutes: nullableInt("Estimated minutes 1-600 (null clears)", {
          minimum: 1,
          maximum: 600,
        }),
        equipment: jsonEquipment,
        source: enumProp("Routine origin", ["agent", "manual", "template"]),
        coach_notes: nullableStr("Coach rationale (null clears)", { maxLength: 4000 }),
        user_notes: nullableStr("User feedback (null clears)", { maxLength: 4000 }),
      },
      required: ["workout_id"],
    },
    WorkoutUpdateSchema,
    async (args, token) => {
      const body = omitKeys(args, ["workout_id"]);
      return fmt(await apiPatch(`/exercise/workouts/${args.workout_id}`, body, token));
    },
  ),
  entry(
    "workout_replace_items",
    "PUT /api/exercise/workouts/{id}/items. Replaces the routine's entire item list atomically with items[] (same item rules as workout_create: exercise_id or custom_name, reps or duration_seconds; positions default to array indices). Returns the updated routine plus warnings[]. CONFIRMATION REQUIRED: pass confirm:true because this PUT is a full-replace of the routine's item list.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID whose items are replaced"),
        items: jsonWorkoutItemsArray,
        confirm: confirmProp(
          "Must be true to confirm replacing the entire routine item list (full-replace)",
        ),
      },
      required: ["workout_id", "items", "confirm"],
    },
    ReplaceItemsSchema,
    async (args, token) =>
      fmt(
        await apiPut(
          `/exercise/workouts/${args.workout_id}/items`,
          { items: args.items },
          token,
        ),
      ),
  ),
  entry(
    "workout_add_item",
    "POST /api/exercise/workouts/{id}/items. Adds one item to the routine (append by default, or an explicit free position 0-100000). Item fields are passed flat alongside workout_id; needs exercise_id or custom_name, and reps or duration_seconds. Returns the created item.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID to add the item to"),
        ...jsonWorkoutItemProperties,
      },
      required: ["workout_id"],
      allOf: [
        { anyOf: [{ required: ["exercise_id"] }, { required: ["custom_name"] }] },
        { anyOf: [{ required: ["reps"] }, { required: ["duration_seconds"] }] },
      ],
    },
    AddItemSchema,
    async (args, token) =>
      fmt(
        await apiPost(
          `/exercise/workouts/${args.workout_id}/items`,
          omitKeys(args, ["workout_id"]),
          token,
        ),
      ),
  ),
  entry(
    "workout_update_item",
    "PATCH /api/exercise/workouts/{id}/items/{item_id}. Partial update of one routine item (position, phase, exercise_id, custom_name, sets, reps, duration_seconds, rest_seconds, target_weight, notes). Nullable fields accept null to clear; the item must keep exercise_id or custom_name and reps or duration_seconds. Returns the updated item.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID that owns the item"),
        item_id: jsonUuid("Workout item UUID to update"),
        ...jsonWorkoutItemPatchProperties,
      },
      required: ["workout_id", "item_id"],
    },
    UpdateItemSchema,
    async (args, token) =>
      fmt(
        await apiPatch(
          `/exercise/workouts/${args.workout_id}/items/${args.item_id}`,
          omitKeys(args, ["workout_id", "item_id"]),
          token,
        ),
      ),
  ),
  entry(
    "workout_remove_item",
    "DELETE /api/exercise/workouts/{id}/items/{item_id}. Removes one item from the routine and compacts the remaining positions. Returns {ok:true} on success. CONFIRMATION REQUIRED: pass confirm:true because removing an item is destructive and irreversible.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID that owns the item"),
        item_id: jsonUuid("Workout item UUID to remove"),
        confirm: confirmProp(
          "Must be true to confirm removing this routine item (destructive and irreversible)",
        ),
      },
      required: ["workout_id", "item_id", "confirm"],
    },
    RemoveItemSchema,
    async (args, token) =>
      fmt(
        await apiDelete(
          `/exercise/workouts/${args.workout_id}/items/${args.item_id}`,
          token,
        ),
      ),
  ),
  entry(
    "workout_reorder_items",
    "POST /api/exercise/workouts/{id}/items/reorder. Reorders the routine's items. ordered_item_ids (alias item_ids) must list EVERY item UUID of the routine exactly once, no foreign ids or duplicates. Returns the updated routine plus warnings[].",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID whose items are reordered"),
        ordered_item_ids: arrayProp(
          jsonUuid("Workout item UUID"),
          "Every item UUID of the routine, in the desired order",
        ),
        item_ids: arrayProp(
          jsonUuid("Workout item UUID"),
          "Alias of ordered_item_ids; pass only one of the two",
        ),
      },
      required: ["workout_id"],
      anyOf: [{ required: ["ordered_item_ids"] }, { required: ["item_ids"] }],
    },
    ReorderItemsSchema,
    async (args, token) =>
      fmt(
        await apiPost(
          `/exercise/workouts/${args.workout_id}/items/reorder`,
          { ordered_item_ids: args.ordered_item_ids ?? args.item_ids },
          token,
        ),
      ),
  ),
  entry(
    "workout_set_status",
    "PATCH /api/exercise/workouts/{id}/status. Moves a routine between planned and in_progress only. done and skipped are rejected with corrective guidance: use workout_complete (only when the user explicitly asks) or workout_skip.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID"),
        status: enumProp(
          "Target status; only planned|in_progress accepted (done/skipped point to workout_complete/workout_skip)",
          ["planned", "in_progress", "done", "skipped"],
        ),
      },
      required: ["workout_id", "status"],
    },
    SetStatusSchema,
    async (args, token) =>
      fmt(
        await apiPatch(
          `/exercise/workouts/${args.workout_id}/status`,
          { status: args.status },
          token,
        ),
      ),
  ),
  entry(
    "workout_complete",
    "POST /api/exercise/workouts/{id}/complete. Marks a routine done with completed_by=\"agent_on_user_request\". CALL ONLY WHEN THE USER EXPLICITLY ASKS to mark it finished (S4/S7 rule 11): never autonomously. All feedback fields (rpe 1-10, energy 1-5, discomfort, notes) are optional; with no logged sets the backend creates a quick_complete session snapshotting the plan. Returns the routine with status=done and completed metadata.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID to mark done (only on explicit user request)"),
        ...jsonFeedbackProps,
      },
      required: ["workout_id"],
    },
    WorkoutCompleteSchema,
    async (args, token) =>
      fmt(
        await apiPost(
          `/exercise/workouts/${args.workout_id}/complete`,
          {
            ...omitKeys(args, ["workout_id"]),
            completed_by: "agent_on_user_request",
          },
          token,
        ),
      ),
  ),
  entry(
    "workout_skip",
    "POST /api/exercise/workouts/{id}/skip. Marks a routine skipped (use when the user says they did not do it). Skipped routines count in adherence but not in muscle history; no session is created. Refused for done routines or routines with a session.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID to mark skipped"),
      },
      required: ["workout_id"],
    },
    WorkoutSkipSchema,
    async (args, token) =>
      fmt(await apiPost(`/exercise/workouts/${args.workout_id}/skip`, {}, token)),
  ),
  entry(
    "workout_delete",
    "DELETE /api/exercise/workouts/{id}. Deletes a routine. Finished session history is preserved (workout link becomes null); refused while an open session exists. Returns {ok:true} on success. CONFIRMATION REQUIRED: pass confirm:true because this action is destructive and irreversible.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID to delete"),
        confirm: confirmProp(
          "Must be true to confirm deleting this routine (destructive and irreversible)",
        ),
      },
      required: ["workout_id", "confirm"],
    },
    WorkoutDeleteSchema,
    async (args, token) =>
      fmt(await apiDelete(`/exercise/workouts/${args.workout_id}`, token)),
  ),
  entry(
    "workout_duplicate",
    "POST /api/exercise/workouts/{id}/duplicate. Copies a routine (metadata + items) to a new date. Fails 409 when new_date already has a routine. Returns the new routine plus warnings[].",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Source routine UUID to duplicate"),
        new_date: jsonDate("Target date YYYY-MM-DD; must not already have a routine"),
      },
      required: ["workout_id", "new_date"],
    },
    WorkoutDuplicateSchema,
    async (args, token) =>
      fmt(
        await apiPost(
          `/exercise/workouts/${args.workout_id}/duplicate`,
          { new_date: args.new_date },
          token,
        ),
      ),
  ),
  entry(
    "save_as_template",
    "POST /api/exercise/workouts/{id}/save-as-template. Saves a routine as a reusable dateless template (is_template=true, status=planned) copying its items. Returns the created template plus warnings[].",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID to save as a template"),
      },
      required: ["workout_id"],
    },
    SaveAsTemplateSchema,
    async (args, token) =>
      fmt(
        await apiPost(
          `/exercise/workouts/${args.workout_id}/save-as-template`,
          {},
          token,
        ),
      ),
  ),
  entry(
    "list_templates",
    "GET /api/exercise/templates. Lists the caller's dateless routine templates (newest first), each with items and phase_minutes.",
    { type: "object", properties: {} },
    z.strictObject({}),
    async (_args, token) => fmt(await apiGet("/exercise/templates", undefined, token)),
  ),
  entry(
    "create_from_template",
    "POST /api/exercise/templates/{id}/create. Creates a dated routine from a template (source='template', items copied). Fails 409 when date already has a routine. Returns the new routine plus warnings[].",
    {
      type: "object",
      properties: {
        template_id: jsonUuid("Template UUID (from list_templates)"),
        date: jsonDate("Date for the new routine YYYY-MM-DD"),
      },
      required: ["template_id", "date"],
    },
    CreateFromTemplateSchema,
    async (args, token) =>
      fmt(
        await apiPost(
          `/exercise/templates/${args.template_id}/create`,
          { date: args.date },
          token,
        ),
      ),
  ),

  // ----- Sessions & history -----
  entry(
    "session_start",
    "POST /api/exercise/sessions. Starts a session for a planned/in_progress routine. workout_id is REQUIRED (S13: sessions always belong to a routine; there are no ad-hoc sessions). A routine admits only one session; starting moves it to in_progress. Returns the open session.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID the session belongs to (required)"),
      },
      required: ["workout_id"],
    },
    SessionStartSchema,
    async (args, token) =>
      fmt(
        await apiPost("/exercise/sessions", { workout_id: args.workout_id }, token),
      ),
  ),
  entry(
    "session_log_set",
    "PUT /api/exercise/sessions/{id}/sets. Logs (or idempotently updates) one set of an open session: session_id + workout_item_id (must belong to the session's routine) + set_number (1-100), plus reps 1-1000 OR duration_seconds 1-36000 (at least one required), optional weight (0-10000, max 2 decimals). Snapshots exercise/muscles on first log. Returns the set log.",
    {
      type: "object",
      properties: {
        session_id: jsonUuid("Open session UUID"),
        workout_item_id: jsonUuid("Routine item UUID from the session's workout"),
        set_number: i("1-based set number, 1-100", {
          minimum: 1,
          maximum: 100,
          examples: [1],
        }),
        reps: i("Reps performed, 1-1000 (required unless duration_seconds is set)", {
          minimum: 1,
          maximum: 1000,
          examples: [10],
        }),
        duration_seconds: i(
          "Seconds performed, 1-36000 (required unless reps is set)",
          { minimum: 1, maximum: 36_000, examples: [30] },
        ),
        weight: jsonWeight,
      },
      required: ["session_id", "workout_item_id", "set_number"],
      anyOf: [{ required: ["reps"] }, { required: ["duration_seconds"] }],
    },
    SessionLogSetSchema,
    async (args, token) =>
      fmt(
        await apiPut(
          `/exercise/sessions/${args.session_id}/sets`,
          omitKeys(args, ["session_id"]),
          token,
        ),
      ),
  ),
  entry(
    "session_finish",
    "POST /api/exercise/sessions/{id}/finish. Finishes an open session and marks its routine done with completed_by=\"agent_on_user_request\". CALL ONLY WHEN THE USER EXPLICITLY ASKS to finish (S4/S7 rule 11). Optional rpe 1-10, energy 1-5, discomfort, notes. With no logged sets the session is quick_complete=true (plan snapshotted). Returns the closed session.",
    {
      type: "object",
      properties: {
        session_id: jsonUuid("Open session UUID to finish"),
        ...jsonFeedbackProps,
      },
      required: ["session_id"],
    },
    SessionFinishSchema,
    async (args, token) =>
      fmt(
        await apiPost(
          `/exercise/sessions/${args.session_id}/finish`,
          {
            ...omitKeys(args, ["session_id"]),
            completed_by: "agent_on_user_request",
          },
          token,
        ),
      ),
  ),
  entry(
    "session_list",
    "GET /api/exercise/sessions. Lists finished sessions ordered newest-first, optionally bounded by from/to (YYYY-MM-DD, Bogota session date, inclusive), each with snapshot set_logs and workout metadata.",
    {
      type: "object",
      properties: {
        from: jsonDate("Inclusive start date YYYY-MM-DD"),
        to: jsonDate("Inclusive end date YYYY-MM-DD"),
      },
    },
    SessionListSchema,
    async (args, token) =>
      fmt(
        await apiGet("/exercise/sessions", { from: args.from, to: args.to }, token),
      ),
  ),
  entry(
    "session_get",
    "GET /api/exercise/sessions/{id}. Fetches one session with its snapshot set_logs (exercise name/muscles, reps/time/weight, RPE, energy, discomfort, quick_complete).",
    {
      type: "object",
      properties: {
        session_id: jsonUuid("Session UUID"),
      },
      required: ["session_id"],
    },
    SessionGetSchema,
    async (args, token) =>
      fmt(await apiGet(`/exercise/sessions/${args.session_id}`, undefined, token)),
  ),
  entry(
    "session_update",
    "PATCH /api/exercise/sessions/{id}. Corrects a session after finishing: rpe 1-10, energy 1-5, discomfort and notes (null clears), plus set_logs corrections matched by id or upserted by workout_item_id+set_number. Snapshot exercise/muscle columns are never changed. Provide at least one field. Returns the updated session.",
    {
      type: "object",
      properties: {
        session_id: jsonUuid("Session UUID to correct"),
        rpe: nullableInt("Corrected RPE 1-10 (null clears)", { minimum: 1, maximum: 10 }),
        energy: nullableInt("Corrected energy 1-5 (null clears)", { minimum: 1, maximum: 5 }),
        discomfort: nullableStr("Corrected discomfort note (null clears)", { maxLength: 2000 }),
        notes: nullableStr("Corrected notes (null clears)", { maxLength: 4000 }),
        set_logs: arrayProp(
          jsonSetLogPatch,
          "Set-log corrections: match by id, or upsert by workout_item_id + set_number (min 1)",
          { minItems: 1 },
        ),
      },
      required: ["session_id"],
    },
    SessionUpdateSchema,
    async (args, token) =>
      fmt(
        await apiPatch(
          `/exercise/sessions/${args.session_id}`,
          omitKeys(args, ["session_id"]),
          token,
        ),
      ),
  ),
  entry(
    "session_delete",
    "DELETE /api/exercise/sessions/{id}. Explicitly deletes a session (parity with the UI/backend; sessions are never auto-deleted). Set logs cascade; deleting an open session resets its routine to planned. Finished history is only removed by this explicit call. Returns {ok:true}. CONFIRMATION REQUIRED: pass confirm:true because this action is destructive and irreversible.",
    {
      type: "object",
      properties: {
        session_id: jsonUuid("Session UUID to delete explicitly"),
        confirm: confirmProp(
          "Must be true to confirm deleting this session (destructive and irreversible)",
        ),
      },
      required: ["session_id", "confirm"],
    },
    SessionDeleteSchema,
    async (args, token) =>
      fmt(await apiDelete(`/exercise/sessions/${args.session_id}`, token)),
  ),
  entry(
    "history_by_exercise",
    "GET /api/exercise/history/by-exercise/{exercise_id}. Returns snapshot history for one catalog exercise: exercise_id, exercise_name, last_done, count, total_sets and sessions[] with set logs, best_set, RPE/energy/discomfort, quick_complete and workout metadata. Includes quick_complete sessions; skipped routines never appear.",
    {
      type: "object",
      properties: {
        exercise_id: s("Catalog exercise id (e.g. \"Push-Ups\")", {
          minLength: 1,
          maxLength: 200,
          examples: ["Push-Ups"],
        }),
      },
      required: ["exercise_id"],
    },
    HistoryByExerciseSchema,
    async (args, token) =>
      fmt(
        await apiGet(
          `/exercise/history/by-exercise/${encodeURIComponent(args.exercise_id)}`,
          undefined,
          token,
        ),
      ),
  ),
  entry(
    "history_by_muscle",
    "GET /api/exercise/history/by-muscle/{muscle}. Returns snapshot history for one muscle token (dataset values: abdominals, abductors, adductors, biceps, calves, chest, forearms, glutes, hamstrings, lats, lower back, middle back, neck, quadriceps, shoulders, traps, triceps): last_done, count, total_sets and sessions[] with the matching set logs. Skipped routines never appear.",
    {
      type: "object",
      properties: {
        muscle: s("Muscle token, lowercase (e.g. \"chest\", \"quadriceps\")", {
          minLength: 1,
          maxLength: 64,
          examples: ["chest"],
        }),
      },
      required: ["muscle"],
    },
    HistoryByMuscleSchema,
    async (args, token) =>
      fmt(
        await apiGet(
          `/exercise/history/by-muscle/${encodeURIComponent(args.muscle)}`,
          undefined,
          token,
        ),
      ),
  ),
  entry(
    "stats_get",
    "GET /api/exercise/stats?range=Nd. Returns all S5 metrics from the single shared backend metrics service (same figures as the UI): adherence (7/30 + range), volume (sessions/minutes/sets, weekly, muscle volume and muscle_status), variety (distinct exercises 14/30d, top repeated, stale), progression per exercise, effort (RPE/energy averages and trends, discomforts, actual vs planned duration), balance (muscle groups + push/pull/static force) and rule-based hints. range defaults to 30d (1-365 days, e.g. 7d, 14d, 30d, 90d).",
    {
      type: "object",
      properties: {
        range: s("Window in days, format Nd (1-365); default 30d", {
          pattern: "^\\d+[dD]$",
          maxLength: 8,
          default: "30d",
          examples: ["7d", "30d", "90d"],
        }),
      },
    },
    StatsGetSchema,
    async (args, token) =>
      fmt(await apiGet("/exercise/stats", { range: args.range }, token)),
  ),

  // ----- Body data -----
  entry(
    "get_body",
    "GET /api/exercise/body?range=Nd. Returns the caller's body summary from the shared calculation service (same numbers as the UI): height_cm/height, age (America/Bogota), current_weight (latest measurement), bmi + bmi_category (null when age < 18 or birth_date is missing) + bmi_note, bmr_kcal/bmr_source/bmr_label (\"estimación\" or \"manual\"), tdee_kcal/tdee_label/activity_factor, target_weight, distance_to_target, trend (change_7d/30d/90d, weekly_rate_kg, moving_average_7d, latest_date, days_since_last), measurements history within range, missing_fields and signal-only hints. BMI is a reference, not a diagnosis; it does not distinguish muscle from fat. range defaults to 90d and accepts Nd with 1 <= N <= 365 (7d, 30d, 90d, 180d, 365d). Example: {\"range\":\"90d\"}.",
    {
      type: "object",
      properties: {
        range: s("History window in days, format Nd (1-365; e.g. 7d, 30d, 90d, 180d, 365d); default 90d", {
          pattern: "^\\d+[dD]$",
          maxLength: 8,
          default: "90d",
          examples: ["7d", "30d", "90d", "180d", "365d"],
        }),
      },
    },
    GetBodySchema,
    async (args, token) =>
      fmt(await apiGet("/exercise/body", { range: args.range }, token)),
  ),
  entry(
    "log_weight",
    "PUT /api/exercise/measurements. Upserts the caller's body measurement for a date (one measurement per day, keyed by date; source is always \"agent\" from MCP). date defaults to today in America/Bogota when omitted. weight_kg is required (20-500 kg, max 2 decimals, number or decimal string); body_fat_pct (1-80), waist_cm (30-300 cm) and notes (max 4000 chars) are optional. PUT semantics: omitting optional fields on an existing date stores them as null. Example: {\"weight_kg\":78.5,\"body_fat_pct\":18.2,\"waist_cm\":88,\"notes\":\"Pesaje matutino\"}.",
    {
      type: "object",
      properties: {
        date: jsonDate("Measurement date YYYY-MM-DD in America/Bogota; omit for today (backend default)"),
        weight_kg: jsonBoundedDecimal(
          20,
          500,
          "Weight in kg as a number or decimal string (e.g. 78.5 or \"78.50\"); 20-500 kg, max 2 decimals",
          ["78.50"],
        ),
        body_fat_pct: jsonBoundedDecimal(
          1,
          80,
          "Body fat percentage (1-80, max 2 decimals; optional)",
          ["18.20"],
        ),
        waist_cm: jsonBoundedDecimal(
          30,
          300,
          "Waist circumference in cm (30-300, max 2 decimals; optional)",
          ["88.00"],
        ),
        notes: s("Free-form notes (optional, max 4000 chars)", {
          maxLength: 4000,
          examples: ["Pesaje matutino"],
        }),
      },
      required: ["weight_kg"],
    },
    LogWeightSchema,
    async (args, token) => {
      const body = omitKeys(args, []);
      return fmt(
        await apiPut("/exercise/measurements", { ...body, source: "agent" }, token),
      );
    },
  ),
  entry(
    "list_measurements",
    "GET /api/exercise/measurements?from=&to=. Lists the caller's body measurements ordered by date ascending, optionally bounded by inclusive from/to dates (YYYY-MM-DD, from <= to). Each row has date, weight_kg, body_fat_pct, waist_cm, notes, source (manual|agent|import), created_at and updated_at. Both bounds are optional. Example: {\"from\":\"2026-09-01\",\"to\":\"2026-10-03\"}.",
    {
      type: "object",
      properties: {
        from: jsonDate("Inclusive start date YYYY-MM-DD"),
        to: jsonDate("Inclusive end date YYYY-MM-DD"),
      },
    },
    ListMeasurementsSchema,
    async (args, token) =>
      fmt(
        await apiGet(
          "/exercise/measurements",
          { from: args.from, to: args.to },
          token,
        ),
      ),
  ),
  entry(
    "update_measurement",
    "PATCH /api/exercise/measurements/{date}. Partial update of one measurement by date (YYYY-MM-DD natural key). Absent fields keep the stored value; explicit null clears nullable fields (body_fat_pct, waist_cm, notes). weight_kg cannot be null (omit it to keep it). source is optional (manual|agent|import) and keeps the stored source when omitted. Provide at least one field. Returns the updated measurement.",
    {
      type: "object",
      properties: {
        date: jsonDate("Measurement date YYYY-MM-DD to patch (required)"),
        weight_kg: jsonBoundedDecimal(
          20,
          500,
          "Corrected weight in kg (20-500, max 2 decimals); cannot be null, omit to keep stored value",
          ["78.50"],
        ),
        body_fat_pct: jsonNullableBoundedDecimal(
          1,
          80,
          "Corrected body fat percentage (1-80); pass null to clear, omit to keep",
          ["18.20"],
        ),
        waist_cm: jsonNullableBoundedDecimal(
          30,
          300,
          "Corrected waist in cm (30-300); pass null to clear, omit to keep",
          ["88.00"],
        ),
        notes: nullableStr("Corrected notes (max 4000 chars; null clears)", { maxLength: 4000 }),
        source: enumProp("Optional source update: manual|agent|import (omit to keep stored source)", [
          "manual",
          "agent",
          "import",
        ]),
      },
      required: ["date"],
    },
    UpdateMeasurementSchema,
    async (args, token) =>
      fmt(
        await apiPatch(
          `/exercise/measurements/${encodeURIComponent(args.date)}`,
          omitKeys(args, ["date"]),
          token,
        ),
      ),
  ),
  entry(
    "delete_measurement",
    "DELETE /api/exercise/measurements/{date}. Deletes the caller's measurement for the given date (YYYY-MM-DD). Returns {ok:true} on success; a missing measurement answers 404. This cannot be undone. CONFIRMATION REQUIRED: pass confirm:true because this action is destructive and irreversible.",
    {
      type: "object",
      properties: {
        date: jsonDate("Measurement date YYYY-MM-DD to delete (required)"),
        confirm: confirmProp(
          "Must be true to confirm deleting this measurement (destructive and irreversible)",
        ),
      },
      required: ["date", "confirm"],
    },
    DeleteMeasurementSchema,
    async (args, token) =>
      fmt(
        await apiDelete(`/exercise/measurements/${encodeURIComponent(args.date)}`, token),
      ),
  ),

  // ----- Exercise media -----
  entry(
    "set_exercise_media",
    "PUT /api/exercise/catalog/{exercise_id}/media. CONFIRMATION REQUIRED: pass confirm:true because this PUT is a full-replace of the caller-owned media list ([] clears it). Replaces the caller-owned manual media list for one exercise (curated global rows are preserved). media[] items: type? (image|gif|video|youtube; inferred from URL when omitted), url (required), source?, license?, attribution_text? (max 20 items). Only https:// URLs on allowed hosts are accepted: youtube.com, youtu.be, youtube-nocookie.com, cdn.jsdelivr.net, raw.githubusercontent.com, upload.wikimedia.org and own storage; YouTube URLs are normalized to https://www.youtube-nocookie.com/embed/<id> with type youtube. The server NEVER downloads or fetches the URLs: it only stores the URL string and the browser loads it. Passing an empty media array ([]) clears the caller's manual media. Returns the full visible media list (curated + caller-owned). Example: {\"exercise_id\":\"Push-Ups\",\"media\":[{\"type\":\"youtube\",\"url\":\"https://www.youtube.com/watch?v=dQw4w9WgXcQ\",\"source\":\"manual\",\"license\":\"CC BY-SA 4.0\",\"attribution_text\":\"Demo\"}]}.",
    {
      type: "object",
      properties: {
        confirm: confirmProp(
          "Must be true to confirm replacing the caller-owned media list (full-replace; [] clears it)",
        ),
        exercise_id: s("Catalog exercise id to attach media to (e.g. \"Push-Ups\" or a custom id)", {
          minLength: 1,
          maxLength: 128,
          examples: ["Push-Ups"],
        }),
        media: arrayProp(
          jsonMediaItem,
          "Complete list of caller-owned manual media (max 20); replaces caller manual list, preserves curated global rows; [] clears caller manual media",
          {
            maxItems: 20,
            examples: [
              [
                {
                  type: "youtube",
                  url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                  source: "manual",
                  license: "CC BY-SA 4.0",
                  attribution_text: "Demo",
                },
              ],
            ],
          },
        ),
      },
      required: ["exercise_id", "media", "confirm"],
    },
    SetExerciseMediaSchema,
    async (args, token) =>
      fmt(
        await apiPut(
          `/exercise/catalog/${encodeURIComponent(args.exercise_id)}/media`,
          { media: args.media },
          token,
        ),
      ),
  ),
  entry(
    "remove_exercise_media",
    "DELETE /api/exercise/catalog/{exercise_id}/media/{media_id}. Removes one caller-owned manual media row from an exercise. Curated/global media rows cannot be deleted (backend answers 403); foreign or missing rows answer 404 so no other user's data is exposed. Get media ids from get_exercise or search_catalog media[]. Returns {ok:true} on success. CONFIRMATION REQUIRED: pass confirm:true because removing media is destructive and irreversible.",
    {
      type: "object",
      properties: {
        exercise_id: s("Catalog exercise id that owns the media", {
          minLength: 1,
          maxLength: 128,
          examples: ["Push-Ups"],
        }),
        media_id: jsonUuid("Caller-owned manual media UUID to remove (from media[])"),
        confirm: confirmProp(
          "Must be true to confirm removing this exercise media (destructive and irreversible)",
        ),
      },
      required: ["exercise_id", "media_id", "confirm"],
    },
    RemoveExerciseMediaSchema,
    async (args, token) =>
      fmt(
        await apiDelete(
          `/exercise/catalog/${encodeURIComponent(args.exercise_id)}/media/${args.media_id}`,
          token,
        ),
      ),
  ),
];

export const exerciseToolNames: string[] = exerciseEntries.map((item) => item.def.name);
