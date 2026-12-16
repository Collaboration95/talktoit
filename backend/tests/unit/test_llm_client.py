"""Unit tests for LLM client configuration and allowlisted dotenv defaults."""

from __future__ import annotations

import hashlib
import os
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from app.llm import client as cm
from app.llm.hosted_http import HOSTED_URL_ERROR
from app.state import app_state


def _setenv(mp: pytest.MonkeyPatch, **vals: str | None) -> None:
    for k, v in vals.items():
        if v is not None:
            mp.setenv(k, v)


def _env_fingerprint() -> dict[str, str]:
    return {k: hashlib.sha256(os.fsencode(v)).hexdigest() for k, v in os.environ.items()}


def _assert_env_unchanged(before: dict[str, str]) -> None:
    after = _env_fingerprint()
    changed = sorted(k for k in (before.keys() | after.keys()) if before.get(k) != after.get(k))
    assert not changed, f"os.environ mutated for keys: {changed}"


@pytest.fixture
def env_repo(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    monkeypatch.setattr(cm, "_HostedAsyncOpenAI", lambda **kw: SimpleNamespace(**kw))
    monkeypatch.setattr(cm, "_make_hosted_http_client", Mock())

    def _bind(name="repo", root="", backend="", layout=("backend", "app", "llm")):
        base = tmp_path / name
        fake = base.joinpath(*layout) / "client.py"
        fake.parent.mkdir(parents=True, exist_ok=True)
        if root:
            (base / ".env").write_text(root, encoding="utf-8")
        if backend:
            (base / "backend" / ".env").write_text(backend, encoding="utf-8")
        for attr, val in (
            ("__file__", str(fake)),
            ("_env_loaded", False),
            ("_file_defaults", None),
        ):
            monkeypatch.setattr(cm, attr, val)
        return base

    _bind()
    return _bind


def test_no_file_defaults_and_ignores_ambient_openai_env(monkeypatch, env_repo) -> None:
    _setenv(monkeypatch, OPENAI_API_KEY="ambient-key", OPENAI_BASE_URL="https://ambient.example/v1")
    with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
        cm.make_client()
    c, d = cm.make_client(base_url="https://custom.example/v1"), app_state._provider_defaults()
    assert (c.api_key, c.base_url, c.max_retries) == ("not-set", "https://custom.example/v1", 0)
    assert c.timeout == httpx.Timeout(15.0, connect=5.0, pool=5.0)
    assert cm.get_model() == cm.DEFAULT_MODEL == app_state.DEFAULT_GROQ_MODEL
    assert (d["provider"], d["mode"]) == ("local", "local_only")
    assert d["model"] == d["litert_model"] == cm.DEFAULT_LITERT_MODEL
    assert d["base_url"] == d["litert_base_url"] == cm.DEFAULT_LITERT_BASE_URL
    assert (d["groq_model"], d["groq_base_url"]) == (cm.DEFAULT_MODEL, cm.DEFAULT_GROQ_BASE_URL)


def test_dotenv_allowlist_no_env_mutation_and_order_independence(monkeypatch, env_repo) -> None:
    env_repo(
        root=(
            "LLM_API_KEY=fake-key\nGROQ_MODEL=repo-model\nLITERT_MODEL=repo-local\n"
            "LITERT_BASE_URL=http://localhost:9460/v1\nOPENAI_API_KEY=ignored\n"
            "OPENAI_BASE_URL=https://ignored.example/v1\nLLM_BASE_URL=https://blk.example/v1\n"
            "GROQ_BASE_URL=https://blk2.example/v1\nTTI_PROVIDER=groq\nTTI_LLM_PROVIDER=groq\n"
            "TTI_PROVIDER_MODE=remote_planning_and_narration\nTTI_DB_PATH=fake.duckdb\n"
            "TTI_APP_STATE_PATH=fake.sqlite\nTTI_IMPORT_MAX_BYTES=1234\n"
            "TTI_LOCAL_AUTOSTART=1\nTTI_LOCAL_STOP_ON_EXIT=1\n"
            "LITERT_SERVE_CMD=inert-cmd\nTTI_PROVIDER_TIMEOUT_SECONDS=99\nCUSTOM_VAR=ignored\n"
        )
    )
    before = _env_fingerprint()
    d1 = app_state._provider_defaults()
    with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
        cm.make_client()
    c1, m1 = cm.make_client(base_url="https://custom.example/v1"), cm.get_model()
    _assert_env_unchanged(before)
    monkeypatch.setattr(cm, "_env_loaded", False)
    monkeypatch.setattr(cm, "_file_defaults", None)
    with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
        cm.make_client()
    c2, m2, d2 = (
        cm.make_client(base_url="https://custom.example/v1"),
        cm.get_model(),
        app_state._provider_defaults(),
    )
    _assert_env_unchanged(before)
    assert d1 == d2 and "fake-key" not in d1.values()
    assert c1.api_key == c2.api_key == "not-set"
    assert c1.base_url == c2.base_url == "https://custom.example/v1"
    assert c1.timeout == httpx.Timeout(15.0, connect=5.0, pool=5.0)
    assert m1 == m2 == d1["groq_model"] == "repo-model"
    assert (d1["provider"], d1["mode"]) == ("local", "local_only")
    assert (d1["litert_model"], d1["litert_base_url"]) == ("repo-local", "http://localhost:9460/v1")
    persisted = str(cm._file_defaults)
    assert "blk.example" not in persisted and "blk2.example" not in persisted
    assert "fake-key" not in persisted


def test_precedence_aliases_literal_parsing_and_explicit_overrides(monkeypatch, env_repo) -> None:
    env_repo(
        root="LLM_API_KEY=' '\nGROQ_API_KEY=r-key\nLLM_MODEL=\n"
        "LITERT_BASE_URL=http://[::1]:9456/v1 # c\n",
        backend='LLM_API_KEY=b-key\nLLM_MODEL=${NO_INTERP}:$LIT # c\nLITERT_MODEL="a#b" # c\n',
    )
    assert cm.make_client().api_key == "r-key" and cm.get_model() == "${NO_INTERP}:$LIT"
    assert cm.get_litert_model() == "a#b" and cm.get_litert_base_url() == "http://[::1]:9456/v1"
    _setenv(monkeypatch, LLM_API_KEY=" ", GROQ_API_KEY="p-key", LLM_MODEL="p-model")
    _setenv(monkeypatch, LLM_BASE_URL="", GROQ_BASE_URL="https://p.example/v1")
    monkeypatch.setenv("TTI_PROVIDER_TIMEOUT_SECONDS", "7.5")
    c = cm.make_client()
    assert c.api_key == "p-key" and c.base_url == "https://p.example/v1"
    assert cm.get_model() == "p-model" and c.timeout == httpx.Timeout(7.5, connect=5.0, pool=5.0)
    ex = cm.make_client(base_url="https://ex.example/v1", api_key="ex-key")
    assert (ex.base_url, ex.api_key) == ("https://ex.example/v1", "ex-key")


@pytest.mark.parametrize(
    ("primary", "legacy", "mode", "expected_provider", "expected_mode"),
    [
        ("", "groq", None, "local", "local_only"),
        ("  ", "groq", None, "local", "local_only"),
        ("bad", "groq", None, "local", "local_only"),
        (None, "groq", "remote_planning", "groq", "remote_planning"),
        ("groq", None, "bad", "groq", "local_only"),
    ],
)
def test_provider_and_mode_resolution(
    monkeypatch, env_repo, primary, legacy, mode, expected_provider, expected_mode
) -> None:
    _setenv(monkeypatch, TTI_PROVIDER=primary, TTI_LLM_PROVIDER=legacy, TTI_PROVIDER_MODE=mode)
    defaults = app_state._provider_defaults()
    assert (defaults["provider"], defaults["mode"]) == (expected_provider, expected_mode)
    model_field = "groq_model" if expected_provider == "groq" else "litert_model"
    assert defaults["model"] == defaults[model_field]


def test_thread_safe_snapshot_cwd_independence_and_bypass(monkeypatch, tmp_path, env_repo) -> None:
    repo = env_repo(root="LLM_API_KEY=init-key\nLLM_MODEL=init-model\n")
    other = tmp_path / "other-cwd"
    other.mkdir()
    (other / ".env").write_text("LLM_API_KEY=cwd-key\nLLM_MODEL=cwd-model\n", encoding="utf-8")
    monkeypatch.chdir(other)
    load = Mock(wraps=cm._load_repo_env_defaults)
    monkeypatch.setattr(cm, "_load_repo_env_defaults", load)
    barrier = threading.Barrier(4, timeout=5)

    def read_config(_: int) -> tuple[str, str]:
        barrier.wait()
        return cm.get_model(), cm.make_client().api_key

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(read_config, range(4)))
    load.assert_called_once_with()
    assert results == [("init-model", "init-key")] * 4
    with pytest.raises(TypeError):
        cm._file_defaults[0]["LLM_MODEL"] = "x"  # type: ignore[index]
    (repo / ".env").write_text("LLM_API_KEY=new\nLLM_MODEL=new\n", encoding="utf-8")
    assert (cm.get_model(), cm.make_client().api_key) == ("init-model", "init-key")
    monkeypatch.setattr(cm, "_env_loaded", True)
    monkeypatch.setattr(cm, "_file_defaults", None)
    monkeypatch.setattr(cm, "_load_repo_env_defaults", lambda: pytest.fail("bypass violated"))
    with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
        cm.make_client()
    assert (
        cm.make_client(base_url="https://custom.example/v1").api_key,
        cm.get_model(),
    ) == ("not-set", cm.DEFAULT_MODEL)


