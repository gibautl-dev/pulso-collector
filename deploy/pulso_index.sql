-- Pulso Index: encuestadoras, olas y resultados (Fase 1, carga curada).
-- Pendiente de aplicar a mano en el SQL Editor, con OK de Leandro. NO se corre solo.
--
-- Rollback (si hiciera falta):
--   begin;
--   drop function if exists public.save_poll_wave(jsonb, jsonb);
--   drop table if exists public.poll_results;
--   drop table if exists public.poll_waves;
--   drop table if exists public.poll_firms;
--   commit;
--
-- Qué hace:
--   1. Crea public.poll_firms, public.poll_waves y public.poll_results con RLS forzado.
--   2. Carga las 11 encuestadoras verificadas por búsqueda web el 17/12/2026
--      (Page "Pulso Index: encuestadoras y diseño conceptual"). Idempotente:
--      on conflict (slug) do update, sin pisar "enabled" si alguien apagó una firma.
--      NO carga olas ni números de encuestas: eso se hace a mano desde
--      /admin/pulso-index con la ficha pública de cada ola.
--   3. Crea public.save_poll_wave(jsonb, jsonb): alta o corrección de una ola y
--      sus resultados en una sola transacción (security invoker: aplica RLS).
--
-- Permisos:
--   * authenticated: solo staff de Active (public.pulso_staff) lee y escribe.
--     Firmas: SELECT, INSERT, UPDATE. Olas y resultados: SELECT, INSERT, UPDATE, DELETE.
--     Un cliente autenticado que no es staff no ve ni escribe nada.
--   * service_role: todo. anon, public, pulso_collector y pulso_classifier: nada.
--   * Las pantallas de cliente (/c/[slug]) no leen estas tablas.

begin;

-- 1. Encuestadoras ----------------------------------------------------------

