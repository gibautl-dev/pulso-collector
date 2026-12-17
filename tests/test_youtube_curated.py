"""Canales curados (Streamings / TV) y filtro local de keywords en YouTube."""
import unittest
from datetime import datetime, timezone
from unittest.mock import patch
from urllib.parse import parse_qs
from uuid import uuid4

import httpx
import psycopg

from pulso.config import Settings
from pulso.db import Database
from pulso.models import Candidate, SourceConfig
from pulso.sources.youtube import (
    YouTubeCache, YouTubeSource, channel_categories, curated_channels, video_match_text,
)

OLGA = "UC7mJ2EDXFomeDIRFu5FtEbA"
ELTRECE = "UC0DM_mHV2u6dj8ig51GkQwg"
SANTILLI_REPORT = "UCzzzzzzzzzzzzzzzzzzzzzz"
NEWS = "UCnnnnnnnnnnnnnnnnnnnnnn"

ROWS = [
    {"channel_id": OLGA, "name": "OLGA", "category": "streaming",
     "uploads_playlist_id": "UU" + OLGA[2:], "country": "AR", "enabled": True},
    {"channel_id": ELTRECE, "name": "eltrece", "category": "tv",
     "uploads_playlist_id": "UU" + ELTRECE[2:], "country": "AR", "enabled": True},
]


def santilli(country="AR"):
    return Candidate(
        id=uuid4(), slug="diego-santilli", name="Diego Santilli",
        keywords=["Diego Santilli", "Santilli", "Colo Santilli"],
        exclude_keywords=["Hugo Santilli"], country=country,
    )


def config(candidate_id, **updates):
    values = dict(candidate_id=candidate_id, source="youtube", enabled=True,
                  interval_seconds=3600, settings={}, cursor={})
    values.update(updates)
    return SourceConfig(**values)


SINCE = datetime(2026, 12, 10, tzinfo=timezone.utc)


def search_item(vid, title, channel_id, channel_title, desc="", at="2026-12-16T12:00:00Z"):
    return {"id": {"kind": "youtube#video", "videoId": vid},
            "snippet": {"publishedAt": at, "channelId": channel_id, "title": title,
                        "description": desc, "channelTitle": channel_title}}


def video(vid, title, channel_id, channel_title, desc="", tags=None, views=100):
    snippet = {"title": title, "description": desc, "channelId": channel_id, "channelTitle": channel_title}
    if tags is not None:
        snippet["tags"] = tags
    return {"id": vid, "snippet": snippet, "statistics": {"viewCount": str(views)}}


def upload(vid, title, at, desc=""):
    return {"snippet": {"title": title, "description": desc, "resourceId": {"videoId": vid}},
            "contentDetails": {"videoId": vid, "videoPublishedAt": at}}


class Api:
    """Responde según recurso y parámetros; registra pedidos sin la key."""

    def __init__(self, search=None, videos=None, uploads=None, comments=None, search_status=200):
        self.search = search or []
        self.videos = {v["id"]: v for v in (videos or [])}
        self.uploads = uploads or {}
        self.comments = comments or {}
        self.search_status = search_status
        self.calls = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        resource = request.url.path.rsplit("/", 1)[-1]
        params = {k: v[0] for k, v in parse_qs(request.url.query.decode()).items()}
        params.pop("key", None)
        self.calls.append((resource, params))
        if resource == "search":
            return httpx.Response(self.search_status, json={"items": self.search})
        if resource == "videos":
            ids = params["id"].split(",")
            return httpx.Response(200, json={"items": [self.videos[i] for i in ids if i in self.videos]})
        if resource == "playlistItems":
            return httpx.Response(200, json={"items": self.uploads.get(params["playlistId"], [])})
        if resource == "commentThreads":
            return httpx.Response(200, json={"items": self.comments.get(params["videoId"], [])})
        return httpx.Response(404, json={})

    def count(self, resource):
        return sum(1 for r, _ in self.calls if r == resource)


async def run(api, cand, cfg, channels=None, cache=None):
    adapter = YouTubeSource(Settings("unused", youtube_api_key="test-key"),
                            curated_channels(channels or []), cache)
    original = httpx.AsyncClient
    with patch("pulso.sources.youtube.httpx.AsyncClient",
               side_effect=lambda *a, **k: original(*a, **{**k, "transport": httpx.MockTransport(api)})):
        return await adapter.fetch(cand, SINCE, cfg)


def comment(cid, text):
    return {"id": cid, "snippet": {"totalReplyCount": 0, "topLevelComment": {"id": cid, "snippet": {
        "textDisplay": text, "authorDisplayName": "@vecino", "likeCount": 2,
        "publishedAt": "2026-12-16T13:00:00Z", "authorChannelId": {"value": "UCvecino"}}}}}