def test_missing_or_non_regular_dotenv_never_opens_a_descriptor(monkeypatch, env_repo) -> None:
    base = env_repo("empty")
    os.mkfifo(base / ".env")
    with monkeypatch.context() as scope:
        forbidden = Mock(side_effect=AssertionError("unexpected file open"))
        scope.setattr(os, "open", forbidden)
        assert cm.get_model() == cm.DEFAULT_MODEL
        forbidden.assert_not_called()


def test_source_layout_and_unsafe_paths_ignored(tmp_path, env_repo) -> None:
    env_repo("pkg", root="LLM_MODEL=pkg-leak\n", layout=("site-packages", "app", "llm"))
    assert cm.get_model() == cm.DEFAULT_MODEL
    (env_repo("utf8", backend="LLM_MODEL=ok\n") / ".env").write_bytes(b"\xff\xfeLLM_MODEL=x\n")
    assert cm.get_model() == "ok"
    (tmp_path / "out.env").write_text("LLM_API_KEY=escaped\n", encoding="utf-8")
    (env_repo("sym") / ".env").symlink_to(tmp_path / "out.env")
    with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
        cm.make_client()
    (env_repo("dir") / ".env").mkdir()
    assert cm.get_model() == cm.DEFAULT_MODEL
    os.mkfifo(env_repo("fifo") / ".env")
    assert cm.get_model() == cm.DEFAULT_MODEL
    env_repo("big", root="LLM_MODEL=" + "a" * (256 * 1024))
    assert cm.get_model() == cm.DEFAULT_MODEL
    if os.geteuid() != 0:
        locked = env_repo("locked", root="LLM_MODEL=secret\n") / ".env"
        locked.chmod(0o000)
        try:
            assert cm.get_model() == cm.DEFAULT_MODEL
        finally:
            locked.chmod(0o600)


