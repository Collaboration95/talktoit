"""Finite timeout settings shared by provider requests and local startup."""

import math
import os


def positive_seconds_from_env(name: str, default: float) -> float:
    """Return a finite, positive interval or the setting's default."""
    try:
        value = float(os.environ.get(name, ""))
    except ValueError:
        return default
    return value if math.isfinite(value) and value > 0 else default


def provider_timeout_seconds() -> float:
    """Use the same configured budget for the gateway and transport."""
    return positive_seconds_from_env("TTI_PROVIDER_TIMEOUT_SECONDS", 15.0)
