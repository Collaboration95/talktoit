"""Hosted HTTP destination compatibility and privacy constraints."""

from __future__ import annotations

import pytest

from app.llm.client import DEFAULT_GROQ_BASE_URL
from app.llm.hosted_http import HOSTED_URL_ERROR, safe_hosted_url


@pytest.mark.parametrize(
    "raw",
    [
        DEFAULT_GROQ_BASE_URL,
        f"  {DEFAULT_GROQ_BASE_URL}  ",
        "https://API.GROQ.COM/openai/v1/",
        "https://gateway.example/custom/prefix/v2",
        "http://localhost/v1",
        "http://localhost:8080/openai/v1",
        "http://127.0.0.1:9379/v1",
        "https://192.0.2.10:8443/v1",
        "https://[::1]/v1",
        "http://[::1]:8080/v1",
        "https://[2001:db8::1]:8443/openai/v1/",
        "https://proxy.example:443/model%20path/@v1",
        "http://gateway:11434/v1",
        "HTTP://Example.COM:80/v1",
        "http://local_llm:8080/openai/v1",
        "https://gateway.example./v1",
        "https://täst.example/日/v1",
        "https://xn--tst-qla.example/v1",
        "https://api.example:0443/v1",
    ],
)
def test_safe_hosted_url_accepts_valid_destinations(raw: str) -> None:
    assert safe_hosted_url(raw) == raw.strip(" ")


@pytest.mark.parametrize(
    "bad",
    [
        None,
        123,
        "",
        "   ",
        "https://@api.example.test/v1",
        "https://:@api.example.test/v1",
        "https://user@api.example.test/v1",
        "https://:secret@api.example.test/v1",
        "https://user:secret@api.example.test/v1",
        "https://api.example.test:/v1",
        "https://api.example.test:0/v1",
        "https://api.example.test:65536/v1",
        "https://api.example.test:+443/v1",
        "https://api.example.test:-80/v1",
        "https://api.example.test:4_43/v1",
        "https://api.example.test:bad/v1",
        "https://api.example.test:80:80/v1",
        "https://[::1/v1",
        "https://::1]/v1",
        "https://[::1]80/v1",
        "https://[]/v1",
        "https://[not-ip]/v1",
        "https://[::1%lo0]/v1",
        "https://[2001:db8::1%25eth0]/v1",
        "https://[127.0.0.1]/v1",
        "https://[::]/v1",
        "https://api.example.test/v1%2",
        "https://api.example.test/v1%ZZ",
        "https://api.example.test/v1%",
        "ftp://api.example.test/v1",
        "file:///etc/passwd",
        "http:api.example.test/v1",
        "//api.example.test/v1",
        "api.example.test/v1",
        "https://api.example.test/v1?token=secret",
        "https://api.example.test/v1?",
        "https://api.example.test/v1#frag",
        "https://api.example.test/v1#",
        "https://api.example.test/v1;p=1",
        "https://api.example.test\\@evil.example/v1",
        "https://api.example.test/v1\\evil",
        "\nhttps://api.example.test/v1",
        "https://api.example.test/v1\r\n",
        "\thttps://api.example.test/v1",
        "https://api.example.test/v1\t",
        "https://api.example.test/v1\x07",
        "https://api.example.test/v1\x7f",
        "https://api.example.test/v1\x85",
        "\x00https://api.example.test/v1",
        "\u00a0https://api.example.test/v1",
        "\ufeffhttps://api.example.test/v1",
        "https://api.example.test/v1\u2028",
        "https://api.example.test/v1 path",
        "https:///v1",
        "https://./v1",
        "https://../v1",
        "https://-bad.example/v1",
        "https://bad-.example/v1",
        "https://a..b.example/v1",
        "https://xn--.example/v1",
        "https://.example.test/v1",
        "https://example.test../v1",
        "https://0.0.0.0/v1",
        "https://999.999.999.999/v1",
        "https://127.0.0.1.999/v1",
        "https://0177.0.0.1/v1",
        "https://2130706433/v1",
        "https://127.1/v1",
        "https://0x7f000001/v1",
        "https://" + "a" * 64 + ".example/v1",
        "https://" + "a." * 127 + "com/v1",
        pytest.param("https://api.example.test/" + "あ" * 7400, id="oversize-unicode-path"),
        pytest.param("https://api.example.test/" + "あ" * 7278, id="oversize-final-unicode-url"),
        pytest.param("https://api.example.test/" + "a" * 65500, id="oversize-final-ascii-url"),
    ],
)
def test_safe_hosted_url_rejects_malformed_and_unsafe_destinations(bad: object) -> None:
    assert safe_hosted_url(bad) == ""


def test_hosted_url_error_is_actionable_and_credential_free() -> None:
    assert "HTTP(S)" in HOSTED_URL_ERROR
    assert "Settings" in HOSTED_URL_ERROR
    assert "http://" not in HOSTED_URL_ERROR and "https://" not in HOSTED_URL_ERROR
