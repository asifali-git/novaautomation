"""Manual upload pipeline — download, edit, generate metadata, upload.

Called by GitHub Actions when a manual job is queued (Quick Upload).

Flow:
  1. Claim job atomically (queued -> processing)
  2. Download best quality video via yt-dlp
  3. Edit based on destinations:
     - YouTube selected  -> FULL AI pipeline (Nemotron analyze -> caption-region
                            detection -> Kokoro voiceover -> fit segments ->
                            ffmpeg apply: crop/speed/color/sharpness/captions/narration)
     - Social only       -> simple fallback (smart.analyze_video: crop+speed+color+sharpness)
  4. Metadata from AI plan (fallback: OpenRouter metadata.py)
  5. Upload to selected platforms
  6. Report results

Env:
  WORKER_URL, INTERNAL_TOKEN    worker API
  NVIDIA_API_KEY                Nemotron omni key (AI analysis)
  OPENROUTER_API_KEY            metadata fallback + smart seeded plans
  KOKORO_DIR                    kokoro model cache dir
  YT_*                          YouTube upload
  PRIVACY                       public|unlisted|private
  MAX_SECS                      cap clip length (default 200 — allows 3-min Shorts)
"""
import os
import sys
import json
import time
import traceback
import subprocess
from pathlib import Path

import requests

import analyze as an
import apikeys
import smart
import apply as ap
import voice as vc
import metadata as md
import ytauth as yt
import upload_social as us

WORKER = os.getenv("WORKER_URL", "").rstrip("/")
TOKEN = os.getenv("INTERNAL_TOKEN", "")
OPENROUTER_KEY = (apikeys.keys("openrouter", "OPENROUTER_API_KEYS", "OPENROUTER_API_KEY") or [""])[0]
NVIDIA_KEY = (apikeys.keys("nvidia", "NVIDIA_API_KEYS", "NVIDIA_API_KEY") or [""])[0]
PRIVACY = os.getenv("PRIVACY", "public")
MAX_SECS = float(os.getenv("MAX_SECS", "180"))


def _h():
    return {"x-token": TOKEN, "content-type": "application/json"}


def worker_get(path):
    r = requests.get(f"{WORKER}{path}", headers=_h(), timeout=30)
    r.raise_for_status()
    return r.json()


def worker_patch(path, body):
    r = requests.patch(f"{WORKER}{path}", headers=_h(), json=body, timeout=30)
    r.raise_for_status()
    return r.json()


def update_job(job_id, **fields):
    try:
        worker_patch(f"/api/internal/manual/{job_id}", fields)
    except Exception as e:
        print(f"[warn] failed to update job {job_id}: {e}")


