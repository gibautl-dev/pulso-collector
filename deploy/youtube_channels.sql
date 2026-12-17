-- Canales curados de YouTube: Streamings y TV (PP-30).
-- Pendiente de aplicar a mano en el SQL Editor, con OK de Leandro. NO se corre solo.
--
-- Qué hace:
--   1. Crea public.youtube_channels (lista curada, con RLS forzado).
--   2. Carga los canales verificados con YouTube Data API v3 (channels.list
--      por forHandle o por id) el 17/12/2026. Idempotente: on conflict update
--      (no pisa "enabled" si alguien apagó un canal a mano).
--   3. Backfill: marca metrics.channel_category en las menciones de YouTube ya
--      guardadas de esos canales (videos por author_handle; comentarios por su
--      video padre, metrics.video_id). Solo 'streaming' y 'tv'.
--   4. Índice parcial para filtrar YouTube por categoría en la web.
--
-- Permisos:
--   * pulso_collector: SELECT (lee la lista en cada corrida). Sin escritura.
--   * authenticated: SELECT solo para staff de Active (public.pulso_staff).
--     La web de cliente no lee esta tabla: usa metrics.channel_category.
--   * service_role: todo. anon y public: nada.
--
-- Rollback (si hiciera falta):
--   begin;
--   update public.mentions set metrics = metrics - 'channel_category'
--    where source = 'youtube' and metrics ? 'channel_category';
--   drop index if exists public.mentions_youtube_category_time;
--   drop table if exists public.youtube_channels;
--   commit;

begin;

