"""Validaciones duras e idempotentes para olas extraídas antes de publicar."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Any
from urllib.parse import urlsplit

from pulso.polls.firms import KNOWN_FIRM_SLUGS, fold, match_firm_slug
from pulso.urls import normalize_url

POLL_METRIC_TYPES: frozenset[str] = frozenset(
    {
        "imagen_positiva",
        "imagen_negativa",
        "imagen_regular",
        "intencion_voto",
        "indecisos",
        "conocimiento",
    }
)

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SCOPE_RE = re.compile(r"^[A-Z][A-Z0-9_-]{1,19}$")
MAX_FIELDWORK_DAYS = 45
MIN_SAMPLE_SIZE = 100
MAX_SAMPLE_SIZE = 100_000
MAX_IMAGE_SUM_PCT = 102.0
MAX_VOTE_INTENT_SUM_PCT = 105.0
MIN_VALID_YEAR = 2020


@dataclass(frozen=True)
class ValidatedResult:
    subject_name: str
    metric_type: str
    value_pct: float
    candidate_id: str | None = None

    def to_rpc_dict(self) -> dict[str, Any]:
        return {
            "candidate_id": self.candidate_id,
            "subject_name": self.subject_name,
            "metric_type": self.metric_type,
            "value_pct": self.value_pct,
        }


@dataclass(frozen=True)
class ValidatedWave:
    firm_slug: str
    scope: str
    field_start: date
    field_end: date
    published_at: date | None
    sample_size: int | None
    margin_of_error: float | None
    methodology: str | None
    source_url: str
    notes: str | None
    results: tuple[ValidatedResult, ...]

    @property
    def dedup_key(self) -> tuple[str, str, str, str]:
        """Clave de deduplicación alineada con UNIQUE (firm_id, scope, field_start, field_end)."""
        return (self.firm_slug, self.scope, self.field_start.isoformat(), self.field_end.isoformat())

    def to_rpc_wave(self, firm_id: str) -> dict[str, Any]:
        return {
            "firm_id": firm_id,
            "scope": self.scope,
            "field_start": self.field_start.isoformat(),
            "field_end": self.field_end.isoformat(),
            "published_at": self.published_at.isoformat() if self.published_at else None,
            "sample_size": self.sample_size,
            "margin_of_error": self.margin_of_error,
            "methodology": self.methodology,
            "source_url": self.source_url,
            "notes": self.notes,
        }


@dataclass(frozen=True)
class ValidationOutcome:
    ok: bool
    wave: ValidatedWave | None = None
    errors: tuple[str, ...] = field(default_factory=tuple)


def _parse_iso_date(raw: Any) -> date | None:
    if isinstance(raw, date):
        return raw
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not DATE_RE.match(s):
        return None
    try:
        return date.fromisoformat(s)
    except ValueError:
        return None


def _clean_opt_str(raw: Any, max_len: int = 500) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = re.sub(r"\s+", " ", raw).strip()
    return cleaned[:max_len] if cleaned else None


def _validate_source_url(raw: Any) -> tuple[str | None, str | None]:
    if not isinstance(raw, str) or not raw.strip():
        return None, "missing_source_url"
    try:
        norm = normalize_url(raw)
    except ValueError:
        return None, "invalid_source_url"
    host = (urlsplit(norm).hostname or "").lower()
    if host in {"news.google.com", "google.com", "www.google.com"}:
        return None, "unresolved_google_news_url"
    return norm, None


def _build_candidate_index(candidates: list[dict[str, Any]] | None) -> dict[str, str]:
    index: dict[str, str] = {}
    for c in candidates or []:
        cid = str(c.get("id") or "").strip()
        name = str(c.get("name") or "").strip()
        if cid and name:
            index[fold(name)] = cid
    return index


def validate_extracted_wave(
    raw: dict[str, Any],
    *,
    source_url: str,
    today: date,
    enabled_firm_slugs: set[str] | frozenset[str] | None = None,
    candidates: list[dict[str, Any]] | None = None,
    fallback_published_at: date | None = None,
) -> ValidationOutcome:
    """Aplica todas las validaciones duras. Si falla cualquiera, la ola NO se publica."""
    errors: list[str] = []
    if not isinstance(raw, dict):
        return ValidationOutcome(ok=False, errors=("invalid_payload",))

    if raw.get("is_publishable_poll") is not True:
        reason = _clean_opt_str(raw.get("rejection_reason"), 120) or "llm_marked_not_publishable"
        return ValidationOutcome(ok=False, errors=(f"not_publishable:{reason}",))

    # 1. Firma reconocida y habilitada
    allowed_firms = KNOWN_FIRM_SLUGS if enabled_firm_slugs is None else (KNOWN_FIRM_SLUGS & set(enabled_firm_slugs))
    firm_slug = match_firm_slug(str(raw.get("firm_slug") or ""))
    if not firm_slug or firm_slug not in allowed_firms:
        errors.append("unknown_or_disabled_firm")

    # 2. Fuente verificada
    norm_url, url_err = _validate_source_url(source_url)
    if url_err:
        errors.append(url_err)

    # 3. Alcance
    scope_raw = _clean_opt_str(raw.get("scope"), 20) or "AR"
    scope = scope_raw.upper()
    if not SCOPE_RE.match(scope):
        errors.append("invalid_scope")

    # 4. Fechas de campo obligatorias y consistentes
    field_start = _parse_iso_date(raw.get("field_start"))
    field_end = _parse_iso_date(raw.get("field_end"))
    if field_start is None or field_end is None:
        errors.append("missing_fieldwork_dates")
    else:
        if field_end < field_start:
            errors.append("field_end_before_field_start")
        if field_end > today:
            errors.append("field_end_in_future")
        if (field_end - field_start).days > MAX_FIELDWORK_DAYS:
            errors.append("fieldwork_span_too_long")
        if field_start.year < MIN_VALID_YEAR:
            errors.append("field_start_too_old")

    # 5. Fecha de publicación (opcional; debe ser >= field_start según constraint SQL)
    published_at = _parse_iso_date(raw.get("published_at")) or fallback_published_at
    if published_at is not None:
        if published_at > today + timedelta(days=1):
            published_at = None
        elif field_start is not None and published_at < field_start:
            # Si la fecha del feed/nota es anterior al campo, es señal de fechas incoherentes
            if _parse_iso_date(raw.get("published_at")) is not None:
                errors.append("published_before_field_start")
            else:
                published_at = None

    # 6. Muestra (opcional)
    sample_size: int | None = None
    raw_n = raw.get("sample_size")
    if raw_n is not None and raw_n != "":
        if isinstance(raw_n, bool) or not isinstance(raw_n, (int, float)):
            errors.append("invalid_sample_size")
        else:
            n_int = int(round(raw_n))
            if abs(raw_n - n_int) > 1e-6 or not (MIN_SAMPLE_SIZE <= n_int <= MAX_SAMPLE_SIZE):
                errors.append("implausible_sample_size")
            else:
                sample_size = n_int

    # 7. Margen de error (opcional)
    margin_of_error: float | None = None
    raw_moe = raw.get("margin_of_error")
    if raw_moe is not None and raw_moe != "":
        if isinstance(raw_moe, bool) or not isinstance(raw_moe, (int, float)) or not math.isfinite(float(raw_moe)):
            errors.append("invalid_margin_of_error")
        else:
            moe = round(float(raw_moe), 2)
            if not (0.0 < moe <= 20.0):
                errors.append("margin_of_error_out_of_range")
            else:
                margin_of_error = moe

    # 8. Resultados numéricos y consistencia
    raw_results = raw.get("results")
    if not isinstance(raw_results, list) or len(raw_results) == 0:
        errors.append("missing_results")
        raw_results = []

    cand_index = _build_candidate_index(candidates)
    dedup_results: dict[tuple[str, str], ValidatedResult] = {}
    image_sums: dict[str, float] = {}
    vote_intent_sum = 0.0
    vote_intent_count = 0
    indecisos_sum = 0.0

    for item in raw_results:
        if not isinstance(item, dict):
            errors.append("invalid_result_row")
            continue
        subject = _clean_opt_str(item.get("subject_name"), 120)
        if not subject or len(subject) < 2 or subject.replace(".", "").replace(",", "").isdigit():
            errors.append("invalid_subject_name")
            continue
        metric = str(item.get("metric_type") or "").strip()
        if metric not in POLL_METRIC_TYPES:
            errors.append(f"invalid_metric_type:{metric}")
            continue
        raw_val = item.get("value_pct")
        if isinstance(raw_val, bool) or not isinstance(raw_val, (int, float)) or not math.isfinite(float(raw_val)):
            errors.append("invalid_value_pct")
            continue
        val = round(float(raw_val), 2)
        if not (0.0 <= val <= 100.0):
            errors.append("value_pct_out_of_range")
            continue

        subj_key = fold(subject)
        row_key = (subj_key, metric)
        if row_key in dedup_results:
            if abs(dedup_results[row_key].value_pct - val) > 0.5:
                errors.append("conflicting_duplicate_result")
            continue

        cid = cand_index.get(subj_key)
        dedup_results[row_key] = ValidatedResult(
            subject_name=subject,
            metric_type=metric,
            value_pct=val,
            candidate_id=cid,
        )
        if metric in {"imagen_positiva", "imagen_negativa", "imagen_regular"}:
            image_sums[subj_key] = image_sums.get(subj_key, 0.0) + val
        elif metric == "intencion_voto":
            vote_intent_sum += val
            vote_intent_count += 1
        elif metric == "indecisos":
            indecisos_sum += val

    if not dedup_results and "missing_results" not in errors:
        errors.append("no_valid_results")

    for subj_key, total in image_sums.items():
        if total > MAX_IMAGE_SUM_PCT:
            errors.append(f"inconsistent_image_sum:{subj_key}:{total:.1f}")

    if vote_intent_count >= 2 and (vote_intent_sum + indecisos_sum) > MAX_VOTE_INTENT_SUM_PCT:
        errors.append(f"inconsistent_vote_intent_sum:{vote_intent_sum + indecisos_sum:.1f}")

    if errors:
        # Preserva orden sin duplicados
        unique_errors = tuple(dict.fromkeys(errors))
        return ValidationOutcome(ok=False, errors=unique_errors)

    assert firm_slug is not None
    assert norm_url is not None
    assert field_start is not None
    assert field_end is not None

    wave = ValidatedWave(
        firm_slug=firm_slug,
        scope=scope,
        field_start=field_start,
        field_end=field_end,
        published_at=published_at,
        sample_size=sample_size,
        margin_of_error=margin_of_error,
        methodology=_clean_opt_str(raw.get("methodology"), 300),
        source_url=norm_url,
        notes=_clean_opt_str(raw.get("notes"), 500),
        results=tuple(dedup_results.values()),
    )
    return ValidationOutcome(ok=True, wave=wave)
