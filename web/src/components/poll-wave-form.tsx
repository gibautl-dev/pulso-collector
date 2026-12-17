"use client";

import { useActionState } from "react";
import type { FormActionState } from "@/lib/form-action";
import { POLL_FORM_RESULT_ROWS, POLL_METRIC_LABEL, POLL_METRIC_TYPES, type PollFirm, type PollWave } from "@/lib/polls";

type Action = (prev: FormActionState, formData: FormData) => Promise<FormActionState>;

const input = "block w-full rounded-md border border-slate-300 px-2 py-1.5 text-sm text-slate-800";

export function PollWaveForm({
  action,
  firms,
  candidates,
  initial,
  defaultCandidateId,
  cancelHref,
}: {
  action: Action;
  firms: Pick<PollFirm, "id" | "name" | "enabled">[];
  candidates: { id: string; name: string }[];
  initial?: PollWave | null;
  defaultCandidateId?: string;
  cancelHref?: string;
}) {
  const [state, formAction, pending] = useActionState(action, null as FormActionState);
  const rows = Array.from({ length: POLL_FORM_RESULT_ROWS }, (_, i) => initial?.results[i] ?? null);
  return (
    <form action={formAction} className="space-y-4" data-testid="poll-wave-form">
      {initial ? <input type="hidden" name="id" value={initial.id} /> : null}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="text-xs text-slate-600 sm:col-span-2">
          Encuestadora
          <select name="firm_id" required defaultValue={initial?.firm_id ?? ""} className={input}>
            <option value="" disabled>Elegí una firma</option>
            {firms.map((f) => (
              <option key={f.id} value={f.id}>{f.name}{f.enabled ? "" : " (apagada)"}</option>
            ))}
          </select>
        </label>
        <label className="text-xs text-slate-600">
          Alcance
          <input name="scope" defaultValue={initial?.scope ?? "AR"} placeholder="AR, PBA, CABA…" className={input} maxLength={20} />
        </label>
        <label className="text-xs text-slate-600">
          Publicada
          <input name="published_at" type="date" defaultValue={initial?.published_at ?? ""} className={input} />
        </label>
        <label className="text-xs text-slate-600">
          Inicio de campo
          <input name="field_start" type="date" required defaultValue={initial?.field_start ?? ""} className={input} />
        </label>
        <label className="text-xs text-slate-600">
          Fin de campo
          <input name="field_end" type="date" required defaultValue={initial?.field_end ?? ""} className={input} />
        </label>
        <label className="text-xs text-slate-600">
          Casos (n)
          <input name="sample_size" inputMode="numeric" defaultValue={initial?.sample_size ?? ""} className={input} />
        </label>
        <label className="text-xs text-slate-600">
          Margen de error (±)
          <input name="margin_of_error" inputMode="decimal" defaultValue={initial?.margin_of_error ?? ""} className={input} />
        </label>
        <label className="text-xs text-slate-600 sm:col-span-2">
          Enlace a la ficha o nota (obligatorio)
          <input name="source_url" type="url" required defaultValue={initial?.source_url ?? ""} placeholder="https://" className={input} />
        </label>
        <label className="text-xs text-slate-600 sm:col-span-2">
          Metodología
          <input name="methodology" defaultValue={initial?.methodology ?? ""} placeholder="Online, CATI, CAWI…" className={input} />
        </label>
        <label className="text-xs text-slate-600 sm:col-span-2 lg:col-span-4">
          Notas
          <input name="notes" defaultValue={initial?.notes ?? ""} className={input} />
        </label>
      </div>

      <fieldset>
        <legend className="text-xs font-semibold uppercase tracking-wide text-slate-500">Resultados publicados (%)</legend>
        <p className="mt-1 text-[11px] text-slate-500">Elegí el candidato si Pulso lo monitorea (para cruzarlo con el índice). Para otros sujetos, escribí el nombre. Filas vacías se ignoran.</p>
        <div className="mt-2 space-y-2">
          {rows.map((r, i) => (
            <div key={i} className="grid gap-2 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1fr)_6rem]">
              <select name={"result_candidate_" + i} defaultValue={r?.candidate_id ?? (i === 0 && !initial ? defaultCandidateId ?? "" : "")} className={input} aria-label={"Candidato fila " + (i + 1)}>
                <option value="">Sin candidato de Pulso</option>
                {candidates.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
              <input name={"result_subject_" + i} defaultValue={r?.subject_name ?? ""} placeholder="Sujeto (opcional si elegiste candidato)" className={input} aria-label={"Sujeto fila " + (i + 1)} />
              <select name={"result_metric_" + i} defaultValue={r?.metric_type ?? "imagen_positiva"} className={input} aria-label={"Métrica fila " + (i + 1)}>
                {POLL_METRIC_TYPES.map((m) => (
                  <option key={m} value={m}>{POLL_METRIC_LABEL[m]}</option>
                ))}
              </select>
              <input name={"result_value_" + i} inputMode="decimal" defaultValue={r ? String(r.value_pct).replace(".", ",") : ""} placeholder="%" className={input} aria-label={"Valor fila " + (i + 1)} />
            </div>
          ))}
        </div>
      </fieldset>

      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60">
          {pending ? "Guardando…" : initial ? "Guardar corrección" : "Cargar ola"}
        </button>
        {cancelHref ? (
          <a href={cancelHref} className="text-sm text-slate-600 hover:underline">Cancelar</a>
        ) : null}
        {state ? (
          <p className={"text-sm " + (state.ok ? "text-emerald-700" : "text-rose-700")} role="status">
            {state.ok ? state.message : state.error}
          </p>
        ) : null}
      </div>
    </form>
  );
}

export function DeletePollWaveButton({ action, waveId, label }: { action: Action; waveId: string; label: string }) {
  const [state, formAction, pending] = useActionState(action, null as FormActionState);
  return (
    <form
      action={formAction}
      onSubmit={(e) => {
        if (!window.confirm("¿Borrar la ola " + label + " y todos sus resultados?")) e.preventDefault();
      }}
      className="inline-flex items-center gap-2"
    >
      <input type="hidden" name="id" value={waveId} />
      <button type="submit" disabled={pending} className="text-xs font-medium text-rose-700 hover:underline disabled:opacity-60">
        {pending ? "Borrando…" : "Borrar"}
      </button>
      {state && !state.ok ? <span className="text-xs text-rose-700" role="status">{state.error}</span> : null}
    </form>
  );
}
