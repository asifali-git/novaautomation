"""Safe pacing for automated posting.

Defaults are conservative. Nothing here bypasses platform limits; it adds
jitter/cooldown and optional scheduling. No paid calls, no hidden traffic.
"""

from __future__ import annotations

import os
import random
import time
from datetime import datetime, timezone


def _float_env(name, default):
    try:
        return float(os.getenv(name, default))
    except (TypeError, ValueError):
        return float(default)


def pacing_enabled() -> bool:
    return os.getenv("POSTING_PACING", "1").strip().lower() not in ("0", "false", "off", "no")


def pacing_delay_seconds() -> float:
    lo = max(0.0, _float_env("POSTING_JITTER_MIN", "8"))
    hi = max(lo, _float_env("POSTING_JITTER_MAX", "30"))
    return random.uniform(lo, hi)


def apply_pacing(label="upload") -> None:
    """Random human-like spacing before a social upload."""
    if not pacing_enabled():
        return
    delay = pacing_delay_seconds()
    print(f"[pacing] {label}: sleep {delay:.1f}s")
    time.sleep(delay)


def min_gap_seconds() -> float:
    return max(0.0, _float_env("POSTING_MIN_GAP_SECONDS", "60"))


def max_per_day() -> int:
    try:
        return max(1, int(os.getenv("POSTING_MAX_PER_DAY", "5")))
    except (TypeError, ValueError):
        return 5


def scheduled_start(value=None) -> str | None:
    """Optional ISO-8601 scheduled publish time (e.g. 2026-12-05T09:00:00Z)."""
    raw = (value or os.getenv("SCHEDULED_START_TIME") or "").strip()
    if not raw:
        return None
    # Validate; accept Z.
    try:
        datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except Exception:
        return raw
    return raw


def scheduled_start_ms(value=None) -> int | None:
    raw = scheduled_start(value)
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        return None


if __name__ == "__main__":
    print({"delay": pacing_delay_seconds(), "min_gap": min_gap_seconds(),
           "max_per_day": max_per_day(), "scheduled": scheduled_start()})
