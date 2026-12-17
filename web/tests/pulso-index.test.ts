import { describe, expect, it } from "vitest";
import {
  CATEGORY_LABEL,
  COVERAGE_CATEGORIES,
  DEFAULT_CATEGORY_WEIGHTS,
  DEFAULT_PARAMS,
  GOOGLE_IN_MEDIOS_FACTOR,
  addDays,
  alignWaves,
  bucketMentions,
  computeSeries,
  confirmedSuspiciousKeys,
  dayRange,
  mentionCategory,
  mentionNoiseWeight,
  normalizeTitle,
  pearson,
  ranks,
  spearman,
  toneAvailability,
  toneWeight,
  trailingZ,
  waveCorrelations,
  windowMean,
  type DailyCategoryAgg,
  type IndexPoint,
  type PulsoIndexCategory,
} from "@/lib/pulso-index";
import { mention } from "./helpers";

const NONE = new Set<string>();

function agg(day: string, category: PulsoIndexCategory, over: Partial<DailyCategoryAgg> = {}): DailyCategoryAgg {
  return { day, category, count: 0, volume: 0, classified: 0, candidateClassified: 0, toneNum: 0, toneDen: 0, ...over };
}

/** Serie sintética: volumen base en todas las categorías + extras por día. */
function synthetic(days: string[], base: number, extra: (day: string, i: number) => Partial<Record<PulsoIndexCategory, number>> = () => ({})) {
  const out: DailyCategoryAgg[] = [];
  days.forEach((d, i) => {
    const ex = extra(d, i);
    for (const c of Object.keys(DEFAULT_CATEGORY_WEIGHTS) as PulsoIndexCategory[]) {
      const v = base + (ex[c] ?? 0) + ((i * 7 + c.length) % 3); // algo de ruido determinístico
      out.push(agg(d, c, { count: v, volume: v }));
    }
  });
  return out;
}

describe("pesos EST de la Page", () => {
  it("usa los pesos por categoría y componentes de la Page", () => {
    expect(DEFAULT_CATEGORY_WEIGHTS).toEqual({ tv: 1, radio: 0.9, streaming: 0.8, diario: 0.8, medios: 0.8, youtube_otros: 0.5, x: 0.4 });
    expect(GOOGLE_IN_MEDIOS_FACTOR * 0.8).toBeCloseTo(0.7, 10);
    expect([DEFAULT_PARAMS.alpha, DEFAULT_PARAMS.beta, DEFAULT_PARAMS.gamma]).toEqual([0.3, 0.5, 0.2]);
    expect(DEFAULT_PARAMS.kappa).toBe(5);
    expect(DEFAULT_PARAMS.presenceMin).toBe(3);
    expect(DEFAULT_PARAMS.historyDays).toBe(90);
    expect(DEFAULT_PARAMS.ewmaSpan).toBe(7);
    expect(COVERAGE_CATEGORIES).toEqual(["streaming", "tv", "radio", "diario", "medios", "x"]);
    expect(CATEGORY_LABEL.medios).toBe("Medios digitales");
  });
});

