/** Encuestas para Pulso Index: tipos, etiquetas y validación del formulario de olas (puro). */
import type { Candidate } from "./types";
import type { WaveObservation } from "./pulso-index";

export const POLL_METRIC_TYPES = [
  "imagen_positiva",
  "imagen_negativa",
  "imagen_regular",
  "intencion_voto",
  "indecisos",
  "conocimiento",
] as const;
export type PollMetricType = (typeof POLL_METRIC_TYPES)[number];

export const POLL_METRIC_LABEL: Record<PollMetricType, string> = {
  imagen_positiva: "Imagen positiva",
  imagen_negativa: "Imagen negativa",
  imagen_regular: "Imagen regular",
  intencion_voto: "Intención de voto",
  indecisos: "Indecisos",
  conocimiento: "Conocimiento",
};

export function isPollMetricType(v: unknown): v is PollMetricType {
  return typeof v === "string" && (POLL_METRIC_TYPES as readonly string[]).includes(v);
}

export interface PollFirm {
  id: string;
  slug: string;
  name: string;
  website_url: string | null;
  x_handle: string | null;
  rss_url: string | null;
  methodology: string | null;
  frequency: string | null;
  notes: string | null;
  enabled: boolean;
}

export interface PollResult {
  id: string;
  wave_id: string;
  candidate_id: string | null;
  subject_name: string;
  metric_type: PollMetricType;
  value_pct: number;
}

export interface PollWave {
  id: string;
  firm_id: string;
  scope: string;
  field_start: string;
  field_end: string;
  published_at: string | null;
  sample_size: number | null;
  margin_of_error: number | null;
  methodology: string | null;
  source_url: string | null;
  notes: string | null;
  created_at: string;
  results: PollResult[];
}

export interface PollResultInput {
  candidate_id: string | null;
  subject_name: string;
  metric_type: PollMetricType;
  value_pct: number;
}

export interface PollWaveInput {
  id?: string;
  firm_id: string;
  scope: string;
  field_start: string;
  field_end: string;
  published_at: string | null;
  sample_size: number | null;
  margin_of_error: number | null;
  methodology: string | null;
  source_url: string | null;
  notes: string | null;
  results: PollResultInput[];
}

/** Filas de resultados que ofrece el formulario. */
export const POLL_FORM_RESULT_ROWS = 8;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPE_RE = /^[A-Z][A-Z0-9_-]{1,19}$/;

function isValidDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** "45,5" o "45.5" → 45.5; vacío → null; inválido → NaN. */
export function parseDecimal(raw: string): number | null {
  const s = raw.trim().replace("%", "").replace(",", ".");
  if (!s) return null;
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : Number.NaN;
}

function text(fd: { get(name: string): unknown }, name: string): string {
  const v = fd.get(name);
  return typeof v === "string" ? v.trim() : "";
}

export type ParseResult = { ok: true; value: PollWaveInput } | { ok: false; error: string };

