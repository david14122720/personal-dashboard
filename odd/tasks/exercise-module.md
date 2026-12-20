# Exercise module — Control Deck

Feature: `exercise-module` · Branch: `feat/exercise-module` (from `main` `bb65f34`) · Status: design proposals pending owner review; phase 1 not started.

## Specs

- **S1** — Objetivo, paridad y métricas:
  > Lo más importante: el agente debe tener control TOTAL del módulo por MCP. Yo le digo por chat "tengo 20 minutos, solo tapete y una banda" y él crea la rutina de hoy (y la de mañana y pasado); yo solo abro la página y la veo lista. También puedo crear y editar rutinas a mano, pero el diseño es agent-first.
  >
  > Regla de oro: toda acción posible en la UI debe tener su herramienta MCP equivalente, y viceversa. Nada de lógica que exista solo de un lado. Las métricas se calculan en UN solo servicio del servidor, y tanto la UI como el MCP leen de ahí.
- **S2** — Catálogo de ejercicios:
  > - Base: https://github.com/yuhonas/free-exercise-db (más de 800 ejercicios en JSON, datos bajo Unlicense). Campos: id, name, force, level, mechanic, equipment, primaryMuscles, secondaryMuscles, instructions[], category, images[]. Fija una versión (release/tag o commit), no "main".
  > - Las imágenes vienen de un proyecto upstream y el README advierte que no se asuman de dominio público: úsalas solo como URL remota (raw.githubusercontent.com o jsDelivr), no las copies al repo, y la UI debe funcionar sin imagen. Agrega un crédito del dataset en el módulo.
  > - Escribe un script de importación idempotente (upsert por id) que normalice los datos y los guarde con source='free-exercise-db'. Antes inspecciona los valores reales de equipment/level/category en el JSON; no los asumas.
  > - "Apto para casa" NO es un campo fijo: se calcula en la consulta según el equipo disponible en mi perfil (incluye ejercicios sin equipo).
  > - Los datos están en inglés. Agrega columnas opcionales name_es e instructions_es que el agente pueda llenar luego por MCP. La UI muestra español si existe y, si no, inglés.
  > - Permite ejercicios personalizados (source='custom') creados por mí o por el agente.
- **S3** — Modelo de datos:
  > - exercise_catalog: lo anterior + active.
  > - exercise_profile (1 por usuario): equipo disponible por defecto[], nivel, objetivos, limitaciones/lesiones (texto), días por semana, minutos por defecto, notas.
  > - workout (rutina de un día): date (zona America/Bogota), title, focus, planned_minutes, estimated_minutes, equipment[], status (planned|in_progress|done|skipped), source (agent|manual|template), coach_notes (por qué el agente la armó así), user_notes (mi feedback para el coach), is_template, completed_at, completed_by (ui|agent_on_user_request).
  > - workout_item: workout_id, position, phase (warmup|main|cooldown), exercise_id o custom_name, sets, reps o duration_seconds, rest_seconds, target_weight opcional, notes.
  > - session + set_log: registro real de lo que hice (reps/segundos/peso por serie, RPE 1-10, energía 1-5, molestias o dolor (texto), notas, started_at/ended_at, duración real).
  > - Una rutina por día; crear sobre un día ocupado exige replace=true.
- **S4** — Terminar sesiones e historial:
  > - Una rutina NUNCA se marca como terminada sola: ni por tiempo, ni por iniciativa del agente. Solo hay dos caminos: (a) yo aprieto el botón "Sesión terminada" en la UI, o (b) Hermes llama a workout_complete SOLO cuando yo se lo pido por chat (por ejemplo, "terminé la sesión, márcala como terminada"). Guarda completed_by y completed_at.
  > - Basta un toque para terminar: RPE, energía, molestias y notas son opcionales. Si termino sin haber registrado series, crea la sesión con quick_complete=true y cuenta lo planificado como hecho, pero marcado así para que el agente sepa que no hay detalle real.
  > - Al terminar se guarda un snapshot inmutable de lo hecho: nombre del ejercicio, músculos primarios y secundarios, series, reps, tiempo y peso de ese momento. Así el historial no cambia aunque el catálogo se actualice. Puedo corregir una sesión después (session_update), pero nunca se borra al terminar; solo con una acción de borrado explícita.
  > - Rutinas con fecha pasada que siguen en "planned" no cuentan como hechas. La UI las muestra como "¿La hiciste?" con botones "Terminada" y "Omitida" (workout_complete y workout_skip). Hermes las recibe en get_context como unconfirmed_past y debe preguntarme en vez de asumir.
  > - Omitida (skipped) cuenta en la adherencia, pero no en el historial de músculos trabajados.
- **S5** — Métricas (un solo servicio; las usan la UI y el MCP):
  > - Adherencia: rutinas planeadas vs terminadas vs omitidas (7 y 30 días), racha actual y mejor racha.
  > - Volumen: sesiones y minutos por semana, series totales, volumen por músculo (7 y 30 días) y días desde la última vez que se trabajó cada músculo.
  > - Variedad: ejercicios distintos usados en 14 y 30 días, los más repetidos, y ejercicios que llevan mucho sin usarse.
  > - Progresión por ejercicio: última vez, mejor serie, tendencia de reps, tiempo o peso, y comparación con la sesión anterior.
  > - Esfuerzo y recuperación: RPE y energía promedio con su tendencia, molestias reportadas, duración real vs planeada.
  > - Balance: distribución por grupo muscular y por patrón de movimiento (force: push/pull, si el dataset lo trae).
  > - Hints automáticos: lista corta de señales calculadas por reglas (por ejemplo "pecho sin trabajar hace 5 días", "RPE promedio ≥8 en las últimas 3 sesiones", "2 semanas completas: se puede subir la progresión"). Solo señalan; la decisión es del agente.
