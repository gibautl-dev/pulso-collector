/**
 * Pulso Index: motor de cálculo (funciones puras, sin IO).
 *
 * Implementa la fórmula candidata de la Page "Pulso Index: encuestadoras y diseño
 * conceptual" (17/12/2026). Todos los parámetros por defecto son hipótesis (EST)
 * a calibrar con backtesting; las fórmulas son CALC.
 *
 * Flujo:
 *   1. bucketMentions(): menciones → agregados diarios por categoría (lo hace el servidor).
 *   2. computeSeries(): agregados → serie diaria del índice (corre también en el cliente,
 *      para recalibrar pesos en vivo sin tocar la base).
 *   3. alignWaves() / waveCorrelations(): cruza la serie con olas de encuestas por fecha
 *      de campo y rezagos.
 */
import { flaggedLookupKey, mentionLookupKey } from "./suspicious-insights";
import { dayKey } from "./time";
import type { Mention, SuspiciousAccount, Tone } from "./types";
import { isYoutubeComment, youtubeChannelCategory } from "./youtube";

export const PARAMS_VERSION = "pi-v1-est-20261217";

export const PULSO_INDEX_CATEGORIES = ["tv", "radio", "streaming", "diario", "medios", "youtube_otros", "x"] as const;
export type PulsoIndexCategory = (typeof PULSO_INDEX_CATEGORIES)[number];

/** Categorías que cuentan para la cobertura transversal (YouTube no curado queda afuera). */
export const COVERAGE_CATEGORIES = ["streaming", "tv", "radio", "diario", "medios", "x"] as const satisfies readonly PulsoIndexCategory[];

export const CATEGORY_LABEL: Record<PulsoIndexCategory, string> = {
  tv: "TV",
  radio: "Radio",
  streaming: "Streamings",
  diario: "Diarios",
  medios: "Medios digitales",
  youtube_otros: "YouTube (otros)",
  x: "X",
};

/** Fuentes que forman "Medios digitales". */
export const MEDIOS_SOURCES = ["rss_media", "google_news", "google_alerts"] as const;

/**
 * Pesos por categoría orientados a indecisos (EST, Page). Medios digitales (RSS) va con
 * Diarios (0,8); Google News / Alerts (0,7) entra dentro de Medios con un factor por
 * mención de 0,7 / 0,8 (ver GOOGLE_IN_MEDIOS_FACTOR) y se deduplica contra RSS.
 */
export const DEFAULT_CATEGORY_WEIGHTS: Record<PulsoIndexCategory, number> = {
  tv: 1.0,
  radio: 0.9,
  streaming: 0.8,
  diario: 0.8,
  medios: 0.8,
  youtube_otros: 0.5,
  x: 0.4,
};
export const GOOGLE_IN_MEDIOS_FACTOR = 0.7 / 0.8;

/** Valor de tono s (EST). */
export const TONE_SCORE: Record<Tone, number> = {
  a_favor: 1,
  critica: -1,
  acusacion: -1.25,
  insulto: -1.5,
  pregunta: 0,
  informativo: 0,
};
/** Peso por relevancia (EST). Si la mención clasificada no trae relevancia, se usa "media". */
export const RELEVANCE_WEIGHT = { alta: 1, media: 0.6, baja: 0.3 } as const;

export interface PulsoIndexParams {
  categoryWeights: Record<PulsoIndexCategory, number>;
  /** Peso de cada componente en el índice compuesto (se renormalizan a 1). */
  alpha: number;
  beta: number;
  gamma: number;
  /** Ventana móvil de volumen, tono y presencia (días). */
  windowDays: number;
  /** Historia para los z-scores (días). */
  historyDays: number;
  /** Mínimo de días de historia antes de dar un z distinto de 0 (warm-up). */
  minHistoryDays: number;
  zClip: number;
  ewmaSpan: number;
  /** m: menciones ponderadas mínimas en la ventana para contar presencia. */
  presenceMin: number;
  /** κ: achica el tono cuando hay pocas menciones. */
  kappa: number;
  /** Cobertura mínima de clasificación (clasificadas / total en la ventana) para usar el tono. */
  minToneCoverage: number;
  /** Mínimo de menciones clasificadas sobre el candidato en la ventana para usar el tono. */
  minToneClassified: number;
  youtubeCommentWeight: number;
  /** Peso de publicaciones propias del candidato (conversación de terceros = 1). */
  ownAccountWeight: number;
}

