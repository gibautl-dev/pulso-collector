"""Catálogo canónico de las 11 encuestadoras de Pulso Index y feeds verificados."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass


def fold(value: str) -> str:
    """Minúsculas sin acentos ni espacios redundantes."""
    normalized = unicodedata.normalize("NFD", (value or "").casefold())
    stripped = "".join(c for c in normalized if not unicodedata.combining(c))
    return re.sub(r"\s+", " ", stripped).strip()


@dataclass(frozen=True)
class PollFirmSpec:
    slug: str
    name: str
    aliases: tuple[str, ...]
    google_news_query: str
    official_rss_url: str | None = None


# Las 11 firmas sembradas en deploy/pulso_index.sql (verificadas 17/12/2026).
POLL_FIRMS: tuple[PollFirmSpec, ...] = (
    PollFirmSpec(
        slug="atlasintel",
        name="AtlasIntel",
        aliases=("atlasintel", "atlas intel", "latam pulse"),
        google_news_query='"AtlasIntel" encuesta Argentina',
    ),
    PollFirmSpec(
        slug="opina-argentina",
        name="Opina Argentina",
        aliases=("opina argentina",),
        google_news_query='"Opina Argentina" encuesta',
    ),
    PollFirmSpec(
        slug="zuban-cordoba",
        name="Zuban Córdoba y Asociados",
        aliases=("zuban cordoba", "zuban cordoba y asociados", "zuban"),
        google_news_query='"Zuban Córdoba" encuesta',
        official_rss_url="https://zubancordoba.com/feed/",
    ),
    PollFirmSpec(
        slug="giacobbe",
        name="Giacobbe & Asociados",
        aliases=("giacobbe", "giacobbe & asociados", "giacobbe y asociados", "giacobbe consultores"),
        google_news_query='"Giacobbe" encuesta Argentina',
    ),
    PollFirmSpec(
        slug="cb-consultora",
        name="CB Consultora Opinión Pública",
        aliases=("cb consultora", "cb consultora opinion publica", "cb global data"),
        google_news_query='"CB Consultora" encuesta',
        official_rss_url="https://cbconsultoraop.com/feed/",
    ),
    PollFirmSpec(
        slug="trespuntozero",
        name="Trespuntozero",
        aliases=("trespuntozero", "tres punto zero"),
        google_news_query='"Trespuntozero" encuesta',
    ),
    PollFirmSpec(
        slug="poliarquia",
        name="Poliarquía Consultores",
        aliases=("poliarquia", "poliarquia consultores"),
        google_news_query='"Poliarquía" encuesta Argentina',
    ),
    PollFirmSpec(
        slug="management-fit",
        name="Management & Fit",
        aliases=("management & fit", "management and fit", "management y fit"),
        google_news_query='"Management & Fit" encuesta',
        official_rss_url="https://myfconsultora.com.ar/feed/",
    ),
    PollFirmSpec(
        slug="proyeccion",
        name="Proyección Consultores",
        aliases=("proyeccion consultores", "consultora proyeccion"),
        google_news_query='"Proyección Consultores" encuesta',
    ),
    PollFirmSpec(
        slug="analogias",
        name="Analogías",
        aliases=("analogias", "analogias consultora", "consultora analogias"),
        google_news_query='"Analogías" encuesta Argentina',
        official_rss_url="https://analogiasconsultora.com/feed/",
    ),
    PollFirmSpec(
        slug="opinaia",
        name="Opinaia",
        aliases=("opinaia",),
        google_news_query='"Opinaia" encuesta Argentina',
    ),
)

FIRM_BY_SLUG: dict[str, PollFirmSpec] = {f.slug: f for f in POLL_FIRMS}
KNOWN_FIRM_SLUGS: frozenset[str] = frozenset(FIRM_BY_SLUG)

# Feeds RSS públicos de medios argentinos que difunden encuestas políticas.
DEFAULT_MEDIA_RSS_FEEDS: tuple[str, ...] = (
    "https://www.clarin.com/rss/politica/",
    "https://www.lanacion.com.ar/arc/outboundfeeds/rss/category/politica/",
    "https://www.infobae.com/arc/outboundfeeds/rss/category/politica/",
    "https://www.perfil.com/feed/politica",
    "https://www.ambito.com/rss/pages/politica.xml",
    "https://www.cronista.com/files/rss/economia-politica.xml",
    "https://www.pagina12.com.ar/rss/secciones/el-pais/notas",
    "https://www.eldestapeweb.com/rss/politica.xml",
)

POLL_KEYWORDS: tuple[str, ...] = (
    "encuesta",
    "sondeo",
    "relevamiento",
    "imagen positiva",
    "imagen negativa",
    "intencion de voto",
    "indice de confianza",
    "ranking de gobernadores",
    "ranking de intendentes",
    "ranking de presidentes",
    "latam pulse",
)


def match_firm_slug(value: str | None) -> str | None:
    """Devuelve el slug canónico si el texto/nombre corresponde a una de las 11 firmas."""
    raw = (value or "").strip()
    if not raw:
        return None
    lowered = raw.lower()
    if lowered in FIRM_BY_SLUG:
        return lowered
    folded = fold(raw)
    if folded in FIRM_BY_SLUG:
        return folded
    for firm in POLL_FIRMS:
        if folded == fold(firm.name):
            return firm.slug
        for alias in firm.aliases:
            if folded == alias:
                return firm.slug
    return None


def detect_firms_in_text(text: str) -> list[str]:
    """Detecta slugs de firmas mencionadas con límite de palabra en un título o texto."""
    haystack = fold(text)
    if not haystack:
        return []
    found: list[str] = []
    for firm in POLL_FIRMS:
        candidates = (fold(firm.name), *firm.aliases)
        for alias in candidates:
            if re.search(r"(?<!\w)" + re.escape(alias) + r"(?!\w)", haystack):
                found.append(firm.slug)
                break
    return found


def looks_like_poll_entry(title: str, summary: str = "") -> bool:
    """Filtro rápido para descartar notas de medios que no hablan de encuestas."""
    haystack = fold(f"{title} {summary}")
    return any(kw in haystack for kw in POLL_KEYWORDS)
