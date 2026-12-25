import asyncio
import os
import time
import calendar
import json
import random
import re
import unicodedata
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from html import unescape
from html.parser import HTMLParser
from urllib.parse import urlencode, urljoin, urlsplit
import feedparser
import httpx
from tenacity import AsyncRetrying, retry_if_exception_type, stop_after_attempt, wait_combine, wait_exponential, wait_random
from .base import Source
from ..config import Settings
from ..models import Candidate, FetchResult, Mention, SourceConfig, SourceName
from ..urls import normalize_url, unwrap_alert, validate_feed_url

class Text(HTMLParser):
    def __init__(self):
        super().__init__(); self.parts = []
    def handle_data(self, value): self.parts.append(value)

def plain(value):
    parser = Text(); parser.feed(value or "")
    return " ".join(unescape(" ".join(parser.parts)).split())

def fold(value):
    return "".join(c for c in unicodedata.normalize("NFD",value.casefold()) if not unicodedata.combining(c))

def matches(text, candidate):
    text = fold(text)
    def has(term):
        return bool(term.strip()) and re.search(r"(?<!\w)" + re.escape(fold(term.strip())) + r"(?!\w)", text) is not None
    return any(has(k) for k in candidate.keywords) and not any(has(k) for k in candidate.exclude_keywords)

def _bare_host(host):
    host = (host or "").lower()
    return host[4:] if host.startswith("www.") else host


def url_matches_prefix(link, prefix):
    """True si el link es el prefijo o un path debajo (sin marcar otras secciones del mismo host)."""
    prefix = (prefix or "").strip()
    if not link or not prefix:
        return False
    try:
        link_parts = urlsplit(normalize_url(link))
        prefix_parts = urlsplit(normalize_url(prefix))
    except ValueError:
        return False
    if _bare_host(link_parts.hostname) != _bare_host(prefix_parts.hostname):
        return False
    path = link_parts.path or "/"
    base = (prefix_parts.path or "/").rstrip("/") or "/"
    return path == base or path.startswith(base + "/")


def account_relation(link, config):
    settings = config.settings or {}
    for prefix in settings.get("own_url_prefixes") or []:
        if url_matches_prefix(link, prefix):
            return "own"
    host = (urlsplit(link).hostname or "").lower()
    for key, relation in (("own_domains","own"),("reference_domains","reference")):
        for domain in settings.get(key,[]):
            domain = domain.lower().strip().rstrip(".")
            if domain and (host == domain or host.endswith("."+domain)):
                return relation
    return "third_party"


# Crawl-delay de robots.txt verificado (segundos). Se puede ampliar en settings.crawl_delays.
DEFAULT_CRAWL_DELAYS = {
    "gba.gob.ar": 10.0,
    "newtral.es": 2.0,
}


def crawl_delay_seconds(url, config=None):
    host = _bare_host((urlsplit(url).hostname or ""))
    overrides = (config.settings if config is not None else None) or {}
    raw = (overrides.get("crawl_delays") or {}).get(host) if isinstance(overrides.get("crawl_delays"), dict) else None
    if raw is not None:
        try:
            return max(0.0, float(raw))
        except (TypeError, ValueError):
            pass
    return float(DEFAULT_CRAWL_DELAYS.get(host, 0.0))


async def wait_crawl_delay(url, config, last_hit, now=None):
    """Espera el Crawl-delay del host si ya se pidió otro feed del mismo sitio en esta corrida."""
    delay = crawl_delay_seconds(url, config)
    host = _bare_host((urlsplit(url).hostname or ""))
    if not delay or not host:
        return 0.0
    clock = time.monotonic if now is None else now
    previous = last_hit.get(host)
    wait = 0.0 if previous is None else delay - (clock() - previous)
    if wait > 0:
        await asyncio.sleep(wait)
    last_hit[host] = clock()
    return max(0.0, wait)

DEFAULT_ACCEPT = (
    "application/rss+xml, application/atom+xml, application/xml;q=0.9, "
    "text/xml;q=0.8, */*;q=0.5"
)
DEFAULT_ACCEPT_LANGUAGE = "es-AR,es;q=0.9,en;q=0.8"
ALERT_HOSTS = {"google.com", "www.google.com", "google.com.ar", "www.google.com.ar"}


class Retryable(Exception):
    def __init__(self, reason, status=None, url=None):
        self.reason = reason
        self.status = status
        self.url = url
        super().__init__(reason)


def client_headers(settings, user_agent=None):
    return {
        "User-Agent": user_agent or settings.user_agent,
        "Accept": DEFAULT_ACCEPT,
        "Accept-Language": DEFAULT_ACCEPT_LANGUAGE,
    }


def feed_user_agent(settings, config, url):
    overrides = (config.settings or {}).get("feed_user_agents") or {}
    if isinstance(overrides, dict):
        value = overrides.get(url)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return settings.user_agent


