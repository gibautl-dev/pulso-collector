"use server";

import { revalidatePath } from "next/cache";
import { requireStaff } from "@/lib/context";
import type { FormActionState } from "@/lib/form-action";
import { parsePollWaveForm } from "@/lib/polls";
import { dayKey } from "@/lib/time";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function friendly(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : "";
  if (/migración de Pulso Index|ya está cargada|No se encontró la ola|Solo el equipo/.test(msg)) return msg;
  return fallback;
}

export async function savePollWaveAction(_prev: FormActionState, formData: FormData): Promise<FormActionState> {
  const { repo, candidates } = await requireStaff();
  const firms = await repo.listPollFirms();
  if (!firms) return { ok: false, error: "Todavía no se aplicó la migración de Pulso Index (deploy/pulso_index.sql)." };
  const parsed = parsePollWaveForm(formData, { firms, candidates, today: dayKey(new Date()) });
  if (!parsed.ok) return parsed;
  try {
    await repo.savePollWave(parsed.value);
  } catch (err) {
    return { ok: false, error: friendly(err, "No se pudo guardar la ola. Revisá los datos y probá de nuevo.") };
  }
  revalidatePath("/admin/pulso-index");
  const firm = firms.find((f) => f.id === parsed.value.firm_id)?.name ?? "la encuestadora";
  return {
    ok: true,
    message: (parsed.value.id ? "Corregida" : "Cargada") + ": ola de " + firm + " (" + parsed.value.results.length + " resultados).",
  };
}

export async function deletePollWaveAction(_prev: FormActionState, formData: FormData): Promise<FormActionState> {
  const { repo } = await requireStaff();
  const id = String(formData.get("id") ?? "");
  if (!UUID_RE.test(id)) return { ok: false, error: "Ola no válida." };
  try {
    await repo.deletePollWave(id);
  } catch (err) {
    return { ok: false, error: friendly(err, "No se pudo borrar la ola.") };
  }
  revalidatePath("/admin/pulso-index");
  return { ok: true, message: "Ola borrada." };
}
