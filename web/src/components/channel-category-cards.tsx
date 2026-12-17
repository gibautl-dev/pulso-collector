import Link from "next/link";
import type { ChannelCategorySummary } from "@/lib/analytics";
import { sourceLabel } from "@/lib/labels";
import { mentionHeadline } from "@/lib/mention-excerpt";
import { formatCount, youtubeThumbnailUrl, youtubeVideoId } from "@/lib/youtube";

const HINT: Record<ChannelCategorySummary["category"], string> = {
  streaming: "Canales de streaming en YouTube.",
  tv: "Programas y recortes de canales de TV en YouTube.",
  radio: "Programas y recortes de radios en YouTube.",
  diario: "Videos y recortes de diarios en YouTube.",
};

/** Bloques de Streamings, TV, Radio y Diarios del tablero. Solo se muestran las categorías con menciones. */
export function ChannelCategoryCards({ slug, items }: { slug: string; items: ChannelCategorySummary[] }) {
  return (
    <div className={`grid gap-6 ${items.length > 2 ? "lg:grid-cols-2 xl:grid-cols-4" : items.length > 1 ? "lg:grid-cols-2" : ""}`}>
      {items.map((c) => (
        <section
          key={c.category}
          data-testid={`categoria-${c.category}`}
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">{sourceLabel(c.category)}</h2>
              <p className="mt-0.5 text-xs text-slate-500">{HINT[c.category]}</p>
            </div>
            <Link
              href={`/c/${slug}/menciones?source=${c.category}`}
              className="shrink-0 text-xs font-medium text-indigo-600 hover:text-indigo-500"
            >
              Ver todas →
            </Link>
          </div>
          <dl className="mt-4 grid grid-cols-3 gap-4">
            <div>
              <dt className="text-[11px] font-medium uppercase tracking-wide text-slate-500">Menciones</dt>
              <dd className="mt-0.5 text-sm font-semibold tabular-nums text-slate-900">{formatCount(c.count)}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-medium uppercase tracking-wide text-slate-500">Canales</dt>
              <dd className="mt-0.5 text-sm font-semibold tabular-nums text-slate-900">{formatCount(c.channels)}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-medium uppercase tracking-wide text-slate-500">En contra</dt>
              <dd className={`mt-0.5 text-sm font-semibold tabular-nums ${c.negative > 0 ? "text-rose-600" : "text-slate-900"}`}>
                {formatCount(c.negative)}
              </dd>
            </div>
          </dl>
          {c.topVideos.length > 0 ? (
            <ul className="mt-4 divide-y divide-slate-100">
              {c.topVideos.map(({ mention: m, views }) => {
                const videoId = youtubeVideoId(m);
                const thumb = videoId ? youtubeThumbnailUrl(videoId) : null;
                return (
                  <li key={m.id} className="flex items-center gap-3 py-2.5 first:pt-0 last:pb-0">
                    {thumb ? (
                      <Link href={`/c/${slug}/menciones/${m.id}`} className="shrink-0 overflow-hidden rounded-md bg-slate-200">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={thumb} alt="" width={80} height={45} className="h-[45px] w-[80px] object-cover" />
                      </Link>
                    ) : null}
                    <div className="min-w-0 flex-1">
                      <Link href={`/c/${slug}/menciones/${m.id}`} className="block truncate text-sm font-medium text-slate-900 hover:text-indigo-700">
                        {mentionHeadline(m)}
                      </Link>
                      <p className="mt-0.5 truncate text-xs text-slate-500">
                        {m.outlet ?? m.author ?? "YouTube"}
                        {views > 0 ? ` · ${formatCount(views)} vistas` : ""}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      ))}
    </div>
  );
}
