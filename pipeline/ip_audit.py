"""Record the public exit IP used for each upload/download.

NOVA forces all outbound traffic through the UK Webshare proxy so every
platform sees the same country/IP. This module makes that auditable.
"""

from __future__ import annotations

import os

import requests

IP_SERVICES = [
    "https://ipv4.webshare.io/",   # Webshare's own echo (shows proxy IP)
    "https://api.ipify.org?format=json",
    "https://ifconfig.me/ip",
]


def exit_ip(proxy: str | None = None) -> dict:
    """Return the public IP visible to platforms, plus country if available."""
    proxies = None
    if proxy:
        proxies = {"http": proxy, "https": proxy}
    else:
        env_proxy = (
            os.getenv("NOVA_PROXY") or os.getenv("PROXY_URL") or
            os.getenv("WEBSHARE_PROXY") or ""
        ).strip()
        if env_proxy:
            proxies = {"http": env_proxy, "https": env_proxy}

    ip = ""
    for service in IP_SERVICES:
        try:
            resp = requests.get(service, proxies=proxies, timeout=20)
            if resp.status_code == 200:
                text = resp.text.strip()
                if text.startswith("{"):
                    try:
                        ip = str(resp.json().get("ip") or "").strip()
                    except Exception:
                        pass
                else:
                    ip = text.splitlines()[0].strip()[:80]
                if ip:
                    break
        except Exception:
            continue

    country = ""
    if ip:
        try:
            geo = requests.get(
                f"https://ipapi.co/{ip}/json/", timeout=15,
            ).json()
            country = str(geo.get("country_name") or geo.get("country") or "")
        except Exception:
            pass

    return {"ip": ip, "country": country, "proxy": "yes" if proxies else "no"}


if __name__ == "__main__":
    import json

    print(json.dumps(exit_ip(), indent=2))
