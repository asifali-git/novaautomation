"""Browser session policy for anti-fingerprint + safe timeouts."""

from __future__ import annotations

import os
import random

UA_POOL = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
]

SCREEN_SIZES = [(1280, 900), (1366, 768), (1440, 900), (1536, 864)]


def random_user_agent() -> str:
    return random.choice(UA_POOL)


def random_screen_size():
    return random.choice(SCREEN_SIZES)


def apply_driver_policy(driver) -> None:
    """Set safe timeouts + small random session jitter. Best-effort."""
    try:
        driver.set_page_load_timeout(int(os.getenv("PAGE_LOAD_TIMEOUT", "45")))
    except Exception:
        pass
    try:
        driver.set_script_timeout(int(os.getenv("SCRIPT_TIMEOUT", "30")))
    except Exception:
        pass
    try:
        driver.implicitly_wait(int(os.getenv("IMPLICIT_WAIT", "5")))
    except Exception:
        pass


def human_pause(lo=0.4, hi=1.2) -> None:
    import time

    time.sleep(random.uniform(lo, hi))
