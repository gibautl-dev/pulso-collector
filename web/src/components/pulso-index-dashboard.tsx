"use client";

import { useMemo, useState } from "react";
import {
  CATEGORY_LABEL,
  DEFAULT_CATEGORY_WEIGHTS,
  DEFAULT_PARAMS,
  DEFAULT_LAGS,
  MIN_WAVES_FOR_CLAIMS,
  PARAMS_VERSION,
  PULSO_INDEX_CATEGORIES,
  alignWaves,
  computeSeries,
  toneAvailability,
  waveCorrelations,
  type DailyCategoryAgg,
  type IndexPoint,
  type PulsoIndexCategory,
} from "@/lib/pulso-index";
import { POLL_METRIC_LABEL, metricsForCandidate, waveObservations, type PollMetricType, type PollWave } from "@/lib/polls";

const FIRM_COLORS = ["#0ea5e9", "#f97316", "#10b981", "#a855f7", "#ef4444", "#eab308", "#14b8a6", "#ec4899", "#6366f1", "#84cc16", "#64748b"];

const fmt = (n: number | null | undefined, d = 1) => (n == null || !Number.isFinite(n) ? "—" : n.toFixed(d).replace(".", ","));
const pct = (n: number | null | undefined, d = 0) => (n == null || !Number.isFinite(n) ? "—" : (n * 100).toFixed(d).replace(".", ",") + "%");
const shortDay = (ymd: string) => Number(ymd.slice(8)) + "/" + Number(ymd.slice(5, 7));

export interface PulsoIndexDashboardProps {
  candidateId: string;
  candidateName: string;
  aggs: DailyCategoryAgg[];
  startDay: string;
  endDay: string;
  displayDays: number;
  waves: PollWave[];
  firms: { id: string; name: string }[];
  pollsReady: boolean;
}

function Kpi({ label, value, hint, tone = "default", testId }: { label: string; value: string; hint?: string; tone?: "default" | "muted" | "warn"; testId?: string }) {
  const color = tone === "muted" ? "text-slate-400" : tone === "warn" ? "text-amber-700" : "text-slate-900";
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm" data-testid={testId}>
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className={"mt-2 text-3xl font-semibold tabular-nums " + color}>{value}</p>
      {hint ? <p className="mt-1 text-xs text-slate-500">{hint}</p> : null}
    </div>
  );
}

function Slider({ label, value, min, max, step, onChange, est }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; est: number }) {
  return (
    <label className="block">
      <span className="flex items-baseline justify-between gap-2 text-xs text-slate-600">
        <span className="font-medium text-slate-800">{label}</span>
        <span className="tabular-nums">
          {fmt(value, 2)} <span className="text-slate-400">(EST {fmt(est, 2)})</span>
        </span>
      </span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="mt-1 w-full accent-indigo-600" aria-label={label} />
    </label>
  );
}

function DualChart({ points, waves, firmColor }: { points: IndexPoint[]; waves: ReturnType<typeof alignWaves>; firmColor: (id: string) => string }) {
  const W = 820;
  const H = 280;
  const pad = { l: 36, r: 12, t: 12, b: 28 };
  const n = points.length;
  if (!n) return null;
  const first = points[0].day;
  const last = points[n - 1].day;
  const x = (day: string) => {
    const i = Math.round((Date.parse(day + "T00:00:00Z") - Date.parse(first + "T00:00:00Z")) / 86_400_000);
    return pad.l + (n <= 1 ? 0 : (i / (n - 1)) * (W - pad.l - pad.r));
  };
  const y = (v: number) => pad.t + (1 - v / 100) * (H - pad.t - pad.b);
  const clampDay = (d: string) => (d < first ? first : d > last ? last : d);
  const visible = waves.filter((w) => w.fieldEnd >= first && w.fieldStart <= last);
  const path = points.map((p, i) => (i ? "L" : "M") + x(p.day).toFixed(1) + " " + y(p.index).toFixed(1)).join(" ");
  const ticks = points.filter((_, i) => i % Math.max(1, Math.ceil(n / 8)) === 0 || i === n - 1);
  return (
    <svg viewBox={"0 0 " + W + " " + H} className="h-auto w-full" role="img" aria-label="Pulso Index diario y olas de encuestas" data-testid="pulso-index-chart">
      {[0, 25, 50, 75, 100].map((v) => (
        <g key={v}>
          <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} stroke={v === 50 ? "#94a3b8" : "#e2e8f0"} strokeDasharray={v === 50 ? "4 4" : undefined} />
          <text x={pad.l - 6} y={y(v) + 3} textAnchor="end" fontSize="10" fill="#64748b">{v}</text>
        </g>
      ))}
      {visible.map((w) => {
        const x0 = x(clampDay(w.fieldStart));
        const x1 = x(clampDay(w.fieldEnd));
        return (
          <rect key={"band-" + w.waveId} x={x0} y={pad.t} width={Math.max(2, x1 - x0)} height={H - pad.t - pad.b} fill={firmColor(w.firmId)} opacity={0.12}>
            <title>{w.firmName + ": campo " + shortDay(w.fieldStart) + "–" + shortDay(w.fieldEnd)}</title>
          </rect>
        );
      })}
      <path d={path} fill="none" stroke="#4f46e5" strokeWidth={2} />
      {points.filter((p) => p.warmup).length ? (
        <text x={pad.l + 4} y={pad.t + 12} fontSize="10" fill="#b45309">Historia corta: el índice se estabiliza con 14+ días de datos</text>
      ) : null}
      {visible.map((w) => {
        const at = clampDay(w.fieldEnd);
        return (
          <circle key={"dot-" + w.waveId} cx={x(at)} cy={y(Math.max(0, Math.min(100, w.value)))} r={5} fill={firmColor(w.firmId)} stroke="white" strokeWidth={1.5}>
            <title>{w.firmName + ": " + fmt(w.value) + "% (campo " + shortDay(w.fieldStart) + "–" + shortDay(w.fieldEnd) + "). Pulso en campo: " + fmt(w.byLag[0])}</title>
          </circle>
        );
      })}
      {ticks.map((p) => (
        <text key={"t-" + p.day} x={x(p.day)} y={H - 8} textAnchor="middle" fontSize="10" fill="#64748b">{shortDay(p.day)}</text>
      ))}
    </svg>
  );
}

