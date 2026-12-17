import Link from "next/link";
import { Card, EmptyState, PageHeader } from "@/components/ui";
import { PulsoIndexDashboard } from "@/components/pulso-index-dashboard";
import { DeletePollWaveButton, PollWaveForm } from "@/components/poll-wave-form";
import { requireStaff } from "@/lib/context";
import { POLL_METRIC_LABEL, type PollFirm, type PollWave } from "@/lib/polls";
import { DEFAULT_PARAMS, addDays, bucketMentions, confirmedSuspiciousKeys, type DailyCategoryAgg } from "@/lib/pulso-index";
import { regionFor } from "@/lib/region";
import { dayKey } from "@/lib/time";
import { deletePollWaveAction, savePollWaveAction } from "./actions";

export const metadata = { title: "Pulso Index · Panel Active · Pulso" };

const PERIODS = [30, 60, 90] as const;

const shortDay = (ymd: string) => Number(ymd.slice(8)) + "/" + Number(ymd.slice(5, 7)) + "/" + ymd.slice(2, 4);

function pick(v: string | string[] | undefined): string {
  return Array.isArray(v) ? v[0] ?? "" : v ?? "";
}

export default async function PulsoIndexPage({ searchParams }: PageProps<"/admin/pulso-index">) {
  const { repo, candidates } = await requireStaff();
  const sp = await searchParams;
  const candidate =
    candidates.find((c) => c.slug === pick(sp.c)) ??
    candidates.find((c) => !c.collection_paused && c.country !== "ES") ??
    candidates[0];
  const period = PERIODS.find((p) => String(p) === pick(sp.dias)) ?? 90;
  const editId = pick(sp.editar);

  if (!candidate) {
    return (
      <>
        <PageHeader title="Pulso Index" />
        <Card>
          <EmptyState>No hay candidatos cargados todavía.</EmptyState>
        </Card>
      </>
    );
  }

  const tz = regionFor(candidate.slug, candidate.country).timezone;
  const endDay = dayKey(new Date(), tz);
  // Historia extra para los z-scores (90 días) y la ventana móvil (7 días).
  const startDay = addDays(endDay, -(period + DEFAULT_PARAMS.historyDays + DEFAULT_PARAMS.windowDays - 1));
  const sinceIso = addDays(startDay, -1) + "T00:00:00Z";

  let aggs: DailyCategoryAgg[] = [];
  let mentionCount = 0;
  let truncated = false;
  let loadError: string | null = null;
  let flaggedCount = 0;
  let firms: PollFirm[] | null = null;
  let waves: PollWave[] | null = null;
  try {
    const [mentions, suspicious, firmRows, waveRows] = await Promise.all([
      repo.listPulsoIndexMentions(candidate.id, sinceIso),
      repo.listSuspiciousAccounts(candidate.id).catch(() => []),
      repo.listPollFirms().catch(() => null),
      repo.listPollWaves().catch(() => null),
    ]);
    const flagged = confirmedSuspiciousKeys(suspicious);
    flaggedCount = flagged.size;
    aggs = bucketMentions(mentions.items, { flagged, timeZone: tz });
    mentionCount = mentions.items.length;
    truncated = mentions.truncated;
    firms = firmRows;
    waves = waveRows;
  } catch {
    loadError = "No se pudieron leer las menciones para calcular el índice. Probá de nuevo en unos minutos.";
  }

  const pollsReady = firms != null && waves != null;
  const firmList = firms ?? [];
  const waveList = waves ?? [];
  const firmName = new Map(firmList.map((f) => [f.id, f.name]));
  const wavesPerFirm = new Map<string, number>();
  for (const w of waveList) wavesPerFirm.set(w.firm_id, (wavesPerFirm.get(w.firm_id) ?? 0) + 1);
  const candidateName = new Map(candidates.map((c) => [c.id, c.name]));
  const candidateWaves = waveList.filter((w) => w.results.some((r) => r.candidate_id === candidate.id));
  const editing = editId ? waveList.find((w) => w.id === editId) ?? null : null;
  const qs = (over: Record<string, string>) => "?" + new URLSearchParams({ c: candidate.slug, dias: String(period), ...over }).toString();

  return (
    <>
      <PageHeader
        title="Pulso Index"
        description="Tablero interno de Active (no lo ven los clientes). Resume en un número diario cuánto y cómo se habla de un candidato en TV, radio, streamings, diarios, medios digitales y X, y lo pone al lado de las encuestas por fecha de campo. Pesos y fórmula en calibración (EST)."
      >
        <form method="get" className="flex flex-wrap items-end gap-2" data-testid="pulso-index-filters">
          <label className="text-xs text-slate-600">
            Candidato
            <select name="c" defaultValue={candidate.slug} className="block rounded-md border border-slate-300 px-2 py-1.5 text-sm">
              {candidates.map((c) => (
                <option key={c.id} value={c.slug}>{c.name}</option>
              ))}
            </select>
          </label>
          <label className="text-xs text-slate-600">
            Período
            <select name="dias" defaultValue={String(period)} className="block rounded-md border border-slate-300 px-2 py-1.5 text-sm">
              {PERIODS.map((p) => (
                <option key={p} value={p}>{p} días</option>
              ))}
            </select>
          </label>
          <button type="submit" className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700">Ver</button>
        </form>
      </PageHeader>

      {loadError ? (
        <Card>
          <EmptyState>{loadError}</EmptyState>
        </Card>
      ) : (
        <>
          <p className="mb-4 text-xs text-slate-500" data-testid="pulso-index-meta">
            {candidate.name}: {mentionCount.toLocaleString("es-AR")} menciones leídas desde el {shortDay(startDay)} (incluye 97 días de historia para estandarizar).
            {flaggedCount ? " " + flaggedCount + " cuentas sospechosas confirmadas no suman." : ""}
            {truncated ? " Se alcanzó el tope de lectura: el período más viejo puede estar incompleto." : ""}
          </p>
          <PulsoIndexDashboard
            key={candidate.id + "-" + period}
            candidateId={candidate.id}
            candidateName={candidate.name}
            aggs={aggs}
            startDay={startDay}
            endDay={endDay}
            displayDays={period}
            waves={candidateWaves}
            firms={firmList.map((f) => ({ id: f.id, name: f.name }))}
            pollsReady={pollsReady}
          />
        </>
      )}

      {!pollsReady ? (
        <Card title="Encuestas" className="mt-6" testId="polls-missing">
          <p className="px-5 py-4 text-sm text-slate-600">
            Todavía no se aplicó la migración <code>deploy/pulso_index.sql</code>. El índice se calcula igual con las menciones; la carga de olas y el cruce con encuestas se
            activan cuando esté aplicada.
          </p>
        </Card>
      ) : (
        <>
          <div id="cargar-ola" className="mt-6 scroll-mt-6">
            <Card
              title={editing ? "Corregir ola" : "Cargar una ola"}
              subtitle="Carga curada desde la ficha pública de la encuestadora. Se alinea por fecha de campo. Nada de scraping."
              testId="poll-wave-panel"
            >
              <div className="px-5 py-4">
                {editId && !editing ? <p className="mb-3 text-sm text-rose-700">No se encontró esa ola.</p> : null}
                <PollWaveForm
                  key={editing?.id ?? "nueva"}
                  action={savePollWaveAction}
                  firms={firmList}
                  candidates={candidates.map((c) => ({ id: c.id, name: c.name }))}
                  initial={editing}
                  defaultCandidateId={candidate.id}
                  cancelHref={editing ? qs({}) : undefined}
                />
              </div>
            </Card>
          </div>

          <Card title="Olas cargadas" subtitle={waveList.length + " en total, de la más reciente a la más vieja"} className="mt-6" testId="poll-waves-list">
            {waveList.length ? (
              <ul className="divide-y divide-slate-100">
                {waveList.map((w) => (
                  <li key={w.id} className="grid gap-2 px-5 py-3 text-sm sm:grid-cols-[minmax(0,1fr)_auto]">
                    <div>
                      <p className="font-medium text-slate-800">
                        {firmName.get(w.firm_id) ?? "Encuestadora"} · {w.scope} · campo {shortDay(w.field_start)}–{shortDay(w.field_end)}
                      </p>
                      <p className="text-xs text-slate-500">
                        {w.sample_size ? "n = " + w.sample_size.toLocaleString("es-AR") : "n sin dato"}
                        {w.margin_of_error ? " · ±" + String(w.margin_of_error).replace(".", ",") : ""}
                        {w.methodology ? " · " + w.methodology : ""}
                        {w.published_at ? " · publicada " + shortDay(w.published_at) : ""}
                      </p>
                      <p className="mt-1 text-xs text-slate-600">
                        {w.results
                          .map((r) => (r.candidate_id ? candidateName.get(r.candidate_id) ?? r.subject_name : r.subject_name) + " " + POLL_METRIC_LABEL[r.metric_type].toLowerCase() + " " + String(r.value_pct).replace(".", ",") + "%")
                          .join(" · ")}
                      </p>
                    </div>
                    <div className="flex items-start gap-3">
                      {w.source_url ? (
                        <a href={w.source_url} target="_blank" rel="noreferrer" className="text-xs text-indigo-700 hover:underline">Fuente</a>
                      ) : null}
                      <Link href={qs({ editar: w.id }) + "#cargar-ola"} className="text-xs font-medium text-slate-700 hover:underline">Corregir</Link>
                      <DeletePollWaveButton action={deletePollWaveAction} waveId={w.id} label={(firmName.get(w.firm_id) ?? "") + " " + shortDay(w.field_end)} />
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState>Todavía no hay olas cargadas. Usá el formulario de arriba con la ficha pública de cada encuesta.</EmptyState>
            )}
          </Card>

          <Card title="Encuestadoras" subtitle={firmList.length + " firmas relevadas (verificadas el 17/12/2026)"} className="mt-6" testId="poll-firms">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-100 text-left text-xs uppercase tracking-wide text-slate-500">
                    <th className="px-5 py-2 font-medium">Firma</th>
                    <th className="px-3 py-2 font-medium">Frecuencia observada</th>
                    <th className="px-3 py-2 font-medium">Metodología</th>
                    <th className="px-5 py-2 text-right font-medium">Olas</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {firmList.map((f) => (
                    <tr key={f.id} className={f.enabled ? "" : "text-slate-400"}>
                      <td className="px-5 py-2.5 align-top">
                        <p className="font-medium text-slate-800">{f.name}</p>
                        <p className="text-xs">
                          {f.website_url ? (
                            <a href={f.website_url} target="_blank" rel="noreferrer" className="text-indigo-700 hover:underline">{f.website_url.replace(/^https?:\/\//, "")}</a>
                          ) : (
                            <span className="text-slate-400">sin sitio propio</span>
                          )}
                          {f.x_handle ? (
                            <>
                              {" · "}
                              <a href={"https://x.com/" + f.x_handle} target="_blank" rel="noreferrer" className="text-indigo-700 hover:underline">@{f.x_handle}</a>
                            </>
                          ) : null}
                        </p>
                      </td>
                      <td className="px-3 py-2.5 align-top text-xs text-slate-600">{f.frequency ?? "—"}</td>
                      <td className="px-3 py-2.5 align-top text-xs text-slate-600">{f.methodology ?? "—"}</td>
                      <td className="px-5 py-2.5 text-right align-top tabular-nums">{wavesPerFirm.get(f.id) ?? 0}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </>
  );
}
