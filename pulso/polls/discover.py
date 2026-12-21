"""Descubrimiento honesto de notas de encuestas: RSS oficiales, Google News RSS y RSS de medios."""

from __future__ import annotations

import asyncio
import calendar
import re
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from html import unescape
from html.parser import HTMLParser
from typing import Any
from urllib.parse import quote_plus, urlsplit
from urllib.robotparser import RobotFileParser

import feedparser
import httpx

from pulso.polls.firms import (
    FIRM_BY_SLUG,
    POLL_FIRMS,
    PollFirmSpec,
    detect_firms_in_text,
    fold,
    looks_like_poll_entry,
)
from pulso.polls.settings import PollsSettings
from pulso.sources.google_news import resolve_article
from pulso.sources.rss_media import Retryable, plain, request_feed
from pulso.urls import normalize_url, url_hash, validate_feed_url

MAX_ARTICLE_CHARS = 9000
MIN_USEFUL_TEXT_CHARS = 200
SOURCE_PRIORITY = {"official_rss": 0, "media_rss": 1, "google_news": 2}
SKIP_HTML_HOSTS = {"drive.google.com", "docs.google.com", "x.com", "twitter.com", "youtube.com", "youtu.be"}


@dataclass
class DiscoveredArticle:
    url: str
    url_hash: str
    title: str
    published_at: date | None
    source_kind: str  # official_rss | media_rss | google_news
    source_name: str
    hint_firm_slug: str | None
    summary: str = ""
    rss_content: str = ""
    article_text: str = ""
    fetch_note: str = ""

    @property
    def best_text(self) -> str:
        parts: list[str] = []
        if self.title:
            parts.append(f"Título: {self.title}")
        if self.article_text:
            parts.append(self.article_text)
        elif self.rss_content:
            parts.append(self.rss_content)
        elif self.summary:
            parts.append(self.summary)
        return "\n\n".join(parts)[:MAX_ARTICLE_CHARS]


class _ArticleHTMLParser(HTMLParser):
    """Extrae texto legible de HTML ignorando scripts, estilos y navegación."""

    SKIP_TAGS = {"script", "style", "noscript", "svg", "nav", "header", "footer", "aside", "form", "iframe"}
    BLOCK_TAGS = {"p", "h1", "h2", "h3", "h4", "li", "td", "th", "blockquote", "figcaption", "br", "div", "tr"}

    def __init__(self) -> None:
        super().__init__()
        self._skip_depth = 0
        self._chunks: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if t in self.SKIP_TAGS:
            self._skip_depth += 1
        elif self._skip_depth == 0 and t in self.BLOCK_TAGS:
            self._chunks.append("\n")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in self.SKIP_TAGS and self._skip_depth > 0:
            self._skip_depth -= 1
        elif self._skip_depth == 0 and t in self.BLOCK_TAGS:
            self._chunks.append("\n")

    def handle_data(self, data: str) -> None:
        if self._skip_depth == 0 and data:
            self._chunks.append(data)

    def get_text(self) -> str:
        raw = unescape("".join(self._chunks))
        lines = [re.sub(r"\s+", " ", line).strip() for line in raw.splitlines()]
        # Filtra líneas vacías o muy repetitivas de UI
        kept = [line for line in lines if len(line) >= 3]
        return "\n".join(kept)[:MAX_ARTICLE_CHARS]


def extract_html_text(html_body: str) -> str:
    parser = _ArticleHTMLParser()
    parser.feed(html_body or "")
    return parser.get_text()


def parse_entry_date(entry: Any) -> date | None:
    """Devuelve fecha UTC de una entrada RSS/Atom o None si no se puede parsear."""
    for key in ("published_parsed", "updated_parsed"):
        val = entry.get(key)
        if val is not None:
            try:
                ts = calendar.timegm(val)
                return datetime.fromtimestamp(ts, tz=timezone.utc).date()
            except (TypeError, ValueError, OverflowError):
                pass
    for key in ("published", "updated"):
        raw = entry.get(key)
        if isinstance(raw, str) and raw.strip():
            try:
                dt = parsedate_to_datetime(raw)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return dt.astimezone(timezone.utc).date()
            except (TypeError, ValueError):
                pass
    return None


