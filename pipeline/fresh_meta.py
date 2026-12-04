"""Fresh, per-video metadata from the AI brain chain (no templates / no fact vault).

Called by manual_upload.py and main.py: title, description, hashtags, tags,
caption — generated from THIS video's title + description only.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from pipeline import brains  # noqa: E402

SYSTEM = (
    "You write short-form video packaging. Be specific to the given video. "
    "Never reuse generic titles or stock phrases. Return only valid JSON."
)

SCHEMA = (
    '{"title": "max 70 chars, specific to this video", '
    '"description": "2-3 sentences, specific, with a call to action", '
    '"hashtags": ["exactly 5 relevant hashtags starting with #"], '
    '"tags": ["exactly 15 lowercase keyword tags"], '
    '"caption": "caption title + a fresh random 10-15 word phrase based on THIS video; no generic filler"}'
)


def generate_fresh(title_hint: str, desc_hint: str = "") -> dict:
    """Generate title/description/hashtags/tags/caption fresh for one video."""
    prompt = (
        "Create packaging for THIS video only.\n"
        f"Video title: {title_hint or '(untitled)'}\n"
        f"Video description: {(desc_hint or '')[:600]}\n\n"
        f"Return ONLY a JSON object with this shape: {SCHEMA}"
    )
    data, result = brains.complete_json(
        prompt, system=SYSTEM, max_tokens=1200, temperature=0.8,
    )
    hashtags = [str(h).strip() for h in (data.get("hashtags") or []) if str(h).strip()]
    tags = [str(t).strip().lower() for t in (data.get("tags") or []) if str(t).strip()]
    hashtags = [h if h.startswith("#") else "#" + h for h in hashtags]
    return {
        "title": str(data.get("title") or title_hint or "Short").strip()[:70],
        "description": str(data.get("description") or "").strip()[:1000],
        "hashtags": hashtags[:5],
        "tags": tags[:15],
        "caption": str(data.get("caption") or data.get("title") or title_hint or "").strip()[:240],
        "provider": result.provider,
        "model": result.model,
    }


def apply_fresh(meta: dict, title_hint: str, desc_hint: str = "") -> dict:
    """Fill/overwrite the packaging fields from fresh AI output."""
    try:
        fresh = generate_fresh(title_hint, desc_hint)
    except Exception as exc:
        print(f"[fresh-meta] AI failed ({str(exc)[:120]}); keeping source metadata", file=sys.stderr)
        return meta
    print(f"[fresh-meta] {fresh['provider']}/{fresh['model']} -> {fresh['title'][:60]}")
    meta.update(fresh)
    return meta


if __name__ == "__main__":
    print(json.dumps(generate_fresh(sys.argv[1] if len(sys.argv) > 1 else "ASMR coffee sounds"),
                     indent=2, ensure_ascii=False))
