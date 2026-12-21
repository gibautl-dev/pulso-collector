"""Tests unitarios del colector automático de encuestas (pulso.polls)."""

from __future__ import annotations

import asyncio
import contextlib
import io
import json
import os
from datetime import date
from pathlib import Path
from unittest import mock

import httpx
import pytest

from pulso.deploy_run import run_polls
from pulso.polls.db import MemoryPollsStore
from pulso.polls.discover import (
    DiscoveredArticle,
    RobotsCache,
    discover_articles,
    extract_html_text,
    parse_entry_date,
)
from pulso.polls.extract import PollExtractorLLM, build_extraction_schema
from pulso.polls.firms import (
    KNOWN_FIRM_SLUGS,
    POLL_FIRMS,
    detect_firms_in_text,
    looks_like_poll_entry,
    match_firm_slug,
)
from pulso.polls.run import build_parser, run_polls_pipeline
from pulso.polls.settings import PollsSettings, PollsSettingsError
from pulso.polls.validate import validate_extracted_wave
from pulso.urls import url_hash

TODAY = date(2026, 12, 21)


def _settings(**overrides) -> PollsSettings:
    base = dict(
        database_url="",
        database_password=None,
        llm_api_key="test-key",
        llm_base_url="https://api.openai.com/v1",
        model="gpt-6-luna",
        days=30,
        max_articles_per_run=20,
        max_per_firm=5,
        max_cost_per_run_usd=0.50,
        url_security_mode="off",
        media_feeds=(),
    )
    base.update(overrides)
    return PollsSettings(**base)


def _valid_raw(**overrides) -> dict:
    payload = {
        "is_publishable_poll": True,
        "rejection_reason": "",
        "firm_slug": "zuban-cordoba",
        "scope": "AR",
        "field_start": "2026-12-01",
        "field_end": "2026-12-06",
        "published_at": "2026-12-09",
        "sample_size": 1600,
        "margin_of_error": 2.45,
        "methodology": "CAWI online nacional",
        "notes": "Encuesta nacional diciembre 2026",
        "results": [
            {"subject_name": "Javier Milei", "metric_type": "imagen_positiva", "value_pct": 41.2},
            {"subject_name": "Javier Milei", "metric_type": "imagen_negativa", "value_pct": 55.8},
            {"subject_name": "Diego Santilli", "metric_type": "imagen_positiva", "value_pct": 38.5},
        ],
    }
    payload.update(overrides)
    return payload


class FakeLLMClient:
    def __init__(self, responses: list[dict], model: str = "gpt-6-luna") -> None:
        self.responses = list(responses)
        self.model = model
        self.calls = 0

    def complete_json(self, *, system: str, user: str, schema: dict, schema_name: str):
        idx = min(self.calls, len(self.responses) - 1)
        self.calls += 1
        usage = {"input_tokens": 800, "output_tokens": 200}
        return self.responses[idx], usage, self.model


# ---------------------------------------------------------------- firms & parsing

def test_eleven_canonical_firms_and_aliases():
    assert len(POLL_FIRMS) == 11
    assert len(KNOWN_FIRM_SLUGS) == 11
    assert match_firm_slug("Zuban Córdoba") == "zuban-cordoba"
    assert match_firm_slug("Atlas Intel") == "atlasintel"
    assert match_firm_slug("Management & Fit") == "management-fit"
    assert match_firm_slug("Poliarquía Consultores") == "poliarquia"
    assert match_firm_slug("Consultora Inventada SA") is None


def test_detect_firms_and_poll_keywords():
    assert detect_firms_in_text("Nueva encuesta de Analogías sobre imagen 2027") == ["analogias"]
    assert detect_firms_in_text("Nota sobre clima en Córdoba") == []
    assert looks_like_poll_entry("Encuesta nacional: sube la imagen positiva", "")
    assert not looks_like_poll_entry("Pronóstico del tiempo en Buenos Aires", "Soleado")