def google_news_rss_url(query: str, days: int) -> str:
    q = quote_plus(f"{query} when:{days}d")
    return f"https://news.google.com/rss/search?q={q}&hl=es-419&gl=AR&ceid=AR:es-419"


def _entry_content(entry: Any) -> str:
    blocks = entry.get("content") or []
    if isinstance(blocks, list) and blocks:
        val = blocks[0].get("value") if isinstance(blocks[0], dict) else ""
        if val:
            return plain(str(val))
    return ""


def _title_dedup_key(title: str, firm_slug: str | None) -> str:
    # Quita sufijo " - Medio" que agrega Google News
    cleaned = re.sub(r"\s+[-|]\s+[^-|]{2,40}$", "", title or "").strip()
    return f"{firm_slug or ''}|{fold(cleaned)[:90]}"


class RobotsCache:
    """Caché por corrida de robots.txt respetando RFC 9309 con el User-Agent real de Pulso."""

    def __init__(self, settings: PollsSettings) -> None:
        self.settings = settings
        self._parsers: dict[str, RobotFileParser | None] = {}
        self._delays: dict[str, float] = {}

    async def can_fetch(self, client: httpx.AsyncClient, url: str) -> tuple[bool, float]:
        parts = urlsplit(url)
        if not parts.hostname:
            return False, 0.0
        origin = f"{parts.scheme}://{parts.netloc}"
        if origin not in self._parsers:
            robots_url = f"{origin}/robots.txt"
            try:
                validate_feed_url(robots_url, self.settings)
                resp = await client.get(
                    robots_url,
                    headers={"User-Agent": self.settings.user_agent},
                    timeout=min(10.0, self.settings.http_timeout),
                    follow_redirects=True,
                )
                if resp.status_code == 200:
                    rp = RobotFileParser()
                    rp.parse(resp.text.splitlines())
                    self._parsers[origin] = rp
                    delay = rp.crawl_delay(self.settings.user_agent) or rp.crawl_delay("*")
                    self._delays[origin] = min(float(delay), 10.0) if delay else 0.0
                elif 400 <= resp.status_code < 500:
                    # RFC 9309: 4xx en robots.txt significa sin restricciones
                    self._parsers[origin] = None
                    self._delays[origin] = 0.0
                else:
                    # 5xx: conservador, no descargar HTML
                    rp = RobotFileParser()
                    rp.parse(["User-agent: *", "Disallow: /"])
                    self._parsers[origin] = rp
                    self._delays[origin] = 0.0
            except Exception:
                # Error de red/validación: conservador
                rp = RobotFileParser()
                rp.parse(["User-agent: *", "Disallow: /"])
                self._parsers[origin] = rp
                self._delays[origin] = 0.0
        rp = self._parsers[origin]
        if rp is None:
            return True, self._delays.get(origin, 0.0)
        return rp.can_fetch(self.settings.user_agent, url), self._delays.get(origin, 0.0)


async def _fetch_feed_entries(
    client: httpx.AsyncClient,
    url: str,
    settings: PollsSettings,
) -> list[Any]:
    try:
        body, _ = await request_feed(client, url, settings, {})
    except Exception:
        return []
    parsed = feedparser.parse(body)
    return list(parsed.entries or [])


