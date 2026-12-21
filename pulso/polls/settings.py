"""Configuración del colector automático de encuestas. Sin secretos en logs."""

from __future__ import annotations

import os
from dataclasses import dataclass

from pulso.crisis.settings import _redact_url
from pulso.polls.firms import DEFAULT_MEDIA_RSS_FEEDS


class PollsSettingsError(RuntimeError):
    pass


def _num(env, name: str, default: float, lo: float, hi: float) -> float:
    raw = env.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        value = float(raw)
    except ValueError as exc:
        raise PollsSettingsError(f"{name} no es un número.") from exc
    if not lo <= value <= hi:
        raise PollsSettingsError(f"{name} tiene que estar entre {lo} y {hi}.")
    return value


@dataclass(frozen=True)
class PollsSettings:
    database_url: str
    database_password: str | None
    llm_api_key: str
    llm_base_url: str
    model: str
    days: int = 7
    max_articles_per_run: int = 60
    max_per_firm: int = 8
    max_cost_per_run_usd: float = 0.50
    request_timeout: float = 90.0
    http_timeout: float = 20.0
    max_feed_bytes: int = 5_000_000
    max_article_bytes: int = 1_500_000
    user_agent: str = "PulsoCollector/0.3 (+https://pulso-web-re4x.onrender.com)"
    url_security_mode: str = "strict"
    url_allowed_hosts: tuple[str, ...] = ()
    http_trust_env: bool = False
    reasoning_effort: str = "low"
    media_feeds: tuple[str, ...] = DEFAULT_MEDIA_RSS_FEEDS

    def __post_init__(self) -> None:
        if self.url_security_mode not in {"strict", "allowlist", "off"}:
            raise PollsSettingsError("PULSO_URL_SECURITY_MODE inválido.")

    @property
    def timeout_seconds(self) -> float:
        """Compatibilidad con pulso.sources.rss_media.request_feed."""
        return self.http_timeout

    def __repr__(self) -> str:
        return (
            "PollsSettings("
            f"database_url={_redact_url(self.database_url)!r}, llm_api_key='***', "
            f"model={self.model!r}, days={self.days}, "
            f"max_articles_per_run={self.max_articles_per_run}, "
            f"max_cost_per_run_usd={self.max_cost_per_run_usd})"
        )

    @classmethod
    def from_env(
        cls,
        environ=None,
        *,
        require_db: bool = True,
        require_llm: bool = True,
    ) -> "PollsSettings":
        env = os.environ if environ is None else environ
        url = (env.get("CLASSIFIER_DATABASE_URL") or "").strip()
        if require_db:
            if not url:
                raise PollsSettingsError(
                    "Falta CLASSIFIER_DATABASE_URL (el colector de encuestas escribe con pulso_classifier)."
                )
            if "pulso_classifier" not in url.split("@", 1)[0]:
                raise PollsSettingsError("CLASSIFIER_DATABASE_URL tiene que usar el rol pulso_classifier.")
        key = (env.get("LLM_API_KEY") or env.get("OPENAI_API_KEY") or "").strip()
        if require_llm and not key:
            raise PollsSettingsError("Falta LLM_API_KEY (o OPENAI_API_KEY).")
        trust = (env.get("PULSO_HTTP_TRUST_ENV") or "false").strip().lower()
        if trust not in {"true", "false"}:
            raise PollsSettingsError("PULSO_HTTP_TRUST_ENV debe ser true o false.")
        allowed = tuple(
            h.strip().lower()
            for h in (env.get("PULSO_URL_ALLOWED_HOSTS") or "").split(",")
            if h.strip()
        )
        raw_feeds = (env.get("PULSO_POLLS_MEDIA_FEEDS") or "").strip()
        media_feeds = (
            tuple(u.strip() for u in raw_feeds.split(",") if u.strip())
            if raw_feeds
            else DEFAULT_MEDIA_RSS_FEEDS
        )
        return cls(
            database_url=url,
            database_password=(env.get("CLASSIFIER_PGPASSWORD") or "").strip() or None,
            llm_api_key=key,
            llm_base_url=(env.get("LLM_BASE_URL") or "https://api.openai.com/v1").strip().rstrip("/")
            or "https://api.openai.com/v1",
            model=(env.get("PULSO_POLLS_MODEL") or env.get("LLM_MODEL") or "gpt-6-luna").strip()
            or "gpt-6-luna",
            days=int(_num(env, "PULSO_POLLS_DAYS", 7, 1, 180)),
            max_articles_per_run=int(_num(env, "PULSO_POLLS_MAX_ARTICLES", 60, 1, 300)),
            max_per_firm=int(_num(env, "PULSO_POLLS_MAX_PER_FIRM", 8, 1, 50)),
            max_cost_per_run_usd=_num(env, "PULSO_POLLS_MAX_RUN_COST_USD", 0.50, 0, 10),
            request_timeout=_num(env, "LLM_TIMEOUT_SECONDS", 90, 5, 600),
            http_timeout=_num(env, "PULSO_POLLS_HTTP_TIMEOUT", 20, 3, 60),
            user_agent=(env.get("PULSO_USER_AGENT") or "").strip()
            or "PulsoCollector/0.3 (+https://pulso-web-re4x.onrender.com)",
            url_security_mode=(env.get("PULSO_URL_SECURITY_MODE") or "strict").strip().lower(),
            url_allowed_hosts=allowed,
            http_trust_env=trust == "true",
            reasoning_effort=(env.get("LLM_REASONING_EFFORT") or "low").strip() or "low",
            media_feeds=media_feeds,
        )