create table if not exists public.youtube_channels (
  channel_id text primary key check (channel_id ~ '^UC[A-Za-z0-9_-]{22}$'),
  name text not null check (length(btrim(name)) > 0),
  handle text check (handle is null or handle ~ '^@[A-Za-z0-9._-]{1,100}$'),
  category text not null check (category in ('streaming', 'tv', 'other')),
  uploads_playlist_id text check (uploads_playlist_id is null or uploads_playlist_id ~ '^UU[A-Za-z0-9_-]{22}$'),
  country text not null default 'AR' check (country in ('AR', 'ES')),
  enabled boolean not null default true,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.youtube_channels is
  'Canales de YouTube curados. category agrupa las menciones en Streamings o TV; el colector lee sus subidas con playlistItems.list.';
comment on column public.youtube_channels.uploads_playlist_id is
  'contentDetails.relatedPlaylists.uploads devuelto por channels.list.';

create index if not exists youtube_channels_category_enabled_idx
  on public.youtube_channels (category, enabled);

alter table public.youtube_channels enable row level security;
alter table public.youtube_channels force row level security;

drop policy if exists youtube_channels_collector_select on public.youtube_channels;
create policy youtube_channels_collector_select
  on public.youtube_channels for select to pulso_collector using (true);

drop policy if exists youtube_channels_staff_select on public.youtube_channels;
create policy youtube_channels_staff_select
  on public.youtube_channels for select to authenticated
  using (exists (select 1 from public.pulso_staff s where s.user_id = (select auth.uid())));

revoke all on table public.youtube_channels from public, anon, authenticated, pulso_collector;
grant select on table public.youtube_channels to authenticated, pulso_collector;
grant all on table public.youtube_channels to service_role;

insert into public.youtube_channels
  (channel_id, name, handle, category, uploads_playlist_id, country, enabled, notes)
values
  ('UC7mJ2EDXFomeDIRFu5FtEbA', 'OLGA',            '@olgaenvivo_',     'streaming', 'UU7mJ2EDXFomeDIRFu5FtEbA', 'AR', true,  null),
  ('UCTHaNTsP7hsVgBxARZTuajw', 'LUZU TV',         '@luzutv',          'streaming', 'UUTHaNTsP7hsVgBxARZTuajw', 'AR', true,  null),
  ('UCWSfXECGo1qK_H7SXRaUSMg', 'GELATINA',        '@somosgelatina',   'streaming', 'UUWSfXECGo1qK_H7SXRaUSMg', 'AR', true,  null),
  ('UCBTGNtgfcGNRbCqE-K8I5Og', 'Gelatina Clips',  '@gelatinaclips',   'streaming', 'UUBTGNtgfcGNRbCqE-K8I5Og', 'AR', false, 'Canal de clips; no confirmado como oficial de Gelatina. Apagado hasta confirmar.'),
  ('UCvCTWHCbBC0b9UIeLeNs8ug', 'Vorterix',        '@vorterixoficial', 'streaming', 'UUvCTWHCbBC0b9UIeLeNs8ug', 'AR', true,  null),
  ('UC6pJGaMdx5Ter_8zYbLoRgA', 'BLENDER',         '@estoesblender',   'streaming', 'UU6pJGaMdx5Ter_8zYbLoRgA', 'AR', true,  null),
  ('UCnZidingmuqNkaT9Wm64Xxg', 'Bondi Live',      '@bondi_liveok',    'streaming', 'UUnZidingmuqNkaT9Wm64Xxg', 'AR', true,  null),
  ('UC-40U87JsevMIMn7PMw4jPw', 'Neura Media',     '@neuramedia',      'streaming', 'UU-40U87JsevMIMn7PMw4jPw', 'AR', true,  null),
  ('UC0DM_mHV2u6dj8ig51GkQwg', 'eltrece',         '@eltrece',         'tv',        'UU0DM_mHV2u6dj8ig51GkQwg', 'AR', true,  'Incluye programas como Otro día perdido (Pergolini).'),
  ('UCj6PcyLvpnIRT_2W_mwa9Aw', 'Todo Noticias',   '@todonoticias',    'tv',        'UUj6PcyLvpnIRT_2W_mwa9Aw', 'AR', true,  null),
  ('UCba3hpU7EFBSk817y9qZkiA', 'LA NACION',       '@lanacion',        'tv',        'UUba3hpU7EFBSk817y9qZkiA', 'AR', true,  'LN+ publica en este canal; no se encontró un canal LN+ aparte.'),
  ('UCFgk2Q2mVO1BklRQhSv6p0w', 'C5N',             '@c5n',             'tv',        'UUFgk2Q2mVO1BklRQhSv6p0w', 'AR', true,  null),
  ('UCHc3el42hXKKhjs_1vzWk9A', 'Telefe',          '@telefe',          'tv',        'UUHc3el42hXKKhjs_1vzWk9A', 'AR', true,  null),
  ('UChxGASjdNEYHhVKpl667Huw', 'Telefe Noticias', '@telefenoticias',  'tv',        'UUhxGASjdNEYHhVKpl667Huw', 'AR', true,  null),
  ('UC6NVDkuzY2exMOVFw4i9oHw', 'América TV',      '@americaenvivo',   'tv',        'UU6NVDkuzY2exMOVFw4i9oHw', 'AR', true,  null),
  ('UCR9120YBAqMfntqgRTKmkjQ', 'A24com',          '@a24com',          'tv',        'UUR9120YBAqMfntqgRTKmkjQ', 'AR', true,  null)
on conflict (channel_id) do update set
  name = excluded.name,
  handle = excluded.handle,
  category = excluded.category,
  uploads_playlist_id = excluded.uploads_playlist_id,
  country = excluded.country,
  notes = excluded.notes,
  updated_at = now()
where (youtube_channels.name, youtube_channels.handle, youtube_channels.category,
       youtube_channels.uploads_playlist_id, youtube_channels.country, youtube_channels.notes)
  is distinct from
      (excluded.name, excluded.handle, excluded.category,
       excluded.uploads_playlist_id, excluded.country, excluded.notes);

-- Backfill de videos: el canal está en author_handle.
update public.mentions m
   set metrics = coalesce(m.metrics, '{}'::jsonb) || jsonb_build_object('channel_category', yc.category)
  from public.youtube_channels yc
 where m.source = 'youtube'
   and yc.enabled
   and yc.category in ('streaming', 'tv')
   and not (coalesce(m.metrics, '{}'::jsonb) ? 'video_id')
   and m.author_handle = yc.channel_id
   and coalesce(m.metrics ->> 'channel_category', '') is distinct from yc.category;

-- Backfill de comentarios: author_handle es el de quien comenta; se usa el video padre.
update public.mentions c
   set metrics = coalesce(c.metrics, '{}'::jsonb) || jsonb_build_object('channel_category', v.metrics ->> 'channel_category')
  from public.mentions v
 where c.source = 'youtube'
   and c.metrics ? 'video_id'
   and v.candidate_id = c.candidate_id
   and v.source = 'youtube'
   and v.source_item_id = c.metrics ->> 'video_id'
   and v.metrics ->> 'channel_category' in ('streaming', 'tv')
   and coalesce(c.metrics ->> 'channel_category', '') is distinct from (v.metrics ->> 'channel_category');

create index if not exists mentions_youtube_category_time
  on public.mentions (candidate_id, (metrics ->> 'channel_category'), published_at desc)
  where source = 'youtube';

commit;
