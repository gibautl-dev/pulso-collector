"""Comando manual de los pasos 2–3; no sustituye al futuro orquestador/cron."""
import argparse
import asyncio
import json
import os
import sys
from datetime import datetime, timezone, timedelta
from .config import Settings
from .db import Database
from .models import SourceName, SourceConfig, FetchResult
from .sources.rss_media import RSSSource
from .sources.google_alerts import GoogleAlertsSource
from .sources.youtube import YouTubeCache, YouTubeSource, curated_channels
from .sources.x import XSource
from .sources.gdelt import GdeltSource, gdelt_slot_matches
from pulso.collection import is_collection_paused

def log(**values): print(json.dumps(values,ensure_ascii=False,default=str),flush=True)

def run_exit_code(results):
    """0 si todo OK o falla parcial (cada fuente con al menos un feed OK); 1 si alguna fuente falla entera.
    Una falla blanda (YouTube, X o un error transitorio de GDELT) no cambia el código de salida."""
    failed = [r for r in results if r.errors and r.feeds_ok == 0 and not r.soft_failure]
    return 1 if failed else 0

INTERVAL_SOURCES = {SourceName.YOUTUBE, SourceName.X, SourceName.GDELT}

def due_for_run(config: SourceConfig, now, refresh=False, slug=None):
    """YouTube, X y GDELT respetan interval_seconds / next_run_at aunque el cron sea más frecuente.
    GDELT además corre en un solo tick por hora, repartido entre candidatos
    (:00, :20 y :40 UTC). RSS y Google News no se filtran acá: next_run_at se
    calcula al cerrar la corrida y un cron cada 20 minutos podría quedar unos
    segundos corto."""
    if refresh or config.source not in INTERVAL_SOURCES:
        return True
    if config.next_run_at is not None and now < config.next_run_at:
        return False
    if config.source == SourceName.GDELT:
        return gdelt_slot_matches(slug or "", now)
    return True

# Compartido dentro del proceso: si un mismo proceso corre varios candidatos,
# las subidas de un canal curado se piden una sola vez.
YOUTUBE_CACHE = YouTubeCache()

def adapter_for(source, settings, youtube_channels=None):
    if source == SourceName.ALERTS:
        return GoogleAlertsSource(settings)
    if source == SourceName.YOUTUBE:
        return YouTubeSource(settings, curated_channels(youtube_channels), YOUTUBE_CACHE)
    if source == SourceName.X:
        return XSource(settings)
    if source == SourceName.GDELT:
        return GdeltSource(settings)
    return RSSSource(source, settings)

# Presupuesto por fuente y candidato. Google News tiene además su propio corte interno
# que conserva las menciones ya resueltas; este es el respaldo para cualquier fuente.
DEFAULT_SOURCE_BUDGET_SECONDS = 300.0
SOURCE_BUDGET_DEFAULTS = {'google_news': 330.0}


def source_budget_seconds(source):
    default = SOURCE_BUDGET_DEFAULTS.get(source, DEFAULT_SOURCE_BUDGET_SECONDS)
    for key in (f"PULSO_SOURCE_BUDGET_{source.upper()}_SECONDS", "PULSO_SOURCE_BUDGET_SECONDS"):
        raw = os.getenv(key)
        if raw:
            try:
                value = float(raw)
                if 10 <= value <= 1000:
                    return value
            except ValueError:
                pass
    return default


async def collect(args):
    settings = Settings.from_env()
    db = Database(settings.database_url)
    candidate = None
    locked = False
    results = []
    try:
        candidate = db.candidate(args.candidate)
        if is_collection_paused(candidate):
            log(status='skipped', reason='collection_paused', candidate=candidate.slug)
            return 0
        locked = db.lock(candidate.id)
        if not locked:
            log(status='skipped',reason='candidate_locked'); return 0
        configs = db.sources(candidate.id)
        for config in configs:
            if config.source not in {s.value for s in SourceName}: continue
            if args.source and config.source not in args.source: continue
            if not config.enabled:
                log(source=config.source,status='skipped',reason='disabled'); continue
            started = datetime.now(timezone.utc)
            if not due_for_run(config, started, args.refresh, slug=candidate.slug):
                log(source=config.source,status='skipped',reason='interval'); continue
            since = started - timedelta(days=args.days)
            # Siempre se relee la ventana: no avanzar por la última fecha publicada,
            # ya que feeds pueden agregar noticias antiguas fuera de orden.
            effective = config.model_copy(update={'cursor':{}}) if args.refresh else config
            channels = None
            if config.source == SourceName.YOUTUBE:
                channels = db.youtube_channels()
                log(source=config.source,curated_channels=len(channels))
            adapter = adapter_for(SourceName(config.source),settings,channels)
            budget = source_budget_seconds(config.source)
            try:
                # Presupuesto por fuente: si una fuente se cuelga, se corta y siguen las demás.
                async with asyncio.timeout(budget):
                    result = await adapter.fetch(candidate,since,effective)
            except TimeoutError:
                log(event='source_budget_exceeded', source=config.source, candidate=candidate.slug,
                    budget_seconds=budget, action='continue_next_source')
                result = FetchResult(errors=['source_budget_exceeded'], cursor=config.cursor, soft_failure=True)
            except Exception as exc:
                result = FetchResult(errors=[type(exc).__name__],cursor=config.cursor)
            results.append(result)
            if args.dry_run:
                log(source=config.source,status='dry_run',items_found=len(result.mentions),
                    feeds_ok=result.feeds_ok,errors=result.errors,skipped_entries=result.skipped_entries)
            else:
                summary = db.save_result(candidate.id,config,result,started,since)
                log(source=config.source,**summary)
        code = run_exit_code(results)
        partial = [r for r in results if r.errors]
        if code == 0 and partial:
            log(level='warning',status='partial_failure',
                sources_with_errors=len(partial),errors=[e for r in partial for e in r.errors])
        return code
    finally:
        if locked: db.unlock(candidate.id)
        db.close()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--candidate',default=os.getenv('PULSO_CANDIDATE'))
    parser.add_argument('--days',type=int,default=7,choices=range(1,31),metavar='1..30')
    parser.add_argument('--source',action='append',choices=[s.value for s in SourceName])
    parser.add_argument('--dry-run',action='store_true',help='Consulta fuentes sin escribir en la base')
    parser.add_argument('--refresh',action='store_true',help='Ignora ETag/Last-Modified para releer feeds')
    args = parser.parse_args()
    if not args.candidate: parser.error("Indicar --candidate o PULSO_CANDIDATE")
    try: return asyncio.run(collect(args))
    except Exception as exc:
        # No imprimir mensajes de librerías que puedan contener DSN/URLs privadas.
        log(status='error',error_type=type(exc).__name__,hint='Revisar configuración, conectividad y esquema'); return 1

if __name__ == '__main__': sys.exit(main())
