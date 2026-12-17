/**
 * deploy/youtube_channels.sql: tabla curada, RLS, seed idempotente y backfill.
 * No toca la base real.
 */
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), "utf8");
const STAFF = "11111111-1111-4111-8111-111111111111";
const CLIENT = "22222222-2222-4222-8222-222222222222";
const OLGA = "UC7mJ2EDXFomeDIRFu5FtEbA";
const TRECE = "UC0DM_mHV2u6dj8ig51GkQwg";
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

async function asRole(role: string, sub: string | null, sql: string) {
  await db.exec("begin");
  try {
    await db.exec(`set local role ${role}`);
    if (sub) await db.query("select set_config('request.jwt.claim.sub', $1, true)", [sub]);
    return (await db.query<Record<string, unknown>>(sql)).rows;
  } finally {
    await db.exec("rollback");
  }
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
    grant select on public.pulso_staff to authenticated;
    insert into public.pulso_staff values ('${STAFF}');
    insert into candidates (slug,name,keywords,country) values
      ('diego-santilli','Diego Santilli','{santilli}','AR'),
      ('pedro-sanchez','Pedro Sánchez','{sanchez}','ES');
  `);
  await ins("diego-santilli", "olgaVid", OLGA, { view_count: 10 });
  await ins("diego-santilli", "olgaCom", "UCvecino0000000000000000", { video_id: "olgaVid" });
  await ins("diego-santilli", "treceVid", TRECE, {});
  await ins("diego-santilli", "reportVid", "UCzzzzzzzzzzzzzzzzzzzzzz", {});
  await ins("diego-santilli", "reportCom", "UCvecino0000000000000000", { video_id: "reportVid" });
  await ins("pedro-sanchez", "esVid", "UCeeeeeeeeeeeeeeeeeeeeee", {});
  await db.exec(read("deploy/youtube_channels.sql"));
});

describe("youtube_channels.sql", () => {
  it("carga 16 canales verificados (15 activos) con uploads UU…", async () => {
    const rows = (await db.query<{ category: string; enabled: boolean; ok: boolean }>(
      "select category, enabled, uploads_playlist_id = 'UU' || substr(channel_id, 3) as ok from youtube_channels",
    )).rows;
    expect(rows).toHaveLength(16);
    expect(rows.filter((r) => r.enabled)).toHaveLength(15);
    expect(rows.every((r) => r.ok)).toBe(true);
    expect(rows.filter((r) => r.category === "streaming")).toHaveLength(8);
    expect(rows.filter((r) => r.category === "tv")).toHaveLength(8);
  });

  it("marca videos por canal y comentarios por su video padre; no toca el resto", async () => {
    const rows = (await db.query<{ source_item_id: string; cat: string | null }>(
      "select source_item_id, metrics->>'channel_category' as cat from mentions order by source_item_id",
    )).rows;
    expect(Object.fromEntries(rows.map((r) => [r.source_item_id, r.cat]))).toEqual({
      esVid: null, olgaCom: "streaming", olgaVid: "streaming", reportCom: null, reportVid: null, treceVid: "tv",
    });
    const kept = (await db.query<{ v: number }>("select (metrics->>'view_count')::int as v from mentions where source_item_id='olgaVid'")).rows;
    expect(kept[0].v).toBe(10);
  });

  it("es idempotente y respeta un canal apagado a mano", async () => {
    await db.exec(`update youtube_channels set enabled = false where channel_id = '${TRECE}'`);
    await db.exec(read("deploy/youtube_channels.sql"));
    const n = (await db.query<{ n: number }>("select count(*)::int as n from youtube_channels")).rows[0].n;
    expect(n).toBe(16);
    const trece = (await db.query<{ enabled: boolean }>(`select enabled from youtube_channels where channel_id='${TRECE}'`)).rows[0];
    expect(trece.enabled).toBe(false);
    const cats = (await db.query<{ n: number }>("select count(*)::int as n from mentions where metrics ? 'channel_category'")).rows[0].n;
    expect(cats).toBe(3);
  });

  it("RLS: el colector y el staff leen; un cliente y anon no", async () => {
    expect(await asRole("pulso_collector", null, "select count(*)::int as n from youtube_channels")).toEqual([{ n: 16 }]);
    expect(await asRole("authenticated", STAFF, "select count(*)::int as n from youtube_channels")).toEqual([{ n: 16 }]);
    expect(await asRole("authenticated", CLIENT, "select count(*)::int as n from youtube_channels")).toEqual([{ n: 0 }]);
    await expect(asRole("anon", null, "select 1 from youtube_channels")).rejects.toThrow(/permission denied/);
    await expect(asRole("pulso_collector", null, "update youtube_channels set enabled = true")).rejects.toThrow(/permission denied/);
    await expect(asRole("authenticated", STAFF, "insert into youtube_channels (channel_id,name,category) values ('UC" + "a".repeat(22) + "','x','tv')")).rejects.toThrow(/permission denied/);
  });

  it("rechaza IDs y categorías inválidas", async () => {
    await expect(db.exec("insert into youtube_channels (channel_id,name,category) values ('nope','x','tv')")).rejects.toThrow();
    await expect(db.exec("insert into youtube_channels (channel_id,name,category) values ('UC" + "b".repeat(22) + "','x','podcast')")).rejects.toThrow();
  });
});
