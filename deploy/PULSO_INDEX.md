# Pulso Index (dashboard staff, Fase 1)

Tablero aparte, **solo para staff de Active**, en `/admin/pulso-index`. No toca `/c/[slug]` ni la demo de España.
Implementa la fórmula candidata de la Page *Pulso Index: encuestadoras y diseño conceptual* (17/12/2026).
Todos los pesos son hipótesis (**EST**) a calibrar con backtesting; las fórmulas son **CALC**.

## Qué incluye

- **DB** (`deploy/pulso_index.sql`, se aplica a mano con OK de Leandro):
  - `poll_firms`, `poll_waves`, `poll_results` con RLS forzado: solo `pulso_staff` (authenticated) y `service_role`. Clientes, anon, colector y clasificador: nada.
  - Seed idempotente de las **11 encuestadoras** verificadas (AtlasIntel, Opina Argentina, Zuban Córdoba, Giacobbe & Asociados, CB Consultora, Trespuntozero, Poliarquía, Management & Fit, Proyección, Analogías, Opinaia). **Sin olas ni números**: se cargan a mano desde cada ficha pública.
  - `save_poll_wave(jsonb, jsonb)`: alta o corrección atómica de una ola con sus resultados (security invoker, aplica RLS).
  - Rollback comentado al inicio del archivo.
- **Motor** (`web/src/lib/pulso-index.ts`, funciones puras):
  - Categorías: Streamings, TV, Radio, Diarios (YouTube curado), Medios digitales (`rss_media` + `google_news` + `google_alerts`, deduplicados por título y día), YouTube no curado y X.
  - Ruido: cuentas sospechosas confirmadas (`reviewed_suspicious`, `reported_manual`) pesan 0; comentarios de YouTube 0,5; publicaciones propias 0; Google News/Alerts 0,7 frente a 0,8 de RSS.
  - VOL: z de ln(1+V) en ventana móvil de 7 días contra 90 días de historia, recortado a ±3, promedio ponderado por categoría.
  - TONO: solo `target = candidate`, ω = relevancia × confianza, κ = 5. **Si la cobertura de clasificación es < 50% o hay < 5 clasificadas, el tono queda como no disponible** (no se inventa un neutro) y el índice se renormaliza con volumen y cobertura.
  - COB: 0,5 · presencia (categorías con ≥ 3 menciones en 7 días) + 0,5 · entropía normalizada del reparto ponderado.
  - PI = 50 + 10 · EWMA₇(α·z(VOL) + β·z(TONO) + γ·z(COB)), α 0,3 · β 0,5 · γ 0,2, escala 0–100.
  - Alineación: Pulso promediado en la ventana de campo de cada ola (rezagos 0, 3, 7, 14), Pearson, Spearman, Spearman de deltas dentro de cada firma y acierto direccional.
- **Web** (`/admin/pulso-index`): selector de candidato y período (30/60/90), KPIs, gráfico dual índice vs. olas, desglose por categoría, calibrador de pesos en vivo (no guarda en la base), tabla de correlaciones, carga/corrección/borrado de olas y listado de encuestadoras. Si la migración no está aplicada, el índice se calcula igual y la sección de encuestas muestra un aviso.

## Límites

- Streamings, TV, Radio y Diarios se miden por título, descripción y tags de YouTube (sin audio ni subtítulos).
- El índice mide conversación mediática, no intención de voto. Con menos de 15 olas por candidato las correlaciones no permiten afirmar nada.
- El tono depende de que vuelva la clasificación con IA; hay un hueco desde el 4/12 que habrá que reprocesar.
- La lectura de menciones se pagina de a 1.000 filas con tope de 60.000 por candidato y período; si se alcanza, el tablero lo avisa.

## Aplicar (cuando haya OK)

1. SQL Editor de Supabase → pegar `deploy/pulso_index.sql` → Run.
2. Verificar: `select count(*) from poll_firms;` → 11.
3. Deploy de `pulso-web`. El colector (`pulso-rss`) no cambia.