@pytest.mark.parametrize(
    ("url", "file_only"),
    [
        ("https://remote.example/v1", True),
        ("http://0.0.0.0:9379/v1", True),
        ("http://127.0.0.1.evil.example/v1", True),
        ("http://[::1]9379/v1", True),
        ("http://127.0.0.1:+80/v1", True),
        ("ftp://127.0.0.1:9379/v1", False),
        ("http://user:secret@127.0.0.1:9379/v1", False),
        ("https://@proxy.example/v1", False),
        ("http://127.0.0.1:9379/v1?token=secret", False),
        ("http://127.0.0.1:9379/v1#frag", False),
        ("http://127.0.0.1:9379/v1;p=1", False),
        ("http://127.0.0.1:9379\\@evil.example/v1", False),
        ("http://127.0.0.1:0/v1", False),
        ("http://127.0.0.1:99999/v1", False),
    ],
)
def test_rejects_unsafe_urls(monkeypatch, env_repo, url, file_only) -> None:
    env_repo(root=f"LITERT_BASE_URL={url}\n")
    assert cm.get_litert_base_url() == cm.DEFAULT_LITERT_BASE_URL
    if not file_only:
        _setenv(monkeypatch, LLM_BASE_URL=url, LITERT_BASE_URL=url)
        d = app_state._provider_defaults()
        assert cm.get_base_url() == ""
        assert d["groq_base_url"] == ""
        with pytest.raises(ValueError, match=re.escape(HOSTED_URL_ERROR)):
            cm.make_client()
        assert d["litert_base_url"] == cm.DEFAULT_LITERT_BASE_URL and "secret" not in str(d)


