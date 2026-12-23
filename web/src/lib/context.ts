import "server-only";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { isFixtureMode } from "@/lib/mode";
import { createClient } from "@/lib/supabase/server";
import { getRepo, type PulsoRepo } from "@/lib/data/repo";
import { getActiveShare } from "@/lib/share";
import type { Candidate } from "@/lib/types";

export interface Viewer {
  email: string;
  fixture: boolean;
  /** true si entró por un link compartido sin login: solo lectura, un candidato. */
  share?: boolean;
}

/** Verifica la sesión (firma del JWT) en el servidor; si no hay, a /login. */
export const requireViewer = cache(async (): Promise<Viewer> => {
  if (isFixtureMode()) return { email: "modo local", fixture: true };
  const supabase = await createClient();
  const { data } = await supabase.auth.getClaims();
  const claims = data?.claims;
  if (!claims?.sub) {
    if (await getActiveShare()) return { email: "", fixture: false, share: true };
    redirect("/login");
  }
  return { email: typeof claims.email === "string" ? claims.email : "usuario", fixture: false };
});

export interface CandidateContext {
  viewer: Viewer;
  repo: PulsoRepo;
  candidate: Candidate;
  candidates: Candidate[];
  /** Vista por link compartido: solo lectura y sin funciones de IA interactivas. */
  readOnly: boolean;
}

/** Sesión + candidato visible para el usuario (RLS). 404 si no tiene acceso. */
export const loadCandidate = cache(async (slug: string): Promise<CandidateContext> => {
  const viewer = await requireViewer();
  if (viewer.share) {
    const share = await getActiveShare();
    // El link solo abre SU candidato, aunque RLS deje leer nombres de rivales.
    if (!share || share.slug !== slug) notFound();
    const repo = await getRepo();
    const candidate = await repo.getCandidate(slug);
    if (!candidate || candidate.id !== share.candidateId) notFound();
    return { viewer, repo, candidate, candidates: [candidate], readOnly: true };
  }
  const repo = await getRepo();
  const [candidate, candidates] = await Promise.all([repo.getCandidate(slug), repo.listCandidates()]);
  if (!candidate) notFound();
  return { viewer, repo, candidate, candidates, readOnly: false };
});

/** Corta cualquier acción de escritura o de IA si el request viene de un link compartido. */
export async function assertWritable(): Promise<void> {
  if (!isFixtureMode() && (await getActiveShare())) {
    throw new Error("Este link compartido es de solo lectura.");
  }
}

export interface StaffContext {
  viewer: Viewer;
  repo: PulsoRepo;
  candidates: Candidate[];
}

/** Sesión + permiso de equipo de Active. 404 si no es staff (o si falta la migración). */
export const requireStaff = cache(async (): Promise<StaffContext> => {
  const viewer = await requireViewer();
  if (viewer.share) notFound();
  const repo = await getRepo();
  if (!(await repo.isStaff())) notFound();
  const candidates = await repo.listAssignableCandidates();
  return { viewer, repo, candidates };
});