export function parsePollWaveForm(
  fd: { get(name: string): unknown },
  ctx: { firms: Pick<PollFirm, "id">[]; candidates: Pick<Candidate, "id" | "name">[]; today: string },
): ParseResult {
  const id = text(fd, "id");
  if (id && !UUID_RE.test(id)) return { ok: false, error: "Ola no válida." };
  const firmId = text(fd, "firm_id");
  if (!ctx.firms.some((f) => f.id === firmId)) return { ok: false, error: "Elegí una encuestadora." };
  const scope = (text(fd, "scope") || "AR").toUpperCase();
  if (!SCOPE_RE.test(scope)) return { ok: false, error: "Alcance no válido (usá AR, PBA, CABA…)." };
  const fieldStart = text(fd, "field_start");
  const fieldEnd = text(fd, "field_end");
  if (!isValidDate(fieldStart) || !isValidDate(fieldEnd)) return { ok: false, error: "Completá las fechas de campo." };
  if (fieldEnd < fieldStart) return { ok: false, error: "El fin de campo no puede ser anterior al inicio." };
  if (fieldEnd > ctx.today) return { ok: false, error: "El campo no puede terminar en el futuro." };
  const publishedRaw = text(fd, "published_at");
  if (publishedRaw && !isValidDate(publishedRaw)) return { ok: false, error: "Fecha de publicación no válida." };
  if (publishedRaw && publishedRaw < fieldStart) return { ok: false, error: "La publicación no puede ser anterior al campo." };
  const nRaw = text(fd, "sample_size").replace(/\./g, "");
  const n = nRaw ? Number(nRaw) : null;
  if (n != null && (!Number.isInteger(n) || n <= 0)) return { ok: false, error: "Casos: un entero mayor a 0." };
  const moe = parseDecimal(text(fd, "margin_of_error"));
  if (moe != null && (Number.isNaN(moe) || moe <= 0 || moe > 20)) return { ok: false, error: "Margen de error entre 0 y 20." };
  const sourceUrl = text(fd, "source_url");
  if (!/^https?:\/\/\S+$/.test(sourceUrl)) return { ok: false, error: "Pegá el enlace a la ficha o nota de la fuente." };

  const results: PollResultInput[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < POLL_FORM_RESULT_ROWS; i++) {
    const candidateId = text(fd, "result_candidate_" + i);
    let subject = text(fd, "result_subject_" + i);
    const metric = text(fd, "result_metric_" + i);
    const valueRaw = text(fd, "result_value_" + i);
    if (!candidateId && !subject && !valueRaw) continue;
    const candidate = candidateId ? ctx.candidates.find((c) => c.id === candidateId) : null;
    if (candidateId && !candidate) return { ok: false, error: "Fila " + (i + 1) + ": candidato no válido." };
    if (!subject && candidate) subject = candidate.name;
    if (!subject) return { ok: false, error: "Fila " + (i + 1) + ": falta el sujeto." };
    if (subject.length > 120) return { ok: false, error: "Fila " + (i + 1) + ": sujeto demasiado largo." };
    if (!isPollMetricType(metric)) return { ok: false, error: "Fila " + (i + 1) + ": elegí la métrica." };
    const value = parseDecimal(valueRaw);
    if (value == null || Number.isNaN(value) || value < 0 || value > 100) return { ok: false, error: "Fila " + (i + 1) + ": el valor va de 0 a 100." };
    const key = subject.toLowerCase() + "|" + metric;
    if (seen.has(key)) return { ok: false, error: "Fila " + (i + 1) + ": sujeto y métrica repetidos." };
    seen.add(key);
    results.push({ candidate_id: candidate ? candidate.id : null, subject_name: subject, metric_type: metric, value_pct: value });
  }
  if (!results.length) return { ok: false, error: "Cargá al menos un resultado." };

  return {
    ok: true,
    value: {
      ...(id ? { id } : {}),
      firm_id: firmId,
      scope,
      field_start: fieldStart,
      field_end: fieldEnd,
      published_at: publishedRaw || null,
      sample_size: n,
      margin_of_error: moe,
      methodology: text(fd, "methodology") || null,
      source_url: sourceUrl,
      notes: text(fd, "notes") || null,
      results,
    },
  };
}

/** Olas de un candidato para una métrica, listas para alinear con el índice. */
export function waveObservations(waves: readonly PollWave[], firms: readonly Pick<PollFirm, "id" | "name">[], candidateId: string, metric: PollMetricType): WaveObservation[] {
  const firmName = new Map(firms.map((f) => [f.id, f.name]));
  const out: WaveObservation[] = [];
  for (const w of waves) {
    const r = w.results.find((x) => x.candidate_id === candidateId && x.metric_type === metric);
    if (!r) continue;
    out.push({ waveId: w.id, firmId: w.firm_id, firmName: firmName.get(w.firm_id) ?? "Encuestadora", fieldStart: w.field_start, fieldEnd: w.field_end, value: Number(r.value_pct) });
  }
  return out.sort((a, b) => a.fieldEnd.localeCompare(b.fieldEnd));
}

/** Métricas con al menos una ola para el candidato. */
export function metricsForCandidate(waves: readonly PollWave[], candidateId: string): PollMetricType[] {
  const set = new Set<PollMetricType>();
  for (const w of waves) for (const r of w.results) if (r.candidate_id === candidateId) set.add(r.metric_type);
  return POLL_METRIC_TYPES.filter((m) => set.has(m));
}