def download_best(url, out_dir="work"):
    """Download best quality video. YouTube: FastSaver API first, then yt-dlp."""
    os.makedirs(out_dir, exist_ok=True)
    import yt_dlp

    u = (url or "").lower()
    is_yt = "youtube.com" in u or "youtu.be" in u

    if is_yt and apikeys.setting("download_provider", "fastsaver") != "ytdlp":
        try:
            from download import _download_fastsaver
        except Exception:
            _download_fastsaver = None
        if _download_fastsaver:
            path = _download_fastsaver(url, out_dir)
            if path and os.path.exists(path) and os.path.getsize(path) > 0:
                return path, {"id": None, "title": None, "webpage_url": url}

    def _attempt(player_client, use_cookies, fmt, use_proxy=False):
        opts = {
            "outtmpl": os.path.join(out_dir, "%(id)s.%(ext)s"),
            "format": fmt,
            "merge_output_format": "mp4",
            "max_filesize": 500 * 1024 * 1024,
            "socket_timeout": 30,
            "retries": 3,
            "http_headers": {
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) "
                    "Chrome/131.0.0.0 Safari/537.36"
                ),
                "Accept-Language": "en-GB,en;q=0.9",
            },
        }
        # Direct first for non-YouTube; proxy for YouTube and as fallback.
        proxy = (
            os.getenv("NOVA_PROXY") or os.getenv("PROXY_URL") or
            os.getenv("WEBSHARE_PROXY") or ""
        ).strip()
        if use_proxy and proxy:
            opts["proxy"] = proxy
        if use_cookies:
            if "douyin.com" in (url or "").lower():
                try:
                    from douyin_profile import fresh_cookie_file
                    opts["cookiefile"] = fresh_cookie_file(url)
                except Exception as e:
                    print(f"[download] douyin anon cookies failed: {str(e)[:120]}", file=sys.stderr)
            else:
                cookies_file = os.getenv("COOKIES_FILE", "")
                if cookies_file and os.path.exists(cookies_file):
                    opts["cookiefile"] = cookies_file
        if player_client:
            opts["extractor_args"] = {"youtube": {"player_client": [player_client]}}
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
            filepath = ydl.prepare_filename(info)
            if not filepath.endswith(".mp4"):
                base = os.path.splitext(filepath)[0]
                if os.path.exists(base + ".mp4"):
                    filepath = base + ".mp4"
        return filepath, info

    if is_yt:
        try:
            return _attempt("web", True, "bv*+ba/b", use_proxy=True)
        except Exception as e:
            print(f"[download] yt web+cookies failed ({e}); trying visionos", file=sys.stderr)
        try:
            return _attempt("visionos", False, "bv*[ext=mp4]+ba[ext=m4a]/best[ext=mp4]/best", use_proxy=True)
        except Exception as e:
            print(f"[download] yt visionos failed ({e}); trying android", file=sys.stderr)
            return _attempt("android", False, "b[ext=mp4]/b", use_proxy=True)
    fmt = "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best"
    try:
        return _attempt(None, True, fmt)          # direct, no proxy
    except Exception as e:
        print(f"[download] direct failed ({str(e)[:120]}); retrying via UK proxy", file=sys.stderr)
        try:
            return _attempt(None, True, fmt, use_proxy=True)
        except Exception as e2:
            # Direct media links (muse.ai / CDN .mp4): yt-dlp's generic extractor
            # trips on "HTTP 103 Early Hints" — Python 3.11's http.client on the
            # GH runner treats the interim 103 as the final response. A plain
            # streaming GET ignores1xx and just reads the body.
            got = _download_direct(url, out_dir)
            if got:
                return got
            raise e2


_DIRECT_EXT = (".mp4", ".mov", ".webm", ".m4v", ".mkv", ".avi", ".3gp", ".flv")


def _download_direct(url, out_dir="work"):
    """Plain streaming GET for direct media file links. Last-resort fallback
    when yt-dlp's generic extractor fails (HTTP 103 Early Hints, etc.)."""
    clean = (url or "").split("?")[0].split("#")[0]
    ext = os.path.splitext(clean)[1].lower()
    if ext not in _DIRECT_EXT:
        return None
    try:
        import requests as _rq
    except Exception:
        return None
    hdrs = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/131.0.0.0 Safari/537.36"
        ),
        "Accept": "video/*,application/octet-stream,*/*",
        "Accept-Language": "en-GB,en;q=0.9",
    }
    proxy = (
        os.getenv("NOVA_PROXY") or os.getenv("PROXY_URL") or
        os.getenv("WEBSHARE_PROXY") or ""
    ).strip()
    attempts = [None] + ([proxy] if proxy else [])
    r = None
    for px in attempts:
        try:
            r = _rq.get(url, headers=hdrs, timeout=(15, 120), stream=True,
                        allow_redirects=True,
                        proxies={"http": px, "https": px} if px else None)
        except Exception as e:
            print(f"[download] direct-GET failed{' (proxy)' if px else ''}: {str(e)[:160]}",
                  file=sys.stderr)
            continue
        if r.status_code == 200:
            break
        print(f"[download] direct-GET HTTP {r.status_code}{' (proxy)' if px else ''}",
              file=sys.stderr)
        try:
            r.close()
        except Exception:
            pass
        r = None
    if r is None:
        return None
    try:
        ct = (r.headers.get("content-type") or "").lower()
        if ct and not (ct.startswith("video/") or ct.startswith("application/octet-stream")):
            print(f"[download] direct-GET not a video ({ct[:60]})", file=sys.stderr)
            return None
        name = os.path.basename(clean) or "video.mp4"
        if not os.path.splitext(name)[1]:
            name += ".mp4"
        path = os.path.join(out_dir, name)
        size = 0
        with open(path, "wb") as f:
            for chunk in r.iter_content(1024 * 256):
                if chunk:
                    f.write(chunk)
                    size += len(chunk)
        if size <= 0:
            print("[download] direct-GET empty body", file=sys.stderr)
            return None
        print(f"[download] direct-GET ok: {path} ({size} bytes)")
        return path, {"id": None, "title": None, "webpage_url": url}
    except Exception as e:
        print(f"[download] direct-GET write failed: {str(e)[:160]}", file=sys.stderr)
        return None
    finally:
        try:
            r.close()
        except Exception:
            pass


