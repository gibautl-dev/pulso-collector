import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

const PUBLIC_PATHS = ["/login", "/auth/confirm", "/auth/error"];
const SHARE_COOKIE = "pulso_share";

/**
 * Sin sesión: un link compartido (/s/<token>) es público, y con la cookie de
 * share se dejan pasar solo las páginas de candidato y el inicio (que redirige
 * a su candidato). La validez del token y el candidato se verifican en el servidor.
 */
export function isSharePath(pathname: string): boolean {
  return pathname === "/s" || pathname.startsWith("/s/");
}

export function shareCookieAllows(pathname: string, cookie: string | undefined): boolean {
  if (!cookie || !/^[A-Za-z0-9_-]{32,128}$/.test(cookie)) return false;
  return pathname === "/" || pathname === "/c" || pathname.startsWith("/c/");
}

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/** Refresca la sesión y manda a /login a quien no esté autenticado. */
export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;

  const supabase = createServerClient(url, key, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        supabaseResponse = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, options),
        );
        if (headers) {
          for (const [k, v] of Object.entries(headers)) {
            if (typeof v === "string") supabaseResponse.headers.set(k, v);
          }
        }
      },
    },
  });

  // No poner código entre createServerClient y getClaims().
  const { data } = await supabase.auth.getClaims();
  const user = data?.claims;

  const pathname = request.nextUrl.pathname;
  if (
    !user &&
    !isPublicPath(pathname) &&
    !isSharePath(pathname) &&
    !shareCookieAllows(pathname, request.cookies.get(SHARE_COOKIE)?.value)
  ) {
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = "/login";
    loginUrl.search = "";
    const redirect = NextResponse.redirect(loginUrl);
    supabaseResponse.cookies.getAll().forEach((c) => redirect.cookies.set(c));
    for (const h of ["cache-control", "expires", "pragma"]) {
      const v = supabaseResponse.headers.get(h);
      if (v) redirect.headers.set(h, v);
    }
    return redirect;
  }
  return supabaseResponse;
}