def test_extract_html_text_strips_scripts_and_nav():
    html = """
    <html><head><style>.a{color:red}</style><script>alert(1)</script></head>
    <body>
      <nav>Inicio Política Economía</nav>
      <article>
        <h1>Encuesta Zuban Córdoba</h1>
        <p>El trabajo de campo se realizó entre el 1 y el 6 de diciembre de 2026 con 1600 casos.</p>
      </article>
      <footer>Copyright 2026</footer>
    </body></html>
    """
    txt = extract_html_text(html)
    assert "Encuesta Zuban Córdoba" in txt
    assert "1600 casos" in txt
    assert "alert(1)" not in txt
    assert "Copyright 2026" not in txt
    assert "Inicio Política" not in txt


def test_parse_entry_date():
    assert parse_entry_date({"published": "Wed, 09 Dec 2026 14:30:00 GMT"}) == date(2026, 12, 9)
    assert parse_entry_date({"published": "invalid"}) is None


def test_discover_articles_filters_window_and_deduplicates():
    official_rss = b"""<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Zuban</title>
      <item>
        <title>Encuesta Nacional Diciembre 2026</title>
        <link>https://zubancordoba.com/encuesta-dic-2026/</link>
        <pubDate>Wed, 09 Dec 2026 12:00:00 GMT</pubDate>
        <description>Relevamiento nacional sobre imagen y gestion.</description>
      </item>
      <item>
        <title>Encuesta vieja de febrero</title>
        <link>https://zubancordoba.com/encuesta-feb-2026/</link>
        <pubDate>Mon, 09 Feb 2026 12:00:00 GMT</pubDate>
        <description>Nota fuera de ventana.</description>
      </item>
    </channel></rss>"""

    media_rss = b"""<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Perfil</title>
      <item>
        <title>Encuesta Nacional Diciembre 2026</title>
        <link>https://www.perfil.com/politica/encuesta-zuban-dic-2026</link>
        <pubDate>Thu, 10 Dec 2026 12:00:00 GMT</pubDate>
        <description>Segun Zuban Cordoba, relevamiento nacional.</description>
      </item>
      <item>
        <title>Pronostico del tiempo para el fin de semana</title>
        <link>https://www.perfil.com/sociedad/clima</link>
        <pubDate>Thu, 10 Dec 2026 12:00:00 GMT</pubDate>
        <description>Sin encuestas.</description>
      </item>
    </channel></rss>"""

    gn_rss = b"""<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Google News</title>
      <item>
        <title>Nueva encuesta de Zuban Cordoba muestra cambios - Clarin</title>
        <link>https://news.google.com/rss/articles/CBMiTest</link>
        <pubDate>Fri, 11 Dec 2026 10:00:00 GMT</pubDate>
        <description>Encuesta Zuban Cordoba</description>
      </item>
    </channel></rss>"""

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "zubancordoba.com/feed/" in url:
            return httpx.Response(200, content=official_rss, headers={"content-type": "application/rss+xml"})
        if "perfil.com/feed/politica" in url:
            return httpx.Response(200, content=media_rss, headers={"content-type": "application/rss+xml"})
        if "news.google.com/rss/search" in url:
            return httpx.Response(200, content=gn_rss, headers={"content-type": "application/rss+xml"})
        return httpx.Response(404)

    settings = _settings(days=30, media_feeds=("https://www.perfil.com/feed/politica",))
    zuban = [f for f in POLL_FIRMS if f.slug == "zuban-cordoba"]

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await discover_articles(settings, firms=zuban, today=TODAY, client=client)

    articles, stats = asyncio.run(run())
    # La entrada vieja de febrero se filtró; la de Perfil con el mismo título se deduplicó priorizando official_rss
    assert len(articles) == 2
    assert articles[0].source_kind == "official_rss"
    assert articles[1].source_kind == "google_news"
    assert stats["official_rss_entries"] == 2


