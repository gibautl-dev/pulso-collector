import { describe, expect, it } from "vitest";
import { MemoryRepo, type FixtureData } from "@/lib/data/memory";
import { mention } from "./helpers";

const FIRM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const cand = { id: "c1", slug: "diego-santilli", name: "Diego Santilli" };
function data(over: Partial<FixtureData> = {}): FixtureData {
  return { candidate: cand, topics: [], mentions: [], source_runs: [], candidate_sources: [], staff: true, ...over };
}
const firm = { id: FIRM, slug: "zuban-cordoba", name: "Zuban Córdoba y Asociados", website_url: "https://zubancordoba.com", x_handle: "Zuban_Cordoba", rss_url: null, methodology: null, frequency: null, notes: null, enabled: true };
const input = {
  firm_id: FIRM, scope: "PBA", field_start: "2026-12-01", field_end: "2026-12-05", published_at: null, sample_size: 2000,
  margin_of_error: 2.19, methodology: null, source_url: "https://example.com", notes: null,
  results: [{ candidate_id: "c1", subject_name: "Diego Santilli", metric_type: "imagen_positiva" as const, value_pct: 41 }],
};

describe("MemoryRepo · Pulso Index", () => {
  it("sin migración: firmas y olas en null (fallback del tablero)", async () => {
    const repo = new MemoryRepo(data());
    expect(await repo.listPollFirms()).toBeNull();
    expect(await repo.listPollWaves()).toBeNull();
    await expect(repo.savePollWave(input)).rejects.toThrow(/migración de Pulso Index/);
  });

  it("alta, duplicado, corrección y borrado de una ola", async () => {
    const repo = new MemoryRepo(data({ poll_firms: [firm] }));
    expect(await repo.listPollWaves()).toEqual([]);
    const id = await repo.savePollWave(input);
    await expect(repo.savePollWave(input)).rejects.toThrow(/ya está cargada/);
    await repo.savePollWave({ ...input, id, results: [{ ...input.results[0], value_pct: 43 }] });
    const waves = (await repo.listPollWaves())!;
    expect(waves).toHaveLength(1);
    expect(waves[0].results.map((r) => r.value_pct)).toEqual([43]);
    await repo.deletePollWave(id);
    expect(await repo.listPollWaves()).toEqual([]);
    await expect(repo.deletePollWave(id)).rejects.toThrow(/No se encontró/);
  });

  it("solo staff escribe", async () => {
    const repo = new MemoryRepo(data({ poll_firms: [firm], staff: false }));
    await expect(repo.savePollWave(input)).rejects.toThrow(/Solo el equipo/);
  });

  it("listPulsoIndexMentions filtra por candidato y fecha, en orden cronológico", async () => {
    const repo = new MemoryRepo(data({
      mentions: [
        mention({ published_at: "2026-12-10T10:00:00Z" }),
        mention({ published_at: "2026-12-01T10:00:00Z" }),
        mention({ published_at: "2026-11-01T10:00:00Z" }),
        mention({ candidate_id: "otro", published_at: "2026-12-05T10:00:00Z" }),
      ],
    }));
    const { items, truncated } = await repo.listPulsoIndexMentions("c1", "2026-11-15T00:00:00Z");
    expect(truncated).toBe(false);
    expect(items.map((m) => m.published_at)).toEqual(["2026-12-01T10:00:00Z", "2026-12-10T10:00:00Z"]);
  });
});
