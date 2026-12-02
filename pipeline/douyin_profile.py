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


def latest_video(url: str) -> tuple[str, dict]:
    """Return (canonical video URL, info) for the newest post on a profile."""
    from playwright.sync_api import sync_playwright

    proxy = _proxy_url()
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
                    ctx_kw["proxy"] = {"server": use_proxy}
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
