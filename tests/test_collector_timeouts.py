"""Topes de tiempo: una fuente o un candidato colgado no consume toda la corrida."""
import asyncio
import contextlib
import io
import json
import os
import sys
import time
import unittest
from datetime import datetime, timezone
from unittest import mock
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx

from pulso import collect_rss, deploy_run
from pulso.config import Settings
from pulso.models import Candidate, FetchResult, SourceConfig, SourceName
from pulso.sources import google_news, rss_media
from pulso.sources.rss_media import RSSSource, request_feed


def news_feed(n):
    items = "".join(
        f"<item><guid>{i}</guid><title>Demo nota {i}</title>"
        f"<link>https://news.google.com/rss/articles/a{i}</link>"
        "<pubDate>Tue, 03 Nov 2026 10:00:00 GMT</pubDate></item>"
        for i in range(n)
    )
    return f'<rss version="2.0"><channel><title>News</title>{items}</channel></rss>'.encode()


class RequestDeadlineTests(unittest.IsolatedAsyncioTestCase):
    async def test_slow_drip_response_hits_hard_deadline(self):
        # El servidor manda un byte cada 0,2 s: el timeout por lectura de httpx nunca salta.
        async def drip():
            for _ in range(200):
                await asyncio.sleep(0.2)
                yield b"x"

        def handler(request):
            return httpx.Response(200, content=drip())

        started = time.monotonic()
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            with patch("pulso.sources.rss_media.validate_feed_url", side_effect=lambda u, *a: u), \
                 patch.dict(os.environ, {"PULSO_REQUEST_DEADLINE_SECONDS": "5"}):
                # El mínimo configurable es 5 s.
                with self.assertRaises(httpx.ReadTimeout):
                    await request_feed(client, "https://news.google.com/rss/search", Settings("unused"), {})
        self.assertLess(time.monotonic() - started, 8)

    async def test_hung_dns_validation_hits_hard_deadline(self):
        def slow_validate(url, *a):
            time.sleep(3)
            return url

        async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200, content=b"ok"))) as client:
            with patch("pulso.sources.rss_media.validate_feed_url", side_effect=slow_validate), \
                 patch("pulso.sources.rss_media.request_deadline_seconds", return_value=0.3):
                started = time.monotonic()
                with self.assertRaises(httpx.ReadTimeout):
                    await request_feed(client, "https://news.google.com/rss/search", Settings("unused"), {})
                self.assertLess(time.monotonic() - started, 2)

    async def test_normal_response_unaffected(self):
        async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200, content=b"ok"))) as client:
            with patch("pulso.sources.rss_media.validate_feed_url", side_effect=lambda u, *a: u):
                data, _ = await request_feed(client, "https://example.com/rss", Settings("unused"), {})
        self.assertEqual(data, b"ok")

    def test_deadline_default_and_env_bounds(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PULSO_REQUEST_DEADLINE_SECONDS", None)
            self.assertEqual(rss_media.request_deadline_seconds(Settings("unused")), 60.0)
        with patch.dict(os.environ, {"PULSO_REQUEST_DEADLINE_SECONDS": "1"}):
            self.assertEqual(rss_media.request_deadline_seconds(Settings("unused")), 60.0)


class ResolveDeadlineTests(unittest.IsolatedAsyncioTestCase):
    async def test_hung_resolution_raises_timeout(self):
        async def hang(*a, **k):
            await asyncio.sleep(30)

        with patch("pulso.sources.rss_media.request_feed", new=hang), \
             patch.object(google_news, "resolve_deadline_seconds", return_value=0.2):
            started = time.monotonic()
            with self.assertRaises(TimeoutError):
                await google_news.resolve_article(None, "https://news.google.com/rss/articles/opaque", Settings("unused"))
            self.assertLess(time.monotonic() - started, 2)

    async def test_hung_resolution_is_skipped_and_feed_retried(self):
        c = Candidate(id=uuid4(), slug="demo", name="Demo", keywords=["Demo"])
        cfg = SourceConfig(candidate_id=c.id, source="google_news", enabled=True, interval_seconds=1200)
        adapter = RSSSource(SourceName.NEWS, Settings("unused"))
        feed = adapter.feeds(c, cfg)[0]
        cfg.cursor = {"feeds": {feed: {"etag": "old"}}}

        async def hang(*a, **k):
            await asyncio.sleep(30)

        with patch("pulso.sources.rss_media.request_feed", new=AsyncMock(return_value=(news_feed(1), {"etag": "new"}))), \
             patch("pulso.sources.google_news._resolve_article", new=hang), \
             patch.object(google_news, "resolve_deadline_seconds", return_value=0.2):
            result = await adapter.fetch(c, datetime(2026, 11, 1, tzinfo=timezone.utc), cfg)
        self.assertEqual(result.mentions, [])
        self.assertIn("feed_0: article_resolution_TimeoutError", result.errors)
        self.assertNotIn(feed, result.cursor["feeds"])


class GoogleNewsBudgetTests(unittest.IsolatedAsyncioTestCase):
    async def test_budget_keeps_resolved_mentions_and_logs(self):
        c = Candidate(id=uuid4(), slug="diego-santilli", name="Demo", keywords=["Demo"])
        cfg = SourceConfig(candidate_id=c.id, source="google_news", enabled=True, interval_seconds=1200)
        adapter = RSSSource(SourceName.NEWS, Settings("unused"))
        feed = adapter.feeds(c, cfg)[0]
        cfg.cursor = {"feeds": {feed: {"etag": "old"}}}
        calls = []

        async def slow_resolve(client, link, settings):
            calls.append(link)
            await asyncio.sleep(0.15)
            return f"https://medio.example/{len(calls)}"

        out = io.StringIO()
        with patch("pulso.sources.rss_media.request_feed", new=AsyncMock(return_value=(news_feed(20), {"etag": "new"}))), \
             patch("pulso.sources.google_news.resolve_article", new=slow_resolve), \
             patch("pulso.sources.rss_media.google_news_budget_seconds", return_value=0.5), \
             contextlib.redirect_stdout(out):
            result = await adapter.fetch(c, datetime(2026, 11, 1, tzinfo=timezone.utc), cfg)
        self.assertGreater(len(result.mentions), 0)
        self.assertLess(len(result.mentions), 20)
        self.assertIn("feed_0: google_news_budget_exceeded", result.errors)
        self.assertTrue(result.soft_failure)
        self.assertNotIn(feed, result.cursor["feeds"])
        events = [json.loads(line) for line in out.getvalue().splitlines() if line.startswith("{")]
        hit = [e for e in events if e.get("event") == "source_budget_exceeded"]
        self.assertEqual(len(hit), 1)
        self.assertEqual(hit[0]["candidate"], "diego-santilli")
        self.assertEqual(hit[0]["source"], "google_news")

    async def test_budget_not_applied_to_other_sources(self):
        c = Candidate(id=uuid4(), slug="demo", name="Demo", keywords=["Demo"])
        cfg = SourceConfig(candidate_id=c.id, source="rss_media", enabled=True, interval_seconds=1200,
                           settings={"feeds": ["https://example.com/rss"]})
        xml = b"<rss version=\"2.0\"><channel><title>M</title><item><guid>1</guid><title>Demo</title><link>https://example.com/a</link><pubDate>Tue, 03 Nov 2026 10:00:00 GMT</pubDate></item></channel></rss>"
        with patch("pulso.sources.rss_media.request_feed", new=AsyncMock(return_value=(xml, {}))), \
             patch("pulso.sources.rss_media.google_news_budget_seconds", return_value=0.0):
            result = await RSSSource(SourceName.RSS, Settings("unused")).fetch(
                c, datetime(2026, 11, 1, tzinfo=timezone.utc), cfg)
        self.assertEqual(len(result.mentions), 1)


class _FakeDb:
    def __init__(self, candidate, configs):
        self._candidate, self._configs = candidate, configs
        self.saved = []
    def candidate(self, slug): return self._candidate
    def lock(self, cid): return True
    def unlock(self, cid): pass
    def close(self): pass
    def sources(self, cid): return self._configs
    def youtube_channels(self): return []
    def save_result(self, cid, config, result, started, since):
        self.saved.append(config.source)
        return {"status": "ok", "items_found": len(result.mentions)}


class _HangingAdapter:
    async def fetch(self, *a):
        await asyncio.sleep(30)


class _OkAdapter:
    def __init__(self): self.calls = 0
    async def fetch(self, *a):
        self.calls += 1
        return FetchResult(feeds_ok=1, feeds_total=1)


class CollectSourceBudgetTests(unittest.IsolatedAsyncioTestCase):
    async def test_hung_source_is_cut_and_next_sources_run(self):
        c = Candidate(id=uuid4(), slug="diego-santilli", name="Demo", keywords=["Demo"])
        configs = [
            SourceConfig(candidate_id=c.id, source="google_news", enabled=True, interval_seconds=1200),
            SourceConfig(candidate_id=c.id, source="rss_media", enabled=True, interval_seconds=1200),
        ]
        db = _FakeDb(c, configs)
        ok = _OkAdapter()
        adapters = {"google_news": _HangingAdapter(), "rss_media": ok}
        args = mock.Mock(candidate="diego-santilli", source=None, days=7, dry_run=False, refresh=False)
        out = io.StringIO()
        with patch.object(collect_rss.Settings, "from_env", return_value=Settings("unused")), \
             patch.object(collect_rss, "Database", return_value=db), \
             patch.object(collect_rss, "is_collection_paused", return_value=False), \
             patch.object(collect_rss, "due_for_run", return_value=True), \
             patch.object(collect_rss, "adapter_for", side_effect=lambda s, *a: adapters[s.value]), \
             patch.object(collect_rss, "source_budget_seconds", return_value=0.2), \
             contextlib.redirect_stdout(out):
            started = time.monotonic()
            code = await collect_rss.collect(args)
        self.assertLess(time.monotonic() - started, 3)
        self.assertEqual(ok.calls, 1)
        self.assertEqual(db.saved, ["google_news", "rss_media"])
        self.assertEqual(code, 0)
        self.assertIn('"event": "source_budget_exceeded"', out.getvalue())
        self.assertIn('"action": "continue_next_source"', out.getvalue())

    def test_source_budget_defaults(self):
        with patch.dict(os.environ, {}, clear=False):
            for key in list(os.environ):
                if key.startswith("PULSO_SOURCE_BUDGET"):
                    os.environ.pop(key)
            self.assertEqual(collect_rss.source_budget_seconds("google_news"), 330.0)
            self.assertEqual(collect_rss.source_budget_seconds("rss_media"), 300.0)


class CandidateBudgetTests(unittest.TestCase):
    def test_budget_reserves_time_for_later_candidates(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PULSO_CANDIDATE_TIMEOUT_SECONDS", None)
            self.assertEqual(deploy_run.candidate_budget(1100, 2), 480)
            self.assertEqual(deploy_run.candidate_budget(300, 2), 120)
            self.assertEqual(deploy_run.candidate_budget(40, 2), 30)
            self.assertEqual(deploy_run.candidate_budget(200, 0), 200)

    def test_rotation_changes_first_candidate_by_slot(self):
        plans = ["a", "b", "c"]
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PULSO_ROTATE_CANDIDATES", None)
            orders = {tuple(deploy_run.rotate_plans(plans, now=slot * 1200)) for slot in range(3)}
        self.assertEqual(orders, {("a", "b", "c"), ("b", "c", "a"), ("c", "a", "b")})
        with patch.dict(os.environ, {"PULSO_ROTATE_CANDIDATES": "false"}):
            self.assertEqual(deploy_run.rotate_plans(plans, now=1200), plans)

    def _run_main(self, codes):
        calls = []

        def fake(command, timeout, env=None, prefix="cron"):
            slug = command[command.index("--candidate") + 1] if "--candidate" in command else None
            calls.append((prefix, slug, timeout))
            if prefix == "cron" and slug in codes:
                return codes[slug]
            return 0

        env = {
            "DATABASE_URL": "postgresql://pulso@localhost/postgres",
            "PULSO_CANDIDATES": "diego-santilli",
            "PULSO_RUN_TIMEOUT_SECONDS": "1100",
            "PULSO_CLASSIFY_ENABLED": "true",
            "PULSO_ROTATE_CANDIDATES": "false",
        }
        out = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), \
             mock.patch.object(deploy_run, "list_media_enabled_slugs",
                               return_value=["diego-santilli", "ezequiel-atauche", "fernando-espinoza"]), \
             mock.patch.object(deploy_run, "list_collection_states", return_value={}), \
             mock.patch.object(deploy_run, "run_command", side_effect=fake), \
             mock.patch.object(sys, "argv", ["x"]), \
             contextlib.redirect_stdout(out):
            code = deploy_run.main()
        return code, calls, out.getvalue()

    def test_candidate_timeout_does_not_skip_remaining_candidates(self):
        code, calls, output = self._run_main({"diego-santilli": 124})
        collected = [slug for prefix, slug, _t in calls if prefix == "cron"]
        self.assertEqual(collected, ["diego-santilli", "ezequiel-atauche", "fernando-espinoza"])
        first_timeout = [t for prefix, slug, t in calls if prefix == "cron" and slug == "diego-santilli"][0]
        self.assertLessEqual(first_timeout, 480)
        classified = [slug for prefix, slug, _t in calls if prefix == "classifier"]
        self.assertIn("ezequiel-atauche", classified)
        self.assertIn("fernando-espinoza", classified)
        self.assertEqual(code, 124)
        self.assertIn("cron_candidate_timeout", output)
        self.assertIn("continue_next_candidate", output)

    def test_all_candidates_collected_when_none_hangs(self):
        code, calls, _ = self._run_main({})
        collected = [slug for prefix, slug, _t in calls if prefix == "cron"]
        self.assertEqual(collected, ["diego-santilli", "ezequiel-atauche", "fernando-espinoza"])
        self.assertEqual(code, 0)


if __name__ == "__main__":
    unittest.main()
