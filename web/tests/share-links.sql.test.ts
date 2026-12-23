/**
 * Prueba deploy/share_links.sql en Postgres embebido (PGlite): links
 * tokenizados sin login, solo lectura y de un solo candidato.
 */
import { PGlite } from "@electric-sql/pglite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { isShareTokenFormat, shareCookieOptions } from "@/lib/share";
import { isSharePath, shareCookieAllows } from "@/lib/supabase/proxy";

const root = new URL("../../", import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), "utf8");

const ATAUCHE = "d62f1cd4-eaf9-4bc2-823f-b809f1fa57be";
const SANTILLI = "a54c38da-1250-413e-98c0-c8dbdc33e90e";
const RIVAL = "2c4f83ed-f2bd-4afe-89a3-fa6263cc5b7e";

const VALID = "v".repeat(20) + "_valid-token-0123456789abcdef";
const EXPIRED = "e".repeat(20) + "_expired-token-0123456789abcdef";
const REVOKED = "r".repeat(20) + "_revoked-token-0123456789abcdef";
const BOGUS = "b".repeat(43);

const hash = (t: string) => createHash("sha256").update(t).digest("hex");

const OWN_TABLES = [
  "topics", "source_runs", "candidate_sources", "suspicious_accounts", "ai_answers", "meta_ads",
  "meta_ads_settings", "meta_ad_classifications", "google_ads", "google_ads_settings",
  "wikipedia_pageviews", "wikipedia_pageview_settings", "crisis_alerts", "crisis_briefs",
  "daily_briefs", "inconsistency_alerts", "inconsistency_scans", "custom_topics",
  "custom_topic_summaries", "custom_topic_classifications",
];

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    create table candidates (id uuid primary key, slug text unique, name text, country text, created_at timestamptz default now(), keywords text[]);
    create table candidate_rivals (candidate_id uuid, rival_id uuid, level text, created_at timestamptz default now(), created_by uuid);
    create table mentions (id serial primary key, candidate_id uuid, source text, title text);
    alter table candidates enable row level security;
    alter table candidate_rivals enable row level security;
    alter table mentions enable row level security;
  `);
  for (const t of OWN_TABLES) {
    await db.exec(`create table ${t} (id serial primary key, candidate_id uuid, source text, note text, run_kind text, started_at timestamptz, finished_at timestamptz, status text, items_found int, items_new int, error text, enabled boolean, interval_seconds int, last_attempt_at timestamptz, last_success_at timestamptz, next_run_at timestamptz, collection_started_at timestamptz, baseline_started_at timestamptz, requested_since timestamptz, earliest_observed_at timestamptz, latest_observed_at timestamptz, coverage_status text, coverage_from timestamptz, coverage_to timestamptz, updated_at timestamptz);
      alter table ${t} enable row level security;`);
  }
  await db.exec(`
    create view suspicious_accounts_web with (security_invoker = true) as
      select s.*, c.slug as candidate_slug from suspicious_accounts s join candidates c on c.id = s.candidate_id;
    insert into candidates (id, slug, name, country, keywords) values
      ('${ATAUCHE}', 'ezequiel-atauche', 'Ezequiel Atauche', 'AR', null),
      ('${SANTILLI}', 'diego-santilli', 'Diego Santilli', 'AR', null),
      ('${RIVAL}', 'axel-kicillof', 'Axel Kicillof', 'AR', null);
    insert into candidate_rivals (candidate_id, rival_id, level) values ('${ATAUCHE}', '${RIVAL}', 'completo');
    insert into mentions (candidate_id, source, title) values
      ('${ATAUCHE}', 'google_news', 'a1'), ('${ATAUCHE}', 'x', 'a2'),
      ('${SANTILLI}', 'google_news', 's1'), ('${RIVAL}', 'google_news', 'k1');
  `);
  for (const t of OWN_TABLES) {
    await db.exec(`insert into ${t} (candidate_id, source) values ('${ATAUCHE}', 'google_news'), ('${SANTILLI}', 'google_news');`);
  }
  await db.exec(read("deploy/share_links.sql"));
  await db.exec(read("deploy/share_links.sql")); // idempotente
  await db.exec(`
    insert into candidate_share_links (token_hash, candidate_id, label, expires_at) values
      ('${hash(VALID)}', '${ATAUCHE}', 'ok', now() + interval '14 days'),
      ('${hash(EXPIRED)}', '${ATAUCHE}', 'vencido', now() - interval '1 minute');
    insert into candidate_share_links (token_hash, candidate_id, label, expires_at, revoked_at) values
      ('${hash(REVOKED)}', '${ATAUCHE}', 'revocado', now() + interval '14 days', now());
  `);
});

async function asAnon<T = Record<string, unknown>>(token: string | null, sql: string): Promise<T[] | "DENIED"> {
  await db.exec("reset role;");
  const headers = token === null ? "{}" : JSON.stringify({ "x-pulso-share": token });
  await db.query("select set_config('request.headers', $1, false)", [headers]);
  await db.exec("set role anon;");
  try {
    return (await db.query<T>(sql)).rows;
  } catch {
    return "DENIED";
  } finally {
    await db.exec("reset role");
  }
}

describe("share links: helpers", () => {
  it("valida el formato del token", () => {
    expect(isShareTokenFormat(VALID)).toBe(true);
    expect(isShareTokenFormat("corto")).toBe(false);
    expect(isShareTokenFormat("../../etc")).toBe(false);
    expect(isShareTokenFormat(null)).toBe(false);
    expect(isShareTokenFormat("a".repeat(129))).toBe(false);
  });

  it("sin sesión, la cookie de share solo habilita /c/* y el inicio", () => {
    expect(isSharePath("/s/" + VALID)).toBe(true);
    expect(isSharePath("/c/x")).toBe(false);
    expect(shareCookieAllows("/c/ezequiel-atauche/menciones", VALID)).toBe(true);
    expect(shareCookieAllows("/", VALID)).toBe(true);
    expect(shareCookieAllows("/admin/gasto", VALID)).toBe(false);
    expect(shareCookieAllows("/c/ezequiel-atauche", undefined)).toBe(false);
    expect(shareCookieAllows("/c/ezequiel-atauche", "malo")).toBe(false);
  });

  it("la cookie vence junto con el link", () => {
    const inTwoDays = new Date(Date.now() + 2 * 86400000).toISOString();
    const o = shareCookieOptions(inTwoDays, true);
    expect(o.httpOnly).toBe(true);
    expect(o.maxAge).toBeGreaterThan(2 * 86400 - 60);
    expect(o.maxAge).toBeLessThanOrEqual(2 * 86400);
  });
});

describe("share_links.sql", () => {
  it("nadie lee la tabla de links directamente", async () => {
    expect(await asAnon(VALID, "select * from candidate_share_links")).toBe("DENIED");
    await db.exec("set role authenticated");
    await expect(db.query("select * from candidate_share_links")).rejects.toThrow();
    await db.exec("reset role");
  });

  it("resuelve solo tokens vigentes", async () => {
    const res = async (t: string) => (await db.query("select slug from pulso_share_resolve($1)", [t])).rows;
    expect(await res(VALID)).toEqual([{ slug: "ezequiel-atauche" }]);
    expect(await res(EXPIRED)).toEqual([]);
    expect(await res(REVOKED)).toEqual([]);
    expect(await res(BOGUS)).toEqual([]);
    expect(await res("' or 1=1 --")).toEqual([]);
  });

  it("anon sin token no ve nada", async () => {
    expect(await asAnon(null, "select id from candidates")).toEqual([]);
    expect(await asAnon(null, "select id from mentions")).toEqual([]);
  });

  it("token válido: solo su candidato (y el nombre de sus rivales), nunca otro", async () => {
    const c = (await asAnon(VALID, "select slug from candidates order by slug")) as { slug: string }[];
    expect(c.map((r) => r.slug)).toEqual(["axel-kicillof", "ezequiel-atauche"]);
    const m = (await asAnon(VALID, "select title from mentions order by title")) as { title: string }[];
    expect(m.map((r) => r.title)).toEqual(["a1", "a2", "k1"]);
    expect(await asAnon(VALID, "select id from candidates where slug = 'diego-santilli'")).toEqual([]);
    for (const t of OWN_TABLES) {
      const rows = (await asAnon(VALID, `select candidate_id from ${t}`)) as { candidate_id: string }[];
      expect(rows.map((r) => r.candidate_id), t).toEqual([ATAUCHE]);
    }
    const v = (await asAnon(VALID, "select candidate_slug from suspicious_accounts_web")) as { candidate_slug: string }[];
    expect(v.map((r) => r.candidate_slug)).toEqual(["ezequiel-atauche"]);
  });

  it("tokens vencidos, revocados o falsos no ven nada", async () => {
    for (const t of [EXPIRED, REVOKED, BOGUS]) {
      expect(await asAnon(t, "select id from candidates"), t).toEqual([]);
      expect(await asAnon(t, "select id from mentions"), t).toEqual([]);
    }
  });

  it("no expone columnas sensibles ni permite escribir", async () => {
    expect(await asAnon(VALID, "select keywords from candidates")).toBe("DENIED");
    expect(await asAnon(VALID, "update mentions set title = 'x'")).toBe("DENIED");
    expect(await asAnon(VALID, "delete from mentions")).toBe("DENIED");
    expect(await asAnon(VALID, "insert into mentions (candidate_id) values ('" + ATAUCHE + "')")).toBe("DENIED");
    expect(await asAnon(VALID, "update crisis_alerts set note = 'x'")).toBe("DENIED");
  });

  it("revocar corta el acceso en el acto", async () => {
    await db.exec(`update candidate_share_links set revoked_at = now() where token_hash = '${hash(VALID)}'`);
    expect(await asAnon(VALID, "select id from mentions")).toEqual([]);
    expect((await db.query("select slug from pulso_share_resolve($1)", [VALID])).rows).toEqual([]);
  });
});