create table if not exists public.poll_firms (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (length(btrim(name)) between 1 and 120),
  website_url text check (website_url is null or website_url ~ '^https?://'),
  x_handle text check (x_handle is null or x_handle ~ '^[A-Za-z0-9_]{1,15}$'),
  rss_url text check (rss_url is null or rss_url ~ '^https?://'),
  methodology text,
  frequency text,
  notes text,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.poll_firms is
  'Encuestadoras relevadas para Pulso Index (solo staff). La frecuencia es la observada en publicaciones; si la firma no la declara, se aclara en notes.';

-- 2. Olas (una ficha técnica publicada) --------------------------------------

create table if not exists public.poll_waves (
  id uuid primary key default gen_random_uuid(),
  firm_id uuid not null references public.poll_firms(id) on delete restrict,
  scope text not null default 'AR' check (scope ~ '^[A-Z][A-Z0-9_-]{1,19}$'),
  field_start date not null,
  field_end date not null,
  published_at date,
  sample_size integer check (sample_size is null or sample_size > 0),
  margin_of_error numeric(5,2) check (margin_of_error is null or (margin_of_error > 0 and margin_of_error <= 20)),
  methodology text,
  source_url text check (source_url is null or source_url ~ '^https?://'),
  notes text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (field_end >= field_start),
  check (published_at is null or published_at >= field_start),
  unique (firm_id, scope, field_start, field_end)
);

comment on table public.poll_waves is
  'Ola de una encuestadora. Pulso Index se alinea por fecha de campo (field_start..field_end), nunca por published_at.';
comment on column public.poll_waves.scope is
  'Alcance geográfico: AR (nacional), PBA, CABA, etc.';

-- FK + orden por fecha de campo (lista del panel y alineación).
create index if not exists poll_waves_firm_field_end_idx
  on public.poll_waves (firm_id, field_end desc);
create index if not exists poll_waves_field_end_idx
  on public.poll_waves (field_end desc);

-- 3. Resultados por sujeto y métrica ----------------------------------------

create table if not exists public.poll_results (
  id uuid primary key default gen_random_uuid(),
  wave_id uuid not null references public.poll_waves(id) on delete cascade,
  candidate_id uuid references public.candidates(id) on delete set null,
  subject_name text not null check (length(btrim(subject_name)) between 1 and 120),
  metric_type text not null check (metric_type in
    ('imagen_positiva','imagen_negativa','imagen_regular','intencion_voto','indecisos','conocimiento')),
  value_pct numeric(5,2) not null check (value_pct >= 0 and value_pct <= 100),
  created_at timestamptz not null default now()
);

comment on table public.poll_results is
  'Valor publicado (%) de una métrica para un sujeto en una ola. candidate_id enlaza con Pulso cuando el sujeto se monitorea.';

-- Un valor por sujeto y métrica en cada ola (también cubre la FK wave_id).
create unique index if not exists poll_results_wave_subject_metric_key
  on public.poll_results (wave_id, lower(btrim(subject_name)), metric_type);
create index if not exists poll_results_candidate_wave_idx
  on public.poll_results (candidate_id, wave_id) where candidate_id is not null;

-- 4. RLS: solo staff de Active y service_role --------------------------------

alter table public.poll_firms enable row level security;
alter table public.poll_firms force row level security;
alter table public.poll_waves enable row level security;
alter table public.poll_waves force row level security;
alter table public.poll_results enable row level security;
alter table public.poll_results force row level security;

drop policy if exists poll_firms_staff_all on public.poll_firms;
create policy poll_firms_staff_all
  on public.poll_firms for all to authenticated
  using (exists (select 1 from public.pulso_staff s where s.user_id = (select auth.uid())))
  with check (exists (select 1 from public.pulso_staff s where s.user_id = (select auth.uid())));

drop policy if exists poll_waves_staff_all on public.poll_waves;
create policy poll_waves_staff_all
  on public.poll_waves for all to authenticated
  using (exists (select 1 from public.pulso_staff s where s.user_id = (select auth.uid())))
  with check (exists (select 1 from public.pulso_staff s where s.user_id = (select auth.uid())));

drop policy if exists poll_results_staff_all on public.poll_results;
create policy poll_results_staff_all
  on public.poll_results for all to authenticated
  using (exists (select 1 from public.pulso_staff s where s.user_id = (select auth.uid())))
  with check (exists (select 1 from public.pulso_staff s where s.user_id = (select auth.uid())));

revoke all on table public.poll_firms, public.poll_waves, public.poll_results from public, anon, authenticated;
grant select, insert, update on table public.poll_firms to authenticated;
grant select, insert, update, delete on table public.poll_waves, public.poll_results to authenticated;
grant all on table public.poll_firms, public.poll_waves, public.poll_results to service_role;

-- 5. Alta / corrección atómica de una ola ------------------------------------
-- p_wave: {id?, firm_id, scope, field_start, field_end, published_at, sample_size,
--          margin_of_error, methodology, source_url, notes}
-- p_results: [{candidate_id?, subject_name, metric_type, value_pct}, ...]
-- Con id: actualiza la ola y reemplaza todos sus resultados.

create or replace function public.save_poll_wave(p_wave jsonb, p_results jsonb)
returns uuid
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_id uuid := nullif(p_wave->>'id', '')::uuid;
begin
  if jsonb_typeof(p_results) is distinct from 'array' or jsonb_array_length(p_results) = 0 then
    raise exception 'pulso:poll_wave_without_results' using errcode = '22023';
  end if;

  if v_id is null then
    insert into public.poll_waves
      (firm_id, scope, field_start, field_end, published_at, sample_size,
       margin_of_error, methodology, source_url, notes)
    values
      ((p_wave->>'firm_id')::uuid,
       coalesce(nullif(p_wave->>'scope', ''), 'AR'),
       (p_wave->>'field_start')::date,
       (p_wave->>'field_end')::date,
       nullif(p_wave->>'published_at', '')::date,
       nullif(p_wave->>'sample_size', '')::integer,
       nullif(p_wave->>'margin_of_error', '')::numeric,
       nullif(p_wave->>'methodology', ''),
       nullif(p_wave->>'source_url', ''),
       nullif(p_wave->>'notes', ''))
    returning id into v_id;
  else
    update public.poll_waves set
      firm_id = (p_wave->>'firm_id')::uuid,
      scope = coalesce(nullif(p_wave->>'scope', ''), 'AR'),
      field_start = (p_wave->>'field_start')::date,
      field_end = (p_wave->>'field_end')::date,
      published_at = nullif(p_wave->>'published_at', '')::date,
      sample_size = nullif(p_wave->>'sample_size', '')::integer,
      margin_of_error = nullif(p_wave->>'margin_of_error', '')::numeric,
      methodology = nullif(p_wave->>'methodology', ''),
      source_url = nullif(p_wave->>'source_url', ''),
      notes = nullif(p_wave->>'notes', ''),
      updated_at = now()
    where id = v_id;
    if not found then
      raise exception 'pulso:poll_wave_not_found' using errcode = 'P0002';
    end if;
    delete from public.poll_results where wave_id = v_id;
  end if;

  insert into public.poll_results (wave_id, candidate_id, subject_name, metric_type, value_pct)
  select v_id,
         nullif(r->>'candidate_id', '')::uuid,
         btrim(r->>'subject_name'),
         r->>'metric_type',
         (r->>'value_pct')::numeric
    from jsonb_array_elements(p_results) as r;

  return v_id;
end;
$$;

comment on function public.save_poll_wave(jsonb, jsonb) is
  'Alta o corrección de una ola de encuesta con sus resultados en una transacción. Security invoker: RLS limita a staff.';

revoke all on function public.save_poll_wave(jsonb, jsonb) from public, anon;
grant execute on function public.save_poll_wave(jsonb, jsonb) to authenticated, service_role;

-- 6. Seed: 11 encuestadoras verificadas el 17/12/2026 -------------------------
-- Sin olas ni valores: los números se cargan a mano desde cada ficha pública.

insert into public.poll_firms
  (slug, name, website_url, x_handle, rss_url, methodology, frequency, notes)
values
  ('atlasintel', 'AtlasIntel', 'https://atlasintel.org', null, null,
   'Online, reclutamiento digital aleatorio propio (Atlas RDR) + post-estratificación.',
   'Mensual (Latam Pulse con Bloomberg).',
   'Publica fichas por encuesta en su sitio, Bloomberg Línea y medios. Ingesta: carga curada desde la ficha pública mensual. Evidencia: https://atlasintel.org/poll/latam-pulse-argentina-november-2026-2026-12-02'),
  ('opina-argentina', 'Opina Argentina', 'https://opinaargentina.com.ar', 'Opinargentina', null,
   'Online.',
   'Recurrente; cadencia exacta no confirmada por la firma.',
   'Publica principalmente en X; luego Urgente24, Perfil, Clarín. Ingesta: carga manual desde el posteo oficial (sin scraping de X). Evidencia: https://urgente24.com/actualidad/encuesta-axel-kicillof-mira-arriba-pero-los-que-sumaron-fueron-bullrich-y-santilli-n638417'),
  ('zuban-cordoba', 'Zuban Córdoba y Asociados', 'https://zubancordoba.com', 'Zuban_Cordoba', null,
   'Online.',
   'Informe nacional mensual + newsletter «Domingo de Datos».',
   'Sitio propio con RSS oficial activo (URL a confirmar antes de automatizar), newsletter, X y medios. Ingesta: carga curada. Evidencia: https://misionesonline.net/2026/12/09/encuesta-que-evalua-la-gestion-de-milei/'),
  ('giacobbe', 'Giacobbe & Asociados', 'https://giacobbeconsultores.com', 'GiacobbeOP', null,
   'Cuestionario por dispositivos móviles; cuotas por género, edad, educación, ingresos y región.',
   'Informe Público mensual.',
   'Sección Investigaciones del sitio, X, Perfil y otros medios. Ingesta: carga curada desde el informe público. Evidencia: https://giacobbeconsultores.com/esp/investigaciones/'),
  ('cb-consultora', 'CB Consultora Opinión Pública', 'https://cbconsultoraop.com', 'CBconsultoraok', null,
   'No usa encuestas presenciales según su director; modo exacto 2026 no confirmado.',
   'Ranking recurrente de gobernadores e intendentes; cadencia mensual no confirmada por la firma.',
   'X, Clarín, Poder Local y medios provinciales. Ingesta: carga manual; útil para gobernadores y PBA. Evidencia: https://poderlocal.com.ar/2026/12/09/nuevo-ranking-de-gobernadores-e-intendentes-sorpresas-en-el-podio-y-kicillof-otra-vez-ultimo/'),
  ('trespuntozero', 'Trespuntozero', null, 'trespuntozero_', null,
   'Modo no confirmado en fuente pública.',
   'Por coyuntura; nacionales y bonaerenses.',
   'Sin sitio propio resolvible al 17/12/2026 (trespuntozero.com es otra empresa). Publica en X y medios. Ingesta: carga manual. Evidencia: https://www.infoplatense.com.ar/encuesta-bonaerense-kicillof-milei-aprobacion-santilli-sucesion-2027-trespuntozero/'),
  ('poliarquia', 'Poliarquía Consultores', 'https://poliarquia.com', null, null,
   'Hace el campo del Índice de Confianza en el Gobierno (ICG) de la UTDT.',
   'Mensual (ICG).',
   'Nota de prensa UTDT, Infobae y otros. Serie mensual larga para calibrar. Evidencia: https://www.infobae.com/politica/2026/11/23/la-confianza-en-el-gobierno-aumento-41-en-noviembre-y-registro-su-segunda-mejora-mensual-consecutiva-segun-la-universidad-di-tella/'),
  ('management-fit', 'Management & Fit', 'https://myfconsultora.com.ar', null, null,
   'Modo no confirmado en fuente pública.',
   'Nacional periódica.',
   'Medios (La Nación, Perfil, Clarín). Su RSS no publica encuestas desde marzo: carga curada. Evidencia: https://periodata.com.ar/nota/12648/el-58-1-desaprueba-la-gestion-de-milei-y-el-54-7-pide-un-cambio-total-segun-management-amp-fit/'),
  ('proyeccion', 'Proyección Consultores', 'https://proyeccionconsultores.com.ar', null, null,
   'CAWI con reclutamiento online por puntos muestrales geolocalizados, mayores de 16.',
   'Mensual: relevamientos del 1 al 9 de cada mes.',
   'Perfil, Clarín, Letra P y otros. Cadencia fija ideal para series. Evidencia: https://www.perfil.com/politica/encuesta-como-cambio-la-imagen-de-milei-y-kicillof-entre-noviembre-y-diciembre-de-cara-a-las-elecciones-2027-aOp674N7ULdH'),
  ('analogias', 'Analogías', 'https://analogiasconsultora.com', null, null,
   'La ficha difundida no informa modo ni margen.',
   'Encuesta Nacional periódica.',
   'Sitio propio con RSS oficial activo (URL a confirmar antes de automatizar), Perfil, Promedio. Ingesta: carga curada. Evidencia: https://promedio.com.ar/nota/analogias-538-optaria-por-un-cambio-de-gobierno-y-305-por-la-continuidad-de-milei-en-2027/'),
  ('opinaia', 'Opinaia', 'https://opinaia.com', null, null,
   'Panel online propio de respondentes (según su sitio).',
   'No confirmada en fuente pública.',
   'La Nación, Infobae. Ingesta: carga manual cuando se difunda ficha. Evidencia: https://www.lanacion.com.ar/politica/como-evoluciono-la-imagen-de-milei-en-sus-tres-anos-de-gobierno-y-como-cambiaron-las-inquietudes-de-nid10122026/')
on conflict (slug) do update set
  name = excluded.name,
  website_url = excluded.website_url,
  x_handle = excluded.x_handle,
  rss_url = coalesce(public.poll_firms.rss_url, excluded.rss_url),
  methodology = excluded.methodology,
  frequency = excluded.frequency,
  notes = excluded.notes,
  updated_at = now();

commit;