- **S6** — Herramientas MCP (prefijos `exercise_`/`workout_`/`session_`):
  > - Contexto: get_context(days_back=14, days_ahead=3) → perfil + sesiones recientes con detalle (ejercicios, músculos, series/reps/peso, RPE, energía, molestias, quick_complete) + last_done_by_exercise (última fecha y veces en 30 días) + muscle_status (días desde la última vez y volumen de 7 días por músculo) + adherencia + unconfirmed_past + rutinas planificadas + mis user_notes + hints + profile_complete. Es lo primero que el agente llama antes de planificar.
  > - Perfil: get_profile, update_profile.
  > - Catálogo: search_catalog (texto, músculo, equipo, nivel, categoría, home_only, límite), get_exercise, upsert_exercise (custom y traducciones), delete_exercise (solo custom).
  > - Rutinas: workout_create (con items[] completos), workout_list(from,to,status), workout_get, workout_update, workout_replace_items, add/update/remove/reorder item, workout_set_status, workout_complete, workout_skip, workout_delete, workout_duplicate(new_date), save_as_template, list_templates, create_from_template.
  > - Sesiones e historial: session_start, session_log_set, session_finish, session_list(from,to), session_get, session_update, history_by_exercise(exercise_id), history_by_muscle(muscle).
  > - Estadísticas: stats_get(range) con todas las métricas de arriba.
- **S7** — Guía del coach:
  > Exponla como MCP resource/prompt (y en docs/exercise-coach.md) con reglas cortas para el agente:
  > 1. Llamar get_context primero.
  > 2. Si profile_complete=false, preguntarme por chat equipo, nivel y limitaciones y guardarlos.
  > 3. Si hay unconfirmed_past, preguntarme antes de planificar.
  > 4. No repetir los mismos ejercicios que en las últimas sesiones salvo que sea para progresar; rotar usando last_done_by_exercise.
  > 5. No cargar fuerte el mismo grupo muscular dos días seguidos; usar muscle_status para elegir lo que lleva más tiempo sin trabajarse.
  > 6. Progresar gradualmente según mi historial, y bajar intensidad si el RPE es alto, la energía es baja o hay molestias.
  > 7. Respetar mis limitaciones.
  > 8. Que la duración total (calentamiento + trabajo + descansos + enfriamiento) coincida con los minutos que pedí (±10%).
  > 9. Incluir calentamiento y enfriamiento.
  > 10. Dejar en coach_notes una explicación breve de por qué armó la rutina así.
  > 11. Marcar una sesión como terminada solo si yo se lo pido.
  > 12. Sin consejos médicos: ante dolor, sugerir descansar o consultar a un profesional.
- **S8** — Calidad de las tools:
  > descripciones claras pensadas para un LLM, esquemas con ejemplos, validación en servidor (el ejercicio existe, hay reps o duración, rangos razonables, advertencia si estimated_minutes se desvía más de 15% de planned_minutes) y errores que expliquen cómo corregir.
- **S9** — UI (sección "Ejercicio" en el sidebar; mismo estilo del resto; todo en español):
  > - Hoy: tarjeta grande con la rutina del día (título, foco, duración, equipo, insignia "Coach" o "Manual", coach_notes), botón "Empezar" y botón "Sesión terminada" (un toque; RPE, energía y nota opcionales) junto a "Omitir". Debajo, tarjetas de mañana y pasado mañana. Sin rutina: estado vacío que sugiera pedírsela a Hermes, más un botón para crearla a mano. Si hay rutinas pasadas sin confirmar, aviso "¿La hiciste?" arriba.
  > - Modo sesión: ejercicio actual (imagen si hay, instrucciones, series), temporizador de trabajo/descanso, marcar series, siguiente/anterior, terminar con RPE, energía y nota.
  > - Semana: próximos días y semana pasada.
  > - Historial: lista de sesiones terminadas con su detalle, editables para corregir; filtro por ejercicio y por músculo.
  > - Biblioteca: buscar y filtrar el catálogo, ver detalle y crear rutina a mano desde ahí.
  > - Progreso: KPIs (racha, sesiones y minutos de la semana, adherencia) y gráficas con los componentes que ya usa el Dashboard (minutos por semana, volumen por músculo, progresión de un ejercicio, RPE y energía en el tiempo).
  > - Perfil: equipo, nivel, objetivos, limitaciones y un campo de notas para el coach.
  > - Fechas y horas en America/Bogota; "hoy" se calcula en esa zona.
- **S10** — Opcional de hábito:
  > Si existe un hábito de ejercicio, ofrecer en el perfil un interruptor para marcarlo cumplido al terminar una sesión. Si es complejo, déjalo fuera y avísame.
- **S11** — Fases (commit al final de cada una):
  > 1. Modelo + migraciones + importación del catálogo.
  > 2. Capa de servicios (incluido el servicio de métricas) + todas las tools MCP + script de prueba que ejecute cada tool.
  > 3. UI: Hoy, Semana, Perfil y Biblioteca.
  > 4. Modo sesión + terminar/omitir + Historial + Progreso.
  > 5. Guía del coach, créditos de licencia, README del módulo y matriz UI↔MCP.
