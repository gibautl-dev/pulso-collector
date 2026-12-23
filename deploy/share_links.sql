-- Pulso: links compartibles tokenizados, sin login, de solo lectura y de UN solo candidato.
-- Idempotente. Se aplica con apply_migration (nombre: candidate_share_links).
--
-- Modelo:
--   * public.candidate_share_links guarda SOLO sha256(token) en hex. El token
--     en claro vive únicamente en la URL /s/<token>.
--   * Nadie (anon/authenticated) puede leer ni escribir la tabla: RLS activo y
--     forzado, sin grants. Solo funciones SECURITY DEFINER la consultan.
--   * pulso-web (clave publishable, rol anon) manda el token en el header
--     HTTP "x-pulso-share". Las políticas de abajo dejan leer a anon SOLO las
--     filas del candidato del link vigente (no vencido, no revocado).
--   * anon no recibe ningún permiso de escritura ni de ejecución de funciones
--     que escriban o gasten IA.
--   * Revocar: update public.candidate_share_links set revoked_at = now() where ...;
--
-- No usa ni requiere la service role en la app.

begin;

create table if not exists public.candidate_share_links (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  candidate_id uuid not null references public.candidates(id) on delete cascade,
  label text,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists candidate_share_links_candidate on public.candidate_share_links(candidate_id);

alter table public.candidate_share_links enable row level security;
alter table public.candidate_share_links force row level security;
revoke all on table public.candidate_share_links from public, anon, authenticated;

-- Token del request (header x-pulso-share), o null si no viene o tiene forma inválida.
create or replace function public.pulso_share_token()
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  hdrs text;
  tok text;
begin
  hdrs := current_setting('request.headers', true);
  if hdrs is null or hdrs = '' then
    return null;
  end if;
  begin
    tok := hdrs::json ->> 'x-pulso-share';
  exception when others then
    return null;
  end;
  if tok is null or tok !~ '^[A-Za-z0-9_-]{32,128}$' then
    return null;
  end if;
  return tok;
end;
$$;

-- Candidato del link vigente del request (header), o null.
create or replace function public.pulso_share_candidate_id()
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select l.candidate_id
  from public.candidate_share_links l
  where l.token_hash = encode(sha256(convert_to(public.pulso_share_token(), 'UTF8')), 'hex')
    and l.revoked_at is null
    and (l.expires_at is null or l.expires_at > now())
  limit 1
$$;

-- Resuelve un token (para canjear /s/<token> por el slug). Sin datos si no es vigente.
create or replace function public.pulso_share_resolve(p_token text)
returns table (candidate_id uuid, slug text, expires_at timestamptz)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select c.id, c.slug, l.expires_at
  from public.candidate_share_links l
  join public.candidates c on c.id = l.candidate_id
  where p_token ~ '^[A-Za-z0-9_-]{32,128}$'
    and l.token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
    and l.revoked_at is null
    and (l.expires_at is null or l.expires_at > now())
  limit 1
$$;

revoke all on function public.pulso_share_token() from public, anon, authenticated;
revoke all on function public.pulso_share_candidate_id() from public;
revoke all on function public.pulso_share_resolve(text) from public;
grant execute on function public.pulso_share_candidate_id() to anon, authenticated;
grant execute on function public.pulso_share_resolve(text) to anon, authenticated;

-- Lecturas de anon: mismas columnas que authenticated, nunca escritura.
grant select (id, slug, name, country, created_at) on table public.candidates to anon;
grant select on table public.topics, public.mentions to anon;
grant select (id, candidate_id, source, run_kind, started_at, finished_at,
  status, items_found, items_new, error)
  on table public.source_runs to anon;
grant select (candidate_id, source, enabled, interval_seconds, last_attempt_at,
  last_success_at, next_run_at, collection_started_at, baseline_started_at,
  requested_since, earliest_observed_at, latest_observed_at, coverage_status,
  coverage_from, coverage_to, updated_at)
  on table public.candidate_sources to anon;
grant select on table public.suspicious_accounts, public.suspicious_accounts_web,
  public.ai_answers, public.meta_ads, public.meta_ads_settings, public.meta_ad_classifications,
  public.google_ads, public.google_ads_settings, public.wikipedia_pageviews,
  public.wikipedia_pageview_settings, public.crisis_alerts, public.crisis_briefs,
  public.daily_briefs, public.inconsistency_alerts, public.inconsistency_scans,
  public.candidate_rivals, public.custom_topics, public.custom_topic_summaries,
  public.custom_topic_classifications
  to anon;

-- Políticas: anon ve el candidato del link y, como un miembro, los datos de sus
-- rivales con el mismo alcance por nivel que candidate_rivals define.
drop policy if exists share_read on public.candidates;
create policy share_read on public.candidates for select to anon
  using (
    id = (select public.pulso_share_candidate_id())
    or exists (select 1 from public.candidate_rivals r
      where r.rival_id = candidates.id and r.candidate_id = (select public.pulso_share_candidate_id()))
  );

do $$
declare t text;
begin
  foreach t in array array['topics','mentions','source_runs','candidate_sources',
    'suspicious_accounts','ai_answers','meta_ads','meta_ads_settings','meta_ad_classifications',
    'google_ads','google_ads_settings','wikipedia_pageviews','wikipedia_pageview_settings',
    'crisis_alerts','crisis_briefs','daily_briefs','inconsistency_alerts','inconsistency_scans',
    'candidate_rivals','custom_topics','custom_topic_summaries','custom_topic_classifications'] loop
    execute format('drop policy if exists share_read on public.%I', t);
    execute format($p$create policy share_read on public.%I for select to anon
      using (candidate_id = (select public.pulso_share_candidate_id()))$p$, t);
  end loop;
end;
$$;

-- Rivales: mismo criterio que las políticas *_rival_read de miembros.
drop policy if exists share_rival_read on public.mentions;
create policy share_rival_read on public.mentions for select to anon
  using (exists (select 1 from public.candidate_rivals r
    where r.rival_id = mentions.candidate_id
      and r.candidate_id = (select public.pulso_share_candidate_id())
      and (r.level in ('comparativo', 'completo')
        or (r.level = 'radar' and mentions.source in ('rss_media', 'google_news', 'google_alerts')))));

drop policy if exists share_rival_read on public.topics;
create policy share_rival_read on public.topics for select to anon
  using (exists (select 1 from public.candidate_rivals r
    where r.rival_id = topics.candidate_id
      and r.candidate_id = (select public.pulso_share_candidate_id())));

drop policy if exists share_rival_read on public.ai_answers;
create policy share_rival_read on public.ai_answers for select to anon
  using (exists (select 1 from public.candidate_rivals r
    where r.rival_id = ai_answers.candidate_id
      and r.candidate_id = (select public.pulso_share_candidate_id())
      and r.level = 'completo'));

drop policy if exists share_rival_read on public.suspicious_accounts;
create policy share_rival_read on public.suspicious_accounts for select to anon
  using (exists (select 1 from public.candidate_rivals r
    where r.rival_id = suspicious_accounts.candidate_id
      and r.candidate_id = (select public.pulso_share_candidate_id())
      and r.level = 'completo'));

do $$
declare t text;
begin
  foreach t in array array['meta_ads', 'meta_ad_classifications'] loop
    execute format('drop policy if exists share_rival_read on public.%I', t);
    execute format($p$create policy share_rival_read on public.%I for select to anon
      using (exists (select 1 from public.candidate_rivals r
        where r.rival_id = %I.candidate_id
          and r.candidate_id = (select public.pulso_share_candidate_id())
          and r.level in ('comparativo', 'completo')))$p$, t, t);
  end loop;
end;
$$;

commit;
