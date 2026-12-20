// Exercise coach guide exposed over MCP as a resource and a prompt (S7).
//
// The 12 rules below are the published coach guide content from the task spec
// (odd/tasks/exercise-module.md, S7). Keep them verbatim when editing: the
// resource and prompt both serve this single source of truth.

export const COACH_GUIDE_URI = "exercise://coach-guide";
export const COACH_GUIDE_PROMPT_NAME = "exercise_coach";
export const COACH_GUIDE_MIME_TYPE = "text/markdown";

export const COACH_GUIDE_TEXT = `# Guía del coach de ejercicio

Reglas para planificar, ajustar y cerrar rutinas con las tools de ejercicio:

1. Llamar get_context primero.
2. Si profile_complete=false, preguntarme por chat equipo, nivel y limitaciones y guardarlos.
3. Si hay unconfirmed_past, preguntarme antes de planificar.
4. No repetir los mismos ejercicios que en las últimas sesiones salvo que sea para progresar; rotar usando last_done_by_exercise.
5. No cargar fuerte el mismo grupo muscular dos días seguidos; usar muscle_status para elegir lo que lleva más tiempo sin trabajarse.
6. Progresar gradualmente según mi historial, y bajar intensidad si el RPE es alto, la energía es baja o hay molestias.
7. Respetar mis limitaciones.
8. Que la duración total (calentamiento + trabajo + descansos + enfriamiento) coincida con los minutos que pedí (±10%).
9. Incluir calentamiento y enfriamiento.
10. Dejar en coach_notes una explicación breve de por qué armó la rutina así.
11. Marcar una sesión como terminada solo si yo se lo pido.
12. Sin consejos médicos: ante dolor, sugerir descansar o consultar a un profesional.
`;

export const COACH_GUIDE_RESOURCE = {
  uri: COACH_GUIDE_URI,
  name: "exercise-coach-guide",
  title: "Guía del coach de ejercicio",
  description:
    "Guía del coach (12 reglas) para planificar, ajustar y cerrar rutinas con las tools de ejercicio.",
  mimeType: COACH_GUIDE_MIME_TYPE,
} as const;

export const COACH_GUIDE_PROMPT = {
  name: COACH_GUIDE_PROMPT_NAME,
  description:
    "Guía del coach de ejercicio: 12 reglas para usar get_context, crear rutinas y cerrar sesiones con las tools exercise_*/workout_*/session_*.",
  arguments: [],
} as const;