def test_saved_settings_override_dotenv_and_process(monkeypatch, tmp_path, env_repo) -> None:
    env_repo(root="LLM_MODEL=env-g\nLITERT_MODEL=env-l\nLITERT_BASE_URL=http://127.0.0.1:9459/v1\n")
    state = app_state.AppStateRepository(tmp_path / "state.sqlite")
    init = state.get_provider_config()
    assert init["provider"] == "local" and init["groq_model"] == "env-g"
    assert init["litert_model"] == "env-l" and init["litert_base_url"] == "http://127.0.0.1:9459/v1"
    cfg = {"provider": "groq", "mode": "remote_planning", "groq_model": "saved-g"}
    cfg |= {"groq_base_url": "https://s.test/v1", "litert_base_url": "http://127.0.0.1:9555/v1"}
    state.set_provider_config(cfg)
    _setenv(monkeypatch, TTI_PROVIDER="local", LLM_MODEL="proc-g", LLM_BASE_URL="https://x.test/v1")
    s = state.get_provider_config()
    assert (s["provider"], s["model"], s["base_url"]) == ("groq", "saved-g", "https://s.test/v1")
    assert s["litert_base_url"] == "http://127.0.0.1:9555/v1"


def test_default_file_key_scoped_to_canonical_groq_endpoint(monkeypatch, env_repo) -> None:
    env_repo(
        root=(
            "LLM_API_KEY=groq-file-key\n"
            "OPENAI_BASE_URL=https://ignored.example/v1\n"
            "OPENAI_API_KEY=ignored-openai-key\n"
        )
    )
    assert cm.get_base_url() == cm.DEFAULT_GROQ_BASE_URL
    default_client = cm.make_client()
    assert (default_client.base_url, default_client.api_key) == (
        cm.DEFAULT_GROQ_BASE_URL,
        "groq-file-key",
    )
    assert cm.make_client(base_url=f"{cm.DEFAULT_GROQ_BASE_URL}/").api_key == "groq-file-key"
    assert cm.make_client(base_url="https://saved.example/v1").api_key == "not-set"

    _setenv(monkeypatch, LLM_BASE_URL="https://process.example/v1")
    proc_client = cm.make_client()
    assert (proc_client.base_url, proc_client.api_key) == ("https://process.example/v1", "not-set")

    _setenv(monkeypatch, LLM_BASE_URL=f"{cm.DEFAULT_GROQ_BASE_URL}/")
    groq_slash_client = cm.make_client()
    assert groq_slash_client.api_key == "groq-file-key"


def test_custom_file_key_requires_matching_destination_and_never_selects_endpoint(
    monkeypatch, env_repo
) -> None:
    env_repo(root="LLM_BASE_URL=https://custom.example/v1\nLLM_API_KEY=custom-key\n")
    assert cm.get_base_url() == cm.DEFAULT_GROQ_BASE_URL
    with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
        cm.make_client()
    assert cm.make_client(base_url="https://custom.example/v1").api_key == "custom-key"
    assert cm.make_client(base_url="https://custom.example/v1/").api_key == "custom-key"
    for unrelated in (
        "http://custom.example/v1",
        "https://custom.example:8443/v1",
        "https://custom.example/v1/extra",
        "https://other.example/v1",
    ):
        assert cm.make_client(base_url=unrelated).api_key == "not-set"

    _setenv(monkeypatch, LLM_BASE_URL="https://custom.example/v1/")
    proc_matched = cm.make_client()
    assert (proc_matched.base_url, proc_matched.api_key) == (
        "https://custom.example/v1/",
        "custom-key",
    )

    _setenv(monkeypatch, GROQ_API_KEY="proc-key", LLM_BASE_URL="https://other.example/v1")
    proc_override = cm.make_client()
    assert (proc_override.base_url, proc_override.api_key) == (
        "https://other.example/v1",
        "proc-key",
    )
    explicit = cm.make_client(base_url="https://other.example/v1", api_key="explicit-key")
    assert (explicit.base_url, explicit.api_key) == ("https://other.example/v1", "explicit-key")


