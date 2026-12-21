-- Pulso Index: colector automático de encuestas (Fase 2).
-- Requiere haber aplicado deploy/pulso_index.sql previamente.
-- Pendiente de aplicar a mano en el SQL Editor, con OK de Leandro. NO se corre solo.
--
-- Rollback (si hiciera falta):
--   begin;
--   drop table if exists public.poll_ingest_log;
--   drop policy if exists poll_firms_classifier_select on public.poll_firms;
--   drop policy if exists poll_waves_classifier_select on public.poll_waves;
--   drop policy if exists poll_waves_classifier_insert on public.poll_waves;
--   drop policy if exists poll_waves_classifier_update on public.poll_waves;
--   drop policy if exists poll_results_classifier_select on public.poll_results;
--   drop policy if exists poll_results_classifier_insert on public.poll_results;
--   drop policy if exists poll_results_classifier_delete on public.poll_results;
--   revoke execute on function public.save_poll_wave(jsonb, jsonb) from pulso_classifier;
--   revoke select on table public.poll_firms from pulso_classifier;
--   revoke select, insert, update on table public.poll_waves from pulso_classifier;
--   revoke select, insert, delete on table public.poll_results from pulso_classifier;
--   commit;
--
-- Qué hace:
--   1. Actualiza poll_firms.rss_url con los 4 feeds RSS oficiales verificados
--      (solo si rss_url es null, sin pisar overrides manuales).
--   2. Crea public.poll_ingest_log para registrar notas ya evaluadas (publicadas,
--      duplicadas o descartadas) por url_hash, evitando reprocesamiento LLM.
--   3. Otorga al rol pulso_classifier permisos mínimos + políticas RLS para leer
--      poll_firms, deduplicar y publicar olas válidas vía save_poll_wave.
--      anon, public y pulso_collector siguen sin acceso.

begin;

-- 1. Feeds RSS oficiales verificados (robots.txt permite /feed/) --------------

update public.poll_firms set rss_url = coalesce(rss_url, 'https://zubancordoba.com/feed/'), updated_at = now()
 where slug = 'zuban-cordoba' and rss_url is null;
update public.poll_firms set rss_url = coalesce(rss_url, 'https://analogiasconsultora.com/feed/'), updated_at = now()
 where slug = 'analogias' and rss_url is null;
update public.poll_firms set rss_url = coalesce(rss_url, 'https://cbconsultoraop.com/feed/'), updated_at = now()
 where slug = 'cb-consultora' and rss_url is null;
update public.poll_firms set rss_url = coalesce(rss_url, 'https://myfconsultora.com.ar/feed/'), updated_at = now()
 where slug = 'management-fit' and rss_url is null;

-- 2. Log de ingesta por URL (idempotencia y auditoría de descartes) ----------

create table if not exists public.poll_ingest_log (
  id uuid primary key default gen_random_uuid(),
  url_hash text not null unique check (url_hash ~ '^[a-f0-9]{64}$'),
  source_url text not null check (source_url ~ '^https?://'),
  source_kind text not null check (source_kind in ('official_rss', 'media_rss', 'google_news')),
  title text,
  firm_slug text,
  status text not null check (status in ('published', 'duplicate', 'discarded', 'error')),
  reason text,
  wave_id uuid references public.poll_waves(id) on delete set null,
  model text,
  prompt_version text,
  cost_usd numeric(12, 6) check (cost_usd is null or cost_usd >= 0),
  usage jsonb not null default '{}'::jsonb check (jsonb_typeof(usage) = 'object'),
  raw_summary jsonb not null default '{}'::jsonb check (jsonb_typeof(raw_summary) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.poll_ingest_log is
  'Registro de URLs evaluadas por el colector automático de encuestas (publicadas, duplicadas o descartadas sin ensuciar poll_waves).';

create index if not exists poll_ingest_log_status_created_idx
  on public.poll_ingest_log (status, created_at desc);
create index if not exists poll_ingest_log_wave_id_idx
  on public.poll_ingest_log (wave_id) where wave_id is not null;

alter table public.poll_ingest_log enable row level security;
alter table public.poll_ingest_log force row level security;

revoke all on table public.poll_ingest_log from public, anon, authenticated, pulso_collector, pulso_classifier;
grant all on table public.poll_ingest_log to service_role;
grant select on table public.poll_ingest_log to authenticated;
grant select, insert, update on table public.poll_ingest_log to pulso_classifier;

drop policy if exists poll_ingest_log_staff_select on public.poll_ingest_log;
create policy poll_ingest_log_staff_select
  on public.poll_ingest_log for select to authenticated
  using (exists (select 1 from public.pulso_staff s where s.user_id = (select auth.uid())));

drop policy if exists poll_ingest_log_classifier_select on public.poll_ingest_log;
create policy poll_ingest_log_classifier_select
  on public.poll_ingest_log for select to pulso_classifier using (true);
drop policy if exists poll_ingest_log_classifier_insert on public.poll_ingest_log;
create policy poll_ingest_log_classifier_insert
  on public.poll_ingest_log for insert to pulso_classifier with check (true);
drop policy if exists poll_ingest_log_classifier_update on public.poll_ingest_log;
create policy poll_ingest_log_classifier_update
  on public.poll_ingest_log for update to pulso_classifier using (true) with check (true);

-- 3. Permisos mínimos para pulso_classifier en poll_firms/waves/results ------

grant select on table public.poll_firms to pulso_classifier;
grant select, insert, update on table public.poll_waves to pulso_classifier;
grant select, insert, delete on table public.poll_results to pulso_classifier;
grant execute on function public.save_poll_wave(jsonb, jsonb) to pulso_classifier;

drop policy if exists poll_firms_classifier_select on public.poll_firms;
create policy poll_firms_classifier_select
  on public.poll_firms for select to pulso_classifier using (true);

drop policy if exists poll_waves_classifier_select on public.poll_waves;
create policy poll_waves_classifier_select
  on public.poll_waves for select to pulso_classifier using (true);
drop policy if exists poll_waves_classifier_insert on public.poll_waves;
create policy poll_waves_classifier_insert
  on public.poll_waves for insert to pulso_classifier with check (true);
drop policy if exists poll_waves_classifier_update on public.poll_waves;
create policy poll_waves_classifier_update
  on public.poll_waves for update to pulso_classifier using (true) with check (true);

drop policy if exists poll_results_classifier_select on public.poll_results;
create policy poll_results_classifier_select
  on public.poll_results for select to pulso_classifier using (true);
drop policy if exists poll_results_classifier_insert on public.poll_results;
create policy poll_results_classifier_insert
  on public.poll_results for insert to pulso_classifier with check (true);
drop policy if exists poll_results_classifier_delete on public.poll_results;
create policy poll_results_classifier_delete
  on public.poll_results for delete to pulso_classifier using (true);

commit;
