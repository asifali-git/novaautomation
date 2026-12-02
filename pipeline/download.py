"""Download a video with yt-dlp. Supports FB, Instagram, TikTok, YouTube, Twitter.

YouTube: uses FastSaver API (FASTSAVER_API_KEY) — no bot-check, works from
any IP. Falls back to yt-dlp only if the key is missing. Everything else keeps
the direct yt-dlp path.
"""
import os
import glob
import sys
import yt_dlp
import requests
import apikeys

FASTSAVER_BASE = "https://api.fastsaver.io/v1"
FS_DEAD_CODES = (401, 402, 403, 429)


def _normalize_proxy(raw):
    """Make proxy URL acceptable to yt-dlp/requests.

    Accepts user:pass@host:port, host:port, or scheme://user:pass@host:port.
    Adds http:// when no scheme is present; never logs the value.
    """
    s = (raw or "").strip()
    if not s:
        return ""
    if "://" not in s:
        s = "http://" + s
    return s


def _proxy_opt(url=None):
    """Webshare UK proxy (or any HTTP proxy) for yt-dlp / requests.

    `url` is accepted for call compatibility but proxy applies to ALL platforms
    (known-good NOVA behavior), not only YouTube.
    """
    value = _normalize_proxy(
        os.getenv("NOVA_PROXY") or os.getenv("PROXY_URL") or
        os.getenv("WEBSHARE_PROXY") or ""
    )
    return {"proxy": value} if value else {}


def _proxy_requests():
    """Same proxy as requests proxies dict (excludes local worker calls)."""
    p = _proxy_opt().get("proxy")
    return {"http": p, "https": p} if p else {}


def _cookies_opt(url=None):
    """Optional cookies file. Douyin needs fresh anonymous cookies — generated
    by headless Chrome on the runner, no user-supplied cookies required."""
    u = (url or "").lower()
    if "douyin.com" in u or "iesdouyin.com" in u:
        # Prefer fresh, self-generated anonymous cookies over COOKIES_FILE,
        # which usually holds another platform's (FB/TikTok) session.
        try:
            sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
            from douyin_profile import fresh_cookie_file
            return {"cookiefile": fresh_cookie_file(url)}
        except Exception as e:
            print(f"[download] douyin anonymous cookies failed: {str(e)[:140]}", file=sys.stderr)
    path = os.getenv("COOKIES_FILE")
    if path and os.path.exists(path):
        return {"cookiefile": path}
    return {}


def _is_youtube(url):
    u = (url or "").lower()
    return "youtube.com" in u or "youtu.be" in u


def _fastsaver_keys():
    keys = apikeys.keys("fastsaver", "FASTSAVER_API_KEYS", "FASTSAVER_API_KEY")
    if keys:
        return keys
    # Project-folder fallback (never printed, never committed).
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for name in ("fast api key.txt", "fastsaver api key.txt", "fast api.txt", "fastsaver.txt"):
        path = os.path.join(root, name)
        try:
            raw = open(path, encoding="utf-8").read().strip()
        except Exception:
            continue
        for line in raw.splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                keys.append(line)
                break
    return keys


def _quality_ladder():
    """Start at the configured quality, then fall back to lower ones."""
    ladder = [1080, 720, 480, 360]
    want = apikeys.setting("video_quality", "")
    if want:
        try:
            q = int(want)
        except (TypeError, ValueError):
            return [f"{n}p" for n in ladder]
        ladder = ([q] + [n for n in ladder if n < q])[:4]
    return [f"{n}p" for n in ladder]


