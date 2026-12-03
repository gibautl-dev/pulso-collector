-- Santilli: suma "Colo Santilli" y "El Colo Santilli" a keywords y excluye homónimos.
-- Aplicado en pulso-demo el 2026-12-03 (hora de Argentina). Idempotente. Costo: USD 0.
-- Solo toca la fila diego-santilli. No cambia el schema.
-- Cómo se usan: keywords y exclude_keywords se comparan sin acentos ni mayúsculas, como palabra
-- completa (pulso/sources/rss_media.py: matches()). Una mención se descarta si contiene
-- cualquier exclusión, aunque también nombre a Diego; por eso solo se excluyen nombres
-- completos de homónimos ("Hugo Santilli", "Darío Santilli") y no el apellido suelto.
-- GDELT arma la consulta con keywords (OR) y exclusiones (-"..."): pulso/sources/gdelt.py.
-- Backup: /workspace/pulso/backup_santilli_keywords_and_crisis_settings_pre_audit_fixes_2026-12-03.json
-- Rollback:
--   update public.candidates set keywords = array['Diego Santilli','Santilli','@diegosantilli']::text[],
--     exclude_keywords = array[]::text[] where slug = 'diego-santilli';

begin;

update public.candidates c
   set keywords = (
         select array_agg(k order by ord)
           from (
             select k, min(ord) as ord
               from unnest(c.keywords || array['Colo Santilli','El Colo Santilli']::text[])
                    with ordinality as t(k, ord)
              group by k
           ) d
       ),
       exclude_keywords = (
         select array_agg(k order by ord)
           from (
             select k, min(ord) as ord
               from unnest(c.exclude_keywords || array['Hugo Santilli','Darío Santilli']::text[])
                    with ordinality as t(k, ord)
              group by k
           ) d
       )
 where c.slug = 'diego-santilli';

commit;