def test_robots_cache_respects_disallow():
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.host == "blocked.example":
            return httpx.Response(200, text="User-agent: *\nDisallow: /privado/\nAllow: /publico/\n")
        return httpx.Response(404)

    settings = _settings()
    robots = RobotsCache(settings)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            ok1, _ = await robots.can_fetch(client, "https://blocked.example/privado/nota")
            ok2, _ = await robots.can_fetch(client, "https://blocked.example/publico/nota")
            ok3, _ = await robots.can_fetch(client, "https://open.example/nota")
            return ok1, ok2, ok3

    ok1, ok2, ok3 = asyncio.run(run())
    assert ok1 is False
    assert ok2 is True
    assert ok3 is True


# ---------------------------------------------------------------- hard validations

def test_validate_wave_valid_and_links_candidate():
    candidates = [{"id": "cand-santilli", "slug": "diego-santilli", "name": "Diego Santilli"}]
    out = validate_extracted_wave(
        _valid_raw(),
        source_url="https://zubancordoba.com/encuesta-dic-2026/?utm_source=x",
        today=TODAY,
        candidates=candidates,
    )
    assert out.ok is True
    assert out.wave is not None
    assert out.wave.firm_slug == "zuban-cordoba"
    assert out.wave.source_url == "https://zubancordoba.com/encuesta-dic-2026/"
    by_subj = {(r.subject_name, r.metric_type): r for r in out.wave.results}
    assert by_subj[("Diego Santilli", "imagen_positiva")].candidate_id == "cand-santilli"
    assert by_subj[("Javier Milei", "imagen_positiva")].candidate_id is None


@pytest.mark.parametrize(
    "patch,expected_err",
    [
        ({"is_publishable_poll": False, "rejection_reason": "sin_fechas_de_campo"}, "not_publishable:sin_fechas_de_campo"),
        ({"firm_slug": "unknown"}, "unknown_or_disabled_firm"),
        ({"field_start": None, "field_end": None}, "missing_fieldwork_dates"),
        ({"field_start": "2026-12-10", "field_end": "2026-12-05"}, "field_end_before_field_start"),
        ({"field_start": "2026-12-20", "field_end": "2026-12-25"}, "field_end_in_future"),
        ({"field_start": "2026-10-01", "field_end": "2026-12-01"}, "fieldwork_span_too_long"),
        ({"published_at": "2026-11-28"}, "published_before_field_start"),
        ({"sample_size": 25}, "implausible_sample_size"),
        ({"margin_of_error": 25.0}, "margin_of_error_out_of_range"),
        ({"results": []}, "missing_results"),
        (
            {
                "results": [
                    {"subject_name": "Javier Milei", "metric_type": "imagen_positiva", "value_pct": 65.0},
                    {"subject_name": "Javier Milei", "metric_type": "imagen_negativa", "value_pct": 50.0},
                ]
            },
            "inconsistent_image_sum:javier milei:115.0",
        ),
        (
            {
                "results": [
                    {"subject_name": "LLA", "metric_type": "intencion_voto", "value_pct": 58.0},
                    {"subject_name": "Peronismo", "metric_type": "intencion_voto", "value_pct": 52.0},
                ]
            },
            "inconsistent_vote_intent_sum:110.0",
        ),
        (
            {
                "results": [
                    {"subject_name": "Javier Milei", "metric_type": "imagen_positiva", "value_pct": 40.0},
                    {"subject_name": "Javier Milei", "metric_type": "imagen_positiva", "value_pct": 45.0},
                ]
            },
            "conflicting_duplicate_result",
        ),
    ],
)
def test_validate_wave_rejections(patch, expected_err):
    out = validate_extracted_wave(
        _valid_raw(**patch),
        source_url="https://www.perfil.com/politica/encuesta-real",
        today=TODAY,
    )
    assert out.ok is False
    assert out.wave is None
    assert expected_err in out.errors


def test_validate_rejects_unresolved_google_news_url():
    out = validate_extracted_wave(
        _valid_raw(),
        source_url="https://news.google.com/rss/articles/CBMiTest",
        today=TODAY,
    )
    assert out.ok is False
    assert "unresolved_google_news_url" in out.errors