def _download_fastsaver(url, out_dir):
    """YouTube via FastSaver API. Rotates to the next key on quota/auth errors."""
    keys = _fastsaver_keys()
    if not keys:
        return None
    for idx, key in enumerate(keys):
        headers = {"X-Api-Key": key}
        for quality in _quality_ladder():
            try:
                r = requests.post(
                    f"{FASTSAVER_BASE}/youtube/download",
                    json={"url": url, "format": quality},
                    headers=headers,
                    timeout=120,
                )
                if r.status_code in FS_DEAD_CODES:
                    print(
                        f"[download] fastsaver key {idx + 1}/{len(keys)}: HTTP {r.status_code} -> next key",
                        file=sys.stderr,
                    )
                    apikeys.report("fastsaver", idx, False, f"HTTP {r.status_code}")
                    break
                data = r.json() if r.content else {}
                if not data.get("ok") or not data.get("download_url"):
                    print(f"[download] fastsaver {quality}: {data.get('detail', r.status_code)}", file=sys.stderr)
                    continue
                path = os.path.join(out_dir, "src.mp4")
                with requests.get(data["download_url"], stream=True, timeout=600, allow_redirects=True) as dl:
                    dl.raise_for_status()
                    with open(path, "wb") as f:
                        for chunk in dl.iter_content(1 << 20):
                            f.write(chunk)
                sz = os.path.getsize(path)
                print(f"[download] fastsaver ok {quality} ({sz} bytes)", file=sys.stderr)
                apikeys.report("fastsaver", idx, True)
                return path
            except Exception as e:
                print(f"[download] fastsaver {quality} failed: {e}", file=sys.stderr)
    return None


def _apply_yt_po_token(extra, client=None):
    """Inject YouTube PO token / visitor data when provided.

    Env:
      YT_PO_TOKEN / YOUTUBE_PO_TOKEN  (`TOKEN` or `web+TOKEN`)
      YT_PO_TOKEN_CLIENT              default web
      YT_VISITOR_DATA / YOUTUBE_VISITOR_DATA
    """
    po = (os.getenv("YT_PO_TOKEN") or os.getenv("YOUTUBE_PO_TOKEN") or "").strip()
    visitor = (os.getenv("YT_VISITOR_DATA") or os.getenv("YOUTUBE_VISITOR_DATA") or "").strip()
    if not po and not visitor:
        return extra
    out = dict(extra or {})
    args = dict(out.get("extractor_args") or {})
    yt = dict(args.get("youtube") or {})
    player = (yt.get("player_client") or [client or "web"])
    player0 = str(player[0]) if isinstance(player, list) and player else str(client or "web")
    if po:
        if "+" in po:
            yt.setdefault("po_token", []).append(po)
        else:
            token_client = (os.getenv("YT_PO_TOKEN_CLIENT") or player0 or "web").strip() or "web"
            yt.setdefault("po_token", []).append(f"{token_client}+{po}")
    if visitor:
        yt["visitor_data"] = visitor
    args["youtube"] = yt
    out["extractor_args"] = args
    return out


def _yt_attempts(url):
    """YouTube: ordered (extra_opts, fmt, use_cookies) attempts.
    web+cookies is the only combo YouTube accepts from datacenter IPs
    (ytprobe: all no-cookie clients -> bot-check; non-web clients+cookies
    -> zero formats). visionos/android no-cookie kept as home-IP fallbacks."""
    u = (url or "").lower()
    if "youtube.com" in u or "youtu.be" in u:
        return [
            (_apply_yt_po_token({"extractor_args": {"youtube": {"player_client": ["tv_embedded"]}}}, "tv_embedded"),
             "bv*+ba/b", False),
            (_apply_yt_po_token({"extractor_args": {"youtube": {"player_client": ["mweb"]}}}, "mweb"),
             "bv*+ba/b", False),
            (_apply_yt_po_token({"extractor_args": {"youtube": {"player_client": ["web"]}}}, "web"), "bv*+ba/b", True),
            (_apply_yt_po_token({"extractor_args": {"youtube": {"player_client": ["visionos"]}}}, "visionos"),
             "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b", False),
            (_apply_yt_po_token({"extractor_args": {"youtube": {"player_client": ["android"]}}}, "android"), "b[ext=mp4]/b", False),
        ]
    return [({}, "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b", True)]