# ── AI pipeline (YouTube) ──────────────────────────────────────────────────

def make_plan(src, title_hint, strict=False):
    """AI analysis -> smart fallback. With strict=True (YouTube edit job) an AI
    failure raises instead of silently shipping a caption-less, silent video."""
    try:
        plan = an.analyze_video(src, title_hint=title_hint, allow_fallback=False)
        print(f"[plan] AI: {len(plan['segments'])} segs, audio={plan.get('audio_type')}, "
              f"mode={plan.get('audio_mode')}, style={plan.get('style')}")
        return plan, True
    except Exception as e:
        if strict:
            raise RuntimeError(f"AI edit plan unavailable ({e})")
        print(f"[plan] AI failed ({e}); using simple fallback", file=sys.stderr)
        plan = smart.analyze_video(src, title_hint=title_hint)
        print(f"[plan] simple: {len(plan['segments'])} segs, visual-only")
        return plan, False


def detect_captions(src, plan):
    """Merge AI-observed + CV-detected burned-in source text (any position)."""
    try:
        regions = smart.merge_caption_regions(
            plan.get("caption_regions") or [],
            smart.detect_caption_regions(src))
        plan["caption_regions"] = regions
        print(f"[captions] {len(regions)} region(s): "
              f"{[(r['band'], r['action'], r['top_frac'], r['bottom_frac']) for r in regions]}")
    except Exception as e:
        print(f"[captions] detection failed: {e}", file=sys.stderr)
        plan.setdefault("caption_regions", [])


def post_plan(kind, id_, plan):
    """Send the edit-plan JSON to fastpoll for the dashboard's JSON download."""
    try:
        base = os.getenv("FASTPOLL_URL", "https://novapoll.onrender.com").rstrip("/")
        requests.post(
            f"{base}/api/plan",
            headers={"x-token": TOKEN, "Content-Type": "application/json"},
            json={"key": f"{kind[0]}{id_}", "kind": kind, "id": id_, "plan": plan},
            timeout=10)
        print(f"[plan] {kind}{id_} plan posted (download button)")
    except Exception as e:
        print(f"[plan] post failed: {e}", file=sys.stderr)


def job_is_cancelled(jid):
    """True if the user cancelled this manual job in the panel."""
    try:
        d = worker_get(f"/api/internal/manual/{jid}")
        return (d.get("job") or {}).get("status") == "cancelled"
    except Exception as e:
        print(f"[warn] cancel check failed: {e}", file=sys.stderr)
        return False


def make_voices(plan, work, used_ai=True):
    """Kokoro TTS narration. Only for AI path (fallback has no narration)."""
    wavs = {}
    if not used_ai:
        return wavs
    for seg in plan["segments"]:
        text = (seg.get("narration") or "").strip()
        if not text:
            continue
        try:
            vs = seg.get("voice_style") or {}
            speed = float(vs.get("speed", 1.0))
            out = os.path.join(work, f"narr_{seg['index']:02d}.wav")
            vc.synthesize(text, out_path=out, speed=speed)
            wavs[seg["index"]] = out
            print(f"[voice] seg {seg['index']} spd={speed}: {text[:55]}")
        except Exception as e:
            print(f"[warn] voice seg {seg['index']} failed: {e}", file=sys.stderr)
    return wavs


def _wav_duration(path):
    """Wav length in seconds — Python wave header first (no subprocess, can't
    time out), ffprobe fallback for non-PCM files."""
    try:
        import wave as _w
        with _w.open(path, "rb") as w:
            fr = w.getframerate() or 1
            return w.getnframes() / float(fr)
    except Exception:
        pass
    try:
        r = subprocess.run(
            [os.getenv("FFPROBE_BIN", "ffprobe"), "-v", "error",
             "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", path],
            capture_output=True, text=True, timeout=10)
        return float(r.stdout.strip())
    except Exception:
        return None


