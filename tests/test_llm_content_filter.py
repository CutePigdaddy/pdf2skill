"""Mapping of upstream safety/content-filter refusals (HTTP 400) to LLM_CONTENT_FILTER.

Covers both the proxy used by the browser SDK and the Python LLM client:
Qoder Teams returns ``{"error": {"message": "Qoder Teams: Session blocked
(HTTP 400, content_filter) ..."}}``, which must not surface as a generic
retryable-looking HTTP error.
"""

import json
import sys
from pathlib import Path

import pytest
import requests
from fastapi import HTTPException

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT / "frontend"))
sys.path.insert(0, str(PROJECT_ROOT))

import proxy_server as proxy  # noqa: E402
import utils.llm_client as llm_module  # noqa: E402

QODER_FILTER_BODY = (
    '{"error":{"code":null,"message":"Qoder Teams: Session blocked (HTTP 400, content_filter)\\n'
    'magpie: deepseek-flash refused this request (safety filter: content_filter) via Qoder Teams"}}'
)
QODER_SENSITIVE_502_BODY = (
    '{"error":{"message":"Qoder Teams: Error in upstream response: '
    'input new_sensitive (1026) (HTTP 502)","type":"qoder_error","code":502}}'
)


class FakeResponse:
    def __init__(self, status_code, text="", payload=None):
        self.status_code = status_code
        self.text = text
        self._payload = payload

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(
                f"HTTP {self.status_code}", response=self
            )