- **S12** — Criterios de aceptación:
  > - Solo con el MCP puedo: configurar mi perfil, crear la rutina de hoy, mañana y pasado, editarla, reordenarla, borrarla, marcarla terminada u omitida (cuando se lo pido), registrar una sesión y consultar historial y métricas.
  > - Nada se marca como terminado sin que yo lo apriete o se lo pida a Hermes.
  > - Una sesión terminada queda guardada y aparece en get_context, en history_by_exercise y en history_by_muscle con lo que hice.
  > - Hermes ve las métricas (adherencia, volumen, variedad, progresión, esfuerzo, hints) con las mismas cifras que la UI.
  > - Lo que Hermes crea aparece en la UI sin pasos extra.
  > - La matriz UI↔MCP no tiene huecos.
  > - La importación se puede repetir sin duplicar y la app funciona sin imágenes.
  > - Sin APIs de pago ni scraping. No modificar ni borrar datos de otros módulos.
- **S13** — Decisión del dueño (L2): sesiones **solo ligadas a la rutina del día**; no existen sesiones ad-hoc (`session_start` exige un workout). El hábito opcional de S10 queda fuera de esta entrega por ser escritura cruzada en hábitos (no trivial) y se avisa al dueño.

## Tasks

- **T0** (S9) Propuestas de diseño con gentle-design (sync de `design/system.md` + 3 direcciones) — Route: worker (`design/**`). Commit: dc1b4f6.
- **T8** (S4, S9) Implement chosen Session focus artboard (`design/exercise-module/03-session-focus.html`) in the real stack: Exercise nav entry, `/dashboard/ejercicio/` Hoy screen with session-focus stage (timer ring, current exercise, set checklist, session actions, routine detail, upcoming days, adherence, profile summary, rules) + API hooks/MSW tests — Route: worker (`frontend/**`). Commit: dade6e0.
- **T1** (S2, S3, S13) Fase 1: modelo + migraciones + importación idempotente del catálogo — Route: worker (`backend/**`, `scripts/**`). Commit: 7495e78.
- **T2** (S1, S4, S5, S8, S13) Fase 2a: capa de servicios backend + API REST + servicio único de métricas — Route: worker (`backend/**`). Commit: 943887f.
- **T3** (S6, S7, S8, S13) Fase 2b: todas las tools MCP + resource/prompt del coach + script de prueba que ejecute cada tool — Route: worker (`mcp-dashboard/**`). Commit: 3e4bc5b.
- **T4** (S9, S12) Fase 3: UI Hoy, Semana, Perfil y Biblioteca — Route: worker (`frontend/**`). Commit: 151e291.
- **T5** (S4, S9) Fase 4: Modo sesión + terminar/omitir + Historial + Progreso — Route: worker (`frontend/**`). Commit: a13f5d2.
- **T6** (S7, S11, S12) Fase 5: guía del coach (`docs/exercise-coach.md`), créditos de licencia, README del módulo y matriz UI↔MCP — Route: inline (`docs/**`, `openspec/**`, `odd/tasks/exercise-module.md`). Commit: a3eae31.
- **T9** (S9, S12) Cerrar huecos de paridad UI↔MCP detectados por la matriz: ejercicios personalizados (crear/editar/traducciones/activar/borrar), gestión de rutinas (workout_get, editar metadatos, add/update/remove/reorder items, duplicar, borrar, estado, plantillas save/list/create), session_get en detalle de Historial y filtros/estados de lista faltantes — Route: worker (`frontend/**`); actualizar matriz/docs después. Commit: bee0933.
- **T7** (S12) Verificación integral (matriz backend/MCP/frontend/CI) y entrega — Route: inline. Commit: verification `511c45e`; delivery at `6fb71ac` (CI 50564353262 success); final doc commit recorded in Log L14.

## Log

- **L1** (original request, verbatim):