def fit_segments_to_voices(plan, voice_wavs, src_duration=None):
    """Extend segment durations so narration plays at natural speed."""
    if not voice_wavs:
        return
    segs = plan["segments"]
    if src_duration is None:
        src_duration = max(float(s.get("end", 0)) for s in segs) if segs else 30.0

    extensions = {}
    for seg in segs:
        idx = seg.get("index")
        if idx not in voice_wavs:
            continue
        wav_dur = _wav_duration(voice_wavs[idx])
        if not wav_dur or wav_dur <= 0:
            continue
        speed = abs(float(seg.get("speed", 1.0)) or 1.0)
        if speed < 0.01:
            speed = 1.0
        needed_src = (wav_dur + 0.15) * speed
        current_src = float(seg["end"]) - float(seg["start"])
        if needed_src > current_src:
            extensions[idx] = min(needed_src, current_src * 2.2)

    last_with_wav = max(
        (s.get("index") for s in segs if s.get("index") in voice_wavs),
        default=None)

    # Budget: narration segs get full need FIRST; shortfall comes from silent
    # segs (floor 0.6s), then non-final narrated (floor 1.0s). Final narration
    # is never cut — chopped sentences sound like corrupt audio (feedback).
    alloc = {}
    for seg in segs:
        idx = seg.get("index")
        cur = float(seg["end"]) - float(seg["start"])
        alloc[idx] = extensions.get(idx, cur)
    deficit = sum(alloc.values()) - src_duration
    if deficit > 0.01:
        for seg in segs:
            if deficit <= 0.01:
                break
            idx = seg.get("index")
            if idx in voice_wavs:
                continue
            take = min(max(0.0, alloc[idx] - 0.6), deficit)
            alloc[idx] -= take
            deficit -= take
    if deficit > 0.01:
        for seg in segs:
            if deficit <= 0.01:
                break
            idx = seg.get("index")
            if idx not in voice_wavs or idx == last_with_wav:
                continue
            take = min(max(0.0, alloc[idx] - 1.0), deficit)
            alloc[idx] -= take
            deficit -= take
    # HARD CAP (issue C): the 0.5s floors can still leave the timeline past
    # the source EOF (the 82.27s job57 rendered an 83.54s timeline) — that
    # over-read desynced audio from video. Compress uniformly to fit.
    if src_duration and sum(alloc.values()) > src_duration + 0.01:
        f = src_duration / sum(alloc.values())
        print(f"[fit] compressing timeline x{f:.3f} to fit source")
        for idx in list(alloc.keys()):
            alloc[idx] = alloc[idx] * f

    t = 0.0
    for seg in segs:
        idx = seg.get("index")
        cur = float(seg["end"]) - float(seg["start"])
        actual = alloc.get(idx, cur)
        if actual < 0.5:
            actual = 0.5
        seg["start"] = round(t, 3)
        seg["end"] = round(t + actual, 3)
        t = seg["end"]
    # Final guarantee (see main.py): 0.5s floors may re-overflow on many
    # tiny segments — one last proportional squeeze keeps us <= source.
    if src_duration and t > src_duration + 0.01:
        f = src_duration / t
        print(f"[fit] final squeeze x{f:.3f} ({t:.2f}s -> {src_duration:.2f}s)")
        t = 0.0
        for seg in segs:
            span = (float(seg["end"]) - float(seg["start"])) * f
            seg["start"] = round(t, 3)
            seg["end"] = round(t + span, 3)
            t = seg["end"]
    # End-adjust: pin timeline to the EXACT source end (ms precision) —
    # video never stops fractionally early, any random clip length.
    if src_duration and segs and t < src_duration - 0.01:
        segs[-1]["end"] = round(src_duration, 3)
        t = src_duration
        print(f"[fit] last segment pinned to exact source end ({src_duration:.3f}s)")
    print(f"[fit] total timeline: {t:.2f}s (source={src_duration:.2f}s)")