class KeywordFilterTests(unittest.IsolatedAsyncioTestCase):
    async def test_search_drops_channel_name_only_matches(self):
        cand = santilli()
        api = Api(
            search=[
                search_item("vidReport", "Could one laptop RIG an election? #Cyber", SANTILLI_REPORT, "The Santilli Report"),
                search_item("vidTitle", "Santilli habló del presupuesto", NEWS, "Canal Noticias"),
                search_item("vidTags", "Entrevista completa", NEWS, "Canal Noticias"),
                search_item("vidHugo", "Hugo Santilli en la radio", NEWS, "Canal Noticias"),
            ],
            videos=[
                video("vidReport", "Could one laptop RIG an election? #Cyber", SANTILLI_REPORT, "The Santilli Report", tags=["cyber"]),
                video("vidTitle", "Santilli habló del presupuesto", NEWS, "Canal Noticias"),
                video("vidTags", "Entrevista completa", NEWS, "Canal Noticias", tags=["Diego Santilli", "política"]),
                video("vidHugo", "Hugo Santilli en la radio", NEWS, "Canal Noticias"),
            ],
        )
        result = await run(api, cand, config(cand.id, settings={"collect_comments": False}))
        self.assertEqual({m.source_item_id for m in result.mentions}, {"vidTitle", "vidTags"})
        self.assertEqual(result.cursor["last_run"]["videos_filtered"], 2)
        self.assertEqual(result.cursor["quota"]["units"], 101)
        self.assertTrue(all("channel_category" not in m.metrics for m in result.mentions))

    async def test_description_from_videos_list_counts(self):
        cand = santilli()
        api = Api(
            search=[search_item("vidDesc", "Pase del día", NEWS, "Canal Noticias", desc="Corte…")],
            videos=[video("vidDesc", "Pase del día", NEWS, "Canal Noticias",
                          desc="Corte del programa. Invitado: el Colo Santilli.")],
        )
        result = await run(api, cand, config(cand.id, settings={"collect_comments": False}))
        self.assertEqual([m.source_item_id for m in result.mentions], ["vidDesc"])

    def test_match_text_unescapes_html(self):
        text = video_match_text("&quot;Santilli&quot; dijo", "", ["a", 3, "b"])
        self.assertIn('"Santilli"', text)
        self.assertTrue(text.endswith("a b"))


