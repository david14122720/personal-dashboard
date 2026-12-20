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
    .regex(/^\d+d$/i, "range must look like 7d, 14d, 30d, 90d (N followed by d)")
    .refine((value) => {
      const days = Number(value.slice(0, -1));
      return Number.isInteger(days) && days >= 1 && days <= 365;
    }, "range must be Nd with 1 <= N <= 365 (e.g. 7d, 30d, 90d)")
    .default("30d")
    .describe("Window in days, format Nd (1-365); default 30d"),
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

const jsonEquipment: JsonProp = arrayProp(
  s("Equipment token, lowercase (e.g. \"mat\", \"bands\", \"dumbbell\")"),
  "Equipment tokens (max 32)",
  { maxItems: 32, examples: [["mat", "bands"]] },
);

const jsonMuscles: JsonProp = arrayProp(
  s("Muscle token, lowercase (e.g. \"chest\")"),
  "Muscle tokens (max 32)",
  { maxItems: 32, examples: [["chest", "triceps"]] },
);

const jsonInstructions: JsonProp = arrayProp(
  s("Instruction line"),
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
  exercise_id: s("Catalog exercise id (required unless custom_name is set)", { examples: ["Push-Ups"] }),
  custom_name: s("Custom exercise name when not in the catalog (required unless exercise_id is set)"),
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
  exercise_id: nullableStr("Catalog exercise id (null clears; keep custom_name)"),
  custom_name: nullableStr("Custom exercise name (null clears; keep exercise_id)"),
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
    "GET /api/exercise/context. FIRST tool to call before planning or changing anything in the exercise module. Returns profile + profile_complete, recent finished sessions with snapshot set logs (exercise, muscles, sets/reps/weight, RPE, energy, discomfort, quick_complete), last_done_by_exercise, muscle_status (days since last work + 7-day volume), adherence, unconfirmed_past (past planned routines to confirm with the user), planned_workouts, user_notes, hints and today's Bogota date. Defaults: days_back=14, days_ahead=3.",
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
    "GET /api/exercise/profile. Returns the caller's exercise profile (equipment, level, goals, limitations, days_per_week, default_minutes, notes) or null when no profile exists yet. Completeness requires both level and non-blank limitations (use \"Ninguna\" when there are no limitations).",
    { type: "object", properties: {} },
    z.strictObject({}),
    async (_args, token) => fmt(await apiGet("/exercise/profile", undefined, token)),
  ),
  entry(
    "update_profile",
    "PUT /api/exercise/profile. Full-replace upsert of the exercise profile: omitted fields are cleared/null (call get_profile first and send the complete merged profile). level must be beginner|intermediate|expert; days_per_week 1-7; default_minutes 1-600; limitations must be non-blank for profile_complete (save \"Ninguna\" if none). Example: {\"equipment\":[\"mat\",\"bands\",\"dumbbell\"],\"level\":\"beginner\",\"goals\":\"fuerza en casa\",\"limitations\":\"Ninguna\",\"days_per_week\":4,\"default_minutes\":20}.",
    {
      type: "object",
      properties: {
        equipment: jsonEquipment,
        level: enumProp("Training level: beginner|intermediate|expert", [
          "beginner",
          "intermediate",
          "expert",
        ]),
        goals: s("Training goals (free text)", { maxLength: 4000 }),
        limitations: s(
          "Injuries/limitations; use \"Ninguna\" when there are none so profile_complete becomes true",
          { maxLength: 4000, examples: ["Ninguna"] },
        ),
        days_per_week: i("Training days per week, 1-7", { minimum: 1, maximum: 7 }),
        default_minutes: i("Default session minutes, 1-600", { minimum: 1, maximum: 600 }),
        notes: s("Coach notes for the profile", { maxLength: 4000 }),
      },
    },
    UpdateProfileSchema,
    async (args, token) => fmt(await apiPut("/exercise/profile", args, token)),
  ),

  // ----- Catalog -----
  entry(
    "search_catalog",
    "GET /api/exercise/catalog. Searches the exercise catalog. Filters: free-text search (or alias text; mutually exclusive), muscle (primary or secondary), equipment token, level, category, home_only (computed against the profile's equipment; no-equipment exercises always qualify) and limit (1-200, default 50). Returns rows with id, name/name_es, equipment, muscles, instructions, source (free-exercise-db|custom) and home_only. Example: {\"search\":\"push\",\"muscle\":\"chest\",\"home_only\":true,\"limit\":20}.",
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
    "GET /api/exercise/catalog/{id}. Fetches one catalog exercise by its opaque id (dataset ids look like \"3_4_Sit-Up\"; custom ids can be UUIDs). Includes home_only computed from the profile and remote image URLs.",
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
          s("Remote image URL (http/https only)"),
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
    "DELETE /api/exercise/catalog/{id}. Deletes a CUSTOM exercise only (source='custom', owned by caller). Dataset rows cannot be deleted: the backend rejects them with a corrective 422 — deactivate with upsert_exercise {id, active:false} instead. Items referencing the custom exercise keep history via snapshot/backfilled names.",
    {
      type: "object",
      properties: {
        id: s("Custom catalog exercise id", { minLength: 1, maxLength: 128 }),
      },
      required: ["id"],
    },
    z.strictObject({ id: ExerciseId }),
    async (args, token) =>
      fmt(await apiDelete(`/exercise/catalog/${encodeURIComponent(args.id)}`, token)),
  ),

  // ----- Workouts -----
  entry(
    "workout_create",
    "POST /api/exercise/workouts. Creates a day routine with its complete items[] (phase warmup/main/cooldown; each item needs exercise_id or custom_name, and reps or duration_seconds; sets 1-50). source defaults to \"agent\" for MCP calls. One routine per date: an occupied date requires replace=true (refused if the existing routine already has a session). Returns the routine with a warnings[] array (e.g. estimated_minutes deviating more than 15% from planned_minutes) — surface those warnings to the user. Example: {\"date\":\"2026-10-03\",\"title\":\"Hoy: cuerpo completo\",\"focus\":\"full body\",\"planned_minutes\":20,\"estimated_minutes\":20,\"equipment\":[\"mat\",\"bands\"],\"coach_notes\":\"Rotación según historial\",\"items\":[{\"phase\":\"warmup\",\"custom_name\":\"Movilidad\",\"sets\":1,\"duration_seconds\":180},{\"phase\":\"main\",\"exercise_id\":\"Push-Ups\",\"sets\":3,\"reps\":10,\"rest_seconds\":60}]}.",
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
      },
      required: ["date", "title"],
    },
    WorkoutCreateSchema,
    async (args, token) => {
      const body = { ...args, source: args.source ?? "agent" };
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
    "PUT /api/exercise/workouts/{id}/items. Replaces the routine's entire item list atomically with items[] (same item rules as workout_create: exercise_id or custom_name, reps or duration_seconds; positions default to array indices). Returns the updated routine plus warnings[].",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID whose items are replaced"),
        items: jsonWorkoutItemsArray,
      },
      required: ["workout_id", "items"],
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
    "DELETE /api/exercise/workouts/{id}/items/{item_id}. Removes one item from the routine and compacts the remaining positions. Returns {ok:true} on success.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID that owns the item"),
        item_id: jsonUuid("Workout item UUID to remove"),
      },
      required: ["workout_id", "item_id"],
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
    "DELETE /api/exercise/workouts/{id}. Deletes a routine. Finished session history is preserved (workout link becomes null); refused while an open session exists. Returns {ok:true} on success.",
    {
      type: "object",
      properties: {
        workout_id: jsonUuid("Routine UUID to delete"),
      },
      required: ["workout_id"],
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
    "DELETE /api/exercise/sessions/{id}. Explicitly deletes a session (parity with the UI/backend; sessions are never auto-deleted). Set logs cascade; deleting an open session resets its routine to planned. Finished history is only removed by this explicit call. Returns {ok:true}.",
    {
      type: "object",
      properties: {
        session_id: jsonUuid("Session UUID to delete explicitly"),
      },
      required: ["session_id"],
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
          default: "30d",
          examples: ["7d", "30d", "90d"],
        }),
      },
    },
    StatsGetSchema,
    async (args, token) =>
      fmt(await apiGet("/exercise/stats", { range: args.range }, token)),
  ),
];

export const exerciseToolNames: string[] = exerciseEntries.map((item) => item.def.name);