export function PulsoIndexDashboard(props: PulsoIndexDashboardProps) {
  const { candidateId, aggs, startDay, endDay, displayDays, waves, firms, pollsReady } = props;
  const [weights, setWeights] = useState<Record<PulsoIndexCategory, number>>({ ...DEFAULT_CATEGORY_WEIGHTS });
  const [alpha, setAlpha] = useState(DEFAULT_PARAMS.alpha);
  const [beta, setBeta] = useState(DEFAULT_PARAMS.beta);
  const [gamma, setGamma] = useState(DEFAULT_PARAMS.gamma);
  const metrics = useMemo(() => metricsForCandidate(waves, candidateId), [waves, candidateId]);
  const [metric, setMetric] = useState<PollMetricType>(metrics[0] ?? "imagen_positiva");

  const series = useMemo(
    () => computeSeries(aggs, { startDay, endDay }, { categoryWeights: weights, alpha, beta, gamma }),
    [aggs, startDay, endDay, weights, alpha, beta, gamma],
  );
  const shown = series.slice(-displayDays);
  const last = shown[shown.length - 1];
  const toneInfo = toneAvailability(shown);
  const firmIndex = new Map(firms.map((f, i) => [f.id, i]));
  const firmColor = (id: string) => FIRM_COLORS[(firmIndex.get(id) ?? 0) % FIRM_COLORS.length];
  const obs = useMemo(() => waveObservations(waves, firms, candidateId, metric), [waves, firms, candidateId, metric]);
  const aligned = useMemo(() => alignWaves(series, obs, DEFAULT_LAGS), [series, obs]);
  const corr = useMemo(() => waveCorrelations(series, obs, DEFAULT_LAGS), [series, obs]);
  const modified =
    alpha !== DEFAULT_PARAMS.alpha || beta !== DEFAULT_PARAMS.beta || gamma !== DEFAULT_PARAMS.gamma || PULSO_INDEX_CATEGORIES.some((c) => weights[c] !== DEFAULT_CATEGORY_WEIGHTS[c]);
  const reset = () => {
    setWeights({ ...DEFAULT_CATEGORY_WEIGHTS });
    setAlpha(DEFAULT_PARAMS.alpha);
    setBeta(DEFAULT_PARAMS.beta);
    setGamma(DEFAULT_PARAMS.gamma);
  };
  const candidateWaves = waves.filter((w) => w.results.some((r) => r.candidate_id === candidateId));
  const presentCount = last ? Math.round(last.presence * 6) : 0;

  if (!last) return null;

  return (
    <div className="space-y-6" data-testid="pulso-index-dashboard">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <Kpi testId="kpi-index" label="Pulso Index" value={fmt(last.index)} hint={"0–100, base 50 · " + shortDay(last.day) + (modified ? " · pesos calibrados" : " · pesos EST")} />
        <Kpi label="Volumen normalizado" value={fmt(last.volScore)} hint={last.count + " menciones en 7 días (ponderadas por fuente)"} />
        <Kpi label="Cobertura transversal" value={pct(last.cob)} hint={"Presente en " + presentCount + " de 6 categorías · equilibrio " + pct(last.balance)} />
        {last.toneAvailable ? (
          <Kpi testId="kpi-tone" label="Tono neto" value={fmt((last.tone ?? 0) * 100, 0)} hint={"−150 a +100 · clasificación IA en " + pct(last.toneCoverage) + " de las menciones"} />
        ) : (
          <Kpi
            testId="kpi-tone"
            label="Tono neto"
            value="Sin dato"
            tone="warn"
            hint={"Faltan clasificaciones de IA: " + pct(last.toneCoverage) + " clasificadas en 7 días (mínimo 50%). El índice usa solo volumen y cobertura; no se asume tono neutro."}
          />
        )}
        <Kpi label="Olas cargadas" value={String(candidateWaves.length)} hint={pollsReady ? obs.length + " con " + POLL_METRIC_LABEL[metric].toLowerCase() : "Falta aplicar la migración de encuestas"} tone={pollsReady ? "default" : "muted"} />
      </div>

      {toneInfo.availableDays < toneInfo.days ? (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900" data-testid="tone-gap">
          Tono confiable en {toneInfo.availableDays} de {toneInfo.days} días del período (cobertura media de clasificación {pct(toneInfo.meanCoverage)}). En los días sin tono, el
          índice se calcula con volumen y cobertura renormalizados. Cuando vuelva la clasificación con IA hay que reprocesar el hueco.
        </p>
      ) : null}

      <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Pulso Index vs. encuestas</h2>
            <p className="mt-0.5 text-xs text-slate-500">Línea: índice diario suavizado (EWMA 7 días). Franjas: período de campo de cada ola. Puntos: valor publicado (%).</p>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-600">
            Métrica
            <select value={metric} onChange={(e) => setMetric(e.target.value as PollMetricType)} className="rounded-md border border-slate-300 px-2 py-1 text-xs" aria-label="Métrica de encuesta">
              {(metrics.length ? metrics : (["imagen_positiva"] as PollMetricType[])).map((m) => (
                <option key={m} value={m}>{POLL_METRIC_LABEL[m]}</option>
              ))}
            </select>
          </label>
        </header>
        <div className="px-3 py-4">
          <DualChart points={shown} waves={aligned} firmColor={firmColor} />
          {aligned.length ? (
            <div className="mt-2 flex flex-wrap gap-3 px-2 text-[11px] text-slate-600">
              {[...new Map(aligned.map((w) => [w.firmId, w.firmName])).entries()].map(([id, name]) => (
                <span key={id} className="inline-flex items-center gap-1">
                  <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: firmColor(id) }} />
                  {name}
                </span>
              ))}
            </div>
          ) : (
            <p className="mt-2 px-2 text-xs text-slate-500">Todavía no hay olas de {POLL_METRIC_LABEL[metric].toLowerCase()} cargadas para este candidato.</p>
          )}
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <section className="rounded-xl border border-slate-200 bg-white shadow-sm" data-testid="pulso-index-breakdown">
          <header className="border-b border-slate-100 px-5 py-4">
            <h2 className="text-sm font-semibold text-slate-900">Desglose por categoría</h2>
            <p className="mt-0.5 text-xs text-slate-500">Últimos 7 días al {shortDay(last.day)}. Streamings, TV, Radio y Diarios salen de canales curados de YouTube (título, descripción y tags; sin audio).</p>
          </header>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="px-5 py-2 font-medium">Categoría</th>
                  <th className="px-3 py-2 text-right font-medium">Peso</th>
                  <th className="px-3 py-2 text-right font-medium">Menciones</th>
                  <th className="px-3 py-2 text-right font-medium">z vol.</th>
                  <th className="px-3 py-2 text-right font-medium">Aporte vol.</th>
                  <th className="px-3 py-2 font-medium">Reparto</th>
                  <th className="px-5 py-2 text-right font-medium">Tono</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {PULSO_INDEX_CATEGORIES.map((c) => {
                  const cp = last.categories[c];
                  return (
                    <tr key={c} className={cp.count === 0 ? "text-slate-400" : ""}>
                      <td className="px-5 py-2 font-medium text-slate-800">{CATEGORY_LABEL[c]}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(weights[c], 1)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{cp.count}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{fmt(cp.z, 2)}</td>
                      <td className={"px-3 py-2 text-right tabular-nums " + (cp.volContribution > 0 ? "text-emerald-700" : cp.volContribution < 0 ? "text-rose-700" : "")}>
                        {(cp.volContribution > 0 ? "+" : "") + fmt(cp.volContribution, 2)}
                      </td>
                      <td className="px-3 py-2">
                        {c === "youtube_otros" ? (
                          <span className="text-[11px] text-slate-400">no cuenta</span>
                        ) : (
                          <div className="flex items-center gap-2">
                            <div className="h-1.5 w-20 rounded-full bg-slate-100">
                              <div className="h-1.5 rounded-full bg-indigo-500" style={{ width: Math.round(cp.share * 100) + "%" }} />
                            </div>
                            <span className="text-[11px] tabular-nums">{pct(cp.share)}</span>
                          </div>
                        )}
                      </td>
                      <td className="px-5 py-2 text-right tabular-nums">{cp.tone == null ? "—" : fmt(cp.tone * 100, 0)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white shadow-sm" data-testid="pulso-index-calibrator">
          <header className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Calibrador de pesos</h2>
              <p className="mt-0.5 text-xs text-slate-500">Recalcula en vivo. No guarda nada en la base. Versión base {PARAMS_VERSION}.</p>
            </div>
            <button type="button" onClick={reset} disabled={!modified} className="rounded-lg border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              Volver a EST
            </button>
          </header>
          <div className="space-y-3 px-5 py-4">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Componentes</p>
            <Slider label="α Volumen" value={alpha} min={0} max={1} step={0.05} onChange={setAlpha} est={DEFAULT_PARAMS.alpha} />
            <Slider label="β Tono" value={beta} min={0} max={1} step={0.05} onChange={setBeta} est={DEFAULT_PARAMS.beta} />
            <Slider label="γ Cobertura" value={gamma} min={0} max={1} step={0.05} onChange={setGamma} est={DEFAULT_PARAMS.gamma} />
            <p className="pt-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">Categorías (orientadas a indecisos)</p>
            {PULSO_INDEX_CATEGORIES.map((c) => (
              <Slider key={c} label={CATEGORY_LABEL[c]} value={weights[c]} min={0} max={2} step={0.1} onChange={(v) => setWeights((w) => ({ ...w, [c]: v }))} est={DEFAULT_CATEGORY_WEIGHTS[c]} />
            ))}
          </div>
        </section>
      </div>

      <section className="rounded-xl border border-slate-200 bg-white shadow-sm" data-testid="pulso-index-correlation">
        <header className="border-b border-slate-100 px-5 py-4">
          <h2 className="text-sm font-semibold text-slate-900">Alineación con encuestas · {POLL_METRIC_LABEL[metric]}</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Pulso promediado en la ventana de campo de cada ola (nunca en la fecha de publicación), con rezagos de 0, 3, 7 y 14 días. Los deltas se comparan dentro de
            cada firma para neutralizar el efecto casa.
          </p>
        </header>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-100 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-5 py-2 font-medium">Rezago</th>
                <th className="px-3 py-2 text-right font-medium">Olas</th>
                <th className="px-3 py-2 text-right font-medium">Pearson</th>
                <th className="px-3 py-2 text-right font-medium">Spearman</th>
                <th className="px-3 py-2 text-right font-medium">Pares Δ</th>
                <th className="px-3 py-2 text-right font-medium">Spearman Δ</th>
                <th className="px-5 py-2 text-right font-medium">Acierto direccional</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {corr.map((r) => (
                <tr key={r.lag}>
                  <td className="px-5 py-2 font-medium text-slate-800">{r.lag} días</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.n}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.pearson, 2)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.spearman, 2)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{r.deltaPairs}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{fmt(r.deltaSpearman, 2)}</td>
                  <td className="px-5 py-2 text-right tabular-nums">{pct(r.directionalHit)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="border-t border-slate-100 px-5 py-3 text-xs text-amber-800">
          Hipótesis en calibración: con menos de {MIN_WAVES_FOR_CLAIMS} olas por candidato estas correlaciones no permiten afirmar nada. El índice mide conversación mediática,
          no intención de voto.
        </p>
        {aligned.length ? (
          <ul className="divide-y divide-slate-100 border-t border-slate-100 text-sm">
            {[...aligned].reverse().map((w) => (
              <li key={w.waveId} className="flex flex-wrap items-center justify-between gap-2 px-5 py-2">
                <span className="flex items-center gap-2">
                  <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: firmColor(w.firmId) }} />
                  <span className="font-medium text-slate-800">{w.firmName}</span>
                  <span className="text-xs text-slate-500">campo {shortDay(w.fieldStart)}–{shortDay(w.fieldEnd)}</span>
                </span>
                <span className="text-xs tabular-nums text-slate-600">
                  Encuesta {fmt(w.value)}% · Pulso en campo {fmt(w.byLag[0])} · con 7 días de rezago {fmt(w.byLag[7])}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </div>
  );
}
