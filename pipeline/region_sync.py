"""Probe the active proxy exit region and build a matching browser profile.

Rule: the browser (timezone, locale, geolocation, Accept-Language) must match
the proxy's REAL exit region (country/city/area). If the proxy is UK London,
every signal (Date timestamps, Intl timezone, geo) says London.

No paid calls. Cached on disk (work/proxy_region.json) so we don't re-probe
every upload. Override TTL with NOVA_REGION_CACHE_TTL (seconds, default 21600).
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

import requests

CACHE_PATH = Path(os.getcwd()) / "work" / "proxy_region.json"

# country code -> browser language settings (static fallback if geo lookup fails)
LANG_BY_COUNTRY = {
    "GB": {"lang": "en-GB", "accept": "en-GB,en;q=0.9", "languages": ["en-GB", "en"]},
    "US": {"lang": "en-US", "accept": "en-US,en;q=0.9", "languages": ["en-US", "en"]},
    "DE": {"lang": "de-DE", "accept": "de-DE,de;q=0.9,en;q=0.5", "languages": ["de-DE", "de", "en"]},
    "FR": {"lang": "fr-FR", "accept": "fr-FR,fr;q=0.9,en;q=0.5", "languages": ["fr-FR", "fr", "en"]},
    "IT": {"lang": "it-IT", "accept": "it-IT,it;q=0.9,en;q=0.5", "languages": ["it-IT", "it", "en"]},
    "ES": {"lang": "es-ES", "accept": "es-ES,es;q=0.9,en;q=0.5", "languages": ["es-ES", "es", "en"]},
    "NL": {"lang": "nl-NL", "accept": "nl-NL,nl;q=0.9,en;q=0.5", "languages": ["nl-NL", "nl", "en"]},
    "IN": {"lang": "en-IN", "accept": "en-IN,en;q=0.9", "languages": ["en-IN", "en"]},
    "ID": {"lang": "id-ID", "accept": "id-ID,id;q=0.9,en;q=0.5", "languages": ["id-ID", "id", "en"]},
    "PK": {"lang": "en-PK", "accept": "en-PK,en;q=0.9", "languages": ["en-PK", "en"]},
}

_IP_SERVICES = [
    "https://ipv4.webshare.io/",
    "https://api.ipify.org?format=json",
]


def _proxy_dict(proxy: str | None = None):
    raw = (proxy or os.getenv("NOVA_PROXY") or os.getenv("PROXY_URL") or
           os.getenv("WEBSHARE_PROXY") or "").strip()
    if not raw:
        return None, ""
    return {"http": raw, "https": raw}, raw


def _cache_ttl() -> float:
    try:
        return float(os.getenv("NOVA_REGION_CACHE_TTL", "21600"))
    except (TypeError, ValueError):
        return 21600.0


def _load_cache() -> dict | None:
    try:
        if not CACHE_PATH.exists():
            return None
        data = json.loads(CACHE_PATH.read_text(encoding="utf-8"))
        if time.time() - float(data.get("_ts") or 0) > _cache_ttl():
            return None
        return data
    except Exception:
        return None


def _save_cache(data: dict) -> None:
    try:
        CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        data["_ts"] = time.time()
        CACHE_PATH.write_text(json.dumps(data, indent=2), encoding="utf-8")
    except Exception:
        pass


def probe_region(proxy: str | None = None, force: bool = False) -> dict:
    """Return {ip, country_code, country, city, region, timezone, lat, lon}.

    IP is taken THROUGH the proxy; geo is looked up by that IP. Cached.
    """
    if not force:
        cached = _load_cache()
        if cached:
            return cached

    proxies, _raw = _proxy_dict(proxy)
    ip = ""
    for svc in _IP_SERVICES:
        try:
            r = requests.get(svc, proxies=proxies, timeout=20)
            if r.status_code == 200:
                text = r.text.strip()
                if text.startswith("{"):
                    ip = str(r.json().get("ip") or "").strip()
                else:
                    ip = text.splitlines()[0].strip()[:80]
                if ip:
                    break
        except Exception:
            continue

    out = {
        "ip": ip, "country_code": "", "country": "", "city": "",
        "region": "", "timezone": "", "lat": None, "lon": None,
        "proxy": "yes" if proxies else "no",
    }
    if ip:
        for geo_url in (f"https://ipapi.co/{ip}/json/", f"https://ipwho.is/{ip}"):
            try:
                g = requests.get(geo_url, timeout=15).json()
                # ipwho.is puts success/error at top level; ipapi.co uses country_code
                cc = str(g.get("country_code") or g.get("countryCode") or "")
                if not cc and str(g.get("success", "true")).lower() == "false":
                    continue
                tz = g.get("timezone") or g.get("time_zone") or ""
                if isinstance(tz, dict):
                    tz = tz.get("id") or tz.get("name") or ""
                lat = g.get("latitude") if g.get("latitude") is not None else g.get("lat")
                lon = g.get("longitude") if g.get("longitude") is not None else g.get("lon")
                out.update({
                    "country_code": cc.upper(),
                    "country": str(g.get("country_name") or g.get("country") or ""),
                    "city": str(g.get("city") or ""),
                    "region": str(g.get("region") or g.get("regionName") or g.get("region_code") or ""),
                    "timezone": str(tz or ""),
                    "lat": float(lat) if lat not in (None, "") else None,
                    "lon": float(lon) if lon not in (None, "") else None,
                })
                if out["country_code"] or out["city"]:
                    break
            except Exception:
                continue

    _save_cache(out)
    return out


def browser_profile(region: dict | None = None, proxy: str | None = None) -> dict | None:
    """Merge proxy region into a browser profile dict {tz, lang, accept, geo, languages}.

    Returns None only if nothing is known (no proxy, geo lookup failed and no
    country fallback) — callers then skip CDP overrides as before.
    """
    if region is None:
        region = probe_region(proxy)
    if not region:
        return None

    cc = (region.get("country_code") or "").upper()
    lang_cfg = LANG_BY_COUNTRY.get(cc, {})
    profile = {
        "tz": region.get("timezone") or "",
        "lang": lang_cfg.get("lang", "en-US"),
        "accept": lang_cfg.get("accept", "en-US,en;q=0.9"),
        "languages": lang_cfg.get("languages", ["en-US", "en"]),
        "geo": None,
        "city": region.get("city") or "",
        "country": region.get("country") or "",
        "country_code": cc,
        "ip": region.get("ip") or "",
    }
    if region.get("lat") is not None and region.get("lon") is not None:
        profile["geo"] = (region["lat"], region["lon"])
    if not profile["tz"] and not profile["geo"] and not cc:
        return None
    return profile


def label(region: dict | None) -> str:
    if not region:
        return "unknown"
    city = region.get("city") or "?"
    cc = region.get("country_code") or "?"
    tz = region.get("timezone") or "?"
    ip = region.get("ip") or "?"
    return f"{city}, {cc} (tz={tz}, ip={ip})"


if __name__ == "__main__":
    r = probe_region(force=True)
    print(json.dumps(r, indent=2))
    p = browser_profile(r)
    print("profile:", json.dumps({k: v for k, v in (p or {}).items() if k != "geo"}, indent=2),
          "geo:", (p or {}).get("geo"))