async def discover_articles(
    settings: PollsSettings,
    *,
    firms: list[PollFirmSpec] | None = None,
    firm_rss_overrides: dict[str, str | None] | None = None,
    today: date | None = None,
    client: httpx.AsyncClient | None = None,
) -> tuple[list[DiscoveredArticle], dict[str, int]]:
    """Releva notas candidatas de encuestas desde RSS oficiales, Google News RSS y RSS de medios."""
    ref_today = today or date.today()
    cutoff = ref_today - timedelta(days=settings.days)
    active_firms = list(firms) if firms is not None else list(POLL_FIRMS)
    rss_overrides = firm_rss_overrides or {}
    stats = {
        "official_rss_entries": 0,
        "google_news_entries": 0,
        "media_rss_entries": 0,
        "after_window_filter": 0,
        "after_dedup": 0,
    }
    raw_items: list[DiscoveredArticle] = []

    owns_client = client is None
    if owns_client:
        client = httpx.AsyncClient(
            headers={"User-Agent": settings.user_agent},
            timeout=settings.http_timeout,
            follow_redirects=True,
            trust_env=settings.http_trust_env,
        )
    try:
        # 1. RSS oficiales de las encuestadoras
        for firm in active_firms:
            rss_url = rss_overrides.get(firm.slug) or firm.official_rss_url
            if not rss_url:
                continue
            entries = await _fetch_feed_entries(client, rss_url, settings)
            stats["official_rss_entries"] += len(entries)
            for entry in entries:
                link = (entry.get("link") or "").strip()
                if not link:
                    continue
                pub = parse_entry_date(entry)
                if pub is not None and pub < cutoff:
                    continue
                try:
                    norm = normalize_url(link)
                except ValueError:
                    continue
                raw_items.append(
                    DiscoveredArticle(
                        url=norm,
                        url_hash=url_hash(norm),
                        title=plain(entry.get("title") or ""),
                        published_at=pub,
                        source_kind="official_rss",
                        source_name=firm.name,
                        hint_firm_slug=firm.slug,
                        summary=plain(entry.get("summary") or ""),
                        rss_content=_entry_content(entry),
                    )
                )

        # 2. RSS de medios argentinos (filtrados por firma + palabra clave de encuesta)
        active_slugs = {f.slug for f in active_firms}
        for feed_url in settings.media_feeds:
            entries = await _fetch_feed_entries(client, feed_url, settings)
            stats["media_rss_entries"] += len(entries)
            host = (urlsplit(feed_url).hostname or "").replace("www.", "")
            for entry in entries:
                title = plain(entry.get("title") or "")
                summary = plain(entry.get("summary") or "")
                if not looks_like_poll_entry(title, summary):
                    continue
                matched = [s for s in detect_firms_in_text(f"{title} {summary}") if s in active_slugs]
                if not matched:
                    continue
                link = (entry.get("link") or "").strip()
                if not link:
                    continue
                pub = parse_entry_date(entry)
                if pub is not None and pub < cutoff:
                    continue
                try:
                    norm = normalize_url(link)
                except ValueError:
                    continue
                raw_items.append(
                    DiscoveredArticle(
                        url=norm,
                        url_hash=url_hash(norm),
                        title=title,
                        published_at=pub,
                        source_kind="media_rss",
                        source_name=host,
                        hint_firm_slug=matched[0],
                        summary=summary,
                        rss_content=_entry_content(entry),
                    )
                )

        # 3. Google News RSS por cada firma habilitada
        for firm in active_firms:
            gn_url = google_news_rss_url(firm.google_news_query, settings.days)
            entries = await _fetch_feed_entries(client, gn_url, settings)
            stats["google_news_entries"] += len(entries)
            added_for_firm = 0
            for entry in entries:
                if added_for_firm >= settings.max_per_firm * 2:
                    break
                link = (entry.get("link") or "").strip()
                if not link:
                    continue
                pub = parse_entry_date(entry)
                if pub is not None and pub < cutoff:
                    continue
                title = plain(entry.get("title") or "")
                summary = plain(entry.get("summary") or "")
                # Exige que el título o resumen mencione la firma o keywords de encuesta
                if not looks_like_poll_entry(title, summary):
                    continue
                try:
                    norm = normalize_url(link)
                except ValueError:
                    continue
                src_obj = entry.get("source")
                src_title = src_obj.get("title", "") if isinstance(src_obj, dict) else "Google News"
                raw_items.append(
                    DiscoveredArticle(
                        url=norm,
                        url_hash=url_hash(norm),
                        title=title,
                        published_at=pub,
                        source_kind="google_news",
                        source_name=str(src_title or "Google News"),
                        hint_firm_slug=firm.slug,
                        summary=summary,
                        rss_content="",
                    )
                )
                added_for_firm += 1

        stats["after_window_filter"] = len(raw_items)

        # Prioriza RSS oficial > medios > Google News, luego más reciente primero
        raw_items.sort(
            key=lambda a: (
                SOURCE_PRIORITY.get(a.source_kind, 9),
                -(a.published_at.toordinal() if a.published_at else 0),
            )
        )

        # Deduplicación inicial por URL y por título normalizado + firma, con tope por firma
        seen_urls: set[str] = set()
        seen_titles: set[str] = set()
        per_firm: dict[str, int] = {}
        selected: list[DiscoveredArticle] = []
        for item in raw_items:
            if item.url_hash in seen_urls:
                continue
            tkey = _title_dedup_key(item.title, item.hint_firm_slug)
            if tkey in seen_titles:
                continue
            slug = item.hint_firm_slug or "unknown"
            if item.source_kind != "official_rss" and per_firm.get(slug, 0) >= settings.max_per_firm:
                continue
            seen_urls.add(item.url_hash)
            seen_titles.add(tkey)
            per_firm[slug] = per_firm.get(slug, 0) + 1
            selected.append(item)
            if len(selected) >= settings.max_articles_per_run:
                break

        stats["after_dedup"] = len(selected)
        return selected, stats
    finally:
        if owns_client:
            await client.aclose()