class TestProxyMapping:
    def test_content_filter_400_maps_to_dedicated_code(self):
        envelope = proxy._map_llm_http_error(
            "qoder", "qoder-team/deepseek-flash", 400, QODER_FILTER_BODY
        )
        assert envelope["ok"] is False
        assert envelope["error"]["code"] == "LLM_CONTENT_FILTER"
        assert "安全过滤" in envelope["error"]["message"]
        assert envelope["error"]["advice"]

    def test_generic_400_stays_http_error(self):
        envelope = proxy._map_llm_http_error(
            "qoder", "m", 400, '{"error":{"message":"invalid parameter"}}'
        )
        assert envelope["error"]["code"] == "LLM_HTTP_ERROR"

    def test_echoed_prompt_mentioning_phrases_is_not_content_filter(self):
        body = (
            '{"error":{"message":"invalid parameter: prompt mentions '
            'content filter and safety system discussion"}}'
        )
        envelope = proxy._map_llm_http_error("qoder", "m", 400, body)
        assert envelope["error"]["code"] == "LLM_HTTP_ERROR"

    def test_safety_system_phrase_alone_is_not_content_filter(self):
        body = '{"error":{"message":"your safety system is misconfigured"}}'
        envelope = proxy._map_llm_http_error("qoder", "m", 400, body)
        assert envelope["error"]["code"] == "LLM_HTTP_ERROR"

    def test_structured_content_filter_code_is_matched(self):
        body = '{"error":{"code":"content_filter","message":"blocked"}}'
        envelope = proxy._map_llm_http_error("qoder", "m", 400, body)
        assert envelope["error"]["code"] == "LLM_CONTENT_FILTER"

    def test_refusal_phrase_without_underscore_is_matched(self):
        body = '{"error":{"message":"Request blocked by the content filter"}}'
        envelope = proxy._map_llm_http_error("qoder", "m", 400, body)
        assert envelope["error"]["code"] == "LLM_CONTENT_FILTER"

    def test_llm_chat_surfaces_200_wrapped_content_filter(self, monkeypatch):
        monkeypatch.setattr(
            proxy, "_resolve_provider", lambda provider: ("https://api.example.test/v1", "sk-test", {})
        )
        monkeypatch.setattr(proxy, "_load_settings", lambda: {"llm": {"timeout": 10, "max_retries": 3}})
        calls = []
        payload = json.loads(QODER_FILTER_BODY)

        def fake_post(url, headers=None, json=None, timeout=None):
            calls.append(1)
            return FakeResponse(200, text=QODER_FILTER_BODY, payload=payload)

        monkeypatch.setattr(proxy.requests, "post", fake_post)

        with pytest.raises(HTTPException) as exc_info:
            proxy.llm_chat(
                {
                    "provider": "qoder",
                    "model": "qoder-team/deepseek-flash",
                    "messages": [{"role": "user", "content": "hi"}],
                }
            )

        assert exc_info.value.detail["error"]["code"] == "LLM_CONTENT_FILTER"
        assert len(calls) == 1

    def test_proxy_and_client_share_content_filter_detection(self):
        assert proxy.is_content_filter_error is llm_module.is_content_filter_error

    def test_502_new_sensitive_maps_to_content_filter(self):
        envelope = proxy._map_llm_http_error("qoder", "m", 502, QODER_SENSITIVE_502_BODY)
        assert envelope["error"]["code"] == "LLM_CONTENT_FILTER"
        assert "502" in envelope["error"]["message"]

    def test_llm_chat_retries_transient_502_new_sensitive_then_succeeds(self, monkeypatch):
        monkeypatch.setattr(
            proxy, "_resolve_provider", lambda provider: ("https://api.example.test/v1", "sk-test", {})
        )
        monkeypatch.setattr(proxy, "_load_settings", lambda: {"llm": {"timeout": 10, "max_retries": 3}})
        monkeypatch.setattr(proxy.time, "sleep", lambda *_: None)
        calls = []
        ok_payload = {"choices": [{"message": {"content": "ok"}}]}
        ok_text = json.dumps(ok_payload)

        def fake_post(url, headers=None, json=None, timeout=None):
            calls.append(1)
            if len(calls) == 1:
                return FakeResponse(502, text=QODER_SENSITIVE_502_BODY)
            return FakeResponse(200, text=ok_text, payload=ok_payload)

        monkeypatch.setattr(proxy.requests, "post", fake_post)

        result = proxy.llm_chat(
            {
                "provider": "qoder",
                "model": "qoder-team/deepseek-flash",
                "messages": [{"role": "user", "content": "hi"}],
            }
        )

        assert result == {"ok": True, "body": ok_payload}
        assert len(calls) == 2

    def test_llm_chat_persistent_502_new_sensitive_surfaces_content_filter(self, monkeypatch):
        monkeypatch.setattr(
            proxy, "_resolve_provider", lambda provider: ("https://api.example.test/v1", "sk-test", {})
        )
        monkeypatch.setattr(proxy, "_load_settings", lambda: {"llm": {"timeout": 10, "max_retries": 1}})
        calls = []

        def fake_post(url, headers=None, json=None, timeout=None):
            calls.append(1)
            return FakeResponse(502, text=QODER_SENSITIVE_502_BODY)

        monkeypatch.setattr(proxy.requests, "post", fake_post)

        with pytest.raises(HTTPException) as exc_info:
            proxy.llm_chat(
                {
                    "provider": "qoder",
                    "model": "qoder-team/deepseek-flash",
                    "messages": [{"role": "user", "content": "hi"}],
                }
            )

        assert exc_info.value.detail["error"]["code"] == "LLM_CONTENT_FILTER"
        assert "502" in exc_info.value.detail["error"]["message"]
        assert len(calls) == 1

    def test_llm_chat_surfaces_content_filter_without_retry(self, monkeypatch):
        monkeypatch.setattr(
            proxy, "_resolve_provider", lambda provider: ("https://api.example.test/v1", "sk-test", {})
        )
        monkeypatch.setattr(proxy, "_load_settings", lambda: {"llm": {"timeout": 10, "max_retries": 3}})
        calls = []

        def fake_post(url, headers=None, json=None, timeout=None):
            calls.append(1)
            return FakeResponse(400, text=QODER_FILTER_BODY)

        monkeypatch.setattr(proxy.requests, "post", fake_post)

        with pytest.raises(HTTPException) as exc_info:
            proxy.llm_chat(
                {
                    "provider": "qoder",
                    "model": "qoder-team/deepseek-flash",
                    "messages": [{"role": "user", "content": "hi"}],
                }
            )

        assert exc_info.value.detail["error"]["code"] == "LLM_CONTENT_FILTER"
        assert len(calls) == 1


@pytest.fixture
def llm_client_env(monkeypatch):
    config = {
        "llm": {
            "timeout": 10,
            "providers": {
                "test-provider": {
                    "base_url": "https://api.example.test/v1",
                    "api_key_env": "TEST_PROVIDER_API_KEY",
                    "peeling_model": "peel-model",
                }
            },
            "routers": {"peeling_provider": "test-provider"},
        },
        "pdf": {"request_interval": 0},
    }
    monkeypatch.setattr(llm_module.config, "_config", config)
    monkeypatch.setenv("TEST_PROVIDER_API_KEY", "sk-test")
    for var in (
        "PEELING_MODEL",
        "PEELING_PROVIDER",
        "PEELING_MAX_TOKENS",
        "PEELING_REASONING_EFFORT",
        "LLM_PROVIDER",
        "REQUEST_INTERVAL",
    ):
        monkeypatch.delenv(var, raising=False)
    return config


