# Exercise module extension — body data, visual media and Spanish instructions

Feature: `exercise-body-media` · Branch: `feat/exercise-body-media` (from `main` `37c3b24`) · Status: in progress.

## Specs

- **S1 — Datos corporales (perfil, mediciones, cálculos)**:
  > - exercise_profile agrega: height_cm, birth_date, sex_for_formula (male|female|null; se usa SOLO en la fórmula de TMB), activity_level (sedentary|light|moderate|high|very_high), target_weight_kg (opcional) y bmr_override_kcal (opcional: si tengo una medición real de un reloj o báscula, tiene prioridad sobre la fórmula).
  > - Tabla nueva body_measurement (user_id, date, weight_kg, body_fat_pct opcional, waist_cm opcional, notes, source: manual|agent|import). Una medición por día (upsert por fecha). El peso actual es la última medición.
  > - Unidades métricas (kg, cm).
  > - Al terminar una sesión, guarda en el snapshot el peso vigente en ese momento.
  > - Edad: desde birth_date, en zona America/Bogota. IMC = peso_kg / (altura_m)², con 1 decimal. Categoría (adultos, OMS): <18.5 bajo peso; 18.5–24.9 normal; 25–29.9 sobrepeso; 30–34.9 obesidad I; 35–39.9 obesidad II; ≥40 obesidad III. Si la edad es menor de 18 o falta birth_date, muestra el IMC pero NO la categoría, y sugiere consultar a un profesional (en menores se usan percentiles, no estos cortes).
  > - TMB (Mifflin-St Jeor): hombre = 10·kg + 6.25·cm − 5·edad + 5; mujer = 10·kg + 6.25·cm − 5·edad − 161. Si falta sexo, edad, peso o altura, no inventes nada: devuelve missing_fields (y usa bmr_override_kcal si existe). Gasto total diario (TDEE) = TMB × factor de actividad (sedentary 1.2, light 1.375, moderate 1.55, high 1.725, very_high 1.9). Etiqueta siempre "estimación" para lo calculado y "manual" para el valor que yo ponga.
  > - Tendencia de peso: cambio en 7, 30 y 90 días, promedio móvil de 7 días (suaviza variaciones diarias) y distancia al peso objetivo si existe.
  > - Hints (solo señalan, no deciden): bajo peso u obesidad → sugerir progresión conservadora y consultar a un profesional; cambio de peso rápido y sostenido (aprox. más de 1% del peso por semana) → sugerir revisarlo con un profesional; más de 14 días sin registrar peso → recordármelo.
  > - MCP: get_body(range): altura, edad, peso actual, IMC y categoría, TMB, TDEE, tendencia, historial de mediciones, missing_fields y hints. log_weight(date=hoy, weight_kg, notes): upsert por fecha. list_measurements(from,to), update_measurement, delete_measurement. update_profile: extiéndelo con los campos nuevos. get_context: agrega un bloque body (resumen de lo anterior). profile_complete ahora exige altura, peso, birth_date y (sex_for_formula o bmr_override_kcal).
  > - Guía del coach, agrega estas reglas: 1. Usar el bloque body para calibrar intensidad, impacto y descansos. 2. El IMC es una referencia, no un diagnóstico, y no distingue músculo de grasa. 3. Con bajo peso u obesidad, preferir ejercicios de bajo impacto y progresión conservadora. 4. No recetar dietas ni déficits calóricos; solo informar TMB y TDEE como datos. 5. Si faltan datos, preguntármelos por chat y guardarlos. 6. Pedirme el peso si llevo más de 14 días sin registrarlo, sin insistir.
  > - UI: Perfil → sección "Cuerpo": altura, fecha de nacimiento, sexo (para la fórmula), nivel de actividad, peso objetivo y TMB manual opcional, con botón "Registrar peso" (también accesible rápido desde Hoy y Progreso). Tarjetas KPI como las del Dashboard: Peso (con variación de 30 días), IMC (con insignia de categoría en tono sobrio, nada alarmista), TMB (kcal/día) y Gasto total. Progreso: gráfica de peso con promedio móvil y línea del peso objetivo, más historial de mediciones editable. Si faltan datos: tarjeta que diga exactamente qué falta para calcular. Tooltip o nota breve: "El IMC no distingue músculo de grasa y las calorías son estimaciones". Privacidad: son datos sensibles. Solo accesibles por el usuario autenticado, sin loguearlos en consola ni enviarlos a servicios externos.
  > - Criterios: Solo con el MCP puedo guardar mi altura, fecha de nacimiento, sexo y nivel de actividad, registrar mi peso de cualquier fecha, y leer IMC, TMB, TDEE y tendencia. Las cifras de la UI y las del MCP coinciden (mismo servicio). Sin datos suficientes, la app no calcula ni inventa nada: muestra qué falta. Menor de 18 años o sin fecha de nacimiento: sin categoría de IMC. La migración no pierde nada de lo que ya existía.
