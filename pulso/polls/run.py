"""Orquestador y CLI del colector automático de encuestas (python -m pulso.polls)."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from dataclasses import dataclass, field, replace
from datetime import date
from pathlib import Path
from typing import Any

import httpx

from pulso.polls import PROMPT_VERSION
from pulso.polls.db import MemoryPollsStore, PollsStore
from pulso.polls.discover import (
    MIN_USEFUL_TEXT_CHARS,
    DiscoveredArticle,
    RobotsCache,
    discover_articles,
    enrich_article,
)
from pulso.polls.extract import PollExtractorLLM
from pulso.polls.firms import FIRM_BY_SLUG, POLL_FIRMS
from pulso.polls.settings import PollsSettings, PollsSettingsError
from pulso.polls.validate import ValidatedWave, validate_extracted_wave


def log(**values: Any) -> None:
    print(json.dumps(values, ensure_ascii=False, default=str), flush=True)


@dataclass
class RunSummary:
    dry_run: bool
    days: int
    discovered: int = 0
    skipped_already_processed: int = 0
    skipped_insufficient_text: int = 0
    llm_calls: int = 0
    published: int = 0
    duplicates: int = 0
    discarded: int = 0
    errors: int = 0
    cost_usd: float = 0.0
    budget_stopped: bool = False
    valid_waves: list[dict[str, Any]] = field(default_factory=list)
    discarded_items: list[dict[str, Any]] = field(default_factory=list)
    discovery_stats: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "dry_run": self.dry_run,
            "days": self.days,
            "discovered": self.discovered,
            "skipped_already_processed": self.skipped_already_processed,
            "skipped_insufficient_text": self.skipped_insufficient_text,
            "llm_calls": self.llm_calls,
            "published": self.published,
            "duplicates": self.duplicates,
            "discarded": self.discarded,
            "errors": self.errors,
            "cost_usd": round(self.cost_usd, 6),
            "budget_stopped": self.budget_stopped,
            "discovery_stats": self.discovery_stats,
            "valid_waves": self.valid_waves,
            "discarded_items": self.discarded_items,
        }


def _wave_summary(wave: ValidatedWave, source_kind: str, title: str) -> dict[str, Any]:
    return {
        "firm_slug": wave.firm_slug,
        "firm_name": FIRM_BY_SLUG[wave.firm_slug].name,
        "scope": wave.scope,
        "field_start": wave.field_start.isoformat(),
        "field_end": wave.field_end.isoformat(),
        "published_at": wave.published_at.isoformat() if wave.published_at else None,
        "sample_size": wave.sample_size,
        "margin_of_error": wave.margin_of_error,
        "methodology": wave.methodology,
        "source_url": wave.source_url,
        "source_kind": source_kind,
        "title": title,
        "notes": wave.notes,
        "results": [
            {
                "subject_name": r.subject_name,
                "metric_type": r.metric_type,
                "value_pct": r.value_pct,
                "candidate_id": r.candidate_id,
            }
            for r in wave.results
        ],
    }


async def run_polls_pipeline(
    settings: PollsSettings,
    store: Any,
    extractor: PollExtractorLLM,
    *,
    dry_run: bool = True,
    only_firm: str | None = None,
    today: date | None = None,
    articles: list[DiscoveredArticle] | None = None,
    client: httpx.AsyncClient | None = None,
) -> RunSummary:
    """Ejecuta descubrimiento -> enriquecimiento -> extracción -> validaciones duras -> guardado."""
    ref_today = today or date.today()
    summary = RunSummary(dry_run=dry_run, days=settings.days)

    db_firms = store.list_firms()
    firm_id_by_slug = {f["slug"]: f["id"] for f in db_firms if f.get("enabled", True)}
    rss_overrides = {f["slug"]: f.get("rss_url") for f in db_firms if f.get("rss_url")}
    enabled_slugs = set(firm_id_by_slug)

    active_specs = [f for f in POLL_FIRMS if f.slug in enabled_slugs]
    if only_firm:
        if only_firm not in FIRM_BY_SLUG:
            raise ValueError(f"Firma desconocida: {only_firm}")
        active_specs = [f for f in active_specs if f.slug == only_firm]

    candidates = store.list_candidates()

    owns_client = client is None
    if owns_client:
        client = httpx.AsyncClient(
            headers={"User-Agent": settings.user_agent},
            timeout=settings.http_timeout,
            follow_redirects=True,
            trust_env=settings.http_trust_env,
        )

    try:
        if articles is None:
            discovered, dstats = await discover_articles(
                settings,
                firms=active_specs,
                firm_rss_overrides=rss_overrides,
                today=ref_today,
                client=client,
            )
            summary.discovery_stats = dstats
        else:
            discovered = list(articles)
        summary.discovered = len(discovered)

        robots = RobotsCache(settings)
        seen_wave_keys: set[tuple[str, str, str, str]] = set()
        seen_resolved_hashes: set[str] = set()

        for art in discovered:
            if summary.cost_usd >= settings.max_cost_per_run_usd:
                summary.budget_stopped = True
                log(event="polls_budget_reached", cost_usd=round(summary.cost_usd, 6))
                break

            if store.is_url_processed(art.url_hash):
                summary.skipped_already_processed += 1
                continue

            if articles is None:
                art = await enrich_article(client, art, settings, robots)

            # Re-chequeo tras resolver URL de Google News
            if art.url_hash in seen_resolved_hashes or store.is_url_processed(art.url_hash):
                summary.skipped_already_processed += 1
                continue
            seen_resolved_hashes.add(art.url_hash)

            text = art.best_text
            if len(text) < MIN_USEFUL_TEXT_CHARS:
                summary.skipped_insufficient_text += 1
                reason = f"insufficient_text:{art.fetch_note or 'short'}"
                summary.discarded_items.append(
                    {"url": art.url, "title": art.title, "firm_hint": art.hint_firm_slug, "reason": reason}
                )
                if not dry_run:
                    store.log_ingest(
                        {
                            "url_hash": art.url_hash,
                            "source_url": art.url,
                            "source_kind": art.source_kind,
                            "title": art.title[:300],
                            "firm_slug": art.hint_firm_slug,
                            "status": "discarded",
                            "reason": reason,
                            "prompt_version": PROMPT_VERSION,
                        }
                    )
                continue

            try:
                ext = extractor.extract(
                    title=art.title,
                    source_name=art.source_name,
                    published_at=art.published_at,
                    hint_firm_slug=art.hint_firm_slug,
                    article_text=text,
                    today=ref_today,
                )
                summary.llm_calls += 1
                if ext.cost_usd is not None:
                    summary.cost_usd += ext.cost_usd
            except Exception as exc:
                summary.errors += 1
                reason = f"llm_error:{type(exc).__name__}"
                summary.discarded_items.append(
                    {"url": art.url, "title": art.title, "firm_hint": art.hint_firm_slug, "reason": reason}
                )
                log(event="polls_extract_error", error_type=type(exc).__name__, firm_hint=art.hint_firm_slug)
                continue

            outcome = validate_extracted_wave(
                ext.output,
                source_url=art.url,
                today=ref_today,
                enabled_firm_slugs=enabled_slugs,
                candidates=candidates,
                fallback_published_at=art.published_at,
            )

            if not outcome.ok or outcome.wave is None:
                summary.discarded += 1
                reason = ";".join(outcome.errors)
                summary.discarded_items.append(
                    {
                        "url": art.url,
                        "title": art.title,
                        "firm_hint": art.hint_firm_slug,
                        "reason": reason,
                    }
                )
                if not dry_run:
                    store.log_ingest(
                        {
                            "url_hash": art.url_hash,
                            "source_url": art.url,
                            "source_kind": art.source_kind,
                            "title": art.title[:300],
                            "firm_slug": ext.output.get("firm_slug") if isinstance(ext.output, dict) else art.hint_firm_slug,
                            "status": "discarded",
                            "reason": reason[:500],
                            "model": ext.model,
                            "prompt_version": ext.prompt_version,
                            "cost_usd": ext.cost_usd,
                            "usage": ext.usage,
                            "raw_summary": {"errors": list(outcome.errors)},
                        }
                    )
                continue

            wave = outcome.wave
            firm_id = firm_id_by_slug[wave.firm_slug]
            dedup_key = wave.dedup_key

            if dedup_key in seen_wave_keys or store.wave_exists(firm_id, wave.scope, wave.field_start, wave.field_end):
                summary.duplicates += 1
                if not dry_run:
                    existing_id = store.wave_exists(firm_id, wave.scope, wave.field_start, wave.field_end)
                    store.log_ingest(
                        {
                            "url_hash": art.url_hash,
                            "source_url": art.url,
                            "source_kind": art.source_kind,
                            "title": art.title[:300],
                            "firm_slug": wave.firm_slug,
                            "status": "duplicate",
                            "reason": "wave_already_exists",
                            "wave_id": existing_id,
                            "model": ext.model,
                            "prompt_version": ext.prompt_version,
                            "cost_usd": ext.cost_usd,
                            "usage": ext.usage,
                        }
                    )
                continue

            seen_wave_keys.add(dedup_key)
            wsum = _wave_summary(wave, art.source_kind, art.title)

            if dry_run:
                summary.published += 1
                summary.valid_waves.append(wsum)
            else:
                wave_id, created = store.save_wave(firm_id, wave)
                if created:
                    summary.published += 1
                    summary.valid_waves.append({**wsum, "id": wave_id})
                    status = "published"
                    reason = None
                else:
                    summary.duplicates += 1
                    status = "duplicate"
                    reason = "wave_already_exists"
                store.log_ingest(
                    {
                        "url_hash": art.url_hash,
                        "source_url": art.url,
                        "source_kind": art.source_kind,
                        "title": art.title[:300],
                        "firm_slug": wave.firm_slug,
                        "status": status,
                        "reason": reason,
                        "wave_id": wave_id,
                        "model": ext.model,
                        "prompt_version": ext.prompt_version,
                        "cost_usd": ext.cost_usd,
                        "usage": ext.usage,
                        "raw_summary": {"results_count": len(wave.results), "scope": wave.scope},
                    }
                )
        return summary
    finally:
        if owns_client:
            await client.aclose()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m pulso.polls",
        description="Colector automático de encuestas políticas para Pulso Index.",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--dry-run",
        action="store_true",
        default=True,
        help="Simula la recolección sin escribir en Postgres (por defecto).",
    )
    mode.add_argument(
        "--write",
        action="store_true",
        default=False,
        help="Publica en Postgres las olas que pasen todas las validaciones duras.",
    )
    parser.add_argument(
        "--days",
        type=int,
        default=None,
        help="Ventana hacia atrás en días (ej. 7 para cron diario, 90 para backfill histórico).",
    )
    parser.add_argument(
        "--firm",
        type=str,
        default=None,
        help="Limitar la corrida a una firma por slug (ej. zuban-cordoba).",
    )
    parser.add_argument(
        "--max-articles",
        type=int,
        default=None,
        help="Tope de notas a evaluar en esta corrida.",
    )
    parser.add_argument(
        "--json-out",
        type=str,
        default=None,
        help="Archivo opcional donde guardar el resumen JSON de la corrida.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    dry_run = not args.write

    try:
        settings = PollsSettings.from_env(require_db=not dry_run, require_llm=True)
    except PollsSettingsError as exc:
        log(event="polls_config_error", reason=str(exc))
        return 2

    overrides: dict[str, Any] = {}
    if args.days is not None:
        if not 1 <= args.days <= 180:
            log(event="polls_config_error", reason="--days debe estar entre 1 y 180.")
            return 2
        overrides["days"] = args.days
    if args.max_articles is not None:
        if not 1 <= args.max_articles <= 300:
            log(event="polls_config_error", reason="--max-articles debe estar entre 1 y 300.")
            return 2
        overrides["max_articles_per_run"] = args.max_articles
    if overrides:
        settings = replace(settings, **overrides)

    extractor = PollExtractorLLM(settings)
    if dry_run and not settings.database_url:
        store_ctx: Any = MemoryPollsStore()
    else:
        store_ctx = PollsStore.connect(settings.database_url, password=settings.database_password)

    try:
        with store_ctx as store:
            summary = asyncio.run(
                run_polls_pipeline(
                    settings,
                    store,
                    extractor,
                    dry_run=dry_run,
                    only_firm=args.firm,
                )
            )
    except Exception as exc:
        log(event="polls_run_error", error_type=type(exc).__name__)
        return 1

    log(
        event="polls_finished",
        dry_run=summary.dry_run,
        days=summary.days,
        discovered=summary.discovered,
        llm_calls=summary.llm_calls,
        published=summary.published,
        duplicates=summary.duplicates,
        discarded=summary.discarded,
        skipped_insufficient_text=summary.skipped_insufficient_text,
        skipped_already_processed=summary.skipped_already_processed,
        errors=summary.errors,
        cost_usd=round(summary.cost_usd, 6),
        budget_stopped=summary.budget_stopped,
    )

    if args.json_out:
        Path(args.json_out).write_text(
            json.dumps(summary.to_dict(), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    return 0
