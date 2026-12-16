"""Keep backend collection, tests and inherited subprocess defaults off user data."""

from __future__ import annotations

import multiprocessing
import os
import socket
from collections.abc import Iterator
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import NoReturn

import pytest

from app.db.dashboard_cache import clear_dashboard_cache
from app.llm import client

_WORKER_ROOT = pytest.StashKey[Path]()
_STORE_FILES = {"TTI_DB_PATH": "health.duckdb", "TTI_APP_STATE_PATH": "state.sqlite"}


def pytest_configure(config: pytest.Config) -> None:
    # Import-time settings must be neutral before test modules load. Each
    # xdist worker and the controller get their own directory for collection.
    storage = TemporaryDirectory(prefix="tti-pytest-session-")
    config.add_cleanup(storage.cleanup)
    patch = pytest.MonkeyPatch()
    config.add_cleanup(patch.undo)
    for name in tuple(os.environ):
        if name.startswith(("TTI_", "LITERT_", "LLM_", "GROQ_", "OPENAI_")):
            patch.delenv(name)
    root = config.stash[_WORKER_ROOT] = Path(storage.name)
    for name, filename in _STORE_FILES.items():
        patch.setenv(name, str(root / filename))
    patch.setenv("TTI_LOCAL_AUTOSTART", "0")
    patch.setenv("TTI_LOCAL_STOP_ON_EXIT", "0")
    patch.setattr(client, "_env_loaded", True)
    # Python 3.14 on Linux defaults to forkserver, whose AF_UNIX control socket
    # is blocked by the _no_network socket.socket.connect guard.
    prior = multiprocessing.get_start_method(allow_none=True)
    if (prior or multiprocessing.get_all_start_methods()[0]) == "forkserver":
        multiprocessing.set_start_method("spawn", force=True)
        config.add_cleanup(lambda: multiprocessing.set_start_method(prior, force=True))


def _no_network(*_args: object, **_kwargs: object) -> NoReturn:
    raise OSError("Tests must use an in-process transport or a provider stub")


@pytest.fixture(autouse=True)
def _isolated_app(pytestconfig: pytest.Config, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    # Replace worker defaults only. Module-scoped fixtures such as the
    # offline question corpus may have already prepared their own database.
    root = pytestconfig.stash[_WORKER_ROOT]
    with TemporaryDirectory(prefix="tti-pytest-") as storage:
        for name, filename in _STORE_FILES.items():
            if os.environ.get(name) in (None, "", str(root / filename)):
                monkeypatch.setenv(name, str(Path(storage) / filename))
        monkeypatch.setattr(socket, "getaddrinfo", _no_network)
        monkeypatch.setattr(socket.socket, "connect", _no_network)
        monkeypatch.setattr(socket.socket, "connect_ex", _no_network)
        clear_dashboard_cache()
        try:
            yield
        finally:
            clear_dashboard_cache()
