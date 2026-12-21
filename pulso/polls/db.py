"""Acceso a Postgres para el colector de encuestas (rol pulso_classifier) + MemoryPollsStore."""

from __future__ import annotations

import json
from datetime import date
from typing import Any

from pulso.polls.firms import POLL_FIRMS
from pulso.polls.validate import ValidatedWave


class PollsStore:
    def __init__(self, conn: Any) -> None:
        self.conn = conn

    @classmethod
    def connect(cls, database_url: str, password: str | None = None) -> "PollsStore":
        import psycopg
        from psycopg.rows import dict_row

        kwargs: dict[str, Any] = {"row_factory": dict_row, "connect_timeout": 10}
        if password:
            kwargs["password"] = password
        conn = psycopg.connect(database_url, **kwargs)
        return cls(conn)

    def close(self) -> None:
        self.conn.close()

    def __enter__(self) -> "PollsStore":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()

    def list_firms(self) -> list[dict[str, Any]]:
        with self.conn.cursor() as cur:
            cur.execute(
                """select id::text as id, slug, name, rss_url, enabled
                     from public.poll_firms
                    where enabled = true
                    order by slug"""
            )
            return list(cur.fetchall())

    def list_candidates(self) -> list[dict[str, Any]]:
        with self.conn.cursor() as cur:
            cur.execute("select id::text as id, slug, name from public.candidates order by slug")
            return list(cur.fetchall())

    def is_url_processed(self, url_hash_val: str) -> bool:
        with self.conn.cursor() as cur:
            cur.execute(
                "select 1 from public.poll_ingest_log where url_hash = %s limit 1",
                (url_hash_val,),
            )
            return cur.fetchone() is not None

    def wave_exists(self, firm_id: str, scope: str, field_start: date, field_end: date) -> str | None:
        with self.conn.cursor() as cur:
            cur.execute(
                """select id::text as id
                     from public.poll_waves
                    where firm_id = %s::uuid
                      and scope = %s
                      and field_start = %s
                      and field_end = %s
                    limit 1""",
                (firm_id, scope, field_start, field_end),
            )
            row = cur.fetchone()
            return str(row["id"]) if row else None

    def save_wave(self, firm_id: str, wave: ValidatedWave) -> tuple[str, bool]:
        """Inserta la ola de forma idempotente vía save_poll_wave. Devuelve (wave_id, created)."""
        existing = self.wave_exists(firm_id, wave.scope, wave.field_start, wave.field_end)
        if existing is not None:
            return existing, False
        payload_wave = json.dumps(wave.to_rpc_wave(firm_id), ensure_ascii=False)
        payload_results = json.dumps([r.to_rpc_dict() for r in wave.results], ensure_ascii=False)
        with self.conn.cursor() as cur:
            cur.execute(
                "select public.save_poll_wave(%s::jsonb, %s::jsonb)::text as id",
                (payload_wave, payload_results),
            )
            row = cur.fetchone()
        self.conn.commit()
        return str(row["id"]), True

    def log_ingest(self, entry: dict[str, Any]) -> None:
        from psycopg.types.json import Jsonb

        with self.conn.cursor() as cur:
            cur.execute(
                """insert into public.poll_ingest_log
                     (url_hash, source_url, source_kind, title, firm_slug, status, reason,
                      wave_id, model, prompt_version, cost_usd, usage, raw_summary)
                   values
                     (%s, %s, %s, %s, %s, %s, %s,
                      %s::uuid, %s, %s, %s, %s, %s)
                   on conflict (url_hash) do update set
                     status = excluded.status,
                     reason = excluded.reason,
                     wave_id = coalesce(excluded.wave_id, public.poll_ingest_log.wave_id),
                     model = coalesce(excluded.model, public.poll_ingest_log.model),
                     cost_usd = coalesce(excluded.cost_usd, public.poll_ingest_log.cost_usd),
                     usage = excluded.usage,
                     raw_summary = excluded.raw_summary,
                     updated_at = now()""",
                (
                    entry["url_hash"],
                    entry["source_url"],
                    entry["source_kind"],
                    entry.get("title"),
                    entry.get("firm_slug"),
                    entry["status"],
                    entry.get("reason"),
                    entry.get("wave_id"),
                    entry.get("model"),
                    entry.get("prompt_version"),
                    entry.get("cost_usd"),
                    Jsonb(entry.get("usage") or {}),
                    Jsonb(entry.get("raw_summary") or {}),
                ),
            )
        self.conn.commit()


class MemoryPollsStore:
    """Almacén en memoria para tests unitarios y --dry-run sin conexión a la base."""

    def __init__(
        self,
        firms: list[dict[str, Any]] | None = None,
        candidates: list[dict[str, Any]] | None = None,
        existing_waves: dict[tuple[str, str, str, str], str] | None = None,
        processed_hashes: set[str] | None = None,
    ) -> None:
        self._firms = (
            list(firms)
            if firms is not None
            else [
                {
                    "id": f"00000000-0000-0000-0000-{i + 1:012d}",
                    "slug": f.slug,
                    "name": f.name,
                    "rss_url": f.official_rss_url,
                    "enabled": True,
                }
                for i, f in enumerate(POLL_FIRMS)
            ]
        )
        self._candidates = list(candidates or [])
        self.existing_waves: dict[tuple[str, str, str, str], str] = dict(existing_waves or {})
        self.processed_hashes: set[str] = set(processed_hashes or set())
        self.saved_waves: list[dict[str, Any]] = []
        self.ingest_logs: list[dict[str, Any]] = []

    def close(self) -> None:
        pass

    def __enter__(self) -> "MemoryPollsStore":
        return self

    def __exit__(self, *args: Any) -> None:
        pass

    def list_firms(self) -> list[dict[str, Any]]:
        return [f for f in self._firms if f.get("enabled", True)]

    def list_candidates(self) -> list[dict[str, Any]]:
        return list(self._candidates)

    def is_url_processed(self, url_hash_val: str) -> bool:
        return url_hash_val in self.processed_hashes

    def wave_exists(self, firm_id: str, scope: str, field_start: date, field_end: date) -> str | None:
        key = (firm_id, scope, field_start.isoformat(), field_end.isoformat())
        return self.existing_waves.get(key)

    def save_wave(self, firm_id: str, wave: ValidatedWave) -> tuple[str, bool]:
        key = (firm_id, wave.scope, wave.field_start.isoformat(), wave.field_end.isoformat())
        if key in self.existing_waves:
            return self.existing_waves[key], False
        wid = f"wave-{len(self.saved_waves) + 1}"
        self.existing_waves[key] = wid
        self.saved_waves.append({"id": wid, "firm_id": firm_id, "wave": wave})
        return wid, True

    def log_ingest(self, entry: dict[str, Any]) -> None:
        self.processed_hashes.add(entry["url_hash"])
        self.ingest_logs.append(dict(entry))
