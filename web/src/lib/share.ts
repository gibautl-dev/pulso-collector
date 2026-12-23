import "server-only";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { createClient as createBareClient } from "@supabase/supabase-js";
import { supabaseEnv } from "@/lib/mode";

/**
 * Links compartibles sin login (/s/<token>): solo lectura, un solo candidato.
 * El token viaja en la URL una vez, queda en una cookie httpOnly y el servidor
 * lo manda a Supabase en el header x-pulso-share. RLS deja leer a anon solo
 * las filas del candidato del link vigente. Nunca se usa la service role.
 */

export const SHARE_COOKIE = "pulso_share";
export const SHARE_HEADER = "x-pulso-share";

const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

export function isShareTokenFormat(value: string | null | undefined): value is string {
  return typeof value === "string" && TOKEN_RE.test(value);
}

export interface ShareLink {
  candidateId: string;
  slug: string;
  expiresAt: string | null;
}

function bareClient(token?: string) {
  const { url, key } = supabaseEnv();
  return createBareClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: token ? { headers: { [SHARE_HEADER]: token } } : undefined,
  });
}

/** Cliente Supabase anónimo con el token del link (RLS acotada a su candidato). */
export function createShareClient(token: string) {
  return bareClient(token);
}

/** Canjea un token: datos del link si es vigente (no vencido, no revocado); si no, null. */
export async function resolveShareToken(token: string): Promise<ShareLink | null> {
  if (!isShareTokenFormat(token)) return null;
  const { data, error } = await bareClient().rpc("pulso_share_resolve", { p_token: token });
  if (error) return null;
  const row = (Array.isArray(data) ? data[0] : data) as
    | { candidate_id?: string; slug?: string; expires_at?: string | null }
    | null
    | undefined;
  if (!row?.candidate_id || !row.slug) return null;
  return { candidateId: row.candidate_id, slug: row.slug, expiresAt: row.expires_at ?? null };
}

export interface ActiveShare extends ShareLink {
  token: string;
}

/**
 * Link compartido activo en este request: hay cookie de share válida y vigente,
 * y NO hay sesión de usuario (si hay login, manda la sesión normal).
 */
export const getActiveShare = cache(async (): Promise<ActiveShare | null> => {
  const jar = await cookies();
  const token = jar.get(SHARE_COOKIE)?.value;
  if (!isShareTokenFormat(token)) return null;
  const h = await headers();
  const cookieHeader = h.get("cookie") ?? "";
  // Sesión Supabase presente (sb-<ref>-auth-token[.n]): se usa el login normal.
  if (/(?:^|;\s*)sb-[^=;]*-auth-token(?:\.\d+)?=/.test(cookieHeader)) return null;
  const link = await resolveShareToken(token);
  if (!link) return null;
  return { ...link, token };
});

/** true si el request viene de un link compartido (solo lectura). */
export async function isShareView(): Promise<boolean> {
  return (await getActiveShare()) !== null;
}

export function shareCookieOptions(expiresAt: string | null, secure: boolean) {
  const maxAge = expiresAt
    ? Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000))
    : 60 * 60 * 24 * 14;
  return { path: "/", httpOnly: true, sameSite: "lax" as const, secure, maxAge };
}
