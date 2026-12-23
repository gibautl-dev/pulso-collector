import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { SpendReport } from "@/lib/spend";
import { createClient } from "@/lib/supabase/server";
import { NEGATIVE_TONES } from "@/lib/labels";
import { dateBounds, type MentionFilters } from "@/lib/filters";
import { isChannelCategory } from "@/lib/youtube";
import type { AiAnswer, Candidate, CandidateRival, CandidateSource, CrisisAlert, CrisisBrief, CrisisStatus, Mention, MetaAd, MetaAdsSettings, GoogleAd, GoogleAdsSettings, WikipediaPageview, WikipediaPageviewSettings, PendingCandidate, PendingCandidateSource, RecordedDailyCost, RivalLevel, RivalSuggestion, RivalSuggestionOrigin, RivalSuggestionRun, SourceRun, SuspiciousAccount, SuspiciousFilters, SuspiciousStatus, Topic, CustomTopic, CustomTopicSummary, CustomTopicSummaryStatus, DailyBrief, InconsistencyAlert, InconsistencyScan, ResponseSimulation, ResponseSimulationFinish, AssistantQuestion, AssistantQuota, AssistantRunRecord } from "@/lib/types";
import type { SimulatorLimits } from "@/lib/response-simulator";
import { isRivalLevel } from "@/lib/types";
import { hasDuplicatePending, slugifyName } from "@/lib/rival-suggest";
import { asCitations, asStringList } from "@/lib/ai-visibility";
import { normalizeMetaAd } from "@/lib/meta-ads";
import type { MentionPage, PulsoRepo } from "./repo";
import type { IndexMention } from "@/lib/pulso-index";
import type { PollFirm, PollWave, PollWaveInput } from "@/lib/polls";

// Columnas explícitas: nunca pedimos settings/cursor de candidate_sources
// (pueden contener URLs privadas) ni nada que la app no muestre.
const MENTION_COLS =
  "id,candidate_id,source,url,title,content,author,author_handle,outlet,published_at,collected_at,account_relation,tone,tone_reason,tone_confidence,target,topic_id,relevance,classified_at,classification_model,classification_prompt_version,metrics";
const MENTION_LIST_COLS =
  "id,candidate_id,source,url,title,outlet,published_at,collected_at,account_relation,tone,tone_confidence,target,topic_id,relevance,classified_at,content,author,author_handle,tone_reason,classification_model,classification_prompt_version,metrics";
const SOURCE_COLS =
  "candidate_id,source,enabled,interval_seconds,last_attempt_at,last_success_at,collection_started_at,earliest_observed_at,latest_observed_at,coverage_status";
const RUN_COLS = "id,candidate_id,source,run_kind,started_at,finished_at,status,items_found,items_new,error";
const META_AD_COLS =
  "id,candidate_id,ad_id,page_id,page_name,bylines,publisher_platforms,currency,spend_lower,spend_upper,impressions_lower,impressions_upper,ad_creative_bodies,ad_creative_link_titles,ad_snapshot_url,ad_creation_time,ad_delivery_start_time,ad_delivery_stop_time,fetched_at,fetched_on";
const SUSPICIOUS_COLS =
  "id,candidate_id,platform,account_key,handle,display_name,profile_url,score,signals,mention_count,first_seen_at,last_seen_at,account_created_at,status,status_note,status_updated_at,detected_at";



function asSuggestionRun(row: {
  id: string;
  candidate_id: string;
  prompt_version: string;
  model?: string | null;
  suggestions?: unknown;
  cost_usd?: number | string | null;
  usage?: Record<string, unknown> | null;
  created_at: string;
  origin?: RivalSuggestionOrigin | null;
  note?: string | null;
}): RivalSuggestionRun {
  const suggestions = Array.isArray(row.suggestions) ? (row.suggestions as RivalSuggestion[]) : [];
  const cost = row.cost_usd == null || row.cost_usd === "" ? null : Number(row.cost_usd);
  return {
    id: row.id,
    candidate_id: row.candidate_id,
    prompt_version: row.prompt_version,
    model: row.model ?? null,
    suggestions,
    cost_usd: cost != null && Number.isFinite(cost) ? cost : null,
    usage: row.usage ?? null,
    created_at: row.created_at,
    origin: row.origin === "fixture_example" ? "fixture_example" : "ai",
    note: row.note ?? null,
  };
}

const SIMULATION_COLS =
  "id,candidate_id,user_id,draft,status,output,context,model,prompt_version,reserved_usd,cost_usd,error,origin,created_at,finished_at";

function asSimulation(row: Record<string, unknown>): ResponseSimulation {
  const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
  const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  return {
    id: String(row.id),
    candidate_id: String(row.candidate_id),
    user_id: String(row.user_id),
    draft: String(row.draft ?? ""),
    status: row.status === "ok" || row.status === "error" ? row.status : "running",
    output: obj(row.output),
    context: obj(row.context),
    model: (row.model as string | null) ?? null,
    prompt_version: (row.prompt_version as string | null) ?? null,
    reserved_usd: num(row.reserved_usd) ?? 0,
    cost_usd: num(row.cost_usd),
    error: (row.error as string | null) ?? null,
    origin: row.origin === "fixture_example" ? "fixture_example" : "ai",
    created_at: String(row.created_at),
    finished_at: (row.finished_at as string | null) ?? null,
  };
}

function isMissingRelation(error: { message?: string; code?: string } | null): boolean {
  if (!error) return false;
  const code = error.code ?? "";
  const msg = (error.message ?? "").toLowerCase();
  return code === "42P01" || code === "PGRST205" || msg.includes("does not exist") || msg.includes("could not find the table");
}
function check<T>(res: { data: T | null; error: { message: string } | null }, what: string): T {
  if (res.error) throw new Error(`Error leyendo ${what}: ${res.error.message}`);
  return res.data as T;
}

export class SupabaseRepo implements PulsoRepo {
  readonly mode = "supabase" as const;
  private constructor(private readonly db: SupabaseClient) {}

  static async create(): Promise<SupabaseRepo> {
    return new SupabaseRepo(await createClient());
  }

  /** Para tests de humo: usar un cliente ya armado. */
  static fromClient(db: SupabaseClient): SupabaseRepo {
    return new SupabaseRepo(db);
  }