# ---------------------------------------------------------------- extraction & pipeline

def test_extractor_schema_and_cost():
    schema = build_extraction_schema()
    assert schema["additionalProperties"] is False
    assert "zuban-cordoba" in schema["properties"]["firm_slug"]["enum"]

    client = FakeLLMClient([_valid_raw()], model="gpt-6-luna")
    ext = PollExtractorLLM(_settings(), client=client)
    res = ext.extract(
        title="Encuesta",
        source_name="Perfil",
        published_at=date(2026, 12, 9),
        hint_firm_slug="zuban-cordoba",
        article_text="Texto de prueba",
        today=TODAY,
    )
    assert res.output["firm_slug"] == "zuban-cordoba"
    assert res.cost_usd is not None and res.cost_usd > 0


def test_pipeline_dry_run_does_not_write_and_write_is_idempotent():
    art1 = DiscoveredArticle(
        url="https://zubancordoba.com/encuesta-dic-2026/",
        url_hash=url_hash("https://zubancordoba.com/encuesta-dic-2026/"),
        title="Encuesta Nacional Diciembre 2026",
        published_at=date(2026, 12, 9),
        source_kind="official_rss",
        source_name="Zuban Córdoba y Asociados",
        hint_firm_slug="zuban-cordoba",
        article_text="Trabajo de campo del 1 al 6 de diciembre de 2026 sobre 1600 casos en todo el país. " * 5,
    )
    # Segunda nota distinta sobre la MISMA ola (misma firma + fechas + alcance) -> debe deduplicarse
    art2 = DiscoveredArticle(
        url="https://www.perfil.com/politica/encuesta-zuban-dic-2026",
        url_hash=url_hash("https://www.perfil.com/politica/encuesta-zuban-dic-2026"),
        title="Zuban Córdoba: números de diciembre",
        published_at=date(2026, 12, 10),
        source_kind="media_rss",
        source_name="perfil.com",
        hint_firm_slug="zuban-cordoba",
        article_text="Según la encuesta nacional de Zuban Córdoba del 1 al 6 de diciembre de 2026 con 1600 casos. " * 5,
    )
    # Tercera nota incompleta -> debe descartarse sin ensuciar poll_waves
    art3 = DiscoveredArticle(
        url="https://www.perfil.com/politica/opinion-sin-ficha",
        url_hash=url_hash("https://www.perfil.com/politica/opinion-sin-ficha"),
        title="Columna sobre encuestas sin ficha",
        published_at=date(2026, 12, 11),
        source_kind="media_rss",
        source_name="perfil.com",
        hint_firm_slug="zuban-cordoba",
        article_text="Nota de análisis político general sin fechas de campo ni ficha técnica de ningún relevamiento. " * 5,
    )

    responses = [
        _valid_raw(),
        _valid_raw(),
        _valid_raw(is_publishable_poll=False, rejection_reason="sin_fechas_de_campo"),
    ]

    # 1) --dry-run: no escribe en DB
    store_dry = MemoryPollsStore()
    ext_dry = PollExtractorLLM(_settings(), client=FakeLLMClient(responses))
    sum_dry = asyncio.run(
        run_polls_pipeline(_settings(), store_dry, ext_dry, dry_run=True, today=TODAY, articles=[art1, art2, art3])
    )
    assert sum_dry.published == 1
    assert sum_dry.duplicates == 1
    assert sum_dry.discarded == 1
    assert len(store_dry.saved_waves) == 0
    assert len(store_dry.ingest_logs) == 0

    # 2) --write: guarda 1 ola, marca 1 duplicado y 1 descarte en ingest_log
    store_w = MemoryPollsStore()
    ext_w = PollExtractorLLM(_settings(), client=FakeLLMClient(responses))
    sum_w = asyncio.run(
        run_polls_pipeline(_settings(), store_w, ext_w, dry_run=False, today=TODAY, articles=[art1, art2, art3])
    )
    assert sum_w.published == 1
    assert sum_w.duplicates == 1
    assert sum_w.discarded == 1
    assert len(store_w.saved_waves) == 1
    assert [e["status"] for e in store_w.ingest_logs] == ["published", "duplicate", "discarded"]

    # 3) Segunda corrida con las mismas URLs -> 0 llamadas al LLM, 3 salteadas por url_hash
    ext_w2 = PollExtractorLLM(_settings(), client=FakeLLMClient(responses))
    sum_w2 = asyncio.run(
        run_polls_pipeline(_settings(), store_w, ext_w2, dry_run=False, today=TODAY, articles=[art1, art2, art3])
    )
    assert sum_w2.llm_calls == 0
    assert sum_w2.skipped_already_processed == 3
    assert len(store_w.saved_waves) == 1