def build_meta(plan, info, *, fresh=True):
    """Build upload metadata: FRESH AI per video (no fact vault / templates)."""
    title_hint = (plan.get("title") or info.get("title") or "Short")
    desc_hint = (plan.get("description") or info.get("description") or "")
    meta = {
        "title": title_hint[:95],
        "description": desc_hint[:1000],
        "tags": plan.get("tags") or [],
        "hashtags": plan.get("hashtags") or [],
        "caption": "",
    }
    if fresh:
        from fresh_meta import apply_fresh
        meta = apply_fresh(meta, title_hint, desc_hint)
    return meta
    return meta


# ── Upload ─────────────────────────────────────────────────────────────────

def upload_youtube(video_path, meta):
    """Upload to YouTube via OAuth."""
    access = yt.refresh_access_token()
    hashtags = " ".join(meta.get("hashtags", [])[:10])
    desc = meta["description"]
    if hashtags and hashtags not in desc:
        desc = desc + "\n\n" + hashtags
    video_id = yt.upload_video(
        video_path,
        title=meta["title"][:100],
        description=desc[:5000],
        tags=meta["tags"],
        privacy=PRIVACY,
        access_token=access,
    )
    return f"https://youtube.com/watch?v={video_id}"


# ── Main ───────────────────────────────────────────────────────────────────