  async listCandidates() {
    const res = await this.db.from("candidates").select("id,slug,name,country").order("name");
    if (res.error && /country/i.test(res.error.message + (res.error.details ?? ""))) {
      return check<Candidate[]>(
        await this.db.from("candidates").select("id,slug,name").order("name"),
        "candidatos",
      );
    }
    return check<Candidate[]>(res, "candidatos");
  }
  async getCandidate(slug: string) {
    const res = await this.db.from("candidates").select("id,slug,name,country").eq("slug", slug).maybeSingle();
    if (res.error && /country/i.test(res.error.message + (res.error.details ?? ""))) {
      return check<Candidate | null>(
        await this.db.from("candidates").select("id,slug,name").eq("slug", slug).maybeSingle(),
        "candidato",
      );
    }
    return check<Candidate | null>(res, "candidato");
  }
  async listTopics(candidateId: string) {
    return check<Topic[]>(
      await this.db.from("topics").select("id,candidate_id,label").eq("candidate_id", candidateId).order("label"),
      "temas",
    );
  }
  async mentionsSince(candidateId: string, sinceIso: string) {
    // v1: agregamos en el servidor de la app; el volumen actual es chico.
    // Con más volumen, pasar a vistas/RPC con security_invoker.
    return check<Mention[]>(
      await this.db
        .from("mentions")
        .select(MENTION_COLS)
        .eq("candidate_id", candidateId)
        .gte("published_at", sinceIso)
        .order("published_at", { ascending: false })
        .limit(5000),
      "menciones",
    );
  }
  async searchMentions(candidateId: string, f: MentionFilters, pageSize: number): Promise<MentionPage> {
    let q = this.db
      .from("mentions")
      .select(MENTION_LIST_COLS, { count: "exact" })
      .eq("candidate_id", candidateId);
    if (f.tone === "pendiente") q = q.is("tone", null);
    else if (f.tone === "negativas") q = q.in("tone", NEGATIVE_TONES);
    else if (f.tone) q = q.eq("tone", f.tone);
    if (f.target) q = q.eq("target", f.target);
    if (f.topic) q = q.eq("topic_id", f.topic);
    if (isChannelCategory(f.source)) {
      q = q.eq("source", "youtube").eq("metrics->>channel_category", f.source);
    } else if (f.source) q = q.eq("source", f.source);
    if (f.relevance) q = q.eq("relevance", f.relevance);
    const { gte, lt } = dateBounds(f);
    if (gte) q = q.gte("published_at", gte);
    if (lt) q = q.lt("published_at", lt);
    if (f.q) q = q.or(`title.ilike."*${f.q}*",content.ilike."*${f.q}*"`); // f.q ya sanitizado
    const from = (f.page - 1) * pageSize;
    const res = await q.order("published_at", { ascending: false }).range(from, from + pageSize - 1);
    if (res.error) throw new Error(`Error leyendo menciones: ${res.error.message}`);
    return { items: (res.data ?? []) as unknown as Mention[], total: res.count ?? 0 };
  }
  async getMention(candidateId: string, id: string) {
    return check<Mention | null>(
      await this.db.from("mentions").select(MENTION_COLS).eq("candidate_id", candidateId).eq("id", id).maybeSingle(),
      "mención",
    );
  }
  async listSourceRuns(candidateId: string, limit: number) {
    return check<SourceRun[]>(
      await this.db
        .from("source_runs")
        .select(RUN_COLS)
        .eq("candidate_id", candidateId)
        .order("started_at", { ascending: false })
        .limit(limit),
      "corridas",
    );
  }
  async firstCollectedBySource(candidateId: string, sources: readonly string[]) {
    // Una consulta mínima por fuente; RLS decide qué menciones del rival se ven.
    const rows = await Promise.all(
      sources.map(async (source) => {
        const res = await this.db
          .from("mentions")
          .select("collected_at")
          .eq("candidate_id", candidateId)
          .eq("source", source)
          .order("collected_at", { ascending: true })
          .limit(1);
        const data = check<{ collected_at: string }[]>(res, "cobertura");
        return [source, data[0]?.collected_at ?? null] as const;
      }),
    );
    return Object.fromEntries(rows);
  }
  async listCandidateSources(candidateId: string) {
    return check<CandidateSource[]>(
      await this.db.from("candidate_sources").select(SOURCE_COLS).eq("candidate_id", candidateId).order("source"),
      "fuentes",
    );
  }
  async listSuspiciousAccounts(candidateId: string, filters: SuspiciousFilters = {}) {
    let q = this.db
      .from("suspicious_accounts_web")
      .select(SUSPICIOUS_COLS)
      .eq("candidate_id", candidateId);
    if (filters.status) q = q.eq("status", filters.status);
    if (filters.platform) q = q.eq("platform", filters.platform);
    const rows = check<SuspiciousAccount[]>(
      await q.order("score", { ascending: false }).order("detected_at", { ascending: false }),
      "cuentas sospechosas",
    );
    return rows.map((row) => ({
      ...row,
      signals: Array.isArray(row.signals) ? row.signals : [],
    }));
  }
  async updateSuspiciousStatus(candidateId: string, id: string, status: SuspiciousStatus, note: string | null) {
    // Solo columnas de estado: el trigger completa status_updated_at/by con la sesión.
    const res = await this.db
      .from("suspicious_accounts")
      .update({ status, status_note: note })
      .eq("candidate_id", candidateId)
      .eq("id", id)
      .select("id");
    if (res.error) throw new Error(`Error actualizando el estado: ${res.error.message}`);
    if (!res.data?.length) throw new Error("No se pudo actualizar la cuenta");
  }
  async listAiAnswers(candidateId: string) {
    const rows = check<AiAnswer[]>(
      await this.db
        .from("ai_answers")
        .select("id,candidate_id,provider,model,prompt_key,prompt,answer,citations,balance,balance_reason,positives,negatives,topics,other_politicians,asked_at,asked_on,cost,classification_model")
        .eq("candidate_id", candidateId)
        .order("asked_on", { ascending: false })
        .order("prompt_key", { ascending: true })
        .limit(400),
      "respuestas en IA",
    );
    return rows.map((row) => ({
      ...row,
      citations: asCitations(row.citations),
      positives: asStringList(row.positives),
      negatives: asStringList(row.negatives),
      topics: asStringList(row.topics),
      other_politicians: asStringList(row.other_politicians),
    }));
  }
  async listMetaAds(candidateId: string) {
    const rows = check<MetaAd[]>(
      await this.db
        .from("meta_ads")
        .select(META_AD_COLS)
        .eq("candidate_id", candidateId)
        .order("ad_delivery_start_time", { ascending: false, nullsFirst: false })
        .order("ad_id", { ascending: true })
        .limit(5000),
      "anuncios de Meta",
    );
    const classified = await this.mergeAdClassifications(candidateId, rows);
    return classified.map(normalizeMetaAd);
  }