class CuratedChannelTests(unittest.IsolatedAsyncioTestCase):
    def api(self):
        return Api(
            search=[],
            uploads={
                "UU" + OLGA[2:]: [
                    upload("olgaHit", "Sería Increíble con invitados", "2026-12-16T15:00:00Z"),
                    upload("olgaMiss", "Charla de fútbol", "2026-12-16T14:00:00Z"),
                    upload("olgaOld", "Santilli en OLGA (viejo)", "2026-12-01T10:00:00Z"),
                ],
                "UU" + ELTRECE[2:]: [
                    upload("trecePergolini", "Otro día perdido - Pergolini", "2026-12-16T23:00:00Z"),
                    {"snippet": {"title": "Private video"}, "contentDetails": {"videoId": "priv"}},
                ],
            },
            videos=[
                video("olgaHit", "Sería Increíble con invitados", OLGA, "OLGA",
                      desc="Hoy pasó Diego Santilli por la mesa.", views=50000),
                video("olgaMiss", "Charla de fútbol", OLGA, "OLGA", views=9000),
                video("trecePergolini", "Otro día perdido - Pergolini", ELTRECE, "eltrece",
                      tags=["Pergolini", "Colo Santilli"], views=20000),
            ],
            comments={"olgaHit": [comment("c1", "Santilli estuvo bien"), comment("c2", "Qué buen programa")]},
        )

    async def test_reads_uploads_filters_and_tags_category(self):
        cand = santilli()
        api = self.api()
        result = await run(api, cand, config(cand.id), channels=ROWS)
        by_id = {m.source_item_id: m for m in result.mentions}
        self.assertEqual(set(by_id), {"olgaHit", "trecePergolini", "c1"})
        self.assertEqual(by_id["olgaHit"].metrics["channel_category"], "streaming")
        self.assertEqual(by_id["olgaHit"].author_handle, OLGA)
        self.assertEqual(by_id["olgaHit"].outlet, "OLGA")
        self.assertIn("Diego Santilli", by_id["olgaHit"].content)
        self.assertEqual(by_id["trecePergolini"].metrics["channel_category"], "tv")
        self.assertEqual(by_id["c1"].metrics["channel_category"], "streaming")
        self.assertEqual(by_id["c1"].metrics["video_id"], "olgaHit")
        # Nunca usa search.list para los canales curados: 1 búsqueda global + listas de 1 unidad.
        self.assertEqual(api.count("search"), 1)
        self.assertEqual(api.count("playlistItems"), 2)
        self.assertEqual(api.count("videos"), 1)
        comments = api.count("commentThreads")
        self.assertEqual(result.cursor["quota"]["units"], 100 + 2 + 1 + comments)
        self.assertEqual(result.cursor["curated"][OLGA], "2026-12-16T15:00:00Z")
        self.assertEqual(result.cursor["curated"][ELTRECE], "2026-12-16T23:00:00Z")
        self.assertEqual(result.errors, [])

    async def test_second_run_skips_videos_already_seen(self):
        cand = santilli()
        first = await run(self.api(), cand, config(cand.id), channels=ROWS)
        api = self.api()
        result = await run(api, cand, config(cand.id, cursor=first.cursor), channels=ROWS)
        self.assertEqual(api.count("videos"), 0)
        self.assertEqual(result.mentions, [])

    async def test_shared_cache_avoids_second_playlist_call(self):
        cache = YouTubeCache()
        cand = santilli()
        await run(self.api(), cand, config(cand.id), channels=ROWS, cache=cache)
        other = santilli()
        api = self.api()
        result = await run(api, other, config(other.id), channels=ROWS, cache=cache)
        self.assertEqual(api.count("playlistItems"), 0)
        self.assertEqual(api.count("videos"), 0)
        self.assertEqual({m.source_item_id for m in result.mentions if "video_id" not in m.metrics},
                         {"olgaHit", "trecePergolini"})

    async def test_search_result_from_curated_channel_is_tagged_once(self):
        cand = santilli()
        api = self.api()
        api.search = [search_item("olgaHit", "Sería Increíble con invitados", OLGA, "OLGA",
                                  at="2026-12-16T15:00:00Z")]
        result = await run(api, cand, config(cand.id, settings={"collect_comments": False}), channels=ROWS)
        hits = [m for m in result.mentions if m.source_item_id == "olgaHit"]
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0].metrics["channel_category"], "streaming")

    async def test_other_country_and_disabled_setting(self):
        spain = santilli(country="ES")
        api = self.api()
        await run(api, spain, config(spain.id), channels=ROWS)
        self.assertEqual(api.count("playlistItems"), 0)
        cand = santilli()
        api = self.api()
        await run(api, cand, config(cand.id, settings={"curated_channels": False}), channels=ROWS)
        self.assertEqual(api.count("playlistItems"), 0)

    async def test_search_cap_still_reads_curated(self):
        from pulso.sources.youtube import quota_date
        cand = santilli()
        api = self.api()
        today = quota_date(datetime.now(timezone.utc))
        result = await run(api, cand, config(cand.id, settings={"max_searches_per_day": 2}, cursor={
            "quota": {"date": today, "searches": 2, "units": 200, "backoff_until": None}}), channels=ROWS)
        self.assertEqual(api.count("search"), 0)
        self.assertEqual(api.count("playlistItems"), 2)
        self.assertIn("daily_quota_cap", result.errors)
        self.assertTrue(result.soft_failure)
        self.assertIn("olgaHit", {m.source_item_id for m in result.mentions})


class ChannelRowsTests(unittest.TestCase):
    def test_validation(self):
        rows = ROWS + [
            {"channel_id": "nope", "name": "x", "category": "tv"},
            {"channel_id": "UC" + "a" * 22, "name": "x", "category": "podcast"},
            {"channel_id": "UC" + "b" * 22, "name": "Sin uploads", "category": "other"},
            {"channel_id": "UC" + "c" * 22, "name": "Apagado", "category": "tv", "enabled": False},
            None,
        ]
        out = curated_channels(rows)
        self.assertEqual([c.channel_id for c in out], [OLGA, ELTRECE, "UC" + "b" * 22])
        self.assertEqual(out[2].uploads_playlist_id, "UU" + "b" * 22)
        self.assertEqual(channel_categories(out), {OLGA: "streaming", ELTRECE: "tv"})


class DatabaseFallbackTests(unittest.TestCase):
    def test_missing_table_returns_empty(self):
        class Conn:
            def execute(self, *a, **k):
                raise psycopg.errors.UndefinedTable("no existe")
        db = Database.__new__(Database)
        db.connection = Conn()
        self.assertEqual(db.youtube_channels(), [])


MITRE = "UCYvINPByAdCcpA0sWrF3I_w"