export const DEFAULT_PARAMS: PulsoIndexParams = {
  categoryWeights: DEFAULT_CATEGORY_WEIGHTS,
  alpha: 0.3,
  beta: 0.5,
  gamma: 0.2,
  windowDays: 7,
  historyDays: 90,
  minHistoryDays: 14,
  zClip: 3,
  ewmaSpan: 7,
  presenceMin: 3,
  kappa: 5,
  minToneCoverage: 0.5,
  minToneClassified: 5,
  youtubeCommentWeight: 0.5,
  ownAccountWeight: 0,
};

export function withParams(over: Partial<PulsoIndexParams> = {}): PulsoIndexParams {
  return {
    ...DEFAULT_PARAMS,
    ...over,
    categoryWeights: { ...DEFAULT_CATEGORY_WEIGHTS, ...(over.categoryWeights ?? {}) },
  };
}

// ---------------------------------------------------------------------------
// Fechas (claves YYYY-MM-DD, aritmética en UTC para no depender del huso)

export function addDays(day: string, n: number): string {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86_400_000);
}

export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------------------------------------------------------------------------
// 1. Menciones → agregados diarios por categoría

export type IndexMention = Pick<
  Mention,
  "source" | "url" | "title" | "author" | "author_handle" | "published_at" | "account_relation" | "tone" | "tone_confidence" | "target" | "relevance" | "classified_at" | "metrics"
>;

export function mentionCategory(m: Pick<Mention, "source" | "metrics">): PulsoIndexCategory | null {
  if (m.source === "youtube") return youtubeChannelCategory(m) ?? "youtube_otros";
  if (m.source === "x") return "x";
  if ((MEDIOS_SOURCES as readonly string[]).includes(m.source)) return "medios";
  return null;
}

/** Cuentas sospechosas confirmadas por una persona (pending y discarded no descuentan). */
export function confirmedSuspiciousKeys(accounts: Pick<SuspiciousAccount, "platform" | "handle" | "account_key" | "status">[]): Set<string> {
  const keys = new Set<string>();
  for (const a of accounts) {
    if (a.status !== "reviewed_suspicious" && a.status !== "reported_manual") continue;
    const k = flaggedLookupKey(a);
    if (k) keys.add(k);
  }
  return keys;
}

/** Peso de ruido de una mención (antes de pesos por categoría). */
export function mentionNoiseWeight(m: IndexMention, flagged: ReadonlySet<string>, params: PulsoIndexParams = DEFAULT_PARAMS): number {
  if (m.account_relation === "reference") return 0;
  let w = m.account_relation === "own" ? params.ownAccountWeight : 1;
  if (w === 0) return 0;
  if (flagged.size) {
    const key = mentionLookupKey(m);
    if (key && flagged.has(key)) return 0;
  }
  if (isYoutubeComment(m)) w *= params.youtubeCommentWeight;
  if (m.source === "google_news" || m.source === "google_alerts") w *= GOOGLE_IN_MEDIOS_FACTOR;
  return w;
}