def test_custom_file_key_aliases_trailing_slash_and_layer_fallback(monkeypatch, env_repo) -> None:
    env_repo(
        root=(
            "LLM_BASE_URL=https://custom.example/v1/\n"
            "LLM_BASE_URL=https://custom.example/v1\n"
            "GROQ_BASE_URL=https://custom.example/v1\n"
            "LLM_API_KEY=repo-custom-key\n"
        ),
        backend="GROQ_API_KEY=backend-groq-key\n",
    )
    assert cm.get_base_url() == cm.DEFAULT_GROQ_BASE_URL
    assert cm.make_client().api_key == "backend-groq-key"
    assert cm.make_client(base_url="https://custom.example/v1").api_key == "repo-custom-key"
    assert cm.make_client(base_url="https://other.example/v1").api_key == "not-set"

    _setenv(monkeypatch, GROQ_BASE_URL="https://custom.example/v1")
    assert cm.make_client().api_key == "repo-custom-key"


@pytest.mark.parametrize(
    ("file_text", "forbidden_token"),
    [
        (
            "LLM_API_KEY=bad-key\nLLM_BASE_URL=https://a.example/v1\n"
            "GROQ_BASE_URL=https://b.example/v1\n",
            "a.example",
        ),
        (
            "LLM_API_KEY=bad-key\nLLM_BASE_URL=https://a.example/v1\n"
            f"LLM_BASE_URL={cm.DEFAULT_GROQ_BASE_URL}\n",
            "a.example",
        ),
        ("LLM_API_KEY=bad-key\nLLM_BASE_URL=not-a-url\n", "not-a-url"),
        ("LLM_API_KEY=bad-key\nLLM_BASE_URL=ftp://custom.example/v1\n", "ftp://"),
        (
            "LLM_API_KEY=bad-key\nLLM_BASE_URL=https://user:secret@custom.example/v1\n",
            "secret",
        ),
        (
            "LLM_API_KEY=bad-key\nLLM_BASE_URL=https://custom.example/v1?token=secret\n",
            "secret",
        ),
        ("LLM_API_KEY=bad-key\nLLM_BASE_URL=https://custom.example/v1#frag\n", "frag"),
        ("LLM_API_KEY=bad-key\nLLM_BASE_URL=https://custom.example/v1\x07\n", "\x07"),
    ],
)
def test_rejects_contradictory_and_unsafe_file_key_scopes_without_persisting(
    env_repo, file_text: str, forbidden_token: str
) -> None:
    env_repo(root=file_text)
    defaults = app_state._provider_defaults()
    with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
        cm.make_client()
    assert cm.make_client(base_url="https://a.example/v1").api_key == "not-set"
    assert cm.make_client(base_url="https://custom.example/v1").api_key == "not-set"
    assert forbidden_token not in str(cm._file_defaults)
    assert forbidden_token not in str(defaults)
    assert "bad-key" not in str(cm._file_defaults)


def test_injected_raw_mappings_enforce_key_scope_and_reject_unsafe_targets(
    monkeypatch, env_repo
) -> None:
    injected_root = {
        "LLM_API_KEY": "custom-injected",
        "LLM_BASE_URL": "https://injected.example/v1/",
    }
    injected_backend = {
        "GROQ_API_KEY": "groq-injected",
    }
    monkeypatch.setattr(cm, "_load_repo_env_defaults", lambda: (injected_root, injected_backend))
    assert cm.make_client().api_key == "groq-injected"
    assert cm.make_client(base_url="https://injected.example/v1").api_key == "custom-injected"
    assert cm.make_client(base_url="https://other.example/v1").api_key == "not-set"
    for unsafe_target in (
        "https://user:secret@api.groq.com/openai/v1",
        "https://api.groq.com/openai/v1?token=secret",
    ):
        with pytest.raises(ValueError, match=re.escape(HOSTED_URL_ERROR)):
            cm.make_client(base_url=unsafe_target)

    bad_root = {
        "LLM_API_KEY": "bad-injected",
        "LLM_BASE_URL": "https://a.example/v1",
        "GROQ_BASE_URL": "https://b.example/v1",
    }
    bad_backend = {
        "LLM_API_KEY": "bad-cred-injected",
        "LLM_BASE_URL": "https://user:secret@injected.example/v1",
    }
    monkeypatch.setattr(cm, "_env_loaded", False)
    monkeypatch.setattr(cm, "_file_defaults", None)
    monkeypatch.setattr(cm, "_load_repo_env_defaults", lambda: (bad_root, bad_backend))
    with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
        cm.make_client()
    assert cm.make_client(base_url="https://a.example/v1").api_key == "not-set"
    assert cm.make_client(base_url="https://injected.example/v1").api_key == "not-set"


