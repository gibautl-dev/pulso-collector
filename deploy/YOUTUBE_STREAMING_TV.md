# Streamings y TV en YouTube (PP-30)

Separa las menciones de YouTube en **Streamings**, **TV** y el resto de YouTube.
Solo usa YouTube Data API v3 oficial. No usa el RSS de canales (`/feeds/videos.xml`
está en Disallow del robots.txt de YouTube), ni scraping, ni subtítulos.

## Qué cambia

- **DB** (`deploy/youtube_channels.sql`, se aplica a mano):
  - Tabla `public.youtube_channels` con RLS forzado. El colector y el staff la leen; los clientes no.
  - Carga 16 canales verificados con `channels.list` el 17/12/2026. 15 están activos; Gelatina Clips queda apagado hasta confirmar que es oficial.
  - Backfill de `metrics.channel_category` en las menciones de YouTube ya guardadas.
  - Índice parcial `mentions_youtube_category_time`.
- **Colector** (`pulso/sources/youtube.py`):
  - Lee las subidas de los canales curados del país del candidato: `playlistItems.list` + `videos.list`, a 1 unidad cada una.
  - Usa un cursor por canal para no volver a pedir videos ya vistos.
  - Filtra cada video con las keywords y exclusiones del candidato sobre título, descripción y tags.
  - Aplica el mismo filtro a los resultados de `search.list`. Eso elimina los falsos positivos por nombre de canal, por ejemplo "The Santilli Report".
  - Marca `metrics.channel_category` (`streaming` o `tv`) en videos y comentarios de canales curados.
  - Si la tabla no existe o está vacía, sigue como antes, solo con la búsqueda global.
- **Web**:
  - Filtro de fuente con Streamings y TV, que aparecen solo si YouTube está activo.
  - "Menciones por fuente" parte YouTube por categoría.
  - El tablero suma bloques de Streamings y TV, que solo se ven si hay menciones.
  - Las filas de menciones muestran un badge de categoría junto al canal.

## Cuota (YouTube Data API v3, 10.000 unidades/día por proyecto)

- Por corrida horaria y por candidato: 15 `playlistItems.list` + 1 o 2 `videos.list`, es decir unas 17 unidades (CALC).
- Por día: 17 × 24 = ~400 unidades por candidato (EST). Se suma a la búsqueda global, que hoy usa ~900/día con Santilli.
- Todo entra dentro del techo de 3000 por candidato (`max_units_per_day`).
- Prueba real del 17/12 sin búsqueda global: 30 unidades. Fueron 15 listas de subidas más 15 lotes de `videos.list` (711 videos de 7 días); quedaron 2 menciones de TV.
- Settings opcionales en `candidate_sources.settings` de youtube:
  - `curated_channels` (true/false)
  - `max_curated_channels` (por defecto 40)

## Aplicar (con OK de Leandro)

1. Ejecutar `deploy/youtube_channels.sql` en el SQL Editor de pulso-demo.
2. Redeploy de `pulso-rss` (colector) y de `pulso-web`.
3. Verificar:
   - En `source_runs`, youtube en estado ok.
   - El log `curated_channels=15`.
   - En `cursor.last_run`, `videos_kept` y `videos_filtered`.

Rollback: ver el encabezado del SQL.

## Límite

Solo detecta menciones en título, descripción y tags. No detecta lo que se dice
solo en el audio de un stream o un programa: la API oficial no da subtítulos de
videos de terceros.