describe("categorías y ruido", () => {
  it("mapea fuentes reales de Pulso a categorías", () => {
    expect(mentionCategory({ source: "youtube", metrics: { channel_category: "tv" } })).toBe("tv");
    expect(mentionCategory({ source: "youtube", metrics: { channel_category: "radio" } })).toBe("radio");
    expect(mentionCategory({ source: "youtube", metrics: { channel_category: "streaming" } })).toBe("streaming");
    expect(mentionCategory({ source: "youtube", metrics: { channel_category: "diario" } })).toBe("diario");
    expect(mentionCategory({ source: "youtube", metrics: {} })).toBe("youtube_otros");
    expect(mentionCategory({ source: "youtube", metrics: null })).toBe("youtube_otros");
    for (const s of ["rss_media", "google_news", "google_alerts"]) expect(mentionCategory({ source: s, metrics: null })).toBe("medios");
    expect(mentionCategory({ source: "x", metrics: null })).toBe("x");
    expect(mentionCategory({ source: "wikipedia", metrics: null })).toBeNull();
  });

  it("comentarios de YouTube 0,5, sospechosas confirmadas 0, propias 0, Google 0,875", () => {
    const video = mention({ source: "youtube", url: "https://www.youtube.com/watch?v=abcdefghijk" });
    const comment = mention({ source: "youtube", url: "https://www.youtube.com/watch?v=abcdefghijk&lc=1", metrics: { video_id: "abcdefghijk" } });
    expect(mentionNoiseWeight(video, NONE)).toBe(1);
    expect(mentionNoiseWeight(comment, NONE)).toBe(0.5);
    expect(mentionNoiseWeight(mention({ source: "google_news" }), NONE)).toBeCloseTo(0.875);
    expect(mentionNoiseWeight(mention({ source: "rss_media" }), NONE)).toBe(1);
    expect(mentionNoiseWeight(mention({ source: "x", account_relation: "own" }), NONE)).toBe(0);
    expect(mentionNoiseWeight(mention({ source: "x", account_relation: "reference" }), NONE)).toBe(0);
    const flagged = confirmedSuspiciousKeys([
      { platform: "x", handle: "@Troll1", account_key: "1", status: "reviewed_suspicious" },
      { platform: "x", handle: "denunciado", account_key: "2", status: "reported_manual" },
      { platform: "x", handle: "pendiente", account_key: "3", status: "pending" },
      { platform: "x", handle: "descartado", account_key: "4", status: "discarded" },
    ]);
    expect([...flagged].sort()).toEqual(["x:denunciado", "x:troll1"]);
    expect(mentionNoiseWeight(mention({ source: "x", author_handle: "troll1" }), flagged)).toBe(0);
    expect(mentionNoiseWeight(mention({ source: "x", author_handle: "pendiente" }), flagged)).toBe(1);
  });

  it("normaliza títulos para deduplicar réplicas", () => {
    expect(normalizeTitle("Santilli habló de seguridad - Clarín")).toBe("santilli hablo de seguridad");
    expect(normalizeTitle("SANTILLI HABLÓ DE SEGURIDAD")).toBe("santilli hablo de seguridad");
    expect(normalizeTitle(null)).toBe("");
  });

  it("toneWeight = relevancia × confianza (relevancia faltante = media)", () => {
    expect(toneWeight({ relevance: "alta", tone_confidence: 0.8 })).toBeCloseTo(0.8);
    expect(toneWeight({ relevance: "baja", tone_confidence: "0.5" })).toBeCloseTo(0.15);
    expect(toneWeight({ relevance: null, tone_confidence: 1 })).toBeCloseTo(0.6);
    expect(toneWeight({ relevance: "media", tone_confidence: null })).toBe(0);
  });
});