@pytest.mark.parametrize(
    "primary,alias,expected",
    [
        ("", "   ", cm.DEFAULT_GROQ_BASE_URL),
        ("   ", "https://alias.example/v1", "https://alias.example/v1"),
        ("https://first.example", "https://alias.example", "https://first.example"),
        ("https://first.example", "ftp://bad.example", "https://first.example"),
        ("ftp://bad.example/v1", "https://alias.example/v1", ""),
        ("https://0.0.0.0/v1", "https://alias.example/v1", ""),
        ("https://custom.example:+443/v1", "https://alias.example/v1", ""),
        ("\t", "https://alias.example/v1", ""),
        ("https://primary.example/v1\n", "https://alias.example/v1", ""),
        ("", "not-a-url", ""),
    ],
)
def test_hosted_base_url_alias_priority(monkeypatch, primary, alias, expected) -> None:
    _setenv(monkeypatch, LLM_BASE_URL=primary, GROQ_BASE_URL=alias)
    assert cm.get_base_url() == expected


def test_make_client_explicit_override_and_fail_closed_before_credentials(
    monkeypatch, env_repo
) -> None:
    _setenv(
        monkeypatch,
        LLM_BASE_URL="https://user:secret@bad.example/v1",
        GROQ_BASE_URL="ftp://also-bad.example/v1",
        LLM_API_KEY="proc-key",
    )
    override = cm.make_client(base_url="  https://override.example/v1  ")
    assert (override.base_url, override.api_key) == ("https://override.example/v1", "proc-key")

    resolve_key = Mock(side_effect=AssertionError("_resolve_api_key must not run"))
    http_factory = Mock(side_effect=AssertionError("http client must not be built"))
    client_ctor = Mock(side_effect=AssertionError("OpenAI client must not be built"))
    monkeypatch.setattr(cm, "_ensure_env_loaded", lambda: pytest.fail("unexpected file lookup"))
    monkeypatch.setattr(cm, "_resolve_api_key", resolve_key)
    monkeypatch.setattr(cm, "_make_hosted_http_client", http_factory)
    monkeypatch.setattr(cm, "_HostedAsyncOpenAI", client_ctor)

    for explicit in (
        None,
        "",
        "   ",
        "https://user:secret@api.groq.com/openai/v1",
        "https://api.groq.com/openai/v1?token=secret",
    ):
        with pytest.raises(ValueError) as exc_info:
            cm.make_client(base_url=explicit)
        assert str(exc_info.value) == HOSTED_URL_ERROR
        assert "secret" not in str(exc_info.value)

    resolve_key.assert_not_called()
    http_factory.assert_not_called()
    client_ctor.assert_not_called()


def test_file_key_scope_exact_path_idempotent_double_slash_and_no_broadening(env_repo) -> None:
    env_repo("dbl", root="LLM_BASE_URL=https://custom.example/v1//\nLLM_API_KEY=dbl-key\n")
    assert cm.make_client(base_url="https://custom.example/v1//").api_key == "dbl-key"
    assert cm.make_client(base_url="HTTPS://CUSTOM.EXAMPLE/v1//").api_key == "dbl-key"
    for non_matching in (
        "https://custom.example/v1",
        "https://custom.example/v1/",
        "https://custom.example/v1///",
    ):
        assert cm.make_client(base_url=non_matching).api_key == "not-set"

    env_repo("single", root="LLM_BASE_URL=https://custom.example/v1\nLLM_API_KEY=single-key\n")
    assert cm.make_client(base_url="https://custom.example/v1").api_key == "single-key"
    assert cm.make_client(base_url="https://custom.example/v1/").api_key == "single-key"
    assert cm.make_client(base_url="HTTPS://CUSTOM.EXAMPLE/v1/").api_key == "single-key"
    for non_matching in (
        "https://custom.example/v1//",
        "https://custom.example/V1",
        "https://custom.example:443/v1",
        "https://custom.example/v1/./",
        "https://custom.example/v1/.",
    ):
        assert cm.make_client(base_url=non_matching).api_key == "not-set"

    env_repo(
        "contradict",
        root=(
            "LLM_BASE_URL=https://custom.example/v1\n"
            "GROQ_BASE_URL=https://custom.example/v1//\n"
            "LLM_API_KEY=drop-key\n"
        ),
    )
    assert cm.make_client(base_url="https://custom.example/v1").api_key == "not-set"
    assert cm.make_client(base_url="https://custom.example/v1//").api_key == "not-set"

    env_repo("root", root="LLM_BASE_URL=https://root.example\nLLM_API_KEY=root-key\n")
    assert cm.make_client(base_url="https://root.example").api_key == "root-key"
    assert cm.make_client(base_url="https://root.example/").api_key == "root-key"
    assert cm.make_client(base_url="https://root.example//").api_key == "not-set"