def main():
    forced_id = os.getenv("MANUAL_JOB_ID", "")

    if forced_id:
        try:
            r = requests.post(
                f"{WORKER}/api/internal/manual/{forced_id}/claim",
                headers=_h(), timeout=30)
            r.raise_for_status()
            data = r.json()
        except Exception as e:
            print(f"[manual] failed to claim job {forced_id}: {e}")
            return
        if not data.get("claimed"):
            status = (data.get("job") or {}).get("status", "unknown")
            print(f"[manual] job {forced_id} not claimable (status: {status})")
            return
        job = data.get("job")
    else:
        print("[manual] checking for queued jobs...")
        data = worker_get("/api/internal/manual/next")
        job = data.get("job")
        if not job:
            print("[manual] no queued jobs")
            return
        r = requests.post(
            f"{WORKER}/api/internal/manual/{job['id']}/claim",
            headers=_h(), timeout=30)
        r.raise_for_status()
        if not r.json().get("claimed"):
            print(f"[manual] job {job['id']} claimed by another runner; skipping")
            return

    job_id = job["id"]
    url = job["url"]
    dest_str = job.get("dest_platforms", "youtube")
    dest_platforms = [p.strip() for p in dest_str.split(",") if p.strip()]

    # Parse "platform:account_id" pairs (e.g. "facebook:3" -> ("facebook", "3")).
    dest_pairs = []
    for p in dest_platforms:
        if ":" in p:
            plat, acct = p.split(":", 1)
            dest_pairs.append((plat.strip(), acct.strip() or None))
        else:
            dest_pairs.append((p, None))
    plats = [p for p, _ in dest_pairs]

    # Scope cookie/YouTube credential fallbacks to this job's owner (multi-user).
    job_uid = int(job.get("user_id") or 0)
    if job_uid:
        os.environ["PIPELINE_USER_ID"] = str(job_uid)

    print(f"[manual] job {job_id}: {url}")
    print(f"[manual] destinations: {dest_platforms}")
    mode = str(job.get("mode") or "edited").strip().lower()
    if mode not in ("raw", "edited", "both"):
        mode = "edited"
    print(f"[manual] processing mode: {mode}")

    update_job(job_id, status="downloading")
    work_dir = f"manual_{job_id}"
    os.makedirs(work_dir, exist_ok=True)

    try:
        # 1. Download
        src_path, info = download_best(url, out_dir=work_dir)
        title_hint = info.get("title", "")
        desc_hint = info.get("description", "")
        size_kb = os.path.getsize(src_path) // 1024
        downloaded_at = int(time.time() * 1000)
        print(f"[download] {src_path} ({size_kb} KB)")
        print(f"[download] title: {title_hint}")

        # 2. Analyze -> edit plan (raw mode: skip the whole AI edit pipeline).
        final_path = src_path
        plan = {"segments": [], "title": "", "description": "", "tags": [], "hashtags": []}
        used_ai = False
        if mode in ("edited", "both"):
            update_job(job_id, status="analyzing", title=title_hint[:200])
            needs_ai = "youtube" in plats
            plan, used_ai = make_plan(src_path, title_hint, strict=needs_ai)
            print(f"[plan] AI edit plan ready ({len(plan['segments'])} segs)")
        else:
            print("[raw] skipping AI edit — uploading original with fresh AI metadata")

        # 2b / 3. AI edit + captions + voiceover (skipped in raw mode).
        voice_wavs = {}
        if mode in ("edited", "both"):
            # 2b. Detect burned-in captions for removal (crop/delogo).
            detect_captions(src_path, plan)

            # 2b'. Share plan JSON (download button) + honor user cancel.
            post_plan("job", job_id, plan)
            if job_is_cancelled(job_id):
                print(f"[cancel] job {job_id} cancelled by user — stopping before edit")
                return

            # 2c. Kokoro voiceover (AI path only).
            if used_ai:
                update_job(job_id, status="voiceover")
                voice_wavs = make_voices(plan, work_dir, used_ai=used_ai)
                if (not voice_wavs
                        and any((s.get("narration") or "").strip() for s in plan["segments"])):
                    raise RuntimeError("voiceover failed for every segment")
                # Extend segments so narration plays at natural speed.
                if voice_wavs:
                    try:
                        src_dur = an.probe_duration(src_path)
                    except Exception:
                        src_dur = None
                    fit_segments_to_voices(plan, voice_wavs, src_duration=src_dur)

            # 3. Apply edits via ffmpeg (crop/speed/color/sharpness/captions/narration).
            update_job(job_id, status="editing")
            print(f"[edit] applying plan ({len(plan['segments'])} segs, "
                  f"{len(voice_wavs)} voice tracks, "
                  f"{len(plan.get('caption_regions') or [])} caption regions)...")
            final_path = ap.apply_plan(src_path, plan, workdir=work_dir, voice_wavs=voice_wavs)
            final_kb = os.path.getsize(final_path) // 1024
            print(f"[edit] done: {final_path} ({final_kb} KB)")
        else:
            if job_is_cancelled(job_id):
                print(f"[cancel] job {job_id} cancelled — stopping before upload")
                return

        # 4. Metadata from AI plan.
        update_job(job_id, status="generating_metadata")
        meta = build_meta(plan, info)
        print(f"[meta] title: {meta['title']}")
        if meta.get("hashtags"):
            print(f"[meta] hashtags: {' '.join(meta['hashtags'][:5])}")

        # 5. Upload to platforms.
        if job_is_cancelled(job_id):
            print(f"[cancel] job {job_id} cancelled by user — stopping before upload")
            return
        update_job(job_id, status="uploading")
        results = {
            "source": url,
            "downloaded_at": downloaded_at,
        }

        for plat, acct in dest_pairs:
            if plat != "youtube":
                continue
            try:
                if acct:
                    # Multi-account: switch YT_* creds to this login first.
                    try:
                        yt.use_login(acct, WORKER, TOKEN)
                    except Exception as ee:
                        print(f"[upload] yt login {acct} failed ({ee}); using default")
                elif job_uid:
                    # Plain "youtube" dest → this job owner's login only (never another user's).
                    try:
                        e = worker_get(f"/api/internal/logins/env?user_id={job_uid}")
                    except Exception as ee:
                        print(f"[upload] yt env for user {job_uid} failed ({ee}); using default")
                        e = None  # fetch failed → keep default env
                    if e and e.get("YT_REFRESH_TOKEN"):
                        os.environ["YT_REFRESH_TOKEN"] = e["YT_REFRESH_TOKEN"]
                        if e.get("YT_CLIENT_ID"):
                            os.environ["YT_CLIENT_ID"] = e["YT_CLIENT_ID"]
                        if e.get("YT_CLIENT_SECRET"):
                            os.environ["YT_CLIENT_SECRET"] = e["YT_CLIENT_SECRET"]
                        print(f"[upload] yt login {e.get('login_id')} (user {job_uid})")
                    elif e is not None:
                        raise RuntimeError("no YouTube account connected for this user")
                # 3 upload attempts with backoff (transient YT quota/network errors).
                yt_url = None
                last_err = None
                for attempt in range(1, 4):
                    try:
                        if attempt > 1:
                            time.sleep(15 * attempt)
                        yt_url = upload_youtube(final_path, meta)
                        last_err = None
                        break
                    except Exception as ee:
                        last_err = ee
                        print(f"[upload] youtube attempt {attempt}/3 failed: {ee}", file=sys.stderr)
                if last_err is not None:
                    raise last_err
                results["youtube"] = {
                    "success": True, "url": yt_url, "account": acct,
                    "uploaded_at": int(time.time() * 1000),
                }
                print(f"[upload] youtube: {yt_url}")
            except Exception as e:
                results["youtube"] = {"success": False, "error": str(e), "account": acct}
                print(f"[upload] youtube failed: {e}")

        # Keep "platform:account" suffix so upload_all can route per-account.
        social_dests = [
            f"{p}:{a}" if a else p
            for p, a in dest_pairs
            if p in ("tiktok", "instagram", "facebook")
        ]
        if social_dests:
            os.environ["VIDEO_DEST_PLATFORMS"] = ",".join(social_dests)
            try:
                try:
                    from posting_policy import apply_pacing
                    apply_pacing("social-upload")
                except Exception as e:
                    print(f"[pacing] skipped: {str(e)[:120]}", file=sys.stderr)
                social_results = us.upload_all(
                    final_path, meta["title"], meta["description"], meta.get("hashtags") or [],
                    caption=meta.get("caption"))
                for plat, ok in social_results.items():
                    if isinstance(ok, dict):
                        entry = {
                            "success": bool(ok.get("success")),
                            "url": ok.get("url") or None,
                            "account": ok.get("account"),
                        }
                        if ok.get("error"):
                            entry["error"] = ok["error"]
                        if entry["success"]:
                            entry["uploaded_at"] = int(time.time() * 1000)
                    else:
                        entry = {"success": bool(ok)}
                    results[plat] = entry
                    print(f"[upload] {plat}: "
                          f"{'ok ' + str(entry.get('url') or '') if entry['success'] else 'failed'}")
            except Exception as e:
                print(f"[upload] social failed: {e}")
                for p in social_dests:
                    results[p.split(":")[0]] = {"success": False, "error": str(e)}

        # 6. Report.
        # App delivery: push finished file(s) to NOVA app (FCM -> auto-download).
        try:
            from catbox_push import upload as deliver_upload, notify as deliver_notify
            deliver_files = []
            if mode in ("edited", "both") and final_path != src_path:
                deliver_files.append(("edited", final_path))
            if mode in ("raw", "both"):
                deliver_files.append(("raw", src_path))
            for kind, fpath in deliver_files:
                if not os.path.exists(fpath):
                    continue
                url = deliver_upload(Path(fpath))
                deliver_notify({
                    "catbox_url": url,
                    "file_name": f"manual-{job_id}-{kind}-{os.path.basename(fpath)}",
                    "title": meta["title"],
                    "platform": kind,
                    "source_url": url,
                    "size_bytes": os.path.getsize(fpath),
                    "mime": "video/mp4",
                    "user_id": job_uid or None,
                }, os.getenv("WORKER_URL", ""), os.getenv("INTERNAL_TOKEN", ""))
                print(f"[app-delivery] {kind} -> phone")
        except Exception as exc:
            print(f"[app-delivery] failed: {str(exc)[:160]}", file=sys.stderr)

        results["uploaded_at"] = int(time.time() * 1000)
        update_job(job_id, status="done", result=results, title=meta["title"][:200])
        print(f"[manual] job {job_id} complete!")
        print(json.dumps(results, indent=2))

    except Exception as e:
        traceback.print_exc()
        update_job(job_id, status="failed", error=str(e)[:500])
        print(f"[manual] job {job_id} failed: {e}")
        # Job-level failure is already recorded in D1 (status=failed) and pushed
        # to the sender's report_url — the step itself did its work. Exit 0 so a
        # bad source URL / private video doesn't turn Actions red; real breakage
        # is still visible via job status + report-back.
        print(f"[manual] job {job_id} recorded as failed; exiting 0 (no CI failure)")


if __name__ == "__main__":
    main()