async def enrich_article(
    client: httpx.AsyncClient,
    article: DiscoveredArticle,
    settings: PollsSettings,
    robots: RobotsCache,
) -> DiscoveredArticle:
    """Resuelve URL de Google News (si aplica) y descarga el texto público respetando robots.txt."""
    target_url = article.url
    if (urlsplit(target_url).hostname or "").lower() == "news.google.com":
        try:
            resolved = await resolve_article(client, target_url, settings)
            article.url = resolved
            article.url_hash = url_hash(resolved)
            target_url = resolved
        except Exception as exc:
            article.fetch_note = f"resolve_failed:{type(exc).__name__}"
            return article

    # Si el RSS oficial ya trajo contenido sustancial y el enlace es externo/Drive/PDF, no hace falta HTML
    host = (urlsplit(target_url).hostname or "").lower()
    path_lower = (urlsplit(target_url).path or "").lower()
    if host in SKIP_HTML_HOSTS or path_lower.endswith(".pdf"):
        article.fetch_note = "skipped_non_html_target"
        return article
    if article.source_kind == "official_rss" and len(article.rss_content) >= 1200:
        article.fetch_note = "used_official_rss_content"
        return article

    allowed, delay = await robots.can_fetch(client, target_url)
    if not allowed:
        article.fetch_note = "robots_disallowed"
        return article
    if delay > 0:
        await asyncio.sleep(min(delay, 3.0))

    try:
        validate_feed_url(target_url, settings)
        resp = await client.get(
            target_url,
            headers={
                "User-Agent": settings.user_agent,
                "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "es-AR,es;q=0.9",
            },
            timeout=settings.http_timeout,
            follow_redirects=True,
        )
        if resp.status_code != 200:
            article.fetch_note = f"http_{resp.status_code}"
            return article
        ct = (resp.headers.get("content-type") or "").lower()
        if "html" not in ct and "text/" not in ct:
            article.fetch_note = "non_html_response"
            return article
        raw_bytes = resp.content[: settings.max_article_bytes]
        text = extract_html_text(raw_bytes.decode(resp.encoding or "utf-8", errors="replace"))
        if text:
            article.article_text = text
            article.fetch_note = "fetched_html"
        else:
            article.fetch_note = "empty_html_text"
    except (httpx.HTTPError, Retryable, ValueError) as exc:
        article.fetch_note = f"fetch_error:{type(exc).__name__}"
    return article