def test_cold_imports_and_cli_status_defer_openai_sdk(tmp_path: Path) -> None:
    """Cold imports of app.llm modules and CLI status avoid eager openai SDK loading."""
    import json
    import subprocess
    import sys

    backend_dir = Path(__file__).resolve().parents[2]
    script = (
        "import contextlib, importlib, io, json, os, sys\n"
        "_BLOCKED = {\n"
        "    'socket.connect', 'socket.bind', 'socket.getaddrinfo', 'socket.getnameinfo',\n"
        "    'socket.gethostbyname', 'socket.gethostbyaddr', 'socket.sendto', 'socket.sendmsg',\n"
        "    'subprocess.Popen', 'os.posix_spawn', 'os.system', 'os.exec', 'os.fork',\n"
        "}\n"
        "def _guard(event, args):\n"
        "    if event in _BLOCKED:\n"
        "        raise RuntimeError(f'blocked audit event: {event}')\n"
        "    if event == 'open' and isinstance(args[0], (str, bytes, os.PathLike)):\n"
        "        name = os.path.basename(os.fsdecode(args[0]))\n"
        "        if name == '.env' or name.startswith('.env.'):\n"
        "            raise RuntimeError(f'blocked dotenv open: {name}')\n"
        "sys.addaudithook(_guard)\n"
        "before = dict(os.environ)\n"
        "mods = ['app.llm.client', 'app.llm.provider_gateway', 'app.llm.orchestrator', "
        "'app.llm.litert', 'app.cli.status', 'app.cli.chat']\n"
        "[importlib.import_module(m) for m in mods]\n"
        "from app.llm import client as llm_client\n"
        "after_import = {\n"
        "    'openai': 'openai' in sys.modules,\n"
        "    'httpx': 'httpx' in sys.modules,\n"
        "    'env_loaded': llm_client._env_loaded,\n"
        "}\n"
        "llm_client._env_loaded = True\n"
        "from app.cli import status\n"
        "buf = io.StringIO()\n"
        "with contextlib.redirect_stdout(buf):\n"
        "    rc = status.main([])\n"
        "print(json.dumps({\n"
        "    'rc': rc,\n"
        "    'after_import': after_import,\n"
        "    'status_openai': 'openai' in sys.modules,\n"
        "    'env_mutated': dict(os.environ) != before,\n"
        "    'status_out': json.loads(buf.getvalue()),\n"
        "}))\n"
    )
    env = {
        "HOME": str(tmp_path),
        "TMPDIR": str(tmp_path),
        "PATH": "/usr/bin:/bin",
        "PYTHONPATH": str(backend_dir),
        "TTI_APP_STATE_PATH": str(tmp_path / "state.sqlite"),
        "TTI_DB_PATH": str(tmp_path / "health.duckdb"),
        "TTI_LOCAL_AUTOSTART": "0",
        "TTI_LOCAL_STOP_ON_EXIT": "0",
        "LITERT_BASE_URL": "http://127.0.0.1:9/v1",
        "LITERT_MODEL": "synthetic-local",
    }
    proc = subprocess.run(  # noqa: S603
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        check=True,
        cwd=tmp_path,
        env=env,
        timeout=20,
    )
    result = json.loads(proc.stdout)
    assert result["rc"] == 0
    assert result["after_import"] == {"openai": False, "httpx": False, "env_loaded": False}
    assert result["status_openai"] is False
    assert result["env_mutated"] is False
    assert result["status_out"]["readiness"] == "no_active_import"
    assert result["status_out"]["litert"]["model"] == "synthetic-local"


