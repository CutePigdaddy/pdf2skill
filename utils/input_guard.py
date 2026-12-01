import codecs
import hashlib
from dataclasses import dataclass
from pathlib import Path

from PyPDF2 import PdfReader


class InputValidationError(ValueError):
    """Raised when a pipeline input cannot be safely accepted."""


class InputMismatchError(InputValidationError):
    """Raised when an existing job belongs to different input content."""


@dataclass(frozen=True)
class InputIdentity:
    path: Path
    kind: str
    name: str
    sha256: str

    def to_metadata(self) -> dict:
        return {"kind": self.kind, "name": self.name, "sha256": self.sha256}


def _infer_kind(path: Path) -> str:
    suffix = path.suffix.lower()
    if suffix == ".pdf":
        return "pdf"
    if suffix in (".md", ".markdown"):
        return "markdown"
    raise InputValidationError(
        f"不支持的输入类型 '{suffix or '(无扩展名)'}'，仅支持 .pdf / .md / .markdown"
    )


def inspect_input(input_path: str | Path, input_kind: str | None = None) -> InputIdentity:
    path = Path(input_path)
    if not path.exists():
        raise InputValidationError(f"输入文件不存在: {path}")
    if not path.is_file():
        raise InputValidationError(f"输入路径不是文件: {path}")

    kind = input_kind or _infer_kind(path)
    if kind not in ("pdf", "markdown"):
        raise InputValidationError(f"未知的输入类型: {kind}")
    digest = hashlib.sha256()
    decoder = codecs.getincrementaldecoder("utf-8")() if kind == "markdown" else None
    prefix = b""
    try:
        with path.open("rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                if not prefix:
                    prefix = chunk[:5]
                    if kind == "pdf" and prefix != b"%PDF-":
                        raise InputValidationError(
                            f"输入文件不是有效的 PDF（缺少 %PDF- 文件头）: {path}"
                        )
                digest.update(chunk)
                if decoder is not None:
                    decoder.decode(chunk)
        if decoder is not None:
            decoder.decode(b"", final=True)
    except OSError as e:
        raise InputValidationError(f"无法读取输入文件: {path}: {e}") from e
    except UnicodeDecodeError as e:
        raise InputValidationError(
            f"Markdown 输入不是有效的 UTF-8 文本: {path}: {e}"
        ) from e
    if kind == "pdf":
        if not prefix:
            raise InputValidationError(f"输入 PDF 文件为空: {path}")
        try:
            reader = PdfReader(str(path))
            if reader.is_encrypted:
                raise InputValidationError(f"输入 PDF 已加密，无法处理: {path}")
            if len(reader.pages) == 0:
                raise InputValidationError(f"输入 PDF 没有可处理的页面: {path}")
        except InputValidationError:
            raise
        except Exception as e:
            raise InputValidationError(f"输入 PDF 已损坏或无法解析: {path}: {e}") from e

    return InputIdentity(
        path=path,
        kind=kind,
        name=path.name,
        sha256=digest.hexdigest(),
    )