/** Título normalizado para deduplicar notas replicadas (Google News vs. RSS, etc.). */
export function normalizeTitle(title: string | null | undefined): string {
  let t = (title ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  t = t.replace(/\s+[-|–—]\s+[^-|–—]{1,60}$/, ""); // " - Medio" al final
  return t.replace(/[^a-z0-9]+/g, " ").trim();
}

export interface DailyCategoryAgg {
  day: string;
  category: PulsoIndexCategory;
  /** Menciones (sin ponderar, después de deduplicar y de descartar peso 0). */
  count: number;
  /** Volumen ponderado por ruido (comentarios 0,5, sospechosas 0, etc.). */
  volume: number;
  /** Menciones con clasificación de IA. */
  classified: number;
  /** Clasificadas que hablan del candidato (target = candidate). */
  candidateClassified: number;
  /** Σ ω·s y Σ ω de las clasificadas sobre el candidato. */
  toneNum: number;
  toneDen: number;
}

export interface BucketOptions {
  flagged?: ReadonlySet<string>;
  timeZone?: string;
  params?: PulsoIndexParams;
}

export function toneWeight(m: Pick<IndexMention, "relevance" | "tone_confidence">): number {
  const rel = m.relevance ? RELEVANCE_WEIGHT[m.relevance] ?? RELEVANCE_WEIGHT.media : RELEVANCE_WEIGHT.media;
  const conf = Number(m.tone_confidence);
  const c = Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0;
  return rel * c;
}

export function bucketMentions(mentions: readonly IndexMention[], opts: BucketOptions = {}): DailyCategoryAgg[] {
  const flagged = opts.flagged ?? new Set<string>();
  const params = opts.params ?? DEFAULT_PARAMS;
  // Deduplicación: misma nota (título normalizado) el mismo día dentro de Medios
  // cuenta una vez, quedándose con la de mayor peso (RSS gana a Google).
  const picked = new Map<string, { m: IndexMention; w: number; day: string; cat: PulsoIndexCategory }>();
  let i = 0;
  for (const m of mentions) {
    const cat = mentionCategory(m);
    if (!cat) continue;
    const w = mentionNoiseWeight(m, flagged, params);
    if (w <= 0) continue;
    const day = dayKey(m.published_at, opts.timeZone);
    const norm = cat === "medios" ? normalizeTitle(m.title) : "";
    const key = cat === "medios" && norm.length >= 12 ? "medios|" + day + "|" + norm : "u|" + (m.url || String(i));
    i++;
    const prev = picked.get(key);
    if (!prev || w > prev.w) picked.set(key, { m, w, day, cat });
  }
  const out = new Map<string, DailyCategoryAgg>();
  for (const { m, w, day, cat } of picked.values()) {
    const k = day + "|" + cat;
    let a = out.get(k);
    if (!a) {
      a = { day, category: cat, count: 0, volume: 0, classified: 0, candidateClassified: 0, toneNum: 0, toneDen: 0 };
      out.set(k, a);
    }
    a.count += 1;
    a.volume += w;
    if (m.classified_at && m.tone) {
      a.classified += 1;
      if (m.target === "candidate") {
        a.candidateClassified += 1;
        const omega = toneWeight(m) * w;
        a.toneNum += omega * (TONE_SCORE[m.tone] ?? 0);
        a.toneDen += omega;
      }
    }
  }
  return [...out.values()].sort((a, b) => a.day.localeCompare(b.day) || a.category.localeCompare(b.category));
}

// ---------------------------------------------------------------------------
// 2. Serie del índice

export interface CategoryPoint {
  /** Menciones en la ventana móvil. */
  count: number;
  /** Volumen ponderado en la ventana móvil (V_k,t). */
  volume: number;
  /** z del log-volumen contra la historia de la categoría, recortado a ±zClip. */
  z: number;
  /** Aporte de la categoría a VOL_t: w_k·z_k / Σw. */
  volContribution: number;
  /** p_k = w_k·V_k / Σ w·V sobre categorías de cobertura (0 si no aplica). */
  share: number;
  /** Tono neto de la categoría (−1,5..1) o null si no hay clasificadas sobre el candidato. */
  tone: number | null;
}

export interface IndexPoint {
  day: string;
  /** Pulso Index 0–100 (50 = promedio de su propia historia). */
  index: number;
  /** Combinación antes de suavizar (en desvíos). */
  raw: number;
  /** VOL_t: promedio ponderado de z por categoría. */
  vol: number;
  /** VOL_t en escala 0–100 (50 + 10·VOL). */
  volScore: number;
  /** TONO_t (−1,5..1) o null si no se puede calcular honestamente. */
  tone: number | null;
  toneAvailable: boolean;
  /** Clasificadas / total de menciones en la ventana (0..1). */
  toneCoverage: number;
  /** COB_t (0..1). */
  cob: number;
  presence: number;
  balance: number;
  /** true mientras no hay historia suficiente para estandarizar. */
  warmup: boolean;
  /** Menciones totales en la ventana. */
  count: number;
  categories: Record<PulsoIndexCategory, CategoryPoint>;
}

function mean(xs: readonly number[]): number {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0;
}
function stdev(xs: readonly number[], mu = mean(xs)): number {
  if (xs.length < 2) return 0;
  return Math.sqrt(xs.reduce((s, x) => s + (x - mu) ** 2, 0) / xs.length);
}
const clip = (x: number, lim: number) => Math.max(-lim, Math.min(lim, x));
const clamp01 = (x: number) => Math.max(0, Math.min(100, x));

/**
 * z-score de x[t] contra los valores disponibles en la ventana [t − history + 1, t].
 * Devuelve 0 si hay menos de minHistory valores o desvío nulo. Los null se ignoran.
 */
export function trailingZ(series: readonly (number | null)[], t: number, history: number, minHistory: number, zClip: number): number {
  const x = series[t];
  if (x == null) return 0;
  const win: number[] = [];
  for (let j = Math.max(0, t - history + 1); j <= t; j++) {
    const v = series[j];
    if (v != null) win.push(v);
  }
  if (win.length < minHistory) return 0;
  const mu = mean(win);
  const sd = stdev(win, mu);
  if (!(sd > 1e-9)) return 0;
  return clip((x - mu) / sd, zClip);
}

export interface SeriesRange {
  startDay: string;
  endDay: string;
}

export function computeSeries(aggs: readonly DailyCategoryAgg[], range: SeriesRange, paramsIn: Partial<PulsoIndexParams> = {}): IndexPoint[] {
  const p = withParams(paramsIn);
  const days = dayRange(range.startDay, range.endDay);
  const T = days.length;
  if (!T) return [];
  const idx = new Map(days.map((d, i) => [d, i] as const));
  const cats = PULSO_INDEX_CATEGORIES;
  const zero = () => new Array<number>(T).fill(0);
  const daily = Object.fromEntries(cats.map((c) => [c, { count: zero(), volume: zero(), classified: zero(), cand: zero(), num: zero(), den: zero() }])) as Record<
    PulsoIndexCategory,
    { count: number[]; volume: number[]; classified: number[]; cand: number[]; num: number[]; den: number[] }
  >;
  for (const a of aggs) {
    const t = idx.get(a.day);
    if (t == null) continue;
    const d = daily[a.category];
    if (!d) continue;
    d.count[t] += a.count;
    d.volume[t] += a.volume;
    d.classified[t] += a.classified;
    d.cand[t] += a.candidateClassified;
    d.num[t] += a.toneNum;
    d.den[t] += a.toneDen;
  }
  // Sumas móviles de windowDays.
  const W = Math.max(1, Math.round(p.windowDays));
  // Suma exacta de la ventana (sin acumulador incremental: evita residuos de punto
  // flotante que harían "aparecer" tono donde no hay clasificaciones).
  const roll = (arr: number[]) => {
    const out = zero();
    for (let t = 0; t < T; t++) {
      let s = 0;
      for (let j = Math.max(0, t - W + 1); j <= t; j++) s += arr[j];
      out[t] = s;
    }
    return out;
  };
  const R = Object.fromEntries(
    cats.map((c) => {
      const d = daily[c];
      return [c, { count: roll(d.count), volume: roll(d.volume), classified: roll(d.classified), cand: roll(d.cand), num: roll(d.num), den: roll(d.den) }];
    }),
  ) as Record<PulsoIndexCategory, { count: number[]; volume: number[]; classified: number[]; cand: number[]; num: number[]; den: number[] }>;

  const w = p.categoryWeights;
  const wSum = cats.reduce((s, c) => s + Math.max(0, w[c] ?? 0), 0);
  const covCats = COVERAGE_CATEGORIES.filter((c) => (w[c] ?? 0) > 0);
  const K = covCats.length;
  const minHist = Math.max(2, p.minHistoryDays);

  // z por categoría sobre ln(1+V).
  const zByCat = Object.fromEntries(
    cats.map((c) => {
      const lv = R[c].volume.map((v) => Math.log1p(v));
      return [c, lv.map((_, t) => trailingZ(lv, t, p.historyDays, minHist, p.zClip))];
    }),
  ) as Record<PulsoIndexCategory, number[]>;

  const vol = zero();
  const cob = zero();
  const presence = zero();
  const balance = zero();
  const tone: (number | null)[] = new Array(T).fill(null);
  const toneAvail: boolean[] = new Array(T).fill(false);
  const toneCov = zero();
  const total = zero();
  const catPoints: Record<PulsoIndexCategory, CategoryPoint>[] = [];

  for (let t = 0; t < T; t++) {
    let v = 0;
    let wvTot = 0;
    let toneNum = 0;
    let toneDen = 0;
    let classified = 0;
    let candClassified = 0;
    let count = 0;
    const cp = {} as Record<PulsoIndexCategory, CategoryPoint>;
    for (const c of cats) {
      const wc = Math.max(0, w[c] ?? 0);
      const z = zByCat[c][t];
      const contribution = wSum > 0 ? (wc * z) / wSum : 0;
      v += contribution;
      const V = R[c].volume[t];
      const den = R[c].den[t];
      const toneK = den > 0 ? R[c].num[t] / (den + p.kappa) : null;
      if (toneK != null && V > 0 && wc > 0) {
        toneNum += wc * V * toneK;
        toneDen += wc * V;
      }
      classified += R[c].classified[t];
      candClassified += R[c].cand[t];
      count += R[c].count[t];
      cp[c] = { count: R[c].count[t], volume: V, z, volContribution: contribution, share: 0, tone: toneK };
    }
    // Cobertura transversal.
    let present = 0;
    for (const c of covCats) {
      wvTot += (w[c] ?? 0) * R[c].volume[t];
      if (R[c].volume[t] >= p.presenceMin) present++;
    }
    let H = 0;
    if (wvTot > 0 && K > 1) {
      let ent = 0;
      for (const c of covCats) {
        const pk = ((w[c] ?? 0) * R[c].volume[t]) / wvTot;
        cp[c].share = pk;
        if (pk > 0) ent -= pk * Math.log(pk);
      }
      H = ent / Math.log(K);
    } else if (wvTot > 0) {
      for (const c of covCats) cp[c].share = ((w[c] ?? 0) * R[c].volume[t]) / wvTot;
    }
    const P = K ? present / K : 0;
    presence[t] = P;
    balance[t] = H;
    cob[t] = 0.5 * P + 0.5 * H;
    vol[t] = v;
    total[t] = count;
    toneCov[t] = count > 0 ? classified / count : 0;
    const tt = toneDen > 0 ? toneNum / toneDen : null;
    const ok = tt != null && toneCov[t] >= p.minToneCoverage && candClassified >= p.minToneClassified;
    tone[t] = ok ? tt : null;
    toneAvail[t] = ok;
    catPoints.push(cp);
  }

  // Compuesto: z de cada componente contra su propia historia.
  const a = Math.max(0, p.alpha);
  const b = Math.max(0, p.beta);
  const g = Math.max(0, p.gamma);
  const k = 2 / (Math.max(1, p.ewmaSpan) + 1);
  const out: IndexPoint[] = [];
  let ewma: number | null = null;
  for (let t = 0; t < T; t++) {
    const zv = trailingZ(vol, t, p.historyDays, minHist, p.zClip);
    const zc = trailingZ(cob, t, p.historyDays, minHist, p.zClip);
    let raw: number;
    if (toneAvail[t] && a + b + g > 0) {
      const zt = trailingZ(tone, t, p.historyDays, minHist, p.zClip);
      raw = (a * zv + b * zt + g * zc) / (a + b + g);
    } else {
      // Sin tono: se renormaliza entre volumen y cobertura (nunca se inventa un tono neutro).
      raw = a + g > 0 ? (a * zv + g * zc) / (a + g) : 0;
    }
    ewma = ewma == null ? raw : k * raw + (1 - k) * ewma;
    out.push({
      day: days[t],
      index: clamp01(50 + 10 * ewma),
      raw,
      vol: vol[t],
      volScore: clamp01(50 + 10 * vol[t]),
      tone: tone[t],
      toneAvailable: toneAvail[t],
      toneCoverage: toneCov[t],
      cob: cob[t],
      presence: presence[t],
      balance: balance[t],
      warmup: t < minHist - 1,
      count: total[t],
      categories: catPoints[t],
    });
  }
  return out;
}

/** Resumen del tono en un período: cuántos días tienen tono confiable y la cobertura media. */
export function toneAvailability(points: readonly IndexPoint[]): { days: number; availableDays: number; meanCoverage: number } {
  const n = points.length;
  return {
    days: n,
    availableDays: points.filter((p) => p.toneAvailable).length,
    meanCoverage: n ? mean(points.map((p) => p.toneCoverage)) : 0,
  };
}

// ---------------------------------------------------------------------------
// 3. Alineación con encuestas

export interface WaveObservation {
  waveId: string;
  firmId: string;
  firmName: string;
  fieldStart: string;
  fieldEnd: string;
  value: number;
}

export const DEFAULT_LAGS = [0, 3, 7, 14] as const;

/** X_j(ℓ): media del índice entre field_start − ℓ y field_end − ℓ (sin días de warm-up). */
export function windowMean(points: readonly IndexPoint[], fieldStart: string, fieldEnd: string, lag = 0): number | null {
  const from = addDays(fieldStart, -lag);
  const to = addDays(fieldEnd, -lag);
  const vals = points.filter((p) => !p.warmup && p.day >= from && p.day <= to).map((p) => p.index);
  return vals.length ? mean(vals) : null;
}

export interface AlignedWave extends WaveObservation {
  byLag: Record<number, number | null>;
}

export function alignWaves(points: readonly IndexPoint[], waves: readonly WaveObservation[], lags: readonly number[] = DEFAULT_LAGS): AlignedWave[] {
  return [...waves]
    .sort((x, y) => x.fieldEnd.localeCompare(y.fieldEnd) || x.firmName.localeCompare(y.firmName))
    .map((wv) => ({ ...wv, byLag: Object.fromEntries(lags.map((l) => [l, windowMean(points, wv.fieldStart, wv.fieldEnd, l)])) }));
}

export function pearson(xs: readonly number[], ys: readonly number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  const mx = mean(xs.slice(0, n));
  const my = mean(ys.slice(0, n));
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  if (!(sxx > 1e-12) || !(syy > 1e-12)) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/** Rangos con empates promediados (1..n). */
export function ranks(xs: readonly number[]): number[] {
  const order = xs.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
  const r = new Array<number>(xs.length);
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let q = i; q <= j; q++) r[order[q][1]] = avg;
    i = j + 1;
  }
  return r;
}

