import { describe, expect, it } from "vitest";
import { metricsForCandidate, parseDecimal, parsePollWaveForm, waveObservations, type PollWave } from "@/lib/polls";

const FIRM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CAND = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ctx = { firms: [{ id: FIRM }], candidates: [{ id: CAND, name: "Diego Santilli" }], today: "2026-12-17" };

function fd(values: Record<string, string>) {
  return { get: (k: string) => values[k] ?? null };
}
const base = {
  firm_id: FIRM,
  scope: "pba",
  field_start: "2026-12-01",
  field_end: "2026-12-05",
  published_at: "2026-12-09",
  sample_size: "2.000",
  margin_of_error: "2,19",
  source_url: "https://example.com/ficha",
  result_candidate_0: CAND,
  result_metric_0: "imagen_positiva",
  result_value_0: "41,5",
  result_subject_1: "Indecisos",
  result_metric_1: "indecisos",
  result_value_1: "12",
};

describe("parsePollWaveForm", () => {
  it("valida y normaliza una ola con resultados", () => {
    const r = parsePollWaveForm(fd(base), ctx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ firm_id: FIRM, scope: "PBA", sample_size: 2000, margin_of_error: 2.19, published_at: "2026-12-09" });
    expect(r.value.results).toEqual([
      { candidate_id: CAND, subject_name: "Diego Santilli", metric_type: "imagen_positiva", value_pct: 41.5 },
      { candidate_id: null, subject_name: "Indecisos", metric_type: "indecisos", value_pct: 12 },
    ]);
    expect(r.value.id).toBeUndefined();
  });

  it.each([
    [{ firm_id: "x" }, /encuestadora/],
    [{ field_end: "2026-11-30" }, /anterior al inicio/],
    [{ field_start: "2026-02-30" }, /fechas de campo/],
    [{ field_end: "2026-12-20" }, /futuro/],
    [{ published_at: "2026-11-01" }, /publicación/],
    [{ sample_size: "-3" }, /Casos/],
    [{ margin_of_error: "25" }, /Margen/],
    [{ source_url: "" }, /enlace/],
    [{ scope: "pba norte" }, /Alcance/],
    [{ result_value_0: "120" }, /0 a 100/],
    [{ result_metric_0: "aprobacion" }, /métrica/],
    [{ result_candidate_0: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" }, /candidato no válido/],
    [{ result_subject_1: "Diego Santilli", result_metric_1: "imagen_positiva" }, /repetidos/],
    [{ id: "no-uuid" }, /Ola no válida/],
  ])("rechaza %o", (over, err) => {
    const r = parsePollWaveForm(fd({ ...base, ...over }), ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(err);
  });

  it("exige al menos un resultado", () => {
    const { result_candidate_0, result_metric_0, result_value_0, result_subject_1, result_metric_1, result_value_1, ...rest } = base;
    void result_candidate_0; void result_metric_0; void result_value_0; void result_subject_1; void result_metric_1; void result_value_1;
    const r = parsePollWaveForm(fd(rest), ctx);
    expect(r).toEqual({ ok: false, error: "Cargá al menos un resultado." });
  });

  it("con id es una corrección", () => {
    const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const r = parsePollWaveForm(fd({ ...base, id }), ctx);
    expect(r.ok && r.value.id).toBe(id);
  });

  it("parseDecimal acepta coma, punto y %", () => {
    expect(parseDecimal("45,5")).toBe(45.5);
    expect(parseDecimal("45.5%")).toBe(45.5);
    expect(parseDecimal("")).toBeNull();
    expect(Number.isNaN(parseDecimal("abc"))).toBe(true);
  });
});

describe("waveObservations", () => {
  const wave = (id: string, end: string, value: number, metric: PollWave["results"][number]["metric_type"] = "imagen_positiva"): PollWave => ({
    id, firm_id: FIRM, scope: "AR", field_start: end, field_end: end, published_at: null, sample_size: null, margin_of_error: null,
    methodology: null, source_url: null, notes: null, created_at: end,
    results: [{ id: id + "r", wave_id: id, candidate_id: CAND, subject_name: "Diego Santilli", metric_type: metric, value_pct: value }],
  });
  it("filtra por candidato y métrica y ordena por fin de campo", () => {
    const waves = [wave("2", "2026-12-05", 41), wave("1", "2026-11-05", 39), wave("3", "2026-12-06", 30, "imagen_negativa")];
    const obs = waveObservations(waves, [{ id: FIRM, name: "Zuban Córdoba" }], CAND, "imagen_positiva");
    expect(obs.map((o) => [o.waveId, o.value, o.firmName])).toEqual([["1", 39, "Zuban Córdoba"], ["2", 41, "Zuban Córdoba"]]);
    expect(metricsForCandidate(waves, CAND)).toEqual(["imagen_positiva", "imagen_negativa"]);
    expect(metricsForCandidate(waves, "otro")).toEqual([]);
  });
});