class RadioCategoryTests(unittest.IsolatedAsyncioTestCase):
    ROWS = ROWS + [
        {"channel_id": MITRE, "name": "Radio Mitre", "category": "radio",
         "uploads_playlist_id": "UU" + MITRE[2:], "country": "AR", "enabled": True},
    ]

    async def test_radio_channel_is_read_and_tagged_on_video_and_comments(self):
        cand = santilli()
        api = Api(
            search=[search_item("mitreSearch", "Santilli en Radio Mitre", MITRE, "Radio Mitre")],
            uploads={"UU" + MITRE[2:]: [
                upload("mitreHit", "La entrevista a Diego Santilli en Lo que queda del día", "2026-12-16T23:47:00Z"),
                upload("mitreMiss", "El pronóstico del tiempo", "2026-12-16T20:00:00Z"),
            ]},
            videos=[
                video("mitreSearch", "Santilli en Radio Mitre", MITRE, "Radio Mitre"),
                video("mitreHit", "La entrevista a Diego Santilli en Lo que queda del día", MITRE, "Radio Mitre", views=8000),
                video("mitreMiss", "El pronóstico del tiempo", MITRE, "Radio Mitre"),
            ],
            comments={"mitreSearch": [comment("rc1", "Santilli estuvo claro")]},
        )
        result = await run(api, cand, config(cand.id), channels=self.ROWS)
        by_id = {m.source_item_id: m for m in result.mentions}
        self.assertEqual(set(by_id), {"mitreSearch", "mitreHit", "rc1"})
        for key in ("mitreSearch", "mitreHit", "rc1"):
            self.assertEqual(by_id[key].metrics["channel_category"], "radio")
        self.assertEqual(api.count("playlistItems"), 3)
        self.assertEqual(result.errors, [])

    def test_radio_is_a_valid_curated_category(self):
        out = curated_channels(self.ROWS + [
            {"channel_id": "UC" + "z" * 22, "name": "x", "category": "podcast"},
        ])
        self.assertEqual([c.category for c in out], ["streaming", "tv", "radio"])
        self.assertEqual(channel_categories(out)[MITRE], "radio")

    def test_default_limit_covers_all_active_channels(self):
        from pulso.sources.youtube import DEFAULT_MAX_CURATED_CHANNELS
        cand = santilli()
        rows = [
            {"channel_id": "UC" + f"{i:022d}", "name": f"c{i}", "category": "radio", "country": "AR", "enabled": True}
            for i in range(24)
        ]
        source = YouTubeSource(Settings("unused", youtube_api_key="k"), curated_channels(rows))
        self.assertGreaterEqual(DEFAULT_MAX_CURATED_CHANNELS, 24)
        self.assertEqual(len(source._curated_for(cand, config(cand.id))), 24)

DESTAPE = "UC5wAqJ9NF0fpGH9dVf3h6HA"


class DiarioCategoryTests(unittest.IsolatedAsyncioTestCase):
    ROWS = RadioCategoryTests.ROWS + [
        {"channel_id": DESTAPE, "name": "El Destape", "category": "diario",
         "uploads_playlist_id": "UU" + DESTAPE[2:], "country": "AR", "enabled": True},
    ]

    async def test_diario_channel_is_read_and_tagged_on_video_and_comments(self):
        cand = santilli()
        api = Api(
            search=[],
            uploads={"UU" + DESTAPE[2:]: [
                upload("destapeHit", "Santilli y el presupuesto | El editorial", "2026-12-16T16:30:00Z"),
                upload("destapeMiss", "El editorial del día", "2026-12-16T12:30:00Z"),
            ]},
            videos=[
                video("destapeHit", "Santilli y el presupuesto | El editorial", DESTAPE, "El Destape", views=30000),
                video("destapeMiss", "El editorial del día", DESTAPE, "El Destape"),
            ],
            comments={"destapeHit": [comment("dc1", "Santilli no respondió")]},
        )
        result = await run(api, cand, config(cand.id), channels=self.ROWS)
        by_id = {m.source_item_id: m for m in result.mentions}
        self.assertEqual(set(by_id), {"destapeHit", "dc1"})
        self.assertEqual(by_id["destapeHit"].metrics["channel_category"], "diario")
        self.assertEqual(by_id["dc1"].metrics["channel_category"], "diario")
        self.assertEqual(api.count("playlistItems"), 4)

    def test_diario_is_valid_and_limit_covers_about_thirty_channels(self):
        from pulso.sources.youtube import DEFAULT_MAX_CURATED_CHANNELS
        out = curated_channels(self.ROWS)
        self.assertEqual([c.category for c in out], ["streaming", "tv", "radio", "diario"])
        self.assertEqual(channel_categories(out)[DESTAPE], "diario")
        cand = santilli()
        rows = [
            {"channel_id": "UC" + f"{i:022d}", "name": f"c{i}", "category": "diario", "country": "AR", "enabled": True}
            for i in range(30)
        ]
        source = YouTubeSource(Settings("unused", youtube_api_key="k"), curated_channels(rows))
        self.assertGreaterEqual(DEFAULT_MAX_CURATED_CHANNELS, 30)
        self.assertEqual(len(source._curated_for(cand, config(cand.id))), 30)

if __name__ == "__main__":
    unittest.main()
