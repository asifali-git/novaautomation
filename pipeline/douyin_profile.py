"""Get the newest video from a Douyin profile/share link — no cookies needed.

The GH runner already has Google Chrome, so Playwright uses `channel="chrome"`
(no browser download). If direct rendering fails, the same page is retried
through the UK Webshare proxy. Returns (video_url, {"id", "title"}).
"""

from __future__ import annotations

import re
import sys

VIDEO_RE = re.compile(r"douyin\.com/video/(\d{10,25})")

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)


def _proxy_url() -> str:
    import os

    return (
        os.getenv("NOVA_PROXY") or os.getenv("PROXY_URL") or
        os.getenv("WEBSHARE_PROXY") or ""
    ).strip()


def _pw_proxy(raw: str):
    """Playwright proxy dict (server + separate username/password)."""
    if not raw:
        return None
    from urllib.parse import urlparse

    s = raw if "://" in raw else "http://" + raw
    p = urlparse(s)
    server = f"{p.scheme}://{p.hostname}"
    if p.port:
        server += f":{p.port}"
    out = {"server": server}
    if p.username:
        out["username"] = p.username
    if p.password:
        out["password"] = p.password
    return out


def fresh_cookie_file(target_url: str = "") -> str:
    """Generate throwaway anonymous Douyin cookies via headless Chrome.

    No user account / pasted cookies needed — the browser simply visits the
    site and picks up its own msToken/session values, which yt-dlp requires.
    Returns a temp Netscape cookie-file path.
    """
    import os
    import tempfile

    from playwright.sync_api import sync_playwright

    proxy = _pw_proxy(_proxy_url())
    attempts = [None] + ([proxy] if proxy else [])
    cookies = []
    last_err = None
    with sync_playwright() as p:
        for use_proxy in attempts:
            browser = None
            try:
                launch = dict(headless=True, args=["--no-sandbox", "--disable-blink-features=AutomationControlled"])
                try:
                    browser = p.chromium.launch(channel="chrome", **launch)
                except Exception:
                    browser = p.chromium.launch(**launch)
                ctx_kw = {"user_agent": UA, "locale": "zh-CN"}
                if use_proxy:
                    ctx_kw["proxy"] = use_proxy
                ctx = browser.new_context(**ctx_kw)
                page = ctx.new_page()
                page.goto(target_url or "https://www.douyin.com/",
                          wait_until="domcontentloaded", timeout=60000)
                page.wait_for_timeout(10000)
                cookies = ctx.cookies()
                if cookies:
                    break
            except Exception as exc:
                last_err = exc
                print(f"[douyin] cookie fetch failed (proxy={'yes' if use_proxy else 'no'}): "
                      f"{str(exc)[:140]}", file=__import__("sys").stderr)
            finally:
                try:
                    if browser:
                        browser.close()
                except Exception:
                    pass

    if not cookies:
        raise RuntimeError(f"Douyin browser produced no cookies: {str(last_err)[:140]}")

    fd, path = tempfile.mkstemp(prefix="douyin_anon_", suffix=".txt")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("# Netscape HTTP Cookie File\n")
        for c in cookies:
            domain = c.get("domain") or ""
            inc = "TRUE" if domain.startswith(".") else "FALSE"
            exp = int(c.get("expires", -1) or 0)
            if exp == -1 or exp > 4102444800:
                exp = int(__import__("time").time()) + 86400
            f.write("\t".join([
                domain, inc, c.get("path") or "/",
                "TRUE" if c.get("secure") else "FALSE",
                str(exp), str(c.get("name") or ""), str(c.get("value") or ""),
            ]) + "\n")
    return path


def latest_video(url: str) -> tuple[str, dict]:
    """Return (canonical video URL, info) for the newest post on a profile."""
    from playwright.sync_api import sync_playwright

    proxy = _pw_proxy(_proxy_url())
    attempts = [None] + ([proxy] if proxy else [])
    last_error = None

    with sync_playwright() as p:
        for use_proxy in attempts:
            browser = None
            try:
                launch = dict(
                    headless=True,
                    args=["--no-sandbox", "--disable-blink-features=AutomationControlled"],
                )
                try:
                    browser = p.chromium.launch(channel="chrome", **launch)
                except Exception:
                    browser = p.chromium.launch(**launch)  # bundled chromium fallback

                ctx_kw = {"user_agent": UA, "locale": "zh-CN"}
                if use_proxy:
                    ctx_kw["proxy"] = use_proxy
                ctx = browser.new_context(**ctx_kw)
                page = ctx.new_page()
                page.goto(url, wait_until="domcontentloaded", timeout=60000)
                page.wait_for_timeout(8500)  # let the feed render without cookies

                links = page.eval_on_selector_all(
                    "a[href]",
                    "els=>els.map(e=>e.href).filter(h=>/douyin\\.com\\/video\\/\\d+/.test(h))",
                )
                ids = []
                for href in links:
                    m = VIDEO_RE.search(href or "")
                    if m and m.group(1) not in ids:
                        ids.append(m.group(1))
                if not ids:
                    ids = list(dict.fromkeys(VIDEO_RE.findall(page.content())))
                if not ids:
                    raise RuntimeError(f"no video links rendered ({page.title()[:40]})")

                newest = ids[0]
                return f"https://www.douyin.com/video/{newest}", {
                    "id": newest,
                    "title": (page.title() or "").strip()[:180],
                    "profile_url": page.url[:300],
                    "via_proxy": bool(use_proxy),
                }
            except Exception as exc:
                last_error = exc
                print(f"[douyin] profile render failed (proxy={'yes' if use_proxy else 'no'}): "
                      f"{str(exc)[:140]}", file=sys.stderr)
            finally:
                try:
                    if browser:
                        browser.close()
                except Exception:
                    pass

    raise RuntimeError(f"Douyin profile render failed: {str(last_error)[:180]}")


if __name__ == "__main__":
    print(latest_video(sys.argv[1]))