describe("bucketMentions", () => {
  it("agrupa por día de Buenos Aires y categoría, deduplica Medios y descarta sospechosas", () => {
    const flagged = new Set(["x:troll"]);
    const rows = bucketMentions(
      [
        mention({ source: "rss_media", title: "Santilli recorrió La Matanza - Clarín", published_at: "2026-12-10T13:00:00Z" }),
        mention({ source: "google_news", title: "Santilli recorrió La Matanza - Clarín", published_at: "2026-12-10T14:00:00Z" }),
        mention({ source: "google_alerts", title: "Otra nota distinta sobre Santilli", published_at: "2026-12-10T14:00:00Z" }),
        // 01:00 UTC del 11 = 22:00 del 10 en Buenos Aires
        mention({ source: "x", author_handle: "vecino", published_at: "2026-12-11T01:00:00Z", tone: "a_favor", relevance: "alta", tone_confidence: 1 }),
        mention({ source: "x", author_handle: "troll", published_at: "2026-12-10T15:00:00Z" }),
        mention({ source: "youtube", url: "https://www.youtube.com/watch?v=abcdefghijk", metrics: { channel_category: "tv" }, published_at: "2026-12-10T15:00:00Z", tone: "critica", target: "other" }),
        mention({ source: "wikipedia", published_at: "2026-12-10T15:00:00Z" }),
      ],
      { flagged },
    );
    const by = Object.fromEntries(rows.map((r) => [r.day + "|" + r.category, r]));
    expect(Object.keys(by).sort()).toEqual(["2026-12-10|medios", "2026-12-10|tv", "2026-12-10|x"]);
    expect(by["2026-12-10|medios"].count).toBe(2);
    expect(by["2026-12-10|medios"].volume).toBeCloseTo(1 + 0.875); // RSS gana a Google en la réplica
    expect(by["2026-12-10|x"].count).toBe(1);
    expect(by["2026-12-10|x"].toneNum).toBeCloseTo(1);
    expect(by["2026-12-10|x"].toneDen).toBeCloseTo(1);
    // TV clasificada pero sobre otro: cuenta como clasificada, no suma tono.
    expect(by["2026-12-10|tv"].classified).toBe(1);
    expect(by["2026-12-10|tv"].candidateClassified).toBe(0);
    expect(by["2026-12-10|tv"].toneDen).toBe(0);
  });

  it("las menciones sin clasificar suman volumen pero no tono", () => {
    const rows = bucketMentions([
      mention({ source: "rss_media", title: "Nota uno larga sobre el candidato", tone: null, classified_at: null, target: null }),
      mention({ source: "rss_media", title: "Nota dos larga sobre el candidato", tone: "critica", relevance: "alta", tone_confidence: 1 }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 2, classified: 1, candidateClassified: 1 });
    expect(rows[0].toneNum).toBeCloseTo(-1);
  });
});

describe("trailingZ", () => {
  it("z contra la historia disponible, con warm-up, desvío nulo y recorte", () => {
    const s = [1, 1, 1, 1, 1];
    expect(trailingZ(s, 4, 90, 3, 3)).toBe(0);
    const t = [0, 1, 0, 1, 0, 1, 100];
    expect(trailingZ(t, 6, 90, 3, 3)).toBeGreaterThan(2);
    expect(trailingZ([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1000], 19, 90, 3, 3)).toBe(3);
    expect(trailingZ([1, 2], 1, 90, 3, 3)).toBe(0); // menos historia que el mínimo
    expect(trailingZ([1, null, 3, null, 5], 4, 90, 3, 3)).toBeCloseTo((5 - 3) / Math.sqrt(8 / 3));
  });
});

describe("computeSeries", () => {
  const days = dayRange("2026-08-01", "2026-12-15");
  const range = { startDay: days[0], endDay: days[days.length - 1] };

  it("devuelve un punto por día, 0–100, base ~50 con volumen estable", () => {
    const pts = computeSeries(synthetic(days, 10), range);
    expect(pts).toHaveLength(days.length);
    const tail = pts.slice(-30);
    for (const p of pts) {
      expect(p.index).toBeGreaterThanOrEqual(0);
      expect(p.index).toBeLessThanOrEqual(100);
    }
    expect(Math.abs(tail[tail.length - 1].index - 50)).toBeLessThan(10);
    expect(pts[0].warmup).toBe(true);
    expect(tail[0].warmup).toBe(false);
  });

  it("un pico de volumen sube el índice y el volumen normalizado", () => {
    const peakFrom = days.length - 10;
    const pts = computeSeries(synthetic(days, 10, (_d, i) => (i >= peakFrom ? { tv: 80, radio: 60, medios: 60 } : {})), range);
    const before = pts[peakFrom - 2];
    const after = pts[pts.length - 1];
    expect(after.index).toBeGreaterThan(before.index + 5);
    expect(after.volScore).toBeGreaterThan(60);
    expect(after.categories.tv.z).toBeGreaterThan(1);
    expect(after.categories.tv.volContribution).toBeGreaterThan(after.categories.x.volContribution);
  });

  it("un pico solo en X pesa menos que el mismo pico en TV (pesos a indecisos)", () => {
    const peakFrom = days.length - 10;
    const inX = computeSeries(synthetic(days, 10, (_d, i) => (i >= peakFrom ? { x: 100 } : {})), range);
    const inTv = computeSeries(synthetic(days, 10, (_d, i) => (i >= peakFrom ? { tv: 100 } : {})), range);
    expect(inTv[inTv.length - 1].vol).toBeGreaterThan(inX[inX.length - 1].vol);
    // Los pesos se pueden calibrar sin tocar la base: con X en 1 y TV en 0,4 se invierte.
    const w = { ...DEFAULT_CATEGORY_WEIGHTS, x: 1, tv: 0.4 };
    const inX2 = computeSeries(synthetic(days, 10, (_d, i) => (i >= peakFrom ? { x: 100 } : {})), range, { categoryWeights: w });
    const inTv2 = computeSeries(synthetic(days, 10, (_d, i) => (i >= peakFrom ? { tv: 100 } : {})), range, { categoryWeights: w });
    expect(inX2[inX2.length - 1].vol).toBeGreaterThan(inTv2[inTv2.length - 1].vol);
  });

  it("sin clasificaciones: toneAvailable false, tono null, sin balance neutro inventado", () => {
    const pts = computeSeries(synthetic(days, 10), range);
    const last = pts[pts.length - 1];
    expect(last.toneAvailable).toBe(false);
    expect(last.tone).toBeNull();
    expect(last.toneCoverage).toBe(0);
    expect(toneAvailability(pts)).toMatchObject({ availableDays: 0, meanCoverage: 0 });
    // Con beta = 1 y sin tono, el índice sigue saliendo de volumen y cobertura (no de un 0 falso).
    const onlyTone = computeSeries(synthetic(days, 10), range, { alpha: 0, beta: 1, gamma: 0 });
    expect(onlyTone.every((p) => p.index === 50)).toBe(true);
  });

  it("con clasificaciones suficientes calcula tono neto con κ y lo usa", () => {
    const aggs = synthetic(days, 10).map((a) =>
      a.category === "tv" ? { ...a, classified: a.count, candidateClassified: a.count, toneNum: 0.6 * a.count, toneDen: a.count } : { ...a, classified: a.count },
    );
    const pts = computeSeries(aggs, range);
    const last = pts[pts.length - 1];
    expect(last.toneAvailable).toBe(true);
    const tv = last.categories.tv;
    // TONO_k = Σωs / (Σω + κ) sobre la ventana de 7 días
    expect(tv.tone).toBeCloseTo((0.6 * tv.count) / (tv.count + 5), 6);
    expect(last.tone).toBeCloseTo(tv.tone as number, 6); // única categoría con tono
    expect(last.toneCoverage).toBe(1);
  });

  it("cobertura baja de clasificación (< 50%) degrada el tono a no disponible", () => {
    const aggs = synthetic(days, 10).map((a) =>
      a.category === "tv" ? { ...a, classified: 1, candidateClassified: 1, toneNum: 1, toneDen: 1 } : a,
    );
    const last = computeSeries(aggs, range).at(-1)!;
    expect(last.toneCoverage).toBeLessThan(0.5);
    expect(last.toneAvailable).toBe(false);
    expect(last.tone).toBeNull();
    expect(last.categories.tv.tone).not.toBeNull(); // el dato por categoría queda visible
  });

  it("hueco reciente de IA: el tono por categoría vuelve a null (sin residuos de punto flotante)", () => {
    const gapFrom = days.length - 10;
    const aggs = synthetic(days, 10).map((a, i) => {
      const t = Math.floor(i / 7);
      if (t >= gapFrom) return a;
      return { ...a, classified: a.count, candidateClassified: a.count, toneNum: 0.1 * a.count * 0.54, toneDen: 0.54 * a.count };
    });
    const pts = computeSeries(aggs, range);
    const last = pts.at(-1)!;
    for (const c of Object.keys(DEFAULT_CATEGORY_WEIGHTS) as PulsoIndexCategory[]) expect(last.categories[c].tone).toBeNull();
    expect(last.toneAvailable).toBe(false);
    expect(pts[gapFrom - 1].toneAvailable).toBe(true);
  });

  it("cobertura transversal: presencia y equilibrio (entropía normalizada)", () => {
    const d = dayRange("2026-12-01", "2026-12-07");
    const r = { startDay: d[0], endDay: d[6] };
    const even = computeSeries(d.flatMap((day) => COVERAGE_CATEGORIES.map((c) => agg(day, c, { count: 2, volume: 2 / DEFAULT_CATEGORY_WEIGHTS[c] }))), r).at(-1)!;
    expect(even.presence).toBe(1);
    expect(even.balance).toBeCloseTo(1, 6);
    expect(even.cob).toBeCloseTo(1, 6);
    const one = computeSeries(d.map((day) => agg(day, "x", { count: 5, volume: 5 })), r).at(-1)!;
    expect(one.presence).toBeCloseTo(1 / 6);
    expect(one.balance).toBe(0);
    expect(one.cob).toBeCloseTo(0.5 / 6);
    expect(one.categories.x.share).toBe(1);
    // youtube_otros no cuenta para cobertura
    const yt = computeSeries(d.map((day) => agg(day, "youtube_otros", { count: 50, volume: 50 })), r).at(-1)!;
    expect(yt.presence).toBe(0);
    expect(yt.cob).toBe(0);
  });

  it("presencia exige m = 3 menciones ponderadas en la ventana de 7 días", () => {
    const d = dayRange("2026-12-01", "2026-12-07");
    const r = { startDay: d[0], endDay: d[6] };
    const two = computeSeries([agg("2026-12-07", "tv", { count: 2, volume: 2 })], r).at(-1)!;
    expect(two.presence).toBe(0);
    const three = computeSeries([agg("2026-12-01", "tv", { count: 2, volume: 2 }), agg("2026-12-07", "tv", { count: 1, volume: 1 })], r).at(-1)!;
    expect(three.presence).toBeCloseTo(1 / 6);
    expect(three.categories.tv.volume).toBe(3);
  });

  it("serie vacía o sin datos no rompe", () => {
    expect(computeSeries([], { startDay: "2026-12-02", endDay: "2026-12-01" })).toEqual([]);
    const pts = computeSeries([], { startDay: "2026-12-01", endDay: "2026-12-10" });
    expect(pts.every((p) => p.index === 50 && p.count === 0 && p.cob === 0)).toBe(true);
  });
});

describe("alineación con encuestas", () => {
  function flat(from: string, to: string, value: (day: string) => number): IndexPoint[] {
    return dayRange(from, to).map((day) => ({ day, index: value(day), warmup: false }) as IndexPoint);
  }

  it("windowMean promedia la ventana de campo con rezago", () => {
    const pts = flat("2026-11-01", "2026-11-30", (d) => Number(d.slice(8)));
    expect(windowMean(pts, "2026-11-10", "2026-11-12")).toBe(11);
    expect(windowMean(pts, "2026-11-10", "2026-11-12", 7)).toBe(4);
    expect(windowMean(pts, "2026-12-10", "2026-12-12")).toBeNull();
    const warm = pts.map((p) => ({ ...p, warmup: p.day < "2026-11-11" }));
    expect(windowMean(warm, "2026-11-10", "2026-11-12")).toBe(11.5);
  });

  it("alignWaves ordena por fin de campo y calcula cada lag", () => {
    const pts = flat("2026-10-01", "2026-12-15", (d) => Number(d.slice(8)));
    const out = alignWaves(pts, [
      { waveId: "b", firmId: "f", firmName: "F", fieldStart: "2026-12-01", fieldEnd: "2026-12-05", value: 40 },
      { waveId: "a", firmId: "f", firmName: "F", fieldStart: "2026-11-25", fieldEnd: "2026-11-29", value: 38 },
    ], [0, 3, 7, 14]);
    expect(out.map((w) => w.waveId)).toEqual(["a", "b"]);
    expect(out[1].byLag[0]).toBe(3);
    expect(out[1].byLag[3]).toBe(windowMean(pts, "2026-11-28", "2026-12-02"));
    expect(Object.keys(out[0].byLag)).toEqual(["0", "3", "7", "14"]);
  });

  it("pearson, spearman y rangos con empates", () => {
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
    expect(pearson([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1);
    expect(pearson([1], [1])).toBeNull();
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeNull();
    expect(ranks([10, 20, 20, 5])).toEqual([2, 3.5, 3.5, 1]);
    expect(spearman([1, 2, 3, 4], [1, 4, 9, 16])).toBeCloseTo(1);
  });

  it("waveCorrelations: n, correlación, deltas dentro de cada firma y acierto direccional", () => {
    const pts = flat("2026-06-01", "2026-12-15", (d) => 40 + Number(d.slice(5, 7)) * 2); // sube por mes
    const waves = [
      { waveId: "1", firmId: "a", firmName: "A", fieldStart: "2026-09-01", fieldEnd: "2026-09-05", value: 30 },
      { waveId: "2", firmId: "a", firmName: "A", fieldStart: "2026-10-01", fieldEnd: "2026-10-05", value: 32 },
      { waveId: "3", firmId: "a", firmName: "A", fieldStart: "2026-11-01", fieldEnd: "2026-11-05", value: 35 },
      { waveId: "4", firmId: "b", firmName: "B", fieldStart: "2026-10-10", fieldEnd: "2026-10-12", value: 50 },
      { waveId: "5", firmId: "b", firmName: "B", fieldStart: "2026-11-10", fieldEnd: "2026-11-12", value: 49 },
      { waveId: "6", firmId: "b", firmName: "B", fieldStart: "2027-01-10", fieldEnd: "2027-01-12", value: 49 }, // fuera de la serie
    ];
    const [lag0] = waveCorrelations(pts, waves, [0]);
    expect(lag0.n).toBe(5);
    expect(lag0.pearson).not.toBeNull();
    expect(lag0.deltaPairs).toBe(3);
    expect(lag0.directionalHit).toBeCloseTo(2 / 3);
    const res = waveCorrelations(pts, waves.slice(0, 1));
    expect(res.map((r) => r.lag)).toEqual([0, 3, 7, 14]);
    expect(res[0]).toMatchObject({ n: 1, pearson: null, spearman: null, deltaPairs: 0, directionalHit: null });
  });

  it("addDays cruza meses y años", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});
