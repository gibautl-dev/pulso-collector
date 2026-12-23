import { NextResponse, type NextRequest } from "next/server";
import { SHARE_COOKIE, resolveShareToken, shareCookieOptions } from "@/lib/share";

export const dynamic = "force-dynamic";

/**
 * Canjea un link compartido: si el token es vigente, deja una cookie httpOnly
 * acotada a ese candidato y lleva al tablero. Si no, 404 sin revelar nada.
 */
export async function GET(_request: NextRequest, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const link = await resolveShareToken(token);
  if (!link) {
    return new NextResponse("No encontramos esa página", {
      status: 404,
      headers: { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow" },
    });
  }
  // Location relativa: detrás del proxy de Render, request.nextUrl apunta al
  // host interno (localhost:10000) y un redirect absoluto llevaría ahí.
  const res = new NextResponse(null, { status: 303, headers: { Location: `/c/${link.slug}` } });
  res.cookies.set(SHARE_COOKIE, token, shareCookieOptions(link.expiresAt, process.env.NODE_ENV === "production"));
  res.headers.set("cache-control", "no-store");
  res.headers.set("referrer-policy", "no-referrer");
  res.headers.set("x-robots-tag", "noindex, nofollow");
  return res;
}