```text
# Tarea: nuevo módulo "Ejercicio" en Control Deck (con control total por MCP)

## Contexto y objetivo
Control Deck es mi app personal (finanzas, productividad, hábitos, ajustes) y ya expone un servidor MCP para que mis agentes (Hermes u OpenClaw) lean y operen mis datos. Quiero un módulo nuevo, "Ejercicio", para mantenerme en forma con rutinas en casa.

Lo más importante: el agente debe tener control TOTAL del módulo por MCP. Yo le digo por chat "tengo 20 minutos, solo tapete y una banda" y él crea la rutina de hoy (y la de mañana y pasado); yo solo abro la página y la veo lista. También puedo crear y editar rutinas a mano, pero el diseño es agent-first.

Regla de oro: toda acción posible en la UI debe tener su herramienta MCP equivalente, y viceversa. Nada de lógica que exista solo de un lado. Las métricas se calculan en UN solo servicio del servidor, y tanto la UI como el MCP leen de ahí.

## Antes de programar
1. Explora el repo: stack, ORM y migraciones, auth (todo es por usuario), sistema de diseño del Dashboard y cómo está montado el MCP actual (registro de tools, auth, convención de nombres, formato de errores). Imita lo que ya existe.
2. Dame un resumen de máximo 10 líneas y un plan por fases. Solo detente a preguntarme si algo es realmente ambiguo; si no, sigue.

## Datos: catálogo de ejercicios (licencia libre)
- Base: https://github.com/yuhonas/free-exercise-db (más de 800 ejercicios en JSON, datos bajo Unlicense). Campos: id, name, force, level, mechanic, equipment, primaryMuscles, secondaryMuscles, instructions[], category, images[]. Fija una versión (release/tag o commit), no "main".
- Las imágenes vienen de un proyecto upstream y el README advierte que no se asuman de dominio público: úsalas solo como URL remota (raw.githubusercontent.com o jsDelivr), no las copies al repo, y la UI debe funcionar sin imagen. Agrega un crédito del dataset en el módulo.
- Escribe un script de importación idempotente (upsert por id) que normalice los datos y los guarde con source='free-exercise-db'. Antes inspecciona los valores reales de equipment/level/category en el JSON; no los asumas.
- "Apto para casa" NO es un campo fijo: se calcula en la consulta según el equipo disponible en mi perfil (incluye ejercicios sin equipo).
- Los datos están en inglés. Agrega columnas opcionales name_es e instructions_es que el agente pueda llenar luego por MCP. La UI muestra español si existe y, si no, inglés.
- Permite ejercicios personalizados (source='custom') creados por mí o por el agente.

## Modelo de datos (adáptalo al ORM del proyecto; todo con user_id)
- exercise_catalog: lo anterior + active.
- exercise_profile (1 por usuario): equipo disponible por defecto[], nivel, objetivos, limitaciones/lesiones (texto), días por semana, minutos por defecto, notas.
- workout (rutina de un día): date (zona America/Bogota), title, focus, planned_minutes, estimated_minutes, equipment[], status (planned|in_progress|done|skipped), source (agent|manual|template), coach_notes (por qué el agente la armó así), user_notes (mi feedback para el coach), is_template, completed_at, completed_by (ui|agent_on_user_request).
- workout_item: workout_id, position, phase (warmup|main|cooldown), exercise_id o custom_name, sets, reps o duration_seconds, rest_seconds, target_weight opcional, notes.
- session + set_log: registro real de lo que hice (reps/segundos/peso por serie, RPE 1-10, energía 1-5, molestias o dolor (texto), notas, started_at/ended_at, duración real).
- Una rutina por día; crear sobre un día ocupado exige replace=true.

## Terminar sesiones y guardar historial (IMPORTANTE)
- Una rutina NUNCA se marca como terminada sola: ni por tiempo, ni por iniciativa del agente. Solo hay dos caminos: (a) yo aprieto el botón "Sesión terminada" en la UI, o (b) Hermes llama a workout_complete SOLO cuando yo se lo pido por chat (por ejemplo, "terminé la sesión, márcala como terminada"). Guarda completed_by y completed_at.
- Basta un toque para terminar: RPE, energía, molestias y notas son opcionales. Si termino sin haber registrado series, crea la sesión con quick_complete=true y cuenta lo planificado como hecho, pero marcado así para que el agente sepa que no hay detalle real.
- Al terminar se guarda un snapshot inmutable de lo hecho: nombre del ejercicio, músculos primarios y secundarios, series, reps, tiempo y peso de ese momento. Así el historial no cambia aunque el catálogo se actualice. Puedo corregir una sesión después (session_update), pero nunca se borra al terminar; solo con una acción de borrado explícita.
- Rutinas con fecha pasada que siguen en "planned" no cuentan como hechas. La UI las muestra como "¿La hiciste?" con botones "Terminada" y "Omitida" (workout_complete y workout_skip). Hermes las recibe en get_context como unconfirmed_past y debe preguntarme en vez de asumir.
- Omitida (skipped) cuenta en la adherencia, pero no en el historial de músculos trabajados.

## Métricas (un solo servicio; las usan la UI y el MCP)
- Adherencia: rutinas planeadas vs terminadas vs omitidas (7 y 30 días), racha actual y mejor racha.
- Volumen: sesiones y minutos por semana, series totales, volumen por músculo (7 y 30 días) y días desde la última vez que se trabajó cada músculo.
- Variedad: ejercicios distintos usados en 14 y 30 días, los más repetidos, y ejercicios que llevan mucho sin usarse.
- Progresión por ejercicio: última vez, mejor serie, tendencia de reps, tiempo o peso, y comparación con la sesión anterior.
- Esfuerzo y recuperación: RPE y energía promedio con su tendencia, molestias reportadas, duración real vs planeada.
- Balance: distribución por grupo muscular y por patrón de movimiento (force: push/pull, si el dataset lo trae).
- Hints automáticos: lista corta de señales calculadas por reglas (por ejemplo "pecho sin trabajar hace 5 días", "RPE promedio ≥8 en las últimas 3 sesiones", "2 semanas completas: se puede subir la progresión"). Solo señalan; la decisión es del agente.

## Herramientas MCP (sigue la convención actual de nombres; prefijos exercise_/workout_/session_)
- Contexto: get_context(days_back=14, days_ahead=3) → perfil + sesiones recientes con detalle (ejercicios, músculos, series/reps/peso, RPE, energía, molestias, quick_complete) + last_done_by_exercise (última fecha y veces en 30 días) + muscle_status (días desde la última vez y volumen de 7 días por músculo) + adherencia + unconfirmed_past + rutinas planificadas + mis user_notes + hints + profile_complete. Es lo primero que el agente llama antes de planificar.
- Perfil: get_profile, update_profile.
- Catálogo: search_catalog (texto, músculo, equipo, nivel, categoría, home_only, límite), get_exercise, upsert_exercise (custom y traducciones), delete_exercise (solo custom).
- Rutinas: workout_create (con items[] completos), workout_list(from,to,status), workout_get, workout_update, workout_replace_items, add/update/remove/reorder item, workout_set_status, workout_complete, workout_skip, workout_delete, workout_duplicate(new_date), save_as_template, list_templates, create_from_template.
- Sesiones e historial: session_start, session_log_set, session_finish, session_list(from,to), session_get, session_update, history_by_exercise(exercise_id), history_by_muscle(muscle).
- Estadísticas: stats_get(range) con todas las métricas de arriba.

## Guía del coach: exponla como MCP resource/prompt (y en docs/exercise-coach.md) con reglas cortas para el agente:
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
- Calidad de las tools: descripciones claras pensadas para un LLM, esquemas con ejemplos, validación en servidor (el ejercicio existe, hay reps o duración, rangos razonables, advertencia si estimated_minutes se desvía más de 15% de planned_minutes) y errores que expliquen cómo corregir.

## UI (sección "Ejercicio" en el sidebar; mismo estilo del resto; todo en español)
- Hoy: tarjeta grande con la rutina del día (título, foco, duración, equipo, insignia "Coach" o "Manual", coach_notes), botón "Empezar" y botón "Sesión terminada" (un toque; RPE, energía y nota opcionales) junto a "Omitir". Debajo, tarjetas de mañana y pasado mañana. Sin rutina: estado vacío que sugiera pedírsela a Hermes, más un botón para crearla a mano. Si hay rutinas pasadas sin confirmar, aviso "¿La hiciste?" arriba.
- Modo sesión: ejercicio actual (imagen si hay, instrucciones, series), temporizador de trabajo/descanso, marcar series, siguiente/anterior, terminar con RPE, energía y nota.
- Semana: próximos días y semana pasada.
- Historial: lista de sesiones terminadas con su detalle, editables para corregir; filtro por ejercicio y por músculo.
- Biblioteca: buscar y filtrar el catálogo, ver detalle y crear rutina a mano desde ahí.
- Progreso: KPIs (racha, sesiones y minutos de la semana, adherencia) y gráficas con los componentes que ya usa el Dashboard (minutos por semana, volumen por músculo, progresión de un ejercicio, RPE y energía en el tiempo).
- Perfil: equipo, nivel, objetivos, limitaciones y un campo de notas para el coach.
- Fechas y horas en America/Bogota; "hoy" se calcula en esa zona.

## Opcional (solo si es trivial)
Si existe un hábito de ejercicio, ofrecer en el perfil un interruptor para marcarlo cumplido al terminar una sesión. Si es complejo, déjalo fuera y avísame.

## Fases (commit al final de cada una)
1. Modelo + migraciones + importación del catálogo.
2. Capa de servicios (incluido el servicio de métricas) + todas las tools MCP + script de prueba que ejecute cada tool.
3. UI: Hoy, Semana, Perfil y Biblioteca.
4. Modo sesión + terminar/omitir + Historial + Progreso.
5. Guía del coach, créditos de licencia, README del módulo y matriz UI↔MCP.

## Criterios de aceptación
- Solo con el MCP puedo: configurar mi perfil, crear la rutina de hoy, mañana y pasado, editarla, reordenarla, borrarla, marcarla terminada u omitida (cuando se lo pido), registrar una sesión y consultar historial y métricas.
- Nada se marca como terminado sin que yo lo apriete o se lo pida a Hermes.
- Una sesión terminada queda guardada y aparece en get_context, en history_by_exercise y en history_by_muscle con lo que hice.
- Hermes ve las métricas (adherencia, volumen, variedad, progresión, esfuerzo, hints) con las mismas cifras que la UI.
- Lo que Hermes crea aparece en la UI sin pasos extra.
- La matriz UI↔MCP no tiene huecos.
- La importación se puede repetir sin duplicar y la app funciona sin imágenes.
- Sin APIs de pago ni scraping. No modificar ni borrar datos de otros módulos.
```

