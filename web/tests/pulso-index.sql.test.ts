/**
 * deploy/pulso_index.sql: tablas de encuestas, seed de 11 firmas, idempotencia,
 * RLS (staff sí; cliente y anon no) y carga atómica de una ola. No toca la base real.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), "utf8");
const STAFF = "11111111-1111-4111-8111-111111111111";
const CLIENT = "22222222-2222-4222-8222-222222222222";
let db: PGlite;
let santilli = "";
let zuban = "";

async function asRole<T = Record<string, unknown>>(role: string, sub: string | null, sql: string, params: unknown[] = []) {
  await db.exec("begin");
  try {
    await db.exec("set local role " + role);
    if (sub) await db.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
    return (await db.query<T>(sql, params)).rows;
  } finally {
    await db.exec("rollback");
  }
}

/** Corre fn como staff autenticado y commitea. */
async function asStaff(fn: () => Promise<void>) {
  await db.exec("begin");
  try {
    await db.exec("set local role authenticated");
    await db.query("select set_config('request.jwt.claim.sub', $1, true)", [STAFF]);
    await fn();
    await db.exec("commit");
  } catch (e) {
    await db.exec("rollback");
    throw e;
  }
}

const wave = (over: Record<string, unknown> = {}) => ({
  firm_id: zuban,
  scope: "PBA",
  field_start: "2026-12-01",
  field_end: "2026-12-05",
  published_at: "2026-12-09",
  sample_size: 2000,
  margin_of_error: 2.19,
  methodology: "Online",
  source_url: "https://example.com/ficha",
  notes: null,
  ...over,
});
const results = () => [
  { candidate_id: santilli, subject_name: "Diego Santilli", metric_type: "imagen_positiva", value_pct: 41.5 },
  { candidate_id: null, subject_name: "Indecisos", metric_type: "indecisos", value_pct: 12 },
];
const save = (w: object, r: object) => db.query<{ id: string }>("select public.save_poll_wave($1::jsonb, $2::jsonb) as id", [JSON.stringify(w), JSON.stringify(r)]);

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    create role pulso_collector nologin;
    create schema auth; create table auth.users (id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema public to anon, authenticated, service_role, pulso_collector;
    grant usage on schema auth to anon, authenticated, service_role, pulso_collector;
    grant execute on function auth.uid() to anon, authenticated, service_role, pulso_collector;
  `);
  await db.exec(read("schema.sql"));
  await db.exec(`
    create table public.pulso_staff (user_id uuid primary key);
    grant select on public.pulso_staff to authenticated;
    insert into public.pulso_staff values ('${STAFF}');
    insert into candidates (slug,name,keywords,country) values
      ('diego-santilli','Diego Santilli','{santilli}','AR'),
      ('pedro-sanchez','Pedro Sánchez','{sanchez}','ES');
  `);
  await db.exec(read("deploy/pulso_index.sql"));
  santilli = (await db.query<{ id: string }>("select id from candidates where slug='diego-santilli'")).rows[0].id;
  zuban = (await db.query<{ id: string }>("select id from poll_firms where slug='zuban-cordoba'")).rows[0].id;
});

describe("pulso_index.sql", () => {
  it("carga las 11 encuestadoras verificadas, sin olas ni resultados inventados", async () => {
    const rows = (await db.query<{ slug: string; website_url: string | null; enabled: boolean }>("select slug, website_url, enabled from poll_firms order by slug")).rows;
    expect(rows.map((r) => r.slug)).toEqual([
      "analogias", "atlasintel", "cb-consultora", "giacobbe", "management-fit", "opina-argentina",
      "opinaia", "poliarquia", "proyeccion", "trespuntozero", "zuban-cordoba",
    ]);
    expect(rows.every((r) => r.enabled)).toBe(true);
    expect(rows.find((r) => r.slug === "trespuntozero")?.website_url).toBeNull();
    expect(rows.find((r) => r.slug === "atlasintel")?.website_url).toBe("https://atlasintel.org");
    const counts = (await db.query<{ w: number; r: number }>("select (select count(*)::int from poll_waves) as w, (select count(*)::int from poll_results) as r")).rows[0];
    expect(counts).toEqual({ w: 0, r: 0 });
  });

  it("es idempotente y respeta una firma apagada a mano", async () => {
    await db.exec("update poll_firms set enabled = false where slug = 'opinaia'");
    await db.exec(read("deploy/pulso_index.sql"));
    expect((await db.query<{ n: number }>("select count(*)::int as n from poll_firms")).rows[0].n).toBe(11);
    expect((await db.query<{ enabled: boolean }>("select enabled from poll_firms where slug='opinaia'")).rows[0].enabled).toBe(false);
    await db.exec("update poll_firms set enabled = true where slug = 'opinaia'");
  });

  it("crea los índices pedidos", async () => {
    const idx = (await db.query<{ indexname: string; indexdef: string }>(
      "select indexname, indexdef from pg_indexes where tablename in ('poll_waves','poll_results')",
    )).rows;
    const names = idx.map((i) => i.indexname);
    expect(names).toEqual(expect.arrayContaining(["poll_waves_firm_field_end_idx", "poll_results_candidate_wave_idx", "poll_results_wave_subject_metric_key"]));
    expect(idx.find((i) => i.indexname === "poll_waves_firm_field_end_idx")?.indexdef).toMatch(/firm_id, field_end DESC/);
  });

  it("RLS forzado en las 3 tablas", async () => {
    const rows = (await db.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "select relrowsecurity, relforcerowsecurity from pg_class where relname in ('poll_firms','poll_waves','poll_results')",
    )).rows;
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
  });

  it("staff carga una ola con resultados; cliente, anon y colector no ven ni escriben", async () => {
    await asStaff(async () => {
      const id = (await save(wave(), results())).rows[0].id;
      const saved = (await db.query<{ n: number; by: string }>(
        "select (select count(*)::int from poll_results where wave_id = $1) as n, (select created_by::text from poll_waves where id = $1) as by",
        [id],
      )).rows[0];
      expect(saved).toEqual({ n: 2, by: STAFF });
      expect((await db.query<{ n: number }>("select count(*)::int as n from poll_firms")).rows[0].n).toBe(11);
    });
    expect(await asRole("authenticated", CLIENT, "select count(*)::int as n from poll_waves")).toEqual([{ n: 0 }]);
    expect(await asRole("authenticated", CLIENT, "select count(*)::int as n from poll_results")).toEqual([{ n: 0 }]);
    expect(await asRole("authenticated", CLIENT, "select count(*)::int as n from poll_firms")).toEqual([{ n: 0 }]);
    await expect(
      asRole("authenticated", CLIENT, "select public.save_poll_wave($1::jsonb, $2::jsonb)", [JSON.stringify(wave({ scope: "AR" })), JSON.stringify(results())]),
    ).rejects.toThrow(/row-level security/);
    expect(await asRole("authenticated", CLIENT, "delete from poll_waves returning id")).toEqual([]);
    for (const t of ["poll_firms", "poll_waves", "poll_results"]) {
      await expect(asRole("anon", null, "select 1 from " + t)).rejects.toThrow(/permission denied/);
      await expect(asRole("pulso_collector", null, "select 1 from " + t)).rejects.toThrow(/permission denied/);
    }
    await expect(asRole("anon", null, "select public.save_poll_wave('{}'::jsonb, '[]'::jsonb)")).rejects.toThrow(/permission denied/);
    expect(await asRole("service_role", null, "select count(*)::int as n from poll_results")).toEqual([{ n: 2 }]);
  });

  it("staff corrige una ola (reemplaza resultados), la borra en cascada y no puede borrar firmas", async () => {
    const id = (await db.query<{ id: string }>("select id from poll_waves limit 1")).rows[0].id;
    await asStaff(async () => {
      await save(wave({ id, sample_size: 2100 }), [{ candidate_id: santilli, subject_name: "Diego Santilli", metric_type: "imagen_positiva", value_pct: 43 }]);
      const r = (await db.query<{ n: number; v: string; ss: number }>(
        "select count(*)::int as n, max(value_pct)::text as v, (select sample_size from poll_waves where id=$1) as ss from poll_results where wave_id=$1",
        [id],
      )).rows[0];
      expect(r).toEqual({ n: 1, v: "43.00", ss: 2100 });
    });
    await expect(asRole("authenticated", STAFF, "delete from poll_firms where slug='opinaia'")).rejects.toThrow(/permission denied/);
    await asStaff(async () => {
      expect((await db.query("delete from poll_waves where id=$1 returning id", [id])).rows).toHaveLength(1);
    });
    expect((await db.query<{ n: number }>("select count(*)::int as n from poll_results")).rows[0].n).toBe(0);
  });

  it("valida datos: fechas, rango 0–100, métricas, duplicados y ola sin resultados", async () => {
    await expect(save(wave({ field_end: "2026-11-30" }), results())).rejects.toThrow();
    await expect(save(wave(), [{ subject_name: "X", metric_type: "imagen_positiva", value_pct: 101 }])).rejects.toThrow();
    await expect(save(wave(), [{ subject_name: "X", metric_type: "aprobacion", value_pct: 10 }])).rejects.toThrow();
    await expect(save(wave(), [])).rejects.toThrow(/poll_wave_without_results/);
    await expect(save(wave(), [
      { subject_name: "Diego Santilli", metric_type: "imagen_positiva", value_pct: 10 },
      { subject_name: " diego santilli ", metric_type: "imagen_positiva", value_pct: 11 },
    ])).rejects.toThrow(/duplicate key/);
    await save(wave(), results());
    await expect(save(wave(), results())).rejects.toThrow(/duplicate key/);
    await expect(save(wave({ id: "00000000-0000-4000-8000-000000000000" }), results())).rejects.toThrow(/poll_wave_not_found/);
    // Ningún intento fallido dejó olas a medias.
    expect((await db.query<{ n: number }>("select count(*)::int as n from poll_waves")).rows[0].n).toBe(1);
  });

  it("borrar un candidato deja el resultado con candidate_id null (no se pierde la ola)", async () => {
    await db.exec("delete from candidates where slug='diego-santilli'");
    const r = (await db.query<{ n: number; nulls: number }>("select count(*)::int as n, count(*) filter (where candidate_id is null)::int as nulls from poll_results")).rows[0];
    expect(r).toEqual({ n: 2, nulls: 2 }); // Santilli queda en null; Indecisos ya lo era
  });
});