# ---------------------------------------------------------------- CLI, settings & deploy_run

def test_cli_defaults_to_dry_run():
    args = build_parser().parse_args([])
    assert args.dry_run is True
    assert args.write is False
    args_w = build_parser().parse_args(["--write", "--days", "90"])
    assert args_w.write is True
    assert args_w.days == 90


def test_settings_redacts_secrets():
    s = PollsSettings.from_env(
        {
            "CLASSIFIER_DATABASE_URL": "postgresql://pulso_classifier:secret@db.example:5432/postgres",
            "LLM_API_KEY": "sk-super-secret",
        }
    )
    rep = repr(s)
    assert "sk-super-secret" not in rep
    assert "secret" not in rep


def test_settings_requires_classifier_role_for_db():
    with pytest.raises(PollsSettingsError):
        PollsSettings.from_env(
            {"CLASSIFIER_DATABASE_URL": "postgresql://postgres:x@db:5432/postgres", "LLM_API_KEY": "k"},
            require_db=True,
        )


def test_deploy_run_polls_disabled_by_default():
    buf = io.StringIO()
    with mock.patch.dict(os.environ, {}, clear=False):
        os.environ.pop("PULSO_POLLS_ENABLED", None)
        with contextlib.redirect_stdout(buf):
            assert run_polls([]) is None
    assert json.loads(buf.getvalue().strip())["event"] == "polls_skipped"


def test_deploy_run_polls_isolates_env_and_respects_dry_run():
    captured = {}

    def fake_run_command(cmd, timeout, env=None, prefix="cron"):
        captured["cmd"] = cmd
        captured["env"] = env
        captured["prefix"] = prefix
        return 0

    env_patch = {
        "PULSO_POLLS_ENABLED": "true",
        "PULSO_POLLS_DAYS": "5",
        "DATABASE_URL": "postgresql://pulso_collector:nope@h/db",
        "META_ADS_ACCESS_TOKEN": "meta-secret",
        "LLM_API_KEY": "llm-secret",
    }
    with mock.patch.dict(os.environ, env_patch, clear=False), mock.patch(
        "pulso.deploy_run.run_command", side_effect=fake_run_command
    ):
        assert run_polls(["--dry-run"]) == 0

    assert captured["prefix"] == "polls"
    assert "--dry-run" in captured["cmd"]
    assert "--days" in captured["cmd"] and "5" in captured["cmd"]
    assert "DATABASE_URL" not in captured["env"]
    assert "META_ADS_ACCESS_TOKEN" not in captured["env"]
    assert "LLM_API_KEY" in captured["env"]


def test_migration_sql_rls_and_grants():
    sql = (Path(__file__).resolve().parents[1] / "deploy" / "pulso_index_auto_collector.sql").read_text(
        encoding="utf-8"
    )
    assert "create table if not exists public.poll_ingest_log" in sql
    assert "alter table public.poll_ingest_log enable row level security;" in sql
    assert "alter table public.poll_ingest_log force row level security;" in sql
    assert "revoke all on table public.poll_ingest_log from public, anon, authenticated, pulso_collector, pulso_classifier;" in sql
    assert "grant execute on function public.save_poll_wave(jsonb, jsonb) to pulso_classifier;" in sql