- **L2** (user answer to product question): «Solo ligadas a la rutina del día» — "Recomendado: una rutina por día y la sesión pertenece a ella; si querés entrenar sin rutina, el agente la crea primero. Modelo, UI y MCP más simples y sin estados ambiguos." Derived decisions: `session_start` requires a workout; no ad-hoc sessions; the optional habit toggle (S10) is deferred because linking habit completion is a cross-module write (not trivial), documented as out of scope and reported to the owner.
- **L3** (design proposals, observed). Design system synced from real sources (`frontend/app/globals.css` 90 custom properties, `layout.tsx` fonts, `deckStyles.ts`, `AppShell.tsx`, `odd/design/stitch-control-deck/DESIGN-SPEC.md` + prototypes) into `design/system.md` and `design/system.html`. New brief `design/exercise-module/` with 3 self-contained Spanish artboards: `01-deck-diario.html` (Deck diario — familiar deck grid, today hero + timeline + upcoming + adherence + mobile 390px preview), `02-coach-first.html` (Coach-first — Hermes rationale/coach notes lead, numbered plan, conversation rail), `03-session-focus.html` (Session focus — session-ready timer, current exercise, set checklist, today compact header). Manifest `design/exercise-module/design.json` links feature `odd/tasks/exercise-module.md`; no chosen artboard yet. Worker validation: 90/90 tokens covered, color/font static checks vs tokens, no external URLs/lorem, Playwright Chromium 1440x1000 and 390x844 (0 overflow, 0 console errors, targets >=44px, reduced-motion + focus-visible). Canvas opened at slug `exercise-module`; no open canvas comments yet. Design commit `dc1b4f6`. No frontend source written yet; design choice is pending owner review, phases 1-2 (backend/MCP) are independent of it. Slice boundary: the generated design artifacts in `dc1b4f6` are 3,905 authored lines of HTML/design docs; they are excluded from source review slices, and the first source slice starts with T1 (phase 1).
- **L4** (design handoff, observed). Owner handed off artboard `design/exercise-module/03-session-focus.html` (title «Session focus»; tradeoff: «Lleva el foco a empezar y terminar la sesión con temporizador y series; exige más recorrido vertical para ver el plan completo y los próximos días.»). It is the chosen artboard of `design/exercise-module/`; `01-deck-diario.html` and `02-coach-first.html` remain alternatives. `gentle_design` handoff reported `in progress` for target `exercise-module/03-session-focus.html`; implementation tracked as T8 (S4/S9) in `frontend/**` only; handoff itself commits nothing. Remaining UI screens of phases 3-4 still tracked under T4/T5.
- **L5** (T8 handoff implementation, observed). `03-session-focus.html` implemented in real frontend stack (commit `dade6e0`, 17 files, +3141/-10): sidebar + mobile nav «Ejercicio» (`/dashboard/ejercicio/`, mobile bar keeps the five primary modules and Ajustes stays reachable via header avatar), new SessionGate/AppShell route, `frontend/lib/api/exercise.ts` typed SWR contract + mutations (`GET /api/exercise/context`, workout complete/skip, session start/set log/finish) for phase-2 backend to match, `frontend/lib/exercise` Bogotá date helpers, `frontend/components/exercise/*` Session focus screen/stage/routine/side cards/upcoming/badges/icons, complete Spanish `exercise` i18n dictionary, and MSW/Vitest coverage. Worker + parent observed: `npx vitest run` 69 files / 888 tests passed, `npx tsc --noEmit` exit 0, `pnpm lint` 0 errors (12 pre-existing warnings), `pnpm build` success including static route `/dashboard/ejercicio`; parent re-ran vitest 888 passed + tsc 0. `gentle_design` handoff reported `implemented` for `exercise-module/03-session-focus.html`; no previewUrl because the live authenticated app needs the phase-2 endpoints (the route is covered by MSW in tests). Slice boundary: T8 is a single coherent UI unit at 3,141 authored changed lines (past the ~400-line slice); recorded as one boundary, next source slices are T1/T2/T3 backend+MCP and T4/T5 remaining screens; delivery shape remains per-phase commits on `feat/exercise-module`.
- **L6** (T1 phase 1, observed). Migration `backend/migrations/0025_exercise_module.sql` creates `exercise_catalog`, `exercise_profile`, `workouts`, `workout_items`, `workout_sessions` (the name `sessions` was already taken by auth since 0001; one session per linked workout with `UNIQUE(workout_id)`, workout FK `ON DELETE SET NULL` so deleting a routine never destroys history), and `set_logs` with explicit immutable snapshot columns (exercise name, primary/secondary muscles, phase, set number, reps/time/weight) and FK policies preserving history. Enums for workout status/source/completed_by/phase; checks cover source ownership, template date/status, done requires completed_at + completed_by, one non-template workout per (user_id, date) via partial unique index, item phase/position/reps-or-duration, profile ranges, session RPE 1-10/energy 1-5, quick_complete requires ended_at, and set log reps-or-duration. Equipment is normalized `TEXT[]`; upstream `body only` maps to `{}` so home-only is `catalog.equipment <@ COALESCE(profile.equipment,'{}')` with no static column. Vendor provenance `backend/data/free-exercise-db/PROVENANCE.md`: pinned upstream commit `d050df22ecb2f202e73363c6d0059d8a478de055`, Unlicense, 887 records (14 without images), real distinct values inspected (12 equipment, 3 level, 7 category, 3 force, 2 mechanic, 17 muscles); images are remote raw GitHub URLs pinned to that commit and never copied. Importer `backend/src/bin/import_exercise_catalog.rs` (+ `scripts/import-exercise-catalog.sh`) upserts by id with source `free-exercise-db`, preserving `name_es`/`instructions_es`/`active` and custom rows; 6 unit tests pass. Parent re-verified on ephemeral Postgres 15 port 55438 (removed after): migrations 0001..0025 applied via psql ON_ERROR_STOP, importer tests 6/6, two consecutive imports kept `count(*)=887`, `free-exercise-db=887`, 14 no-image rows, sample `3_4_Sit-Up` equipment `{}` and pinned raw image URL. Phase commit `7495e78` (includes vendored JSON; slice boundary recorded: vendored data inflates line count to ~24k, source slice itself is migration 378 + importer 526 + script 55 lines). Production migration 0025 remains an owner-authorized manual apply.
- **L7** (T2 phase 2a, observed). Added `backend/src/exercise/{models,validation,dates,metrics,profile,catalog,workouts,snapshots,sessions,context,stats,api_tests}.rs` + thin `routes/exercise.rs` and mounted 35 authenticated `/api/exercise/*` routes in `main.rs`; additive migration `0026_exercise_set_log_unique.sql` adds partial unique index on `(session_id, workout_item_id, set_number)` for idempotent set logging. Endpoints cover exact frontend contract (`GET /exercise/context`, profile GET/PUT, catalog list/get/create/patch/delete with query-time `home_only` and custom-delete item-name backfill, workouts CRUD/items/reorder/status/complete/skip/duplicate/templates save/list/create, sessions create/set-log/finish/list/get/patch/delete, history by exercise/muscle, stats). One shared `metrics.rs` service feeds context/stats/history with documented semantics (Bogotá windows, adherence 7/30 with skipped in denominator, scheduled-done streaks, quick_complete planned-set snapshots counted in volume/muscle/variety/progression, muscle volume primary+secondary heuristics, progression best-set ordering, effort trends, balance by muscle/force, Spanish rule hints incl `pecho sin trabajar hace N días`, RPE≥8, two complete weeks). Completion rules enforced: status `done` only via explicit complete/finish (`workout_set_status` rejects done/skipped with guidance), `completed_by` defaults `ui` and accepts `agent_on_user_request`, quick_complete snapshots all planned sets, delete routine preserves history via FK policies, explicit session DELETE. Parent verified independently on ephemeral Postgres 15 port 55440 (removed after): migrations 0001..0026 applied (`MIGRATIONS_OK 26`), catalog import 887, `cargo test --locked` 6 importer + 731 bin + 43 integration = 780 passed / 0 failed, `cargo clippy --locked --all-targets` exit 0 (one pre-existing `routes/login.rs` warning). Commit `943887f` (8,369 authored lines; slice boundary recorded as one coherent backend unit; remaining phase-2 MCP work is T3).
- **L8** (T3 phase 2b, observed). Added `mcp-dashboard/src/exercise-tools.ts` with 34 tools using exact S6 names plus `session_delete` for explicit-delete parity: get_context, get_profile, update_profile, search_catalog, get_exercise, upsert_exercise, delete_exercise, workout_{create,list,get,update,replace_items,add_item,update_item,remove_item,reorder_items,set_status,complete,skip,delete,duplicate}, save_as_template, list_templates, create_from_template, session_{start,log_set,finish,list,get,update,delete}, history_by_exercise, history_by_muscle, stats_get. Zod validation + JSON Schema examples, defaults (context 14/3, MCP workout_create source agent, MCP complete/finish force completed_by=agent_on_user_request), warning pass-through, backend error parsing added to client ApiError. Coach guide published verbatim (12 rules) in `src/exercise-guide.ts` as resource `exercise://coach-guide` and prompt `exercise_coach`; `src/index.ts` adds resources/prompts capabilities + handlers over HTTP transport. Offline smoke `mcp-dashboard/scripts/smoke-exercise-tools.mjs` (npm run smoke:exercise) executes every tool: OK 34 tools, 35 backend calls, 234 assertions. Parent re-verified: `npm test` 90/90 passed, `npm run typecheck` exit 0, smoke OK. README updated with Exercise tools/resource/prompt/smoke. Phase 2 (T2 `943887f` + T3 `3e4bc5b`) complete; remaining UI phases T4/T5, docs T6, verification T7.
- **L9** (T4 phase 3 UI, observed). `frontend/lib/api/exercise.ts` adds typed profile/catalog/workouts hooks and keys (GET profile/catalog/workouts; PUT profile; POST workouts with source manual) matching backend; `frontend/lib/exercise/options.ts` maps real dataset tokens to Spanish labels. New `ExerciseSubNav` (Hoy/Semana/Historial/Biblioteca/Progreso/Perfil, active aria-current, wraps at 390px) added to Hoy and new routes `/dashboard/ejercicio/semana/`, `/perfil/`, `/biblioteca/` (SessionGate → AppShell). Semana shows próximos días (today..+7) and semana pasada (previous Mon-Sun) with statuses/badges/equipment and states; Perfil full-replace form (11 equipment chips + bodyweight guidance, level/goals/limitations/days/minutes/notes, profile_complete hint); Biblioteca search/filter catalog with home_only switch, active filter chips/clear, results count, optional remote image with fallback, detail modal (ES/EN instructions, secondary muscles, force/mechanic) and manual routine builder with items, reps-or-duration validation and 409 replace confirm. Worker reported full `npx vitest run` 72 files/910 tests, lint 0 errors (12 pre-existing warnings), build success with the 3 static routes; parent re-ran focused 5 exercise test files + `tsc --noEmit` exit 0. Commit `151e291` (UI work unit >400 lines recorded as slice boundary). Gap found for T5: dataset credit (S2) is not yet visible in the UI; T5 must add the visible credit line in Biblioteca. Historial/Progreso links pending T5.
- **L10** (T5 phase 4 UI, observed). New routes `/dashboard/ejercicio/historial/` (finished sessions, exercise/muscle filters via history endpoints, snapshot details, quick_complete marker, edit modal for session feedback + set corrections, explicit delete confirm) and `/dashboard/ejercicio/progreso/` (range pills 7/14/30/90d, KPI tiles, Recharts weekly minutes/muscle volume/progression/effort charts, balance, hints, empty/loading/error states). Advanced session mode: functional work/rest timer with pause/reset, cleanup and reduced-motion, current exercise remote image/instructions with fallbacks, prev/next, mark sets via PUT sets, optional feedback modal with skip path and one-tap completion kept; no timer auto-completion. Biblioteca now shows the visible dataset credit (`yuhonas/free-exercise-db`, Unlicense, adapted from `wrkout/exercises.json`, images remote/upstream) with noreferrer link. Typed session/history/stats/catalog detail hooks added. Worker reported full vitest 74 files / 929 tests, lint 0 errors (12 pre-existing warnings), build success including historial/progreso routes; parent re-ran full `npx vitest run` 929/929 + `tsc --noEmit` exit 0. Commit `a13f5d2` (UI work unit >400 lines, slice boundary recorded). Known local-only unmark behavior flagged in matrix; T6 docs currently untracked pending parity closure T9.
- **L11** (T9 parity closure, observed). Closed matrix gaps in `frontend/**`: Biblioteca now has custom exercise create/edit/delete, dataset translation + active edits, show-inactives filter (`include_inactive=true`), inactive/custom badges and confirmations; Semana has status filter, workout_get detail modal, routine metadata + item add/edit/remove/reorder editor, planned/in_progress status control surfacing done/skipped backend guidance, duplicate-to-date, delete confirmation, save-as-template and templates list/create-from-date; Historial detail now fetches GET /sessions/{id} (session_get). Added typed API functions/hooks matching backend DTOs, Spanish i18n keys (incl. parity completeness test), and MSW coverage (new `frontend/lib/api/exercise.test.ts`, `CustomExercise.test.tsx`, `RoutineManagement.test.tsx`, History detail tests). Parent re-ran full `npx vitest run`: 77 files / 961 tests passed, `npx tsc --noEmit` exit 0; worker reported lint 0 errors (12 pre-existing warnings) and build success. Commit `bee0933` (UI work unit >400 lines, slice boundary recorded). Pending: update `docs/exercise-ui-mcp-matrix.md` + `docs/exercise-module.md` known limits/gaps to match T9 and commit T6 docs; then T7 full verification and delivery.
- **L12** (T6 docs + T7 full matrix, observed). Documentation committed `a3eae31`: `docs/exercise-coach.md` (12 verbatim S7 rules matching `COACH_GUIDE_TEXT`, operating workflow, MCP resource `exercise://coach-guide`/prompt `exercise_coach`), `docs/exercise-module.md` (architecture, 6 UI routes, all 34 MCP tools, metrics definitions, schema/migrations, pinned catalog/credits/import, verification commands, exclusions and honest known limits), `docs/exercise-credits.md` (Unlicense, wrkout provenance, remote-only non-relicensed images), `docs/exercise-ui-mcp-matrix.md` (58 Section A UI rows, 34 tool rows mapped after T9 parity closure with capability-equivalent labels and only real residual limitations), and additive `openspec/specs/exercise/spec.md`. T7 full verification matrix observed on `feat/exercise-module` (working tree before docs commit): frontend `npx vitest run` 77 files / 961 tests passed, `npx tsc --noEmit` exit 0, `pnpm lint` 0 errors (12 pre-existing warnings), `pnpm build` exit 0 with all 6 `/dashboard/ejercicio*` static routes; MCP `npm test` 90/90, `npm run typecheck` exit 0, `npm run smoke:exercise` OK 34 tools / 35 backend calls / 234 assertions; backend on ephemeral Postgres 15 port 55441 (removed after): 26 migrations applied including 0025/0026, catalog import 887 free-exercise-db rows, `cargo test --locked` 6 importer + 731 bin + 43 integration = 780 passed 0 failed, `cargo clippy --locked --all-targets` exit 0 (one pre-existing login.rs warning). Owner's `backend/Cargo.toml` change remains unstaged throughout. Next: independent gentle-ai-verify, then delivery to main + CI.
- **L13** (T7 independent verification, observed). `gentle-ai-verify` (`mxv5a8pt-d-p2mr`) returned **PASS 6/6** with no blockers: (1) auth/user isolation PASS — all 35 `/api/exercise/*` handlers call `require_user_id`, both route_auth_guard_tests pass, SQL scoped by user_id, dataset rows read-only except translations/active, foreign custom IDs return 404, MCP forwards caller bearer on all 35 backend calls, no new unauthenticated endpoints/secrets, `backend/Cargo.toml` never committed; (2) S4 completion/history PASS — `UPDATE_WORKOUT_DONE_SQL`/`MARK_WORKOUT_DONE_SQL` only from explicit complete/finish, MCP forces `completed_by=agent_on_user_request`, UI has no useEffect auto-complete, workout_set_status rejects done/skipped, quick_complete snapshots planned sets, snapshots immutable, skipped counts adherence not muscles, unconfirmed_past only past planned, routine delete preserves sessions, explicit session_delete in API/MCP/UI; (3) backend metrics/contract PASS — shared metrics service, context keys match frontend/MCP, home_only query-time, vendored catalog byte-identical at pinned commit and importer idempotent twice on ephemeral PG preserving translations/custom, migrations additive; (4) MCP PASS — 34 tools, resource/prompt return 12 verbatim rules over HTTP, tests 90/90, typecheck clean, smoke OK; (5) UI/parity PASS — all 6 real routes, visible dataset credit, no copied images, Spanish i18n, API hooks match backend, matrix honest with capability-equivalent/residual labels and S10/L2 out-of-scope documented; (6) docs consistency PASS — coach rules byte-identical between docs and `exercise-guide.ts`, links valid. Verifier independently ran backend cargo test 731 pass on ephemeral PG 55499 (25 with `SESSION_TTL_HOURS=24`; removed after), frontend 961 tests + tsc + eslint 0 errors, MCP 90 tests + typecheck + smoke; no production DB touched.
- **L14** (delivery, observed). First delivery push `bb65f34..6fb71ac` to `main` via refspec; `main == origin/main == 6fb71ac`; GitHub Actions run **50564353262** completed **success** for all 5 jobs: backend (26 migrations applied + 780 tests), frontend (lint + 961 tests + build + playwright list), mcp (90 tests), dependency-audit, secret-scan. This delivery-doc commit follows on `main`; `backend/Cargo.toml` owner change remains unstaged throughout. Post-deploy owner steps: apply additive migrations 0025/0026 manually (owner-authorized), run `DATABASE_URL=... scripts/import-exercise-catalog.sh` once (idempotent; 887 rows), deploy in Dokploy, and optionally set `MCP_TRUSTED_PROXIES` as previously noted. Out of scope/documented: S10 habit toggle deferred (cross-module write), S13 ad-hoc sessions excluded by owner decision.