export function spearman(xs: readonly number[], ys: readonly number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  return pearson(ranks(xs.slice(0, n)), ranks(ys.slice(0, n)));
}

export interface LagCorrelation {
  lag: number;
  /** Olas con valor de Pulso en su ventana de campo. */
  n: number;
  pearson: number | null;
  spearman: number | null;
  /** Pares de olas consecutivas de la misma firma (Δ encuesta vs Δ Pulso). */
  deltaPairs: number;
  deltaSpearman: number | null;
  /** % de pares donde encuesta y Pulso se mueven en el mismo sentido (0..1). */
  directionalHit: number | null;
}

/** Mínimo de olas por candidato antes de afirmar algo (EST, Page). */
export const MIN_WAVES_FOR_CLAIMS = 15;

export function waveCorrelations(points: readonly IndexPoint[], waves: readonly WaveObservation[], lags: readonly number[] = DEFAULT_LAGS): LagCorrelation[] {
  const aligned = alignWaves(points, waves, lags);
  return lags.map((lag) => {
    const rows = aligned.filter((r) => r.byLag[lag] != null);
    const xs = rows.map((r) => r.byLag[lag] as number);
    const ys = rows.map((r) => r.value);
    // Deltas dentro de cada firma (neutraliza el efecto casa).
    const byFirm = new Map<string, AlignedWave[]>();
    for (const r of rows) byFirm.set(r.firmId, [...(byFirm.get(r.firmId) ?? []), r]);
    const dx: number[] = [];
    const dy: number[] = [];
    for (const list of byFirm.values()) {
      for (let i = 1; i < list.length; i++) {
        dx.push((list[i].byLag[lag] as number) - (list[i - 1].byLag[lag] as number));
        dy.push(list[i].value - list[i - 1].value);
      }
    }
    let hits = 0;
    let judged = 0;
    for (let i = 0; i < dx.length; i++) {
      if (dx[i] === 0 || dy[i] === 0) continue;
      judged++;
      if (Math.sign(dx[i]) === Math.sign(dy[i])) hits++;
    }
    return {
      lag,
      n: rows.length,
      pearson: pearson(xs, ys),
      spearman: spearman(xs, ys),
      deltaPairs: dx.length,
      deltaSpearman: spearman(dx, dy),
      directionalHit: judged ? hits / judged : null,
    };
  });
}
