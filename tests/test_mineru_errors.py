"""Unit tests for MinerU error-code mapping (no network).

The shared fixture (packages/sdk/test/fixtures/mineru_error_parity.json) is
generated from this Python reference by gen_mineru_errors_fixture.py and is
replayed by the SDK vitest suite, pinning exact family + zh message + advice
parity across both languages.
"""
import json
from pathlib import Path

import pytest

from core.pdf_processor import _raise_mineru_error
from utils.logger import (
    MinerUAPIError,
    MinerUAuthError,
    MinerUFileError,
    MinerUSizeError,
    MinerUQuotaError,
    MinerUServiceError,
)

FIXTURE_PATH = (
    Path(__file__).resolve().parent.parent
    / "packages" / "sdk" / "test" / "fixtures" / "mineru_error_parity.json"
)
FIXTURE = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
CASES = FIXTURE["cases"]

CLASS_BY_FAMILY = {
    "MINERU_AUTH": MinerUAuthError,
    "MINERU_FILE": MinerUFileError,
    "MINERU_SIZE": MinerUSizeError,
    "MINERU_QUOTA": MinerUQuotaError,
    "MINERU_SERVICE": MinerUServiceError,
    "MINERU_API": MinerUAPIError,
}


def test_fixture_covers_every_mapped_code():
    assert {c["code"] for c in CASES} == set(MinerUAPIError.ERROR_MAP)
    assert len(CASES) == len({c["code"] for c in CASES})


@pytest.mark.parametrize("case", CASES, ids=lambda c: c["code"])
def test_error_code_routes_to_family_with_message_and_advice(case):
    expected_cls = CLASS_BY_FAMILY[case["family"]]
    with pytest.raises(expected_cls) as ei:
        _raise_mineru_error(case["code"], "raw api msg")
    err = ei.value
    assert type(err) is expected_cls
    assert err.err_code == case["code"]
    assert err.zh_msg == case["zh"]
    assert err.advice == case["advice"]
    assert "未知错误" not in str(err)


def test_unknown_code_falls_back_to_api_error_with_raw_message():
    with pytest.raises(MinerUAPIError) as ei:
        _raise_mineru_error("ZZZ_UNKNOWN", "raw api msg")
    err = ei.value
    assert type(err) is MinerUAPIError
    assert err.zh_msg == "raw api msg"
    assert err.advice == "请稍后重试或检查配置"


def test_integer_error_code_is_stringified():
    with pytest.raises(MinerUQuotaError) as ei:
        _raise_mineru_error(-60018, "raw")
    assert ei.value.err_code == "-60018"
    assert ei.value.zh_msg == "每日配额已用完"


def test_no_token_routes_to_auth_family():
    with pytest.raises(MinerUAuthError) as ei:
        _raise_mineru_error("-NO_TOKEN", "missing")
    assert ei.value.zh_msg == "API Key 未设置"