- **S2 — Medios visuales (diagnóstico, modelo, componente, fuentes, MCP, créditos)**:
  > Paso 1: diagnosticar por qué no se ven las imágenes actuales antes de agregar nada: (1) ¿la importación guardó images o lo descartó? (2) ¿la URL generada responde 200? (3) ¿next/image o remotePatterns lo bloquea? (4) ¿CSP u otros headers bloquean img-src, media-src o frame-src? (5) ¿los ejercicios sin imagen son personalizados (source='custom')?
  > Paso 2: tabla exercise_media: exercise_id, type (image|gif|video|youtube), url, position, source, license, attribution_text, match_confidence (exact|high|manual). Varios medios por ejercicio. Migración sin perder datos.
  > Paso 3: componente <ExerciseMedia> con cascada: 1) video o gif propio (loop, silenciado, botón pausa); 2) dos o más imágenes (pose inicial y final): alterna en bucle cada ~1s con transición suave, botón pausa; 3) una sola imagen; 4) video de YouTube: iframe youtube-nocookie con carga diferida solo al tocar "Ver video"; 5) sin medio: placeholder y enlace "Buscar demo en YouTube" (https://www.youtube.com/results?search_query=<nombre del ejercicio> + "exercise how to"). Siempre debe haber una forma de ver cómo se hace. Respeta prefers-reduced-motion (primer cuadro fijo con botón de reproducir). Úsalo en modo sesión (tamaño grande), vista previa de Hoy, Biblioteca y detalle del ejercicio. Maneja errores de carga con el siguiente nivel de la cascada.
  > Paso 4 fuentes permitidas: free-exercise-db (imágenes remotas en versión fija, uso personal sin redistribuir); exercemus/exercises (minified-exercises.json rama minified: video YouTube embebible, imágenes y licencia por ejercicio; guardar license, autor y fuente, respetar CC BY-SA con atribución); opcional RepDB free tier (sergei-argutin/exercise-dataset: ilustraciones WebP 512px pose inicial y final, nombres e instrucciones en español, MET; leer LICENSE-DATA.md y ATTRIBUTION.md: gratis dentro de apps con atribución visible, sin redistribuir como dataset; solo si el matching es confiable); URLs manuales por MCP o UI (YouTube, imágenes o GIFs con licencia propia o libre). NO usar: GIFs/imágenes de hasaneyldrm/exercises-dataset (© Gym visual), ExerciseDB, ni imágenes de buscadores/scraping. Matching por nombre normalizado (minúsculas, sin tildes ni símbolos), más equipo y músculo principal; solo aplicar automáticamente si confianza exact o high; si hay duda, no poner nada. Script idempotente que imprime reporte de cobertura (cuántos con imagen, gif y video, y cuántos sin nada), priorizando ejercicios aptos para casa (sin equipo, bandas, mancuernas).
  > Paso 5 MCP: exercise_get / search_catalog devuelven media[] de cada ejercicio; set_exercise_media(exercise_id, media[]) y remove_exercise_media(exercise_id, media_id). Validar solo https y hosts permitidos (youtube.com, youtu.be, youtube-nocookie.com, cdn.jsdelivr.net, raw.githubusercontent.com, upload.wikimedia.org y storage propio). Normalizar URLs de YouTube al formato embed. El servidor NO descarga URLs arbitrarias; solo guarda la URL y el navegador la carga. get_context: para rutinas de hoy y próximos días, indicar por ejercicio has_media. Guía del coach: preferir ejercicios con ayuda visual cuando haya alternativas equivalentes; si usa uno sin media, puede intentar adjuntar un video con set_exercise_media. Paridad UI↔MCP: en detalle del ejercicio puedo pegar URL de YouTube o imagen y quitarla.
  > Paso 6 créditos: sección "Créditos" en Ajustes del módulo (o Acerca de) que liste cada fuente con su licencia y los autores de los medios mostrados; si una licencia exige atribución, visible junto al medio o en esa sección.
  > Criterios: Tras diagnóstico, decir la causa real y corregirla. Un ejercicio con dos imágenes se ve alternando (pose inicial y final), con pausa. Un ejercicio con video YouTube muestra "Ver video" y no carga nada externo hasta tocarlo. Un ejercicio sin medio muestra placeholder y enlace de búsqueda en YouTube. Desde MCP puedo adjuntar y quitar un medio de un ejercicio. El reporte de cobertura se ve al final de la importación. Sin errores en consola; la app sigue funcionando si una URL externa falla. No se usan fuentes prohibidas ni scraping.
- **S3 — Descripciones en español**: el dueño reportó "arregla que las descripciones estan en ingles por favor [Image#1]" (Jumping Jacks mostraba instrucciones en inglés). Completar `name_es`/`instructions_es` desde RepDB (texto español, atribución) para ejercicios con matching exact/high, sin sobrescribir traducciones existentes del dueño; la UI ya prefiere español y cae a inglés cuando no hay traducción fiable.
- **S4 — Diagnóstico real (previo a implementar)**: (1) el import SÍ guardó `images` (887 filas; 873 con dos imágenes, 14 sin ninguna, incluido `Jumping_Jacks`); (2) la URL fija de `3_4_Sit-Up/0.jpg` responde HTTP 200 (`image/jpeg`), mientras `Jumping_Jack/0.jpg` da 404 porque ese ejercicio no tiene imágenes en el dataset; (3) el frontend usa `<img>` en `ExerciseThumbnail.tsx`, no `next/image`, así que `images.remotePatterns` no aplica; (4) la causa principal para todas las imágenes existentes es el CSP del backend: `img-src 'self' data: blob:` bloquea `raw.githubusercontent.com` (y `frame-src`/`media-src` no permiten YouTube/video); (5) los ejercicios personalizados y calentamientos `custom_name` no tienen imagen. Causas a corregir: CSP + medios de reemplazo/enriquecimiento para ejercicios sin imagen + español.
- **S5 — Privacidad y no regresión**: datos corporales son sensibles; solo accesibles por el usuario autenticado (`require_user_id`), sin loguearlos en consola ni enviarlos a servicios externos; migraciones aditivas sin borrar datos; no romper las funcionalidades existentes del módulo (S1-S13 de `odd/tasks/exercise-module.md`).

## Tasks

- **T10** (S1, S2, S4, S5) Backend: migración aditiva 0027 (perfil corporal, body_measurement, exercise_media, peso snapshot en sesión), CSP para hosts de medios permitidos, servicio único de cálculo corporal + endpoints REST body/media + perfil extendido + context body/has_media/media[] + snapshot de peso al terminar + validación de URLs/hosts/normalización YouTube. Route: worker (`backend/**`). Commit: 2239338.
- **T11** (S2, S3) Enriquecimiento de catálogo: fuentes fijadas RepDB `240f8021…` y exercemus `8286156…` (sin vendorizar datasets no redistribuibles; fetch pinneado en runtime), matching conservador exact/high (nombre normalizado + equipo + músculo), importación idempotente de media/atribución/licencia y traducciones ES, reporte de cobertura al final priorizando home; tests con fixture. Route: worker (`scripts/**`, `backend/src/bin/**`, `backend/data/**` solo free-exercise-db existente). Commit: d400669.
- **T12** (S1, S2) MCP: `get_body`, `log_weight`, `list_measurements`, `update_measurement`, `delete_measurement`, `set_exercise_media`, `remove_exercise_media`; extender `update_profile`, `get_context` (bloque body + `has_media` por item), `search_catalog`/`get_exercise` (`media[]`); reglas nuevas de coach (6 cuerpo + 2 medios) en `exercise-guide`/resource/prompt; tests y smoke actualizado. Route: worker (`mcp-dashboard/**`). Commit: 9f95762.
- **T13** (S1) UI cuerpo: Perfil → sección Cuerpo + modal Registrar peso (también accesible desde Hoy y Progreso); Progreso con KPIs Peso/IMC/TMB/Gasto total, gráfica de peso con promedio móvil y objetivo, historial editable, tarjeta de faltantes y nota IMC/calorías; hooks/MSW tests. Route: worker (`frontend/**`). Commit: f73ff26.
- **T14** (S2, S3) UI medios: componente `<ExerciseMedia>` con cascada completa (video/gif pausable, alternancia de poses con pausa y reduced-motion, imagen única, YouTube lazy con "Ver video", placeholder + búsqueda YouTube, fallback por error), usado en modo sesión grande, Hoy, Biblioteca y detalle; adjuntar/quitar URL manual en detalle (paridad MCP); sección Créditos con fuentes/licencias/autores; mostrar atribución y español cuando exista. Route: worker (`frontend/**`). Commit: f620f87.
- **T15** (S1-S5) Docs: actualizar guía del coach (`docs/exercise-coach.md` + recurso/prompt), README del módulo (`docs/exercise-module.md`), créditos (`docs/exercise-credits.md`), matriz UI↔MCP (`docs/exercise-ui-mcp-matrix.md`), OpenSpec (`openspec/specs/exercise/spec.md`) con diagnóstico S4 y ampliación. Route: worker/inline (`docs/**`, `openspec/**`). Commit: pending.
- **T16** (S5) Verificación integral (backend/MCP/frontend/build), migración 0027 + enriquecimiento sobre producción si corresponde (aditivo), entrega a `main` con CI verde. Route: inline. Commit: pending.

## Log

- **L1** (original request, verbatim):

```text
# Ampliación del módulo "Ejercicio": datos corporales (peso, altura, IMC, TMB)

(Si el módulo ya está implementado, aplica esto encima sin romper lo existente: migración nueva, sin borrar datos. Si aún estás a medias, intégralo en las fases que correspondan.)

## Objetivo
Que la app y Hermes conozcan mi cuerpo y cómo evoluciona, para adaptar mejor las rutinas. Mantén la regla de oro: todo lo que se pueda hacer en la UI debe poderse por MCP, y viceversa.

## Datos
- exercise_profile agrega: height_cm, birth_date, sex_for_formula (male|female|null; se usa SOLO en la fórmula de TMB), activity_level (sedentary|light|moderate|high|very_high), target_weight_kg (opcional) y bmr_override_kcal (opcional: si tengo una medición real de un reloj o báscula, tiene prioridad sobre la fórmula).
- Tabla nueva body_measurement (user_id, date, weight_kg, body_fat_pct opcional, waist_cm opcional, notes, source: manual|agent|import). Una medición por día (upsert por fecha). El peso actual es la última medición.
- Unidades métricas (kg, cm).
- Al terminar una sesión, guarda en el snapshot el peso vigente en ese momento.

## Cálculos (en el mismo servicio de métricas; fuente única para UI y MCP)
- Edad: desde birth_date, en zona America/Bogota.
- IMC = peso_kg / (altura_m)², con 1 decimal.
- Categoría (adultos, OMS): <18.5 bajo peso; 18.5–24.9 normal; 25–29.9 sobrepeso; 30–34.9 obesidad I; 35–39.9 obesidad II; ≥40 obesidad III. Si la edad es menor de 18 o falta birth_date, muestra el IMC pero NO la categoría, y sugiere consultar a un profesional (en menores se usan percentiles, no estos cortes).
- TMB (Mifflin-St Jeor): hombre = 10·kg + 6.25·cm − 5·edad + 5; mujer = 10·kg + 6.25·cm − 5·edad − 161. Si falta sexo, edad, peso o altura, no inventes nada: devuelve missing_fields (y usa bmr_override_kcal si existe).
- Gasto total diario (TDEE) = TMB × factor de actividad (sedentary 1.2, light 1.375, moderate 1.55, high 1.725, very_high 1.9).
- Etiqueta siempre "estimación" para lo calculado y "manual" para el valor que yo ponga.
- Tendencia de peso: cambio en 7, 30 y 90 días, promedio móvil de 7 días (suaviza variaciones diarias) y distancia al peso objetivo si existe.
- Hints (solo señalan, no deciden): bajo peso u obesidad → sugerir progresión conservadora y consultar a un profesional; cambio de peso rápido y sostenido (aprox. más de 1% del peso por semana) → sugerir revisarlo con un profesional; más de 14 días sin registrar peso → recordármelo.

## Herramientas MCP (misma convención de nombres)
- get_body(range): altura, edad, peso actual, IMC y categoría, TMB, TDEE, tendencia, historial de mediciones, missing_fields y hints.
- log_weight(date=hoy, weight_kg, notes): upsert por fecha.
- list_measurements(from,to), update_measurement, delete_measurement.
- update_profile: extiéndelo con los campos nuevos.
- get_context: agrega un bloque body (resumen de lo anterior) para que Hermes lo vea siempre al planificar.
- profile_complete ahora exige altura, peso, birth_date y (sex_for_formula o bmr_override_kcal).
- Guía del coach, agrega estas reglas:
  1. Usar el bloque body para calibrar intensidad, impacto y descansos.
  2. El IMC es una referencia, no un diagnóstico, y no distingue músculo de grasa.
  3. Con bajo peso u obesidad, preferir ejercicios de bajo impacto y progresión conservadora.
  4. No recetar dietas ni déficits calóricos; solo informar TMB y TDEE como datos.
  5. Si faltan datos, preguntármelos por chat y guardarlos.
  6. Pedirme el peso si llevo más de 14 días sin registrarlo, sin insistir.

## UI
- Perfil → sección "Cuerpo": altura, fecha de nacimiento, sexo (para la fórmula), nivel de actividad, peso objetivo y TMB manual opcional, con botón "Registrar peso" (también accesible rápido desde Hoy y Progreso).
- Tarjetas KPI como las del Dashboard: Peso (con variación de 30 días), IMC (con insignia de categoría en tono sobrio, nada alarmista), TMB (kcal/día) y Gasto total.
- Progreso: gráfica de peso con promedio móvil y línea del peso objetivo, más historial de mediciones editable.
- Si faltan datos: tarjeta que diga exactamente qué falta para calcular.
- Tooltip o nota breve: "El IMC no distingue músculo de grasa y las calorías son estimaciones".
- Privacidad: son datos sensibles. Solo accesibles por el usuario autenticado, sin loguearlos en consola ni enviarlos a servicios externos.

## Criterios de aceptación
- Solo con el MCP puedo guardar mi altura, fecha de nacimiento, sexo y nivel de actividad, registrar mi peso de cualquier fecha, y leer IMC, TMB, TDEE y tendencia.
- Las cifras de la UI y las del MCP coinciden (mismo servicio).
- Sin datos suficientes, la app no calcula ni inventa nada: muestra qué falta.
- Menor de 18 años o sin fecha de nacimiento: sin categoría de IMC.
- La migración no pierde nada de lo que ya existía. y esto si es posible : # Ampliación: ayudas visuales (imagen, GIF, video) para cada ejercicio

## Problema
En el modo sesión, en la vista previa de "Hoy" y en la Biblioteca, los ejercicios salen sin imagen (solo un ícono de mancuerna como placeholder). Necesito ver cómo se hace cada movimiento: imagen, animación o video.

## Paso 1: diagnosticar por qué no se ven las imágenes actuales (antes de agregar nada)
Revisa en este orden y dime la causa real:
1. ¿La importación guardó el campo images del dataset, o lo descartó?
2. ¿Se está armando bien la URL? En free-exercise-db las rutas son relativas (por ejemplo "Nombre_Ejercicio/0.jpg") y hay que anteponerles la base del repo en una versión fija, vía jsDelivr o raw.githubusercontent.com. Abre una URL generada y confirma que responde 200.
3. Si el proyecto usa next/image, ¿están el host de las imágenes y los de las fuentes nuevas en images.remotePatterns de next.config? Si no, está bloqueando la carga. Alternativa: <img> normal o unoptimized.
4. ¿Hay CSP u otros headers que bloqueen img-src, media-src o frame-src?
5. ¿Los ejercicios sin imagen son personalizados (source='custom'), como los calentamientos creados por el agente? Esos no tienen imagen en el dataset.
Corrige lo que encuentres.

## Paso 2: modelo de medios
Tabla exercise_media: exercise_id, type (image|gif|video|youtube), url, position, source, license, attribution_text, match_confidence (exact|high|manual). Un ejercicio puede tener varios medios. Migración sin perder datos.

## Paso 3: componente <ExerciseMedia> con cascada
Muestra lo mejor disponible, en este orden:
1. video o gif propio (reproducción en bucle, silenciado, con botón pausa).
2. dos o más imágenes (pose inicial y final): alterna en bucle cada ~1 s con transición suave, simulando animación, con botón pausa.
3. una sola imagen.
4. video de YouTube: iframe de youtube-nocookie con carga diferida (solo al tocar "Ver video"), para no cargar nada de terceros hasta que lo pida.
5. sin medio: placeholder y enlace "Buscar demo en YouTube" (https://www.youtube.com/results?search_query=<nombre del ejercicio> + "exercise how to"). Siempre debe haber una forma de ver cómo se hace.
Respeta prefers-reduced-motion (mostrar primer cuadro fijo con botón de reproducir). Úsalo en modo sesión (tamaño grande), vista previa de Hoy, Biblioteca y detalle del ejercicio. Maneja errores de carga con el siguiente nivel de la cascada.

## Paso 4: fuentes permitidas (respeta licencias, no scrapees)
1. free-exercise-db (ya usado): imágenes remotas en versión fija. El README advierte que su licencia de imágenes no es clara, así que solo uso personal y sin redistribuir.
2. exercemus/exercises (minified-exercises.json en la rama minified): trae video (YouTube embebible cuando se pudo), imágenes y licencia por ejercicio, a partir de wger y exercises.json. Úsalo para enriquecer videos e imágenes de ejercicios que no los tengan. Guarda license, autor y fuente en exercise_media y respeta los términos de cada licencia (varias son CC BY-SA: se exige atribución).
3. Opcional: RepDB free tier (repo sergei-argutin/exercise-dataset): ilustraciones WebP de 512 px con pose inicial y final, nombres e instrucciones en español, y MET. Lee su LICENSE-DATA.md y ATTRIBUTION.md antes de usarlo: gratis dentro de apps con atribución visible, sin redistribuir como dataset. Solo si el matching es confiable.
4. URLs manuales: las que yo o Hermes agreguemos por MCP o UI (YouTube, imágenes o GIFs con licencia propia o libre).
NO usar: GIFs o imágenes del dataset hasaneyldrm/exercises-dataset (© Gym visual), GIFs de ExerciseDB, ni imágenes sacadas de buscadores o scraping.

## Matching entre datasets
Por nombre normalizado (minúsculas, sin tildes ni símbolos), más equipo y músculo principal. Solo aplica automáticamente si la confianza es exact o high. Si hay duda, no pongas nada: no inventes asociaciones. El script debe ser idempotente y terminar imprimiendo un reporte de cobertura (cuántos ejercicios tienen imagen, gif y video, y cuántos quedan sin nada). Prioriza los ejercicios aptos para casa (sin equipo, bandas, mancuernas).

## Paso 5: MCP (misma convención de nombres)
- exercise_get / search_catalog devuelven la lista media[] de cada ejercicio.
- set_exercise_media(exercise_id, media[]) y remove_exercise_media(exercise_id, media_id), para que Hermes pueda adjuntar un video o imagen que yo le pida. Valida: solo https, y hosts permitidos (youtube.com, youtu.be, youtube-nocookie.com, cdn.jsdelivr.net, raw.githubusercontent.com, upload.wikimedia.org y el storage propio). Normaliza las URLs de YouTube al formato embed. El servidor NO debe descargar URLs arbitrarias; solo guarda la URL y el navegador la carga.
- get_context: para las rutinas de hoy y los próximos días, indica en cada ejercicio si tiene media (has_media) para que Hermes sepa cuáles le falta cubrir.
- En la guía del coach agrega: preferir ejercicios que tengan ayuda visual cuando haya alternativas equivalentes; si usa uno sin media, puede intentar adjuntar un video con set_exercise_media.
Paridad UI↔MCP: en la UI, desde el detalle del ejercicio puedo pegar una URL de YouTube o de imagen, y quitarla.

## Paso 6: créditos
Sección "Créditos" en Ajustes del módulo (o Acerca de) que liste cada fuente con su licencia y los autores de los medios que se estén mostrando. Si una licencia exige atribución, que sea visible junto al medio o en esa sección.

## Criterios de aceptación
- Tras el diagnóstico, me dices cuál era la causa de las imágenes que no se veían y queda corregida.
- Un ejercicio con dos imágenes se ve alternando (pose inicial y final), con pausa.
- Un ejercicio con video de YouTube muestra "Ver video" y no carga nada externo hasta que lo toco.
- Un ejercicio sin medio muestra el placeholder y el enlace de búsqueda en YouTube.
- Desde el MCP puedo adjuntar y quitar un medio de un ejercicio.
- El reporte de cobertura se ve al final de la importación.
- Sin errores en consola; la app sigue funcionando si una URL externa falla.
- No se usan fuentes prohibidas ni scraping. y arregla que las descripciones estan en ingles por favor [Image#1]
```

- **L2** (diagnóstico previo, observado): ver S4. Evidencia: `backend/src/bin/import_exercise_catalog.rs` guarda `images` normalizadas; `3_4_Sit-Up/0.jpg` responde HTTP 200 (`image/jpeg`, 38,047 bytes) y `Jumping_Jack/0.jpg` 404 porque `Jumping_Jacks` tiene `images: []` en free-exercise-db; `ExerciseThumbnail.tsx` usa `<img>` (no next/image); `backend/src/csp.rs:158` emite `img-src 'self' data: blob:` y no permite `frame-src` YouTube ni `media-src` remoto; ejercicios custom/custom_name no tienen imagen; `instructions_es` nulo (p. ej. Jumping Jacks) por eso la UI cae a inglés.
- **L3** (T10 backend, observed). Migration `0027_exercise_body_media.sql` adds profile body fields (nullable activity_level, no default; sex/formula enum, ranges), `body_measurement` (user_id+date unique upsert, metric ranges, source manual|agent|import) and `exercise_media` (global NULL user_id vs user-owned rows, type check, URL, position, source, license, attribution_text, match_confidence exact|high|manual, PG15 NULLS NOT DISTINCT unique guard) plus `workout_sessions.weight_kg` snapshot. Shared pure/service layer `body.rs` implements Bogotá age, BMI 1 decimal + WHO adult categories with <18/missing-birth-date category null + professional/percentile note, Mifflin-St Jeor BMR with override priority and manual/estimación labels, TDEE factors (1.2/1.375/1.55/1.725/1.9), trends 7/30/90 + weekly rate + 7-day moving average + target distance, Spanish hints; missing inputs reported in missing_fields and never invented. Endpoints: `GET /api/exercise/body?range=`, measurements GET/PUT(upsert date default today Bogotá)/PATCH/DELETE by date, profile GET/PUT extended with profile_complete = height + current weight + birth_date + (sex OR bmr_override), context/stats additive body block, catalog media[] + per-item has_media, `PUT /api/exercise/catalog/{id}/media` (replaces caller-owned manual rows; curated global preserved) and `DELETE .../media/{media_id}` (403 curated, 404 foreign, never deletes global), URL https-only host allowlist + YouTube embed normalization + server never fetches URLs; session finish and quick-complete snapshot latest weight into workout_sessions.weight_kg and expose weight_kg. CSP fixed: img-src/media-src allow raw.githubusercontent.com, cdn.jsdelivr.net, upload.wikimedia.org; frame-src allows youtube-nocookie.com; script-src/connect-src unchanged and tests pin all directives. Parent verified independently on ephemeral Postgres 15 port 55446 (removed after): 27 migrations applied, free-exercise-db 887 imported, `cargo test --locked` 6 importer + 752 bin + 43 integration = 807 passed / 0 failed, clippy exit 0 (one pre-existing login.rs warning). Commit `2239338` (3,614 authored lines; slice boundary recorded as one coherent backend unit).
- **L4** (T12 MCP, observed). Added 7 Exercise MCP tools (`get_body`, `log_weight` sending `source=agent`, `list_measurements`, `update_measurement`, `delete_measurement`, `set_exercise_media`, `remove_exercise_media`) mapped to `/api/exercise/body`, measurements CRUD and catalog media endpoints; extended `update_profile`/`get_profile` with body fields; documented body block + `has_media` in `get_context` and `media[]` in catalog responses; appended the 7 new Spanish coach rules verbatim (6 body + media preference; 19 total) to `exercise://coach-guide` / `exercise_coach`. Parent observed `npm test` 94/94, `npm run typecheck` exit 0, `npm run smoke:exercise` OK 41 tools / 42 backend calls / 283 assertions. Commit `9f95762` (also records slice boundary: MCP unit within the 400-line band).
- **L5** (T11 enrichment, observed). `scripts/enrich-exercise-media.mjs` fetches pinned RepDB (`240f80216db18050f19d9cd8402ca126476d2b96`) and exercemus (`8286156245c1ad0536e17e74e04d89036ab83876`) at runtime (no dataset/images vendored; no forbidden sources), reads vendored free-exercise-db images, and emits a deterministic JSON plan + coverage report to stderr. Matching is conservative exact/high by normalized name + equipment compatibility + primary-muscle overlap (Jumping Jacks matched RepDB as high: name_es 'Saltos de Tijera', 5 Spanish instruction steps, start/peak WebP); ambiguous cases skipped, home-eligible prioritized. `backend/src/bin/import_exercise_media.rs` + `scripts/import-exercise-media.sh` transactionally upsert global media rows (license, attribution_text, source, match_confidence) with `ON CONFLICT` unique guard, `COALESCE` translation preservation, preserve manual rows/active flags, and print DB coverage. Parent verified: Node synthetic tests 13/13; ephemeral Postgres 15 port 55448 (removed after) with 27 migrations + 887 catalog + two runs: 1,957 unique global media rows (1,746 free-exercise-db, 197 RepDB, 14 exercemus), exact=1923/high=34, coverage total 887 → with image 876, youtube 14, any media 876, without any 11 (home-eligible 328 total / 327 with media; missing home example Shadow Boxing), idempotent second run identical, Jumping_Jacks name_es='Saltos de Tijera' with 5 instructions_es and 2 RepDB media. Commit `d400669`.
- **L6** (T13 body UI, observed). Added frontend API contracts/hooks for body summary and measurements (GET body/measurements, PUT/PATCH/DELETE measurements), shared WeightLogModal (Bogotá default date, PUT upsert, PATCH edit with explicit null clears, validation/server errors, revalidation), Perfil Cuerpo fieldset (altura, fecha de nacimiento, sexo para fórmula, nivel de actividad, peso objetivo, TMB manual opcional), Progreso body section (KPI tiles Peso with 30d change, IMC with sober category badge, TMB with estimación/manual label, Gasto total; missing-fields Spanish card; BMI/calorie note; Recharts weight chart with 7-day moving average and target line; editable/deletable measurement history; body hints), and quick Registrar peso button in Hoy header. Parent observed full `npx vitest run` 79 files / 991 tests passed and `npx tsc --noEmit` exit 0; worker reported lint 0 errors (12 pre-existing warnings) and build success (20 static pages). Commit `f73ff26` (UI unit >400 lines, slice boundary recorded).
- **L7** (T14 media UI, observed). Added `frontend/lib/exercise/media.ts` (URL allowlist parity, YouTube embed normalization, sorting, manual-media detection, search URL helper) and `ExerciseMedia.tsx` implementing the full 5-tier cascade with pause/play controls, reduced-motion first frame + play, 1s multi-image alternation with smooth transition, error fallback to the next tier, lazy YouTube-nocookie iframe activated only by 'Ver video', no-media placeholder + encoded 'Buscar demo en YouTube' link, and visible attribution text. Integrated in SessionFocusStage (large, catalog detail media), Hoy preview, Biblioteca cards and ExerciseDetailModal (plus legacy ExerciseThumbnail fallback only when media undefined). Detail modal now lists media and allows adding/removing caller-owned manual media via PUT/DELETE catalog media with client host validation, server errors and exercise-prefix revalidation; global curated rows are not removable. Added ExerciseCredits section in Perfil with source/licenses/attribution and link from Biblioteca footer; Spanish i18n keys updated. Parent observed full `npx vitest run` 80 files / 1008 tests passed and `npx tsc --noEmit` exit 0; worker reported lint 0 errors (12 pre-existing warnings) and build success (20 static pages). Commit `f620f87` (UI unit >400 lines, slice boundary recorded).