  async listMetaAdsSettings(candidateId: string): Promise<MetaAdsSettings | null> {
    const res = await this.db
      .from("meta_ads_settings")
      .select("candidate_id,enabled,last_run_on,updated_at")
      .eq("candidate_id", candidateId)
      .maybeSingle();
    if (res.error) {
      if (isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo la configuración de anuncios: ${res.error.message}`);
    }
    return (res.data as MetaAdsSettings | null) ?? null;
  }


  async listGoogleAds(candidateId: string): Promise<GoogleAd[]> {
    const res = await this.db
      .from("google_ads")
      .select("id,candidate_id,source,ad_id,ad_url,ad_type,regions,advertiser_id,advertiser_name,advertiser_legal_name,date_range_start,date_range_end,first_served_at,last_served_at,num_of_days,impressions_lower,impressions_upper,impressions_raw,spend_currency,spend_lower,spend_upper,age_targeting,gender_targeting,geo_targeting_included,topic,ad_funded_by,fetched_at,fetched_on")
      .eq("candidate_id", candidateId)
      .order("last_served_at", { ascending: false, nullsFirst: false })
      .order("ad_id", { ascending: true })
      .limit(5000);
    if (res.error) {
      if (isMissingRelation(res.error)) return [];
      throw new Error(`Error leyendo anuncios de Google: ${res.error.message}`);
    }
    return (res.data as GoogleAd[]) ?? [];
  }

  async listGoogleAdsSettings(candidateId: string): Promise<GoogleAdsSettings | null> {
    const res = await this.db
      .from("google_ads_settings")
      .select("candidate_id,enabled,source,region,last_run_on,report_updated_at,updated_at")
      .eq("candidate_id", candidateId)
      .maybeSingle();
    if (res.error) {
      if (isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo la configuración de anuncios de Google: ${res.error.message}`);
    }
    return (res.data as GoogleAdsSettings | null) ?? null;
  }

  async listWikipediaPageviews(candidateId: string): Promise<WikipediaPageview[]> {
    const res = await this.db
      .from("wikipedia_pageviews")
      .select("candidate_id,project,article,day,views,collected_at")
      .eq("candidate_id", candidateId)
      .order("day", { ascending: true })
      .limit(400);
    if (res.error) {
      if (isMissingRelation(res.error)) return [];
      throw new Error(`Error leyendo las visitas de Wikipedia: ${res.error.message}`);
    }
    return ((res.data as WikipediaPageview[]) ?? []).map((row) => ({
      ...row,
      views: Number(row.views) || 0,
    }));
  }

  async listWikipediaPageviewSettings(candidateId: string): Promise<WikipediaPageviewSettings | null> {
    const res = await this.db
      .from("wikipedia_pageview_settings")
      .select("candidate_id,enabled,project,article,last_run_on,updated_at")
      .eq("candidate_id", candidateId)
      .maybeSingle();
    if (res.error) {
      if (isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo la configuración de Wikipedia: ${res.error.message}`);
    }
    return (res.data as WikipediaPageviewSettings | null) ?? null;
  }

  async listDailyBriefs(candidateId: string, limit: number): Promise<DailyBrief[]> {
    const res = await this.db
      .from("daily_briefs")
      .select("id,candidate_id,brief_date,timezone,status,headline,metrics,output,created_at,updated_at")
      .eq("candidate_id", candidateId)
      .order("brief_date", { ascending: false })
      .limit(limit);
    if (res.error) {
      // La tabla llega con deploy/daily_brief.sql; hasta entonces la sección queda vacía.
      if (isMissingRelation(res.error)) return [];
      throw new Error(`Error leyendo el resumen del día: ${res.error.message}`);
    }
    return (res.data as DailyBrief[]) ?? [];
  }

  async assistantQuota(): Promise<AssistantQuota | null> {
    const res = await this.db.rpc("assistant_quota");
    if (res.error) {
      // Llega con deploy/data_assistant.sql; hasta entonces el asistente queda apagado.
      if (isMissingRelation(res.error) || res.error.code === "PGRST202" || res.error.code === "42883") return null;
      throw new Error(`Error leyendo el cupo del asistente: ${res.error.message}`);
    }
    const row = (Array.isArray(res.data) ? res.data[0] : res.data) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      user_last_hour: Number(row.user_last_hour ?? 0),
      user_today: Number(row.user_today ?? 0),
      total_today: Number(row.total_today ?? 0),
      cost_today_usd: Number(row.cost_today_usd ?? 0),
    };
  }

  async startAssistantQuestion(row: { candidate_id: string; question: string; page: string | null; prompt_version: string }) {
    // user_id lo completa la base con auth.uid(); el trigger aplica el cupo.
    const res = await this.db
      .from("assistant_questions")
      .insert({ candidate_id: row.candidate_id, question: row.question, page: row.page, prompt_version: row.prompt_version, status: "pending" })
      .select("id,created_at")
      .single();
    if (res.error) {
      if (res.error.message?.includes("assistant_limit")) throw new Error("assistant_limit");
      throw new Error(`No se pudo registrar la pregunta: ${res.error.message}`);
    }
    return res.data as { id: string; created_at: string };
  }

  async finishAssistantQuestion(id: string, record: AssistantRunRecord) {
    const res = await this.db
      .from("assistant_questions")
      .update({
        status: record.status,
        answer: record.answer,
        tools: record.tools,
        model: record.model,
        cost_usd: record.cost_usd,
        usage: record.usage,
      })
      .eq("id", id)
      .eq("status", "pending");
    if (res.error) throw new Error(`No se pudo guardar la respuesta: ${res.error.message}`);
  }

  async listAssistantQuestions(candidateId: string, limit: number): Promise<AssistantQuestion[]> {
    const res = await this.db
      .from("assistant_questions")
      .select("id,candidate_id,question,status,answer,page,created_at")
      .eq("candidate_id", candidateId)
      .neq("status", "pending")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (res.error) {
      if (isMissingRelation(res.error)) return [];
      throw new Error(`Error leyendo preguntas: ${res.error.message}`);
    }
    return (res.data as AssistantQuestion[]) ?? [];
  }

  async listPulsoIndexMentions(candidateId: string, sinceIso: string): Promise<{ items: IndexMention[]; truncated: boolean }> {
    // Columnas mínimas; de metrics solo lo que usa el índice (categoría de canal y video padre).
    const cols =
      "source,url,title,author,author_handle,published_at,account_relation,tone,tone_confidence,target,relevance,classified_at,channel_category:metrics->>channel_category,video_id:metrics->>video_id";
    const page = 1000;
    const maxPages = 60;
    const items: IndexMention[] = [];
    for (let p = 0; p < maxPages; p++) {
      const res = await this.db
        .from("mentions")
        .select(cols)
        .eq("candidate_id", candidateId)
        .gte("published_at", sinceIso)
        .order("published_at", { ascending: true })
        .order("id", { ascending: true })
        .range(p * page, p * page + page - 1);
      const rows = check<Record<string, unknown>[]>(res as never, "menciones para Pulso Index") ?? [];
      for (const r of rows) {
        const metrics: Record<string, unknown> = {};
        if (typeof r.channel_category === "string") metrics.channel_category = r.channel_category;
        if (typeof r.video_id === "string") metrics.video_id = r.video_id;
        items.push({
          source: String(r.source),
          url: String(r.url ?? ""),
          title: (r.title as string | null) ?? null,
          author: (r.author as string | null) ?? null,
          author_handle: (r.author_handle as string | null) ?? null,
          published_at: String(r.published_at),
          account_relation: (r.account_relation as IndexMention["account_relation"]) ?? "third_party",
          tone: (r.tone as IndexMention["tone"]) ?? null,
          tone_confidence: (r.tone_confidence as IndexMention["tone_confidence"]) ?? null,
          target: (r.target as IndexMention["target"]) ?? null,
          relevance: (r.relevance as IndexMention["relevance"]) ?? null,
          classified_at: (r.classified_at as string | null) ?? null,
          metrics,
        });
      }
      if (rows.length < page) return { items, truncated: false };
    }
    return { items, truncated: true };
  }

  async listPollFirms(): Promise<PollFirm[] | null> {
    const res = await this.db
      .from("poll_firms")
      .select("id,slug,name,website_url,x_handle,rss_url,methodology,frequency,notes,enabled")
      .order("name");
    if (res.error) {
      if (isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo encuestadoras: ${res.error.message}`);
    }
    return (res.data as PollFirm[]) ?? [];
  }

