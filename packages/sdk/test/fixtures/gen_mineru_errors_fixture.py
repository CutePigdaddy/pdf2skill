"""Generate mineru_error_parity.json from the Python reference implementation.

The fixture pins utils/logger.py::MinerUAPIError.ERROR_MAP and
core/pdf_processor.py::_raise_mineru_error routing; tests/test_mineru_errors.py
and packages/sdk/test/mineruErrors.test.ts both replay it so the two languages
cannot drift.

Regenerate from the repo root with:
    python packages/sdk/test/fixtures/gen_mineru_errors_fixture.py
"""

import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
os.chdir(ROOT)
sys.path.insert(0, str(ROOT))

from core.pdf_processor import _raise_mineru_error  # noqa: E402
from utils.logger import (  # noqa: E402
    MinerUAPIError,
    MinerUAuthError,
    MinerUFileError,
    MinerUSizeError,
    MinerUQuotaError,
    MinerUServiceError,
)

FAMILY_BY_CLASS = {
    MinerUAuthError: "MINERU_AUTH",
    MinerUFileError: "MINERU_FILE",
    MinerUSizeError: "MINERU_SIZE",
    MinerUQuotaError: "MINERU_QUOTA",
    MinerUServiceError: "MINERU_SERVICE",
    MinerUAPIError: "MINERU_API",
}


def main() -> None:
    cases = []
    for code in MinerUAPIError.ERROR_MAP:
        try:
            _raise_mineru_error(code, "raw api msg")
        except MinerUAPIError as err:
            cases.append(
                {
                    "code": code,
                    "zh": err.zh_msg,
                    "advice": err.advice,
                    "family": FAMILY_BY_CLASS[type(err)],
                }
            )
        else:
            raise AssertionError(f"{code} did not raise MinerUAPIError")

    out = Path("packages/sdk/test/fixtures/mineru_error_parity.json")
    out.write_text(
        json.dumps({"cases": cases}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"wrote {len(cases)} cases to {out}")


if __name__ == "__main__":
    main()