def test_python_client_surfaces_content_filter(llm_client_env, monkeypatch):
    from utils.llm_client import LLMContentFilterError

    calls = []

    def fake_post(url, headers=None, json=None, timeout=None):
        calls.append(1)
        return FakeResponse(400, text=QODER_FILTER_BODY)

    monkeypatch.setattr(llm_module.requests, "post", fake_post)

    client = llm_module.LLMClient(stage="peeling")
    with pytest.raises(LLMContentFilterError, match="安全过滤"):
        client.chat("hi")
    assert len(calls) == 1
    assert issubclass(LLMContentFilterError, ValueError)


def test_python_client_surfaces_200_wrapped_content_filter(llm_client_env, monkeypatch):
    from utils.llm_client import LLMContentFilterError

    calls = []
    payload = json.loads(QODER_FILTER_BODY)

    def fake_post(url, headers=None, json=None, timeout=None):
        calls.append(1)
        return FakeResponse(200, text=QODER_FILTER_BODY, payload=payload)

    monkeypatch.setattr(llm_module.requests, "post", fake_post)

    client = llm_module.LLMClient(stage="peeling")
    with pytest.raises(LLMContentFilterError, match="安全过滤"):
        client.chat("hi")
    assert len(calls) == 1


def test_retry_session_keeps_502_new_sensitive_retryable():
    from utils.retry_client import ServerError, _raise_for_status

    with pytest.raises(ServerError):
        _raise_for_status(FakeResponse(502, text=QODER_SENSITIVE_502_BODY))


def test_python_client_retries_transient_502_new_sensitive_then_succeeds(
    llm_client_env, monkeypatch
):
    monkeypatch.setattr("time.sleep", lambda *_: None)
    calls = []
    ok_payload = {"choices": [{"message": {"content": "ok"}}]}
    ok_text = json.dumps(ok_payload)

    def fake_post(url, headers=None, json=None, timeout=None):
        calls.append(1)
        if len(calls) == 1:
            return FakeResponse(502, text=QODER_SENSITIVE_502_BODY)
        return FakeResponse(200, text=ok_text, payload=ok_payload)

    monkeypatch.setattr(llm_module.requests, "post", fake_post)

    client = llm_module.LLMClient(stage="peeling")
    assert client.chat("hi") == "ok"
    assert len(calls) == 2


def test_python_client_persistent_502_new_sensitive_raises_content_filter(
    llm_client_env, monkeypatch
):
    from utils.llm_client import LLMContentFilterError

    monkeypatch.setattr("time.sleep", lambda *_: None)
    calls = []

    def fake_post(url, headers=None, json=None, timeout=None):
        calls.append(1)
        return FakeResponse(502, text=QODER_SENSITIVE_502_BODY)

    monkeypatch.setattr(llm_module.requests, "post", fake_post)

    client = llm_module.LLMClient(stage="peeling")
    with pytest.raises(LLMContentFilterError, match="安全过滤"):
        client.chat("hi")
    assert len(calls) >= 2


def test_python_client_generic_400_is_plain_value_error(llm_client_env, monkeypatch):
    from utils.llm_client import LLMContentFilterError

    calls = []

    def fake_post(url, headers=None, json=None, timeout=None):
        calls.append(1)
        return FakeResponse(400, text='{"error":{"message":"invalid parameter"}}')

    monkeypatch.setattr(llm_module.requests, "post", fake_post)

    client = llm_module.LLMClient(stage="peeling")
    with pytest.raises(ValueError) as exc_info:
        client.chat("hi")
    assert not isinstance(exc_info.value, LLMContentFilterError)
    assert len(calls) == 1


def test_llm_chunker_propagates_content_filter_without_retry(monkeypatch, tmp_path):
    from core.llm_chunker import LLMChunker
    from utils.llm_client import LLMContentFilterError

    calls = []

    class FilterLLM:
        def chat(self, prompt, is_json=False):
            calls.append(prompt)
            raise LLMContentFilterError("安全过滤")

    monkeypatch.setattr("core.llm_chunker.LLMClient", lambda stage: FilterLLM())
    md = tmp_path / "full.md"
    md.write_text("# Book\n\ncontent\n", encoding="utf-8")
    chunker = LLMChunker()
    with pytest.raises(LLMContentFilterError):
        chunker.split(md)
    assert len(calls) == 1
