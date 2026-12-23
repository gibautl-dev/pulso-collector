"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ACCION_SECTION_LABEL, CUSTOM_TOPICS_SECTION_LABEL, SIMULATOR_SECTION_LABEL } from "@/lib/labels";
import { DAILY_BRIEF_SECTION_LABEL } from "@/lib/daily-brief";
import { INCONSISTENCY_SECTION_LABEL } from "@/lib/inconsistency";

import { ASSISTANT_LABEL } from "@/lib/assistant/suggestions";

const ICONS: Record<string, string> = {
  tablero: "M3 13h8V3H3v10zm0 8h8v-6H3v6zm10 0h8V11h-8v10zm0-18v6h8V3h-8z",
  resumen: "M6 3h9l3 3v15H6V3zM9 9h6M9 13h6M9 17h4",
  contradicciones: "M4 6h7v12H4zM13 6h7v12h-7zM7 10h1M16 14h1",
  menciones: "M4 6h16M4 12h16M4 18h10",
  fuentes: "M12 3v4m0 10v4M3 12h4m10 0h4M5.6 5.6l2.8 2.8m7.2 7.2l2.8 2.8M5.6 18.4l2.8-2.8m7.2-7.2l2.8-2.8",
  sospechosas: "M12 3l8 4v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V7l8-4z",
  ia: "M12 3a4 4 0 0 1 4 4c0 1.5-.8 2.8-2 3.5V13h-4v-2.5C8.8 9.8 8 8.5 8 7a4 4 0 0 1 4-4zM8 16h8v2H8z",
  x: "M4.5 4.5l15 15M19.5 4.5l-15 15",
  anuncios: "M3 7h13v11H3zM16 10l5-2v11l-5-2",
  accion: "M12 3l3 6 6 .9-4.5 4.4 1 6.2L12 17.8 6.5 20.5l1-6.2L3 9.9 9 9z",
  comparacion: "M5 19V8h4v11H5zm6 0V4h4v15h-4zm6 0v-7h4v7h-4z",
  temas: "M4 6h7v5H4V6zm9 0h7v5h-7V6zM4 13h7v5H4v-5zm9 0h7v5h-7v-5z",
  simulador: "M4 5h16v10H8l-4 4V5zM8 9h8M8 12h5",
  asistente: "M12 3l1.9 5.6 5.6 1.9-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9L12 3z",
};

/** Menú del cliente (escritorio y móvil). Temas a medida es permanente, aunque no haya temas todavía. */
export function Nav({ slug, showAds = true, showAssistant = false, showSimulator = true }: { slug: string; showAds?: boolean; showAssistant?: boolean; showSimulator?: boolean }) {
  const pathname = usePathname();
  const base = `/c/${slug}`;
  const items = [
    { href: base, label: "Tablero", icon: "tablero", active: pathname === base },
    { href: `${base}/resumen`, label: DAILY_BRIEF_SECTION_LABEL, icon: "resumen", active: pathname.startsWith(`${base}/resumen`) },
    { href: `${base}/contradicciones`, label: INCONSISTENCY_SECTION_LABEL, icon: "contradicciones", active: pathname.startsWith(`${base}/contradicciones`) },
    ...(showSimulator
      ? [{ href: `${base}/simulador`, label: SIMULATOR_SECTION_LABEL, icon: "simulador", active: pathname.startsWith(`${base}/simulador`) }]
      : []),
    ...(showAssistant
      ? [{ href: `${base}/asistente`, label: ASSISTANT_LABEL, icon: "asistente", active: pathname.startsWith(`${base}/asistente`) }]
      : []),
    { href: `${base}/menciones`, label: "Menciones", icon: "menciones", active: pathname.startsWith(`${base}/menciones`) },
    { href: `${base}/fuentes`, label: "Salud de fuentes", icon: "fuentes", active: pathname.startsWith(`${base}/fuentes`) },
    { href: `${base}/sospechosas`, label: "Cuentas sospechosas", icon: "sospechosas", active: pathname.startsWith(`${base}/sospechosas`) },
    { href: `${base}/accion`, label: ACCION_SECTION_LABEL, icon: "accion", active: pathname.startsWith(`${base}/accion`) },
    { href: `${base}/temas`, label: CUSTOM_TOPICS_SECTION_LABEL, icon: "temas", active: pathname.startsWith(`${base}/temas`) },
    { href: `${base}/comparacion`, label: "Rivales y anuncios", icon: "comparacion", active: pathname.startsWith(`${base}/comparacion`) },
    { href: `${base}/ia`, label: "En la IA", icon: "ia", active: pathname.startsWith(`${base}/ia`) },
    { href: `${base}/x`, label: "En X", icon: "x", active: pathname.startsWith(`${base}/x`) },
    ...(showAds
      ? [{ href: `${base}/anuncios`, label: "Anuncios", icon: "anuncios", active: pathname.startsWith(`${base}/anuncios`) }]
      : []),
  ];
  return (
    <nav className="flex flex-wrap gap-1 lg:flex-col">
      {items.map((it) => (
        <Link
          key={it.href}
          href={it.href}
          aria-current={it.active ? "page" : undefined}
          className={`flex items-center gap-3 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
            it.active ? "bg-indigo-50 text-indigo-700" : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          }`}
        >
          <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d={ICONS[it.icon]} />
          </svg>
          {it.label}
        </Link>
      ))}
    </nav>
  );
}