def safe_request_target(url):
    """Host + path, sin query ni credenciales. En Google Alerts se omite el path con tokens."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return ""
    host = (parts.hostname or "").lower()
    path = parts.path or ""
    if host in ALERT_HOSTS and "/alerts/feeds/" in path:
        return f"{host}/alerts/feeds"
    return f"{host}{path}"


def retry_after_seconds(response, default=2.0, cap=20.0):
    raw = response.headers.get("retry-after", "")
    delay = default
    if raw.strip():
        try:
            delay = float(raw)
        except ValueError:
            try:
                delay = (parsedate_to_datetime(raw) - datetime.now(timezone.utc)).total_seconds()
            except (ValueError, TypeError):
                delay = default
    delay = max(0.0, min(cap, delay))
    return min(cap, delay + random.uniform(0, 0.5))


def format_feed_error(index, exc, url):
    target = safe_request_target(getattr(exc, "url", None) or url)
    status = getattr(exc, "status", None)
    if status is None and isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        target = safe_request_target(str(exc.request.url) if exc.request is not None else url)
    typ = type(exc).__name__
    reason = getattr(exc, "reason", None)
    if typ == "Retryable" and reason in {"rate_limited", "upstream_5xx"}:
        extra = reason
    else:
        extra = None
    parts = [f"feed_{index}: {typ}"]
    if status is not None:
        parts.append(str(status))
    if extra:
        parts.append(extra)
    if target:
        parts.append(target)
    return " ".join(parts)


# Tope duro por llamada de red (incluye DNS, redirects, lectura lenta y reintentos).
# El timeout de httpx es por operación: una respuesta que gotea bytes nunca lo dispara.
REQUEST_DEADLINE_SECONDS = 60.0


def request_deadline_seconds(settings):
    raw = os.getenv("PULSO_REQUEST_DEADLINE_SECONDS")
    if raw:
        try:
            value = float(raw)
            if 5 <= value <= 300:
                return value
        except ValueError:
            pass
    return max(REQUEST_DEADLINE_SECONDS, float(getattr(settings, "timeout_seconds", 20) or 20) * 3)


async def request_feed(client, url, settings, headers, *, return_final=False, data=None):
    deadline = request_deadline_seconds(settings)
    try:
        async with asyncio.timeout(deadline):
            return await _request_feed(client, url, settings, headers, return_final=return_final, data=data)
    except TimeoutError as exc:
        raise httpx.ReadTimeout(f"request_deadline_exceeded_{int(deadline)}s") from exc


async def _request_feed(client, url, settings, headers, *, return_final=False, data=None):
    # No se siguen redirects sin validar cada destino; máximo cinco saltos.
    async for attempt in AsyncRetrying(
            stop=stop_after_attempt(3),
            wait=wait_combine(wait_exponential(multiplier=2, max=8), wait_random(0, 1)),
            retry=retry_if_exception_type((httpx.TimeoutException, httpx.NetworkError, Retryable)),
            reraise=True):
        with attempt:
            current = url
            for _ in range(6):
                current = await asyncio.to_thread(validate_feed_url,current,settings)
                async with client.stream("POST" if data is not None else "GET",current,headers=headers,data=data) as response:
                    if response.status_code in {301,302,303,307,308}:
                        current = urljoin(current,response.headers["location"])
                        continue
                    if response.status_code == 429:
                        await asyncio.sleep(retry_after_seconds(response))
                        raise Retryable("rate_limited", status=429, url=current)
                    if response.status_code >= 500:
                        raise Retryable("upstream_5xx", status=response.status_code, url=current)
                    if response.status_code == 304: return None, dict(response.headers)
                    response.raise_for_status()
                    chunks = []; size = 0
                    async for chunk in response.aiter_bytes():
                        size += len(chunk)
                        if size > settings.max_feed_bytes: raise ValueError("feed_too_large")
                        chunks.append(chunk)
                    result = (b"".join(chunks), dict(response.headers))
                    return (*result,current) if return_final else result
            raise ValueError("too_many_redirects")


def google_news_locale(config, slug=None):
    """Locale de Google News: settings del candidato, si no el perfil regional."""
    from pulso.region import profile_for
    profile = profile_for(slug)
    settings = (config.settings if config is not None else None) or {}
    hl = str(settings.get("hl") or settings.get("google_news_hl") or profile.google_news_hl).strip()
    gl = str(settings.get("gl") or settings.get("google_news_gl") or profile.google_news_gl).strip()
    ceid = str(settings.get("ceid") or settings.get("google_news_ceid") or profile.google_news_ceid).strip()
    if not hl or not gl or not ceid:
        raise ValueError("google_news_locale_invalido")
    return {"hl": hl, "gl": gl, "ceid": ceid}


# Presupuesto total de la fuente Google News por candidato (feed + resolución de links).
GOOGLE_NEWS_BUDGET_SECONDS = 240.0


def google_news_budget_seconds():
    raw = os.getenv("PULSO_GOOGLE_NEWS_BUDGET_SECONDS")
    if raw:
        try:
            value = float(raw)
            if 30 <= value <= 900:
                return value
        except ValueError:
            pass
    return GOOGLE_NEWS_BUDGET_SECONDS


class RSSSource(Source):
    def __init__(self, name: SourceName, settings: Settings):
        self.name, self.settings = name, settings

    def feeds(self,candidate,config):
        if self.name == SourceName.NEWS:
            query = " OR ".join('"' + k.replace('"','') + '"' for k in candidate.keywords)
            locale = google_news_locale(config, getattr(candidate, "slug", None))
            return ["https://news.google.com/rss/search?" + urlencode({
                "q": query, "hl": locale["hl"], "gl": locale["gl"], "ceid": locale["ceid"],
            })]
        if self.name == SourceName.ALERTS: return candidate.alert_feeds
        return config.settings.get("feeds",[])

    async def fetch(self,candidate: Candidate,since: datetime,config: SourceConfig):
        feeds = list(dict.fromkeys(self.feeds(candidate,config)))
        result = FetchResult(feeds_total=len(feeds),cursor=dict(config.cursor))
        states = dict(config.cursor.get("feeds",{}))
        if not feeds:
            result.errors.append("no_feeds_configured")
            return result
        news_deadline = None
        if self.name == SourceName.NEWS:
            news_budget = google_news_budget_seconds()
            news_deadline = time.monotonic() + news_budget
        async with httpx.AsyncClient(timeout=self.settings.timeout_seconds,follow_redirects=False,
                trust_env=self.settings.http_trust_env,headers=client_headers(self.settings)) as client:
            last_hit = {}
            for index,url in enumerate(feeds):
                # Errores sin query ni tokens de Alerts: solo índice, status y host/path.
                try:
                    await wait_crawl_delay(url, config, last_hit)
                    old = states.get(url,{})
                    headers = {}
                    if old.get("etag"): headers["If-None-Match"] = old["etag"]
                    if old.get("modified"): headers["If-Modified-Since"] = old["modified"]
                    ua = feed_user_agent(self.settings, config, url)
                    if ua != self.settings.user_agent:
                        headers["User-Agent"] = ua
                    data, response_headers = await request_feed(client,url,self.settings,headers)
                    if data is not None:
                        parsed = feedparser.parse(data)
                        if not parsed.get("version"):
                            raise ValueError("invalid_feed")
                        # Feeds malformados se reintentan en la siguiente corrida sin adelantar ETag.
                        if parsed.bozo: raise ValueError("malformed_feed")
                        resolution_failed = False
                        for entry in parsed.entries:
                            if news_deadline is not None and time.monotonic() >= news_deadline:
                                # Presupuesto agotado: se conservan las menciones ya resueltas,
                                # no se adelanta el ETag y el resto se reintenta en la próxima corrida.
                                resolution_failed = True
                                result.soft_failure = True
                                result.errors.append(f"feed_{index}: google_news_budget_exceeded")
                                print(json.dumps({"event": "source_budget_exceeded", "source": self.name.value,
                                                  "candidate": getattr(candidate, "slug", None),
                                                  "budget_seconds": news_budget,
                                                  "mentions_kept": len(result.mentions)},
                                                 ensure_ascii=False), flush=True)
                                break
                            try:
                                title = plain(entry.get("title",""))
                                content = plain(entry.get("summary", "") or " ".join(c.get("value","") for c in entry.get("content",[])))
                                if not matches(title + " " + content,candidate): continue
                                date = entry.get("published_parsed") or entry.get("updated_parsed")
                                if not date:
                                    result.skipped_entries += 1; continue
                                published = datetime.fromtimestamp(calendar.timegm(date),timezone.utc)
                                if published < since: continue
                                link = entry.get("link","")
                                link = unwrap_alert(link) if self.name == SourceName.ALERTS else normalize_url(link)
                                if self.name == SourceName.NEWS:
                                    from .google_news import resolve_article
                                    try:
                                        link = await resolve_article(client,link,self.settings)
                                    except Exception as exc:
                                        resolution_failed = True
                                        result.skipped_entries += 1
                                        result.errors.append(f"feed_{index}: article_resolution_{type(exc).__name__}")
                                        continue
                                result.mentions.append(Mention(candidate_id=candidate.id,source=self.name,
                                    source_item_id=entry.get("id") or None,url=link,title=title,content=content,
                                    author=plain(entry.get("author","")) or None,
                                    outlet=plain(entry.get("source",{}).get("title", "")) or plain(parsed.feed.get("title","")),
                                    published_at=published,lang=parsed.feed.get("language"),
                                    account_relation=account_relation(link,config)))
                            except (ValueError,TypeError,OverflowError):
                                result.skipped_entries += 1
                        if not resolution_failed:
                            states[url] = {"etag":response_headers.get("etag"),"modified":response_headers.get("last-modified")}
                        else:
                            # Forzar relectura: un 304 no debe bloquear reintentos de resolución.
                            states.pop(url,None)
                    result.feeds_ok += 1
                except Exception as exc:
                    message = format_feed_error(index, exc, url)
                    result.errors.append(message)
                    print(json.dumps({"event":"feed_error","source":self.name.value,
                                      "error":message}, ensure_ascii=False), flush=True)
                    if self.name == SourceName.NEWS:
                        result.soft_failure = True
        result.cursor = {"feeds":states}
        return result