def download(url, out_dir="work"):
    """Download `url` into out_dir. Returns (file_path, info_dict)."""
    os.makedirs(out_dir, exist_ok=True)
    # FastSaver is used ONLY for YouTube source download when a key exists.
    # Everything else keeps the normal path. Failure falls back to yt-dlp.
    use_fastsaver = (
        _is_youtube(url)
        and bool(_fastsaver_keys())
        and os.getenv("NOVA_USE_FASTSAVER", "1") != "0"
        and apikeys.setting("download_provider", "fastsaver") != "ytdlp"
    )
    if use_fastsaver:
        p = _download_fastsaver(url, out_dir)
        if p and os.path.exists(p) and os.path.getsize(p) > 0:
            return p, {"id": None, "title": None, "webpage_url": url}
    base = {
        "outtmpl": os.path.join(out_dir, "src.%(ext)s"),
        "merge_output_format": "mp4",
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "retries": 3,
        "fragment_retries": 3,
        "socket_timeout": 30,
        # Prefer a single progressive file when possible (lower peak RAM).
        "prefer_free_formats": False,
        # Proxy is selected per attempt below. YouTube `web` + cookies works
        # WITHOUT proxy; forcing proxy+cookies triggers bot-check.
        "http_headers": {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/131.0.0.0 Safari/537.36"
            ),
            "Accept-Language": "en-GB,en;q=0.9",
        },
    }
    proxy_value = _proxy_opt().get("proxy") or None

    attempts = []
    if _is_youtube(url):
        web_extra = _apply_yt_po_token(
            {"extractor_args": {"youtube": {"player_client": ["web"]}}}, "web"
        )
        fmt = "bv*+ba/b"
        # Verified safe order: web + source cookies WITHOUT proxy first;
        # proxy+cookies still tries, but no-proxy is not a secondary bot-check.
        attempts.append((web_extra, fmt, True, None))
        if proxy_value:
            attempts.append((web_extra, fmt, True, proxy_value))
        attempts.append((web_extra, fmt, False, None))
        if proxy_value:
            attempts.append((web_extra, fmt, False, proxy_value))
        for extra, fmt2, use_cookies in _yt_attempts(url):
            if extra == web_extra and use_cookies:
                continue  # already prepended above
            attempts.append((extra, fmt2, use_cookies, proxy_value))
            if proxy_value:
                attempts.append((extra, fmt2, use_cookies, None))
    else:
        # Known-good NOVA path for FB/TikTok/IG/Bili/Douyin/etc: use proxy.
        for extra, fmt, use_cookies in _yt_attempts(url):
            attempts.append((extra, fmt, use_cookies, proxy_value))

    last_err = None
    info = None
    for extra, fmt, use_cookies, proxy in attempts:
        opts = dict(base)
        opts.update(extra)
        opts["format"] = fmt
        if proxy:
            opts["proxy"] = proxy
        if use_cookies:
            opts.update(_cookies_opt(url))
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=True)
            last_err = None
            print(f"[download] OK proxy={'yes' if proxy else 'no'} cookies={use_cookies}: {url[:100]}",
                  file=sys.stderr)
            break
        except Exception as e:
            last_err = e
            print(f"[download] attempt failed (proxy={'yes' if proxy else 'no'}, cookies={use_cookies}, "
                  f"{extra}): {str(e)[:180]}", file=sys.stderr)
    if last_err is not None:
        raise last_err

    # Find the produced file.
    candidates = glob.glob(os.path.join(out_dir, "src.*"))
    # Prefer mp4, ignore part/tmp files.
    candidates = [c for c in candidates if not c.endswith((".part", ".ytdl"))]
    if not candidates:
        raise RuntimeError("download produced no file")
    candidates.sort(key=lambda p: (0 if p.endswith(".mp4") else 1, -os.path.getsize(p)))
    return candidates[0], info


def flat_latest(url):
    """Return the latest entry (id, title, url) without downloading. For polling."""
    opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": "in_playlist",
        "playlistend": 5,
        "skip_download": True,
    }
    opts.update(_cookies_opt())
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)
    entries = info.get("entries") or []
    if not entries:
        # Single video page.
        if info.get("id"):
            return {"id": info.get("id"), "title": info.get("title"), "url": info.get("webpage_url") or url}
        return None
    e = entries[0]
    return {
        "id": e.get("id"),
        "title": e.get("title"),
        "url": e.get("url") or e.get("webpage_url") or url,
    }
