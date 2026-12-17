import { describe, expect, it } from "vitest";
import { computeDashboard } from "@/lib/analytics";
import { applyFilters, parseFilters } from "@/lib/filters";
import { sourceFilterOptions, sourceLabel } from "@/lib/labels";
import { matchesSourceFilter, sourceBucket, youtubeChannelCategory } from "@/lib/youtube";
import { mention } from "./helpers";

const NOW = new Date("2026-12-17T18:00:00Z");
const at = "2026-12-16T15:00:00Z";

const olga = mention({ source: "youtube", outlet: "OLGA", author: "OLGA", url: "https://www.youtube.com/watch?v=aaaaaaaaaaa", published_at: at,
  metrics: { view_count: 50000, channel_category: "streaming" }, tone: "critica", target: "candidate" });
const olgaComment = mention({ source: "youtube", outlet: "OLGA", author: "@vecino", url: "https://www.youtube.com/watch?v=aaaaaaaaaaa&lc=c1", published_at: at,
  metrics: { video_id: "aaaaaaaaaaa", channel_category: "streaming" } });
const trece = mention({ source: "youtube", outlet: "eltrece", author: "eltrece", url: "https://www.youtube.com/watch?v=bbbbbbbbbbb", published_at: at,
  metrics: { view_count: 20000, channel_category: "tv" } });
const otherYt = mention({ source: "youtube", outlet: "Canal X", url: "https://www.youtube.com/watch?v=ccccccccccc", published_at: at, metrics: { view_count: 10 } });
const weird = mention({ source: "youtube", outlet: "Canal Y", url: "https://www.youtube.com/watch?v=ddddddddddd", published_at: at, metrics: { channel_category: "podcast" } });
const news = mention({ source: "google_news", published_at: at, metrics: { channel_category: "tv" } });
const mitre = mention({ source: "youtube", outlet: "Radio Mitre", author: "Radio Mitre", url: "https://www.youtube.com/watch?v=eeeeeeeeeee", published_at: at,
  metrics: { view_count: 3000, channel_category: "radio" }, tone: "critica", target: "candidate" });
const mitreComment = mention({ source: "youtube", outlet: "Radio Mitre", author: "@oyente", url: "https://www.youtube.com/watch?v=eeeeeeeeeee&lc=c2", published_at: at,
  metrics: { video_id: "eeeeeeeeeee", channel_category: "radio" } });
const all = [olga, olgaComment, trece, mitre, mitreComment, otherYt, weird, news];

describe("categoría de canal", () => {
  it("solo YouTube con streaming, tv o radio tiene categoría", () => {
    expect(youtubeChannelCategory(olga)).toBe("streaming");
    expect(youtubeChannelCategory(olgaComment)).toBe("streaming");
    expect(youtubeChannelCategory(trece)).toBe("tv");
    expect(youtubeChannelCategory(mitre)).toBe("radio");
    expect(youtubeChannelCategory(mitreComment)).toBe("radio");
    expect(youtubeChannelCategory(otherYt)).toBeNull();
    expect(youtubeChannelCategory(weird)).toBeNull();
    expect(youtubeChannelCategory(news)).toBeNull();
    expect(all.map(sourceBucket)).toEqual(["streaming", "streaming", "tv", "radio", "radio", "youtube", "youtube", "google_news"]);
  });

  it("el filtro streaming/tv/radio es un subconjunto de YouTube; youtube sigue trayendo todo YouTube", () => {
    expect(all.filter((m) => matchesSourceFilter(m, "streaming"))).toEqual([olga, olgaComment]);
    expect(all.filter((m) => matchesSourceFilter(m, "tv"))).toEqual([trece]);
    expect(all.filter((m) => matchesSourceFilter(m, "radio"))).toEqual([mitre, mitreComment]);
    expect(all.filter((m) => matchesSourceFilter(m, "youtube"))).toHaveLength(7);
    const fr = parseFilters({ source: "radio" });
    expect(fr.source).toBe("radio");
    expect(applyFilters(all, fr).map((m) => m.id)).toEqual([mitre.id, mitreComment.id]);
    const f = parseFilters({ source: "tv" });
    expect(f.source).toBe("tv");
    expect(applyFilters(all, f).map((m) => m.id)).toEqual([trece.id]);
  });

  it("las opciones del filtro suman Streamings, TV y Radio después de YouTube solo si YouTube está activo", () => {
    expect(sourceFilterOptions(["rss_media", "google_news", "youtube", "x"])).toEqual([
      "google_news", "rss_media", "youtube", "streaming", "tv", "radio", "x",
    ]);
    expect(sourceFilterOptions(["rss_media", "google_news"])).toEqual(["google_news", "rss_media", "youtube", "x"]);
    expect(sourceLabel("streaming")).toBe("Streamings");
    expect(sourceLabel("tv")).toBe("TV");
    expect(sourceLabel("radio")).toBe("Radio");
  });
});

describe("computeDashboard con Streamings, TV y Radio", () => {
  it("parte YouTube por categoría y arma los bloques", () => {
    const d = computeDashboard(all, [], { days: 7, now: NOW });
    const by = Object.fromEntries(d.bySource.map((s) => [s.source, s.count]));
    expect(by).toEqual({ streaming: 2, tv: 1, radio: 2, youtube: 2, google_news: 1 });
    expect(d.channelCategories.map((c) => c.category)).toEqual(["streaming", "tv", "radio"]);
    const r = d.channelCategories[2];
    expect(r.count).toBe(2);
    expect(r.negative).toBe(1);
    expect(r.channels).toBe(1);
    expect(r.topVideos.map((v) => v.mention.id)).toEqual([mitre.id]);
    const s = d.channelCategories[0];
    expect(s.count).toBe(2);
    expect(s.negative).toBe(1);
    expect(s.channels).toBe(1);
    expect(s.topVideos.map((v) => v.mention.id)).toEqual([olga.id]);
    // Videos más vistos sigue incluyendo todo YouTube.
    expect(d.topYoutubeVideos.map((v) => v.mention.id)).toContain(trece.id);
  });

  it("sin canales curados (demo de España) no hay bloques", () => {
    const d = computeDashboard([otherYt, news], [], { days: 7, now: NOW });
    expect(d.channelCategories).toEqual([]);
    expect(d.bySource.map((s) => s.source).sort()).toEqual(["google_news", "youtube"]);
  });
});
