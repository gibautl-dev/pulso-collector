/**
 * deploy/youtube_channels_radio_diarios.sql sobre deploy/youtube_channels.sql:
 * CHECK ampliado, seed de radios y diarios idempotente y backfill de 'radio' y 'diario'.
 * No toca la base real.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), "utf8");
const MITRE = "UCYvINPByAdCcpA0sWrF3I_w";
const DESTAPE = "UC5wAqJ9NF0fpGH9dVf3h6HA";
const PERFIL = "UCl6L85YuyK4rVn5NI--dHUw";
const LANACION = "UCba3hpU7EFBSk817y9qZkiA";
const DESTAPE_RADIO_VIEJO = "UCnY_jfvxDioFt5nmdP4jF7A";
const OLGA = "UC7mJ2EDXFomeDIRFu5FtEbA";
let db: PGlite;
let n = 0;
const hash = () => (++n).toString(16).padStart(64, "0");

async function ins(slug: string, sourceItem: string, handle: string | null, metrics: object) {
  await db.query(
    `insert into mentions (candidate_id,source,source_item_id,url,url_hash,title,author_handle,published_at,metrics)
     select id,'youtube',$2,$3,$4,'t',$5,now(),$6::jsonb from candidates where slug=$1`,
    [slug, sourceItem, `https://www.youtube.com/watch?v=${sourceItem}`, hash(), handle, JSON.stringify(metrics)],
  );
}

async function cats() {
  const rows = (await db.query<{ source_item_id: string; cat: string | null }>(
    "select source_item_id, metrics->>'channel_category' as cat from mentions order by source_item_id",
  )).rows;
  return Object.fromEntries(rows.map((r) => [r.source_item_id, r.cat]));
}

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
    insert into candidates (slug,name,keywords,country) values
      ('diego-santilli','Diego Santilli','{santilli}','AR'),
      ('pedro-sanchez','Pedro Sánchez','{sanchez}','ES');
  `);
  await ins("diego-santilli", "olgaVid", OLGA, {});
  await ins("diego-santilli", "mitreVid", MITRE, { view_count: 7 });
  await ins("diego-santilli", "mitreCom", "UCvecino0000000000000000", { video_id: "mitreVid" });
  await ins("diego-santilli", "destapeVid", DESTAPE, {});
  await ins("diego-santilli", "viejoVid", DESTAPE_RADIO_VIEJO, {});
  await ins("diego-santilli", "perfilVid", PERFIL, {});
  await ins("diego-santilli", "perfilCom", "UCvecino0000000000000000", { video_id: "perfilVid" });
  await ins("diego-santilli", "nacionVid", LANACION, {});
  await ins("pedro-sanchez", "esVid", "UCeeeeeeeeeeeeeeeeeeeeee", {});
  await db.exec(read("deploy/youtube_channels.sql"));
});

describe("youtube_channels_radio_diarios.sql", () => {
  it("antes de la migración, 'radio' y 'diario' no son categorías válidas", async () => {
    await expect(db.exec("insert into youtube_channels (channel_id,name,category) values ('UC" + "r".repeat(22) + "','x','radio')")).rejects.toThrow();
    await expect(db.exec("insert into youtube_channels (channel_id,name,category) values ('UC" + "d".repeat(22) + "','x','diario')")).rejects.toThrow();
  });

  it("amplía el CHECK y carga 9 radios (8 activas) y 7 diarios sin tocar Streamings ni TV", async () => {
    await db.exec(read("deploy/youtube_channels_radio_diarios.sql"));
    const rows = (await db.query<{ category: string; enabled: boolean; ok: boolean }>(
      "select category, enabled, uploads_playlist_id = 'UU' || substr(channel_id, 3) as ok from youtube_channels",
    )).rows;
    expect(rows).toHaveLength(32);
    expect(rows.every((r) => r.ok)).toBe(true);
    expect(rows.filter((r) => r.category === "radio")).toHaveLength(9);
    expect(rows.filter((r) => r.category === "radio" && r.enabled)).toHaveLength(8);
    expect(rows.filter((r) => r.category === "diario" && r.enabled)).toHaveLength(7);
    expect(rows.filter((r) => r.category === "streaming" && r.enabled)).toHaveLength(7);
    expect(rows.filter((r) => r.category === "tv" && r.enabled)).toHaveLength(8);
    await expect(db.exec("insert into youtube_channels (channel_id,name,category) values ('UC" + "p".repeat(22) + "','x','podcast')")).rejects.toThrow();
  });

  it("marca videos de radio y diarios y sus comentarios; respeta lo ya marcado y los canales apagados", async () => {
    expect(await cats()).toEqual({
      destapeVid: "diario", esVid: null, mitreCom: "radio", mitreVid: "radio", nacionVid: "tv",
      olgaVid: "streaming", perfilCom: "diario", perfilVid: "diario", viejoVid: null,
    });
    const kept = (await db.query<{ v: number }>("select (metrics->>'view_count')::int as v from mentions where source_item_id='mitreVid'")).rows;
    expect(kept[0].v).toBe(7);
  });

  it("es idempotente y no reactiva una radio apagada a mano", async () => {
    await db.exec(`update youtube_channels set enabled = false where channel_id = '${MITRE}'`);
    await db.exec(read("deploy/youtube_channels_radio_diarios.sql"));
    await db.exec(read("deploy/youtube_channels.sql"));
    const n = (await db.query<{ n: number }>("select count(*)::int as n from youtube_channels")).rows[0].n;
    expect(n).toBe(32);
    const mitre = (await db.query<{ enabled: boolean }>(`select enabled from youtube_channels where channel_id='${MITRE}'`)).rows[0];
    expect(mitre.enabled).toBe(false);
    const marked = (await db.query<{ n: number }>("select count(*)::int as n from mentions where metrics->>'channel_category' = 'radio'")).rows[0].n;
    expect(marked).toBe(2);
    const diarios = (await db.query<{ n: number }>("select count(*)::int as n from mentions where metrics->>'channel_category' = 'diario'")).rows[0].n;
    expect(diarios).toBe(3);
    const ln = (await db.query<{ category: string }>(`select category from youtube_channels where channel_id='${LANACION}'`)).rows[0];
    expect(ln.category).toBe("tv");
  });
});