def test_lazy_sdk_client_attribute_exposure_and_unknown_attr() -> None:
    """Lazy module attributes expose ordinary static SDK subclasses and reject unknown names."""
    import openai

    from app.llm import _sdk_clients
    from app.llm import provider_gateway as pg

    assert cm._HostedAsyncOpenAI is _sdk_clients.HostedAsyncOpenAI
    assert issubclass(cm._HostedAsyncOpenAI, openai.AsyncOpenAI)
    assert pg._LocalAsyncOpenAI is _sdk_clients.LocalAsyncOpenAI
    assert issubclass(pg._LocalAsyncOpenAI, openai.AsyncOpenAI)
    missing = "_NonExistentSdkAttr"
    with pytest.raises(AttributeError):
        getattr(cm, missing)
    with pytest.raises(AttributeError):
        getattr(pg, missing)


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("https://api.groq.com/openai/v1", True),
        ("HTTPS://API.GROQ.COM/openai/v1/", True),
        ("https://api.groq.com:443/openai/v1", True),
        ("https://api.groq.com:8443/custom/v2", True),
        ("https://api.groq.com./openai/v1", True),
        ("  https://api.groq.com/other/path  ", True),
        ("http://api.groq.com/v1", True),
        ("https://sub.api.groq.com/openai/v1", False),
        ("https://api.groq.com.example/openai/v1", False),
        ("https://my-api.groq.com/openai/v1", False),
        ("https://proxy.example/api.groq.com/openai/v1", False),
        ("https://custom.example/v1", False),
        ("https://user:secret@api.groq.com/openai/v1", False),
        ("ftp://api.groq.com/openai/v1", False),
        ("", False),
    ],
)
def test_builtin_groq_host_matching_is_exact(url: str, expected: bool) -> None:
    assert cm.is_builtin_groq_url(url) is expected


@pytest.mark.parametrize(
    "bad_key",
    [None, "", "   ", "not-set", "NOT-SET", "  Not-Set  ", "bad\nkey", "bad\x07key", "\t"],
)
def test_make_client_blocks_builtin_groq_missing_or_unusable_key_before_sdk(
    monkeypatch: pytest.MonkeyPatch, env_repo, bad_key: str | None
) -> None:
    http_factory = Mock(side_effect=AssertionError("http client must not be built"))
    client_ctor = Mock(side_effect=AssertionError("OpenAI client must not be built"))
    monkeypatch.setattr(cm, "_make_hosted_http_client", http_factory)
    monkeypatch.setattr(cm, "_HostedAsyncOpenAI", client_ctor)
    if bad_key is not None:
        monkeypatch.setenv("LLM_API_KEY", bad_key)
    for groq_url in (
        None,
        "https://api.groq.com/openai/v1",
        "HTTPS://API.GROQ.COM/openai/v1/",
        "https://api.groq.com:443/openai/v1",
        "https://api.groq.com./openai/v1",
        "https://api.groq.com/other/path",
    ):
        with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
            cm.make_client(base_url=groq_url)
    if bad_key is not None and bad_key.strip(" "):
        monkeypatch.setenv("LLM_API_KEY", "valid-env-key")
        with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
            cm.make_client(base_url=cm.DEFAULT_GROQ_BASE_URL, api_key=bad_key)
    http_factory.assert_not_called()
    client_ctor.assert_not_called()


def test_builtin_groq_variants_enforce_file_key_scope_and_allow_custom_keyless(
    monkeypatch: pytest.MonkeyPatch, env_repo
) -> None:
    env_repo(root="LLM_API_KEY=scoped-groq-key\n")
    assert cm.make_client(base_url="HTTPS://API.GROQ.COM/openai/v1/").api_key == "scoped-groq-key"
    for scoped_mismatch in (
        "https://api.groq.com:443/openai/v1",
        "https://api.groq.com./openai/v1",
        "https://api.groq.com/other/path",
    ):
        assert cm.hosted_missing_api_key(scoped_mismatch) is True
        with pytest.raises(cm.MissingApiKeyError, match=re.escape(cm.GROQ_API_KEY_ERROR)):
            cm.make_client(base_url=scoped_mismatch)

    for lookalike in (
        "https://api.groq.com.example/openai/v1",
        "https://proxy.example/api.groq.com/openai/v1",
    ):
        assert cm.hosted_missing_api_key(lookalike) is False
        assert cm.make_client(base_url=lookalike).api_key == "not-set"

    monkeypatch.setenv("GROQ_API_KEY", "proc-groq-key")
    assert cm.make_client(base_url="https://api.groq.com:443/openai/v1").api_key == "proc-groq-key"
    assert cm.make_client(base_url="https://api.groq.com./openai/v1").api_key == "proc-groq-key"