  async listPollWaves(): Promise<PollWave[] | null> {
    const res = await this.db
      .from("poll_waves")
      .select(
        "id,firm_id,scope,field_start,field_end,published_at,sample_size,margin_of_error,methodology,source_url,notes,created_at,poll_results(id,wave_id,candidate_id,subject_name,metric_type,value_pct)",
      )
      .order("field_end", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(1000);
    if (res.error) {
      if (isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo olas de encuestas: ${res.error.message}`);
    }
    return ((res.data ?? []) as Record<string, unknown>[]).map((row) => {
      const results = Array.isArray(row.poll_results) ? (row.poll_results as Record<string, unknown>[]) : [];
      return {
        id: String(row.id),
        firm_id: String(row.firm_id),
        scope: String(row.scope ?? "AR"),
        field_start: String(row.field_start),
        field_end: String(row.field_end),
        published_at: (row.published_at as string | null) ?? null,
        sample_size: row.sample_size == null ? null : Number(row.sample_size),
        margin_of_error: row.margin_of_error == null ? null : Number(row.margin_of_error),
        methodology: (row.methodology as string | null) ?? null,
        source_url: (row.source_url as string | null) ?? null,
        notes: (row.notes as string | null) ?? null,
        created_at: String(row.created_at),
        results: results.map((r) => ({
          id: String(r.id),
          wave_id: String(r.wave_id),
          candidate_id: (r.candidate_id as string | null) ?? null,
          subject_name: String(r.subject_name),
          metric_type: r.metric_type as PollWave["results"][number]["metric_type"],
          value_pct: Number(r.value_pct),
        })),
      };
    });
  }

  async savePollWave(input: PollWaveInput): Promise<string> {
    const { results, ...wave } = input;
    const res = await this.db.rpc("save_poll_wave", { p_wave: wave, p_results: results });
    if (res.error) {
      if (isMissingRelation(res.error) || res.error.code === "PGRST202" || res.error.code === "42883") {
        throw new Error("Todavía no se aplicó la migración de Pulso Index (deploy/pulso_index.sql)");
      }
      if (res.error.code === "23505") throw new Error("Esa ola ya está cargada (misma firma, alcance y fechas de campo).");
      throw new Error(`No se pudo guardar la ola: ${res.error.message}`);
    }
    return String(res.data);
  }

  async deletePollWave(id: string): Promise<void> {
    const res = await this.db.from("poll_waves").delete().eq("id", id).select("id");
    if (res.error) {
      if (isMissingRelation(res.error)) throw new Error("Todavía no se aplicó la migración de Pulso Index (deploy/pulso_index.sql)");
      throw new Error(`No se pudo borrar la ola: ${res.error.message}`);
    }
    if (!res.data?.length) throw new Error("No se encontró la ola (o no tenés permiso).");
  }

  async listCrisisAlerts(candidateId: string) {
    const alerts = check<CrisisAlert[]>(
      await this.db
        .from("crisis_alerts")
        .select("id,candidate_id,trigger_type,trigger_key,cluster_label,topic_id,window_start,window_end,severity,metrics,status,status_note,status_updated_at,status_updated_by,first_detected_at,last_detected_at,created_at")
        .eq("candidate_id", candidateId)
        .order("last_detected_at", { ascending: false })
        .limit(200),
      "alertas de acción",
    );
    if (alerts.length === 0) return alerts;
    const briefs = check<CrisisBrief[]>(
      await this.db
        .from("crisis_briefs")
        .select("id,alert_id,candidate_id,prompt_version,model,risk_level,title,input_ref,output,cost_usd,usage,created_at")
        .eq("candidate_id", candidateId)
        .in("alert_id", alerts.map((a) => a.id))
        .order("created_at", { ascending: false })
        .limit(500),
      "briefs de acción",
    );
    const latest = new Map<string, CrisisBrief>();
    for (const brief of briefs) {
      if (!latest.has(brief.alert_id)) latest.set(brief.alert_id, brief);
    }
    return alerts.map((alert) => ({ ...alert, latest_brief: latest.get(alert.id) ?? null }));
  }
  async getCrisisAlert(candidateId: string, id: string) {
    const alerts = await this.listCrisisAlerts(candidateId);
    return alerts.find((a) => a.id === id) ?? null;
  }
  async listCrisisBriefs(candidateId: string, alertId: string) {
    return check<CrisisBrief[]>(
      await this.db
        .from("crisis_briefs")
        .select("id,alert_id,candidate_id,prompt_version,model,risk_level,title,input_ref,output,cost_usd,usage,created_at")
        .eq("candidate_id", candidateId)
        .eq("alert_id", alertId)
        .order("created_at", { ascending: false }),
      "versiones del brief",
    );
  }
  async updateCrisisAlertStatus(candidateId: string, id: string, status: CrisisStatus, note: string | null) {
    const { data: session } = await this.db.auth.getUser();
    const res = await this.db
      .from("crisis_alerts")
      .update({
        status,
        status_note: note,
        status_updated_at: new Date().toISOString(),
        status_updated_by: session.user?.id ?? null,
      })
      .eq("candidate_id", candidateId)
      .eq("id", id)
      .select("id");
    if (res.error) throw new Error(`Error actualizando el estado: ${res.error.message}`);
    if (!res.data?.length) throw new Error("No se pudo actualizar la alerta");
  }


  async listInconsistencyAlerts(candidateId: string): Promise<InconsistencyAlert[]> {
    const res = await this.db
      .from("inconsistency_alerts")
      .select("id,candidate_id,alert_key,origin,kind,severity,topic_label,topic_id,earlier,later,days_between,explanation,next_step,mention_ids,detected_at,status,status_note,status_updated_at,created_at")
      .eq("candidate_id", candidateId)
      .order("detected_at", { ascending: false })
      .limit(200);
    if (res.error) {
      // La tabla llega con deploy/inconsistency_alerts.sql; hasta entonces la sección queda vacía.
      if (isMissingRelation(res.error)) return [];
      throw new Error(`Error leyendo las contradicciones: ${res.error.message}`);
    }
    return (res.data as InconsistencyAlert[]) ?? [];
  }

  async getInconsistencyScan(candidateId: string): Promise<InconsistencyScan | null> {
    const res = await this.db
      .from("inconsistency_scans")
      .select("candidate_id,status,last_scan_at,reason,stats,updated_at")
      .eq("candidate_id", candidateId)
      .maybeSingle();
    if (res.error) {
      if (isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo el estado de las contradicciones: ${res.error.message}`);
    }
    return (res.data as InconsistencyScan | null) ?? null;
  }

  async updateInconsistencyAlertStatus(candidateId: string, id: string, status: CrisisStatus, note: string | null) {
    const { data: session } = await this.db.auth.getUser();
    const res = await this.db
      .from("inconsistency_alerts")
      .update({
        status,
        status_note: note,
        status_updated_at: new Date().toISOString(),
        status_updated_by: session.user?.id ?? null,
      })
      .eq("candidate_id", candidateId)
      .eq("id", id)
      .select("id");
    if (res.error) throw new Error(`Error actualizando el estado: ${res.error.message}`);
    if (!res.data?.length) throw new Error("No se pudo actualizar la alerta");
  }

  async dataTimestamp() {
    return null;
  }

  async isStaff() {
    const res = await this.db.from("pulso_staff").select("user_id").limit(1);
    if (res.error) {
      // Link compartido (rol anon): sin acceso a pulso_staff => nunca es staff.
      if (res.error.code === "42501") return false;
      if (isMissingRelation(res.error)) return false;
      throw new Error(`Error leyendo el equipo: ${res.error.message}`);
    }
    return (res.data?.length ?? 0) > 0;
  }

  async getCandidateById(id: string) {
    return check<Candidate | null>(
      await this.db.from("candidates").select("id,slug,name").eq("id", id).maybeSingle(),
      "candidato",
    );
  }

  async listAssignableCandidates() {
    if (!(await this.isStaff())) return this.listCandidates();
    const cols = "id,slug,name,country,collection_paused,collection_mode,office,party";
    const res = await this.db.from("candidates").select(cols).order("name");
    if (res.error && /collection_paused|country|collection_mode|office|party/i.test(res.error.message + (res.error.details ?? ""))) {
      return check<Candidate[]>(
        await this.db.from("candidates").select("id,slug,name").order("name"),
        "directorio de candidatos",
      );
    }
    return check<Candidate[]>(res, "directorio de candidatos");
  }

  async setCandidateCollectionPaused(id: string, paused: boolean) {
    if (!(await this.isStaff())) throw new Error("Solo el equipo de Active puede pausar o reanudar la recolección");
    const res = await this.db.rpc("set_candidate_collection_paused", {
      p_candidate_id: id,
      p_paused: paused,
    });
    if (res.error) {
      const msg = res.error.message ?? "";
      if (isMissingRelation(res.error) || /set_candidate_collection_paused|does not exist|no existe/i.test(msg)) {
        throw new Error("Todavía no se aplicó la migración del panel de candidatos");
      }
      throw new Error(`Error actualizando la recolección: ${res.error.message}`);
    }
    const payload = res.data as Candidate | null;
    if (!payload || !payload.id) throw new Error("Error actualizando la recolección: respuesta vacía");
    return payload;
  }

  async createCandidate(row: {
    name: string;
    slug: string;
    country: "AR" | "ES";
    collection_mode: "full" | "media_only";
    office?: string | null;
    party?: string | null;
    keywords: string[];
    exclude_keywords: string[];
    x_handle?: string | null;
    youtube_channel_id?: string | null;
    wikipedia_article?: string | null;
    rival_candidate_id?: string | null;
    rival_level?: string | null;
    daily_budget_usd: number;
    enable_ai_visibility?: boolean;
  }) {
    if (!(await this.isStaff())) throw new Error("Solo el equipo de Active puede dar de alta un candidato");
    const res = await this.db.rpc("create_candidate", {
      p_name: row.name,
      p_slug: row.slug,
      p_country: row.country,
      p_collection_mode: row.collection_mode,
      p_office: row.office ?? null,
      p_party: row.party ?? null,
      p_keywords: row.keywords,
      p_exclude_keywords: row.exclude_keywords,
      p_x_handle: row.x_handle ?? null,
      p_youtube_channel_id: row.youtube_channel_id ?? null,
      p_wikipedia_article: row.wikipedia_article ?? null,
      p_rival_candidate_id: row.rival_candidate_id ?? null,
      p_rival_level: row.rival_level ?? "comparativo",
      p_daily_budget_usd: row.daily_budget_usd,
      p_enable_ai_visibility: row.enable_ai_visibility ?? false,
    });
    if (res.error) {
      const msg = res.error.message ?? "";
      if (isMissingRelation(res.error) || /create_candidate|does not exist|no existe/i.test(msg)) {
        throw new Error("Todavía no se aplicó la migración del panel de candidatos");
      }
      throw new Error(msg);
    }
    const payload = res.data as { id?: string; slug?: string; name?: string } | null;
    if (!payload?.id || !payload.slug || !payload.name) throw new Error("Error creando el candidato: respuesta vacía");
    return { id: payload.id, slug: payload.slug, name: payload.name };
  }

  async listRivals(candidateId: string) {
    const res = await this.db
      .from("candidate_rivals")
      .select("candidate_id,rival_id,level,created_at")
      .eq("candidate_id", candidateId)
      .order("created_at");
    if (res.error) {
      if (isMissingRelation(res.error)) return [];
      throw new Error(`Error leyendo rivales: ${res.error.message}`);
    }
    return ((res.data ?? []) as CandidateRival[]).filter((row) => isRivalLevel(row.level));
  }

  async replaceRivals(candidateId: string, rows: { rival_id: string; level: RivalLevel }[]) {
    if (!(await this.isStaff())) throw new Error("Solo el equipo de Active puede asignar rivales");
    const { data: session } = await this.db.auth.getUser();
    const existing = await this.db
      .from("candidate_rivals")
      .select("rival_id")
      .eq("candidate_id", candidateId);
    if (existing.error) {
      if (isMissingRelation(existing.error)) {
        throw new Error("Todavía no se aplicó la migración de rivales");
      }
      throw new Error(`Error leyendo rivales: ${existing.error.message}`);
    }
    const nextIds = new Set(rows.map((r) => r.rival_id));
    const toDelete = (existing.data ?? [])
      .map((r) => r.rival_id as string)
      .filter((id) => !nextIds.has(id));
    if (toDelete.length) {
      const del = await this.db
        .from("candidate_rivals")
        .delete()
        .eq("candidate_id", candidateId)
        .in("rival_id", toDelete);
      if (del.error) throw new Error(`Error actualizando rivales: ${del.error.message}`);
    }
    if (rows.length) {
      const up = await this.db.from("candidate_rivals").upsert(
        rows.map((row) => ({
          candidate_id: candidateId,
          rival_id: row.rival_id,
          level: row.level,
          created_by: session.user?.id ?? null,
        })),
        { onConflict: "candidate_id,rival_id" },
      );
      if (up.error) throw new Error(`Error guardando rivales: ${up.error.message}`);
    }
  }


  async getSpendReport(from: string, to: string): Promise<SpendReport | null> {
    const res = await this.db.rpc("pulso_spend_report", { p_from: from, p_to: to });
    if (res.error) {
      const code = (res.error as { code?: string }).code ?? "";
      if (code === "PGRST202" || code === "42883" || isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo el gasto: ${res.error.message}`);
    }
    return (res.data as SpendReport | null) ?? null;
  }

  async updateAiVisibilityDailyCap(candidateId: string, usd: number): Promise<void> {
    if (!Number.isFinite(usd) || usd < 0 || usd > 50) throw new Error("Tope inválido");
    const { data } = await this.db.auth.getClaims();
    const sub = typeof data?.claims?.sub === "string" ? data.claims.sub : null;
    const res = await this.db
      .from("ai_visibility_candidate_budget")
      .update({ daily_budget_usd: usd, updated_at: new Date().toISOString(), updated_by: sub })
      .eq("candidate_id", candidateId)
      .select("candidate_id");
    if (res.error) throw new Error(`Error guardando el tope: ${res.error.message}`);
    // Con RLS, un no-staff no actualiza filas: no lo damos por guardado.
    if (!res.data?.length) throw new Error("Solo el equipo de Active puede cambiar el tope");
  }

  async aiVisibilityCapReachedToday(candidateId: string): Promise<boolean> {
    const res = await this.db.rpc("ai_visibility_cap_reached_today", { p_candidate_id: candidateId });
    if (res.error) return false; // sin la migración: no se muestra el aviso
    return res.data === true;
  }

  async listRecordedDailyCosts(): Promise<RecordedDailyCost[]> {
    const res = await this.db
      .from("ai_answers")
      .select("candidate_id,asked_on,cost")
      .limit(5000);
    if (res.error) {
      if (isMissingRelation(res.error)) return [];
      throw new Error(`Error leyendo costos de En la IA: ${res.error.message}`);
    }
    const rows: RecordedDailyCost[] = [];
    for (const row of res.data ?? []) {
      const rec = row as { candidate_id?: string; asked_on?: string; cost?: number | string | null };
      const cost = rec.cost == null || rec.cost === "" ? NaN : Number(rec.cost);
      if (!rec.candidate_id || !rec.asked_on || !Number.isFinite(cost)) continue;
      rows.push({ candidate_id: rec.candidate_id, source: "ia", date: rec.asked_on, cost_usd: cost });
    }
    return rows;
  }

  async latestSuggestionRun(candidateId: string): Promise<RivalSuggestionRun | null> {
    const res = await this.db
      .from("rival_suggestion_runs")
      .select("id,candidate_id,prompt_version,model,suggestions,cost_usd,usage,created_at")
      .eq("candidate_id", candidateId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (res.error) {
      if (isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo sugerencias: ${res.error.message}`);
    }
    if (!res.data) return null;
    return asSuggestionRun(res.data);
  }

  async saveSuggestionRun(run: Omit<RivalSuggestionRun, "id" | "created_at"> & { id?: string; created_at?: string }) {
    if (!(await this.isStaff())) throw new Error("Solo el equipo de Active puede pedir sugerencias");
    const { data: session } = await this.db.auth.getUser();
    const res = await this.db
      .from("rival_suggestion_runs")
      .insert({
        candidate_id: run.candidate_id,
        prompt_version: run.prompt_version,
        model: run.model,
        suggestions: run.suggestions,
        cost_usd: run.cost_usd,
        usage: run.usage ?? {},
        created_by: session.user?.id ?? null,
      })
      .select("id,candidate_id,prompt_version,model,suggestions,cost_usd,usage,created_at")
      .single();
    if (res.error) {
      if (isMissingRelation(res.error)) throw new Error("Todavía no se aplicó la migración de sugerencias de rivales");
      throw new Error(`Error guardando sugerencias: ${res.error.message}`);
    }
    return asSuggestionRun({ ...res.data, origin: run.origin, note: run.note });
  }

  async listPendingCandidates(candidateId: string) {
    const res = await this.db
      .from("pending_candidates")
      .select("id,name,slug,arena,status,requested_for_candidate_id,requested_level,source,reason,created_at,created_by,approved_at,approved_by")
      .eq("requested_for_candidate_id", candidateId)
      .neq("status", "borrado")
      .order("created_at", { ascending: false });
    if (res.error) {
      if (isMissingRelation(res.error)) return [];
      // Si la migración de UX todavía no se aplicó, approved_at no existe: reintentar el select corto.
      if ((res.error.message + (res.error.details ?? "")).includes("approved_at")) {
        const fallback = await this.db
          .from("pending_candidates")
          .select("id,name,slug,arena,status,requested_for_candidate_id,requested_level,source,reason,created_at")
          .eq("requested_for_candidate_id", candidateId)
          .order("created_at", { ascending: false });
        if (fallback.error) throw new Error(`Error leyendo altas pendientes: ${fallback.error.message}`);
        return (fallback.data ?? []) as PendingCandidate[];
      }
      throw new Error(`Error leyendo altas pendientes: ${res.error.message}`);
    }
    return (res.data ?? []).filter((row) => row.status !== "borrado") as PendingCandidate[];
  }

  async addPendingCandidate(row: {
    name: string;
    slug?: string | null;
    arena?: string | null;
    requested_for_candidate_id: string;
    requested_level: RivalLevel;
    source: PendingCandidateSource;
    reason?: string | null;
  }) {
    if (!(await this.isStaff())) throw new Error("Solo el equipo de Active puede pedir un alta");
    const existing = await this.listPendingCandidates(row.requested_for_candidate_id);
    if (hasDuplicatePending(row.name, existing, row.requested_for_candidate_id)) {
      throw new Error(`Ya hay un pedido de alta para ${row.name.trim()} en este candidato.`);
    }
    const { data: session } = await this.db.auth.getUser();
    const res = await this.db
      .from("pending_candidates")
      .insert({
        name: row.name.trim(),
        slug: row.slug ?? slugifyName(row.name),
        arena: row.arena ?? null,
        status: "pendiente_de_alta",
        requested_for_candidate_id: row.requested_for_candidate_id,
        requested_level: row.requested_level,
        source: row.source,
        reason: row.reason ?? null,
        created_by: session.user?.id ?? null,
      })
      .select("id,name,slug,arena,status,requested_for_candidate_id,requested_level,source,reason,created_at")
      .single();
    if (res.error) {
      if (isMissingRelation(res.error)) throw new Error("Todavía no se aplicó la migración de altas pendientes");
      throw new Error(`Error guardando el alta pendiente: ${res.error.message}`);
    }
    return res.data as PendingCandidate;
  }

  async approvePendingCandidate(id: string, approvedBy?: string | null) {
    if (!(await this.isStaff())) throw new Error("Solo el equipo de Active puede aprobar un alta");
    void approvedBy;
    const res = await this.db.rpc("approve_and_activate_pending_candidate", {
      p_pending_id: id,
      p_enable_ia: false,
    });
    if (res.error) {
      const msg = res.error.message ?? "";
      if (isMissingRelation(res.error) || /approve_and_activate_pending_candidate|does not exist|no existe/i.test(msg)) {
        throw new Error("Todavía no se aplicó la migración de Aprobar y activar");
      }
      throw new Error(`Error aprobando el alta: ${res.error.message}`);
    }
    const payload = res.data as PendingCandidate & { id?: string };
    if (!payload || !payload.id) throw new Error("Error aprobando el alta: respuesta vacía");
    return payload as PendingCandidate;
  }

  async deletePendingCandidate(id: string) {
    if (!(await this.isStaff())) throw new Error("Solo el equipo de Active puede borrar un alta");
    const res = await this.db
      .from("pending_candidates")
      .update({ status: "borrado" })
      .eq("id", id);
    if (res.error) {
      if (isMissingRelation(res.error)) throw new Error("Todavía no se aplicó la migración de altas pendientes");
      throw new Error(`Error borrando el alta: ${res.error.message}`);
    }
  }

  async listCustomTopics(candidateId: string) {
    const res = await this.db
      .from("custom_topics")
      .select("id,candidate_id,name,description,keywords,include_terms,exclude_terms,sources,enabled,created_at,updated_at,created_by")
      .eq("candidate_id", candidateId)
      .order("name");
    if (res.error) {
      if (isMissingRelation(res.error)) return [];
      throw new Error(`Error leyendo temas a medida: ${res.error.message}`);
    }
    return (res.data ?? []) as CustomTopic[];
  }

  async getCustomTopic(candidateId: string, id: string) {
    const res = await this.db
      .from("custom_topics")
      .select("id,candidate_id,name,description,keywords,include_terms,exclude_terms,sources,enabled,created_at,updated_at,created_by")
      .eq("candidate_id", candidateId)
      .eq("id", id)
      .maybeSingle();
    if (res.error) {
      if (isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo el tema: ${res.error.message}`);
    }
    return (res.data as CustomTopic | null) ?? null;
  }

  async upsertCustomTopic(row: {
    id?: string;
    candidate_id: string;
    name: string;
    description?: string | null;
    keywords: string[];
    include_terms: string[];
    exclude_terms: string[];
    sources?: string[] | null;
    enabled: boolean;
  }) {
    if (!(await this.isStaff())) throw new Error("Solo el equipo de Active puede definir temas a medida");
    const payload = {
      id: row.id,
      candidate_id: row.candidate_id,
      name: row.name.trim(),
      description: row.description ?? null,
      keywords: row.keywords,
      include_terms: row.include_terms,
      exclude_terms: row.exclude_terms,
      sources: row.sources ?? null,
      enabled: row.enabled,
      updated_at: new Date().toISOString(),
    };
    const q = row.id
      ? this.db.from("custom_topics").update(payload).eq("id", row.id).eq("candidate_id", row.candidate_id)
      : this.db.from("custom_topics").insert({ ...payload, id: undefined });
    const res = await q
      .select("id,candidate_id,name,description,keywords,include_terms,exclude_terms,sources,enabled,created_at,updated_at,created_by")
      .single();
    if (res.error) {
      if (isMissingRelation(res.error)) throw new Error("Todavía no se aplicó la migración de temas a medida");
      throw new Error(`Error guardando el tema: ${res.error.message}`);
    }
    return res.data as CustomTopic;
  }

  async listCustomTopicSummaries(candidateId: string, topicId: string) {
    const res = await this.db
      .from("custom_topic_summaries")
      .select("id,topic_id,candidate_id,status,period_start,period_end,output,model,cost_usd,usage,prompt_version,origin,note,created_at,created_by,reviewed_at")
      .eq("candidate_id", candidateId)
      .eq("topic_id", topicId)
      .order("created_at", { ascending: false });
    if (res.error) {
      if (isMissingRelation(res.error)) return [];
      throw new Error(`Error leyendo resúmenes del tema: ${res.error.message}`);
    }
    return (res.data ?? []) as CustomTopicSummary[];
  }

  async latestCustomTopicSummary(candidateId: string, topicId: string) {
    const all = await this.listCustomTopicSummaries(candidateId, topicId);
    return all[0] ?? null;
  }

  async saveCustomTopicSummary(row: Omit<CustomTopicSummary, "id" | "created_at"> & { id?: string; created_at?: string }) {
    const { data: session } = await this.db.auth.getUser();
    const res = await this.db
      .from("custom_topic_summaries")
      .insert({
        topic_id: row.topic_id,
        candidate_id: row.candidate_id,
        status: row.status,
        period_start: row.period_start,
        period_end: row.period_end,
        output: row.output,
        model: row.model,
        cost_usd: row.cost_usd,
        usage: row.usage ?? {},
        prompt_version: row.prompt_version,
        origin: row.origin,
        note: row.note ?? null,
        created_by: session.user?.id ?? null,
      })
      .select("id,topic_id,candidate_id,status,period_start,period_end,output,model,cost_usd,usage,prompt_version,origin,note,created_at,created_by,reviewed_at")
      .single();
    if (res.error) {
      if (isMissingRelation(res.error)) throw new Error("Todavía no se aplicó la migración de temas a medida");
      throw new Error(`Error guardando el resumen: ${res.error.message}`);
    }
    return res.data as CustomTopicSummary;
  }

  async updateCustomTopicSummaryStatus(
    candidateId: string,
    topicId: string,
    summaryId: string,
    status: CustomTopicSummaryStatus,
  ) {
    const res = await this.db
      .from("custom_topic_summaries")
      .update({ status, reviewed_at: new Date().toISOString() })
      .eq("id", summaryId)
      .eq("candidate_id", candidateId)
      .eq("topic_id", topicId);
    if (res.error) {
      if (isMissingRelation(res.error)) throw new Error("Todavía no se aplicó la migración de temas a medida");
      throw new Error(`Error actualizando el resumen: ${res.error.message}`);
    }
  }

    /**
   * Une la clasificación si la tabla existe. Si la migración todavía no se
   * aplicó, PostgREST responde error y devolvemos los anuncios sin etiqueta.
   */
  async getSimulatorLimits(): Promise<SimulatorLimits | null> {
    const res = await this.db
      .from("response_simulator_settings")
      .select("enabled,max_request_usd,daily_budget_usd,per_user_window,window_minutes,per_user_daily")
      .maybeSingle();
    if (res.error) {
      // La tabla llega con deploy/response_simulator.sql.
      if (isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo los topes del simulador: ${res.error.message}`);
    }
    const row = res.data as Record<string, unknown> | null;
    if (!row || row.enabled === false) return null;
    return {
      maxRequestUsd: Number(row.max_request_usd),
      dailyBudgetUsd: Number(row.daily_budget_usd),
      perUserWindow: Number(row.per_user_window),
      windowMinutes: Number(row.window_minutes),
      perUserDaily: Number(row.per_user_daily),
    };
  }

  async listResponseSimulations(candidateId: string, limit: number): Promise<ResponseSimulation[]> {
    const res = await this.db
      .from("response_simulations")
      .select(SIMULATION_COLS)
      .eq("candidate_id", candidateId)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (res.error) {
      if (isMissingRelation(res.error)) return [];
      throw new Error(`Error leyendo simulaciones: ${res.error.message}`);
    }
    return ((res.data as Record<string, unknown>[]) ?? []).map(asSimulation);
  }

  async getResponseSimulation(candidateId: string, id: string): Promise<ResponseSimulation | null> {
    const res = await this.db
      .from("response_simulations")
      .select(SIMULATION_COLS)
      .eq("candidate_id", candidateId)
      .eq("id", id)
      .maybeSingle();
    if (res.error) {
      if (isMissingRelation(res.error)) return null;
      throw new Error(`Error leyendo la simulación: ${res.error.message}`);
    }
    return res.data ? asSimulation(res.data as Record<string, unknown>) : null;
  }

  async startResponseSimulation(candidateId: string, draft: string, reserveUsd: number): Promise<string> {
    const res = await this.db.rpc("start_response_simulation", {
      p_candidate_id: candidateId,
      p_draft: draft,
      p_reserve_usd: reserveUsd,
    });
    if (res.error) {
      const msg = res.error.message ?? "";
      if (/pulso:/.test(msg)) throw new Error(msg);
      if (isMissingRelation(res.error) || /start_response_simulation|could not find the function/i.test(msg)) {
        throw new Error("pulso:disabled");
      }
      throw new Error("No se pudo iniciar la simulación");
    }
    return String(res.data);
  }

  async finishResponseSimulation(id: string, row: ResponseSimulationFinish): Promise<void> {
    const res = await this.db.rpc("finish_response_simulation", {
      p_id: id,
      p_status: row.status,
      p_output: row.output,
      p_context: row.context,
      p_model: row.model,
      p_prompt_version: row.prompt_version,
      p_cost_usd: row.cost_usd,
      p_usage: row.usage,
      p_error: row.error,
    });
    if (res.error) throw new Error("No se pudo guardar la simulación");
  }

  private async mergeAdClassifications(candidateId: string, rows: MetaAd[]): Promise<MetaAd[]> {
    if (rows.length === 0) return rows;
    const res = await this.db
      .from("meta_ad_classifications")
      .select("meta_ad_id,ad_id,stance,reason,confidence,classified_at,classification_model,classification_prompt_version")
      .eq("candidate_id", candidateId)
      .limit(5000);
    if (res.error || !res.data) return rows;
    const byMetaId = new Map<string, (typeof res.data)[number]>();
    const byAdId = new Map<string, (typeof res.data)[number]>();
    for (const row of res.data) {
      const rec = row as { meta_ad_id?: string; ad_id?: string };
      if (rec.meta_ad_id) byMetaId.set(rec.meta_ad_id, row);
      if (rec.ad_id) byAdId.set(rec.ad_id, row);
    }
    return rows.map((ad) => {
      const hit = byMetaId.get(ad.id) ?? byAdId.get(ad.ad_id);
      if (!hit) return ad;
      const row = hit as {
        stance?: string;
        reason?: string | null;
        confidence?: number | string | null;
        classified_at?: string | null;
        classification_model?: string | null;
        classification_prompt_version?: string | null;
      };
      return {
        ...ad,
        stance: (row.stance as MetaAd["stance"]) ?? null,
        stance_reason: row.reason ?? null,
        stance_confidence: row.confidence ?? null,
        classified_at: row.classified_at ?? null,
        classification_model: row.classification_model ?? null,
        classification_prompt_version: row.classification_prompt_version ?? null,
      };
    });
  }
}
