-- Canales curados de YouTube: categorías Radio y Diarios (PP-31).
-- Incremental sobre deploy/youtube_channels.sql (ya aplicado el 17/12/2026).
-- Todavía NO se aplicó en producción: reemplaza a la versión anterior
-- deploy/youtube_channels_radio.sql, que solo sumaba Radio.
-- Pendiente de aplicar a mano en el SQL Editor, con OK de Leandro. NO se corre solo.
--
-- Qué hace:
--   1. Amplía el CHECK de youtube_channels.category a
--      ('streaming', 'tv', 'radio', 'diario', 'other').
--   2. Carga las radios y los diarios verificados con YouTube Data API v3
--      (channels.list por forHandle o por id, y search.list solo para ubicar
--      el canal) el 17/12/2026. Idempotente: on conflict update (no pisa
--      "enabled" si alguien apagó un canal a mano).
--      El Destape (@eldestapetv) queda como 'diario'. LA NACION (@lanacion)
--      sigue como 'tv' porque ahí emite LN+.
--   3. Backfill idempotente: marca metrics.channel_category = 'radio' o
--      'diario' en las menciones de YouTube ya guardadas de esos canales
--      (videos por author_handle; comentarios por su video padre,
--      metrics.video_id).
--
-- Índices: no hace falta cambiarlos. mentions_youtube_category_time es parcial
-- solo por source = 'youtube' e indexa metrics->>'channel_category' completo,
-- así que ya cubre 'radio' y 'diario'. youtube_channels_category_enabled_idx
-- es (category, enabled).
--
-- Rollback (si hiciera falta; volver a publicar antes el colector y la web
-- de main, que ignoran las categorías 'radio' y 'diario'):
--   begin;
--   update public.mentions set metrics = metrics - 'channel_category'
--    where source = 'youtube' and metrics ->> 'channel_category' in ('radio', 'diario');
--   delete from public.youtube_channels where category in ('radio', 'diario');
--   alter table public.youtube_channels drop constraint if exists youtube_channels_category_check;
--   alter table public.youtube_channels add constraint youtube_channels_category_check
--     check (category in ('streaming', 'tv', 'other'));
--   commit;

begin;

alter table public.youtube_channels drop constraint if exists youtube_channels_category_check;
alter table public.youtube_channels add constraint youtube_channels_category_check
  check (category in ('streaming', 'tv', 'radio', 'diario', 'other'));

comment on table public.youtube_channels is
  'Canales de YouTube curados. category agrupa las menciones en Streamings, TV, Radio o Diarios; el colector lee sus subidas con playlistItems.list.';

insert into public.youtube_channels
  (channel_id, name, handle, category, uploads_playlist_id, country, enabled, notes)
values
  -- Radios
  ('UCYvINPByAdCcpA0sWrF3I_w', 'Radio Mitre',              '@radiomitre',          'radio',  'UUYvINPByAdCcpA0sWrF3I_w', 'AR', true,  null),
  ('UCLAj5TzCrNbqe3LosSKHLcQ', 'Radio Rivadavia AM 630',   '@radiorivadaviaam630', 'radio',  'UULAj5TzCrNbqe3LosSKHLcQ', 'AR', true,  'Canal principal (258 mil suscriptores). Existe otro canal viejo @radiorivadavia con 413 suscriptores, no cargado.'),
  ('UCJozD5RVug7EZdTjqkGISYQ', 'Radio10',                  '@radio10am',           'radio',  'UUJozD5RVug7EZdTjqkGISYQ', 'AR', true,  'La descripción dice "Canal oficial de Youtube de Radio 10 - AM 710".'),
  ('UCxDteokWBemJvLI_I0VUGdA', 'Radio Con Vos 89.9',       '@radioconvos89.9',     'radio',  'UUxDteokWBemJvLI_I0VUGdA', 'AR', true,  null),
  ('UCC1kfsMJko54AqxtcFECt-A', 'Urbana Play 104.3 FM',     '@urbanaplayfm',        'radio',  'UUC1kfsMJko54AqxtcFECt-A', 'AR', true,  null),
  ('UCs1U5lRXvUJHn0CgXI6oXAw', 'Radio La Red AM 910',      '@radiolared',          'radio',  'UUs1U5lRXvUJHn0CgXI6oXAw', 'AR', true,  null),
  ('UC7fedBVCaVPhMNI_axwg69w', 'Radio Continental AM 590', '@radiocontinental590', 'radio',  'UU7fedBVCaVPhMNI_axwg69w', 'AR', true,  'Canal con más suscriptores (40,9 mil) y transmisiones en vivo. Hay otros canales homónimos más chicos, no cargados.'),
  ('UCgn6r0aGRBnEQm02tE_jzbw', 'Futurock FM',              '@futurock',            'radio',  'UUgn6r0aGRBnEQm02tE_jzbw', 'AR', true,  null),
  ('UCnY_jfvxDioFt5nmdP4jF7A', 'El Destape Radio',         '@eldestaperadio3216',  'radio',  'UUnY_jfvxDioFt5nmdP4jF7A', 'AR', false, 'Canal separado "El Destape Radio"; su última subida es de diciembre de 2019. Apagado.'),
  -- Diarios
  ('UC5wAqJ9NF0fpGH9dVf3h6HA', 'El Destape',               '@eldestapetv',         'diario', 'UU5wAqJ9NF0fpGH9dVf3h6HA', 'AR', true,  'Canal unificado de El Destape (radio y web), donde están las menciones históricas. Diario según Leandro.'),
  ('UCjMGMWnToRcQRqmyVB4R2xQ', 'CLARÍN',                   '@clarincom',           'diario', 'UUjMGMWnToRcQRqmyVB4R2xQ', 'AR', true,  null),
  ('UCvsU0EGXN7Su7MfNqcTGNHg', 'Infobae',                  '@infobae',             'diario', 'UUvsU0EGXN7Su7MfNqcTGNHg', 'AR', true,  null),
  ('UCJNDedOnljCssaiRZqg8-Dg', 'Página12',                 '@pagina12',            'diario', 'UUJNDedOnljCssaiRZqg8-Dg', 'AR', true,  null),
  ('UCl6L85YuyK4rVn5NI--dHUw', 'Perfil',                   '@perfiltv',            'diario', 'UUl6L85YuyK4rVn5NI--dHUw', 'AR', true,  null),
  ('UCXKphgduQN0dXiz_ioRTfeA', 'Ámbito',                   '@ambito_financiero',   'diario', 'UUXKphgduQN0dXiz_ioRTfeA', 'AR', true,  null),
  ('UCZi6C9-a4fYKiBoIuEJ80ZA', 'El Cronista',              '@cronista_ar',         'diario', 'UUZi6C9-a4fYKiBoIuEJ80ZA', 'AR', true,  null)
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
   and yc.category in ('radio', 'diario')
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
   and v.metrics ->> 'channel_category' in ('radio', 'diario')
   and coalesce(c.metrics ->> 'channel_category', '') is distinct from (v.metrics ->> 'channel_category');

commit;
