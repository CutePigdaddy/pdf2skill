"""Regression tests for pipeline checkpoint/resume invariants in main.py.

A fallback Stage 2 run never checkpoints, but Stage 3 may still checkpoint a
tree built from those fallback chunks. That tree must not outlive Stage 2, and
a Stage 3 rebuild must drop Stage 4's id-keyed summaries.
"""
import hashlib
import io
from pathlib import Path

import pytest
from PyPDF2 import PdfWriter

from main import run_pipeline
from utils.checkpoint import CheckpointManager


def make_pdf_bytes(title: str) -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=72, height=72)
    writer.add_metadata({"/Title": title})
    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


class FakeChunker:
    def split(self, md_file):
        return {"fallback": False}

    def extract_chunks(self, split_data):
        return [{"start_line": 1, "end_line": 2, "content": "x", "is_atomic": False}]


class FakeProcessor:
    def process(self, pdf_file, out_dir):
        md_file = Path(out_dir) / "full.md"
        md_file.write_text("# Book\n", encoding="utf-8")
        return md_file


class FakeRoot:
    def to_dict(self):
        return {"id": "master", "title": "Document", "parent_path": [], "content": "", "children": []}


class FakeMerger:
    instances = []

    def __init__(self, cache_dir=None):
        self.cache_dir = Path(cache_dir) if cache_dir is not None else None
        self.peel_errors = 0
        self.cache_hits = 0
        self.cache_writes = 0
        self.build_calls = 0
        FakeMerger.instances.append(self)

    def save_original_chunks(self, out_dir, chunks):
        pass

    def build_and_merge(self, chunks):
        self.build_calls += 1
        return FakeRoot()

    def save_results(self, out_dir, root):
        pass


class FakeSkillEngine:
    def __init__(self, out_dir):
        self.out_dir = Path(out_dir)

    def generate(self, root, book_title):
        pass


_INFER_INPUT = object()


def seed_checkpoint(out_dir, completed, data, input_path=_INFER_INPUT):
    if input_path is _INFER_INPUT:
        candidate = out_dir.parent / "book.pdf"
        input_path = candidate if candidate.exists() else None
    cp = CheckpointManager(out_dir)
    cp.state["completed_stages"] = completed
    cp.state["data"] = data
    if input_path is not None:
        content = Path(input_path).read_bytes()
        cp.state["input"] = {
            "kind": "pdf",
            "name": Path(input_path).name,
            "sha256": hashlib.sha256(content).hexdigest(),
        }
    cp.save()


def prepare(monkeypatch, tmp_path):
    FakeMerger.instances = []
    monkeypatch.setattr("main.PDFProcessor", FakeProcessor)
    monkeypatch.setattr("main.LLMChunker", FakeChunker)
    monkeypatch.setattr("main.TreeMerger", FakeMerger)
    monkeypatch.setattr("main.SkillEngine", FakeSkillEngine)
    out_dir = tmp_path / "outputs"
    out_dir.mkdir()
    (out_dir / "full.md").write_text("# Book\n", encoding="utf-8")
    (tmp_path / "book.pdf").write_bytes(make_pdf_bytes("fixture"))
    return out_dir


def test_missing_input_does_not_clear_existing_artifacts(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    seed_checkpoint(
        out_dir,
        ["pdf_conversion"],
        {"pdf_conversion": {"md_file": str(out_dir / "full.md")}},
    )
    checkpoint_before = (out_dir / ".checkpoint.json").read_bytes()

    with pytest.raises(ValueError, match="不存在"):
        run_pipeline(str(tmp_path / "missing.pdf"), str(out_dir), restart=True)

    assert (out_dir / "full.md").exists()
    assert (out_dir / ".checkpoint.json").read_bytes() == checkpoint_before


def test_changed_input_is_rejected_without_modifying_existing_job(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    pdf_path = tmp_path / "book.pdf"
    pdf_path.write_bytes(make_pdf_bytes("original"))
    seed_checkpoint(
        out_dir,
        ["pdf_conversion"],
        {"pdf_conversion": {"md_file": str(out_dir / "full.md")}},
        input_path=pdf_path,
    )
    checkpoint_before = (out_dir / ".checkpoint.json").read_bytes()
    full_md_before = (out_dir / "full.md").read_bytes()

    pdf_path.write_bytes(make_pdf_bytes("changed"))

    with pytest.raises(ValueError, match="不匹配"):
        run_pipeline(str(pdf_path), str(out_dir))

    assert (out_dir / ".checkpoint.json").read_bytes() == checkpoint_before
    assert (out_dir / "full.md").read_bytes() == full_md_before


def test_legacy_artifacts_without_checkpoint_require_restart(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    pdf_path = tmp_path / "book.pdf"

    with pytest.raises(ValueError, match="缺少输入指纹"):
        run_pipeline(str(pdf_path), str(out_dir))

    assert (out_dir / "full.md").exists()


def test_corrupt_pdf_with_header_is_rejected_before_restart(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    pdf_path = tmp_path / "book.pdf"
    seed_checkpoint(
        out_dir,
        ["pdf_conversion"],
        {"pdf_conversion": {"md_file": str(out_dir / "full.md")}},
        input_path=pdf_path,
    )
    checkpoint_before = (out_dir / ".checkpoint.json").read_bytes()

    pdf_path.write_bytes(b"%PDF-1.7\ncorrupt body")

    with pytest.raises(ValueError, match="损坏|无法解析"):
        run_pipeline(str(pdf_path), str(out_dir), restart=True)

    assert (out_dir / ".checkpoint.json").read_bytes() == checkpoint_before
    assert (out_dir / "full.md").exists()


def test_invalid_utf8_markdown_is_rejected(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    (out_dir / "full.md").unlink()
    markdown_path = tmp_path / "book.md"
    markdown_path.write_bytes(b"\xff\xfe\x00invalid")

    with pytest.raises(ValueError, match="UTF-8"):
        run_pipeline(str(markdown_path), str(out_dir))

    assert not (out_dir / ".checkpoint.json").exists()


def test_invalid_pdf_is_rejected_before_restart(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    pdf_path = tmp_path / "book.pdf"
    pdf_path.write_bytes(make_pdf_bytes("valid"))
    seed_checkpoint(
        out_dir,
        ["pdf_conversion"],
        {"pdf_conversion": {"md_file": str(out_dir / "full.md")}},
        input_path=pdf_path,
    )
    checkpoint_before = (out_dir / ".checkpoint.json").read_bytes()

    pdf_path.write_bytes(b"not a pdf")

    with pytest.raises(ValueError, match="PDF"):
        run_pipeline(str(pdf_path), str(out_dir), restart=True)

    assert (out_dir / ".checkpoint.json").read_bytes() == checkpoint_before
    assert (out_dir / "full.md").exists()


def test_markdown_input_is_checkpointed_without_pdf_conversion(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    (out_dir / "full.md").unlink()
    markdown_path = tmp_path / "book.md"
    markdown_path.write_text("# Markdown Book\n\n## Chapter\n\nBody\n", encoding="utf-8")

    run_pipeline(str(markdown_path), str(out_dir))

    checkpoint = CheckpointManager(out_dir)
    assert checkpoint.get_stage_data("pdf_conversion") == {
        "md_file": str(markdown_path)
    }
    assert not (out_dir / "full.md").exists()


def test_legacy_checkpoint_without_fingerprint_requires_restart(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    pdf_path = tmp_path / "book.pdf"
    pdf_path.write_bytes(make_pdf_bytes("legacy"))
    seed_checkpoint(
        out_dir,
        ["pdf_conversion"],
        {"pdf_conversion": {"md_file": str(out_dir / "full.md")}},
        input_path=None,
    )
    checkpoint_before = (out_dir / ".checkpoint.json").read_bytes()

    with pytest.raises(ValueError, match="缺少输入指纹"):
        run_pipeline(str(pdf_path), str(out_dir))

    assert (out_dir / ".checkpoint.json").read_bytes() == checkpoint_before
    assert (out_dir / "full.md").exists()


def test_fresh_run_records_input_fingerprint(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    (out_dir / "full.md").unlink()
    pdf_bytes = make_pdf_bytes("fresh")
    pdf_path = tmp_path / "book.pdf"
    pdf_path.write_bytes(pdf_bytes)

    run_pipeline(str(pdf_path), str(out_dir))

    checkpoint = CheckpointManager(out_dir)
    assert checkpoint.get_input_identity() == {
        "kind": "pdf",
        "name": "book.pdf",
        "sha256": hashlib.sha256(pdf_bytes).hexdigest(),
    }


def test_restart_with_changed_input_updates_fingerprint(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    pdf_path = tmp_path / "book.pdf"
    pdf_path.write_bytes(make_pdf_bytes("original"))
    seed_checkpoint(
        out_dir,
        ["pdf_conversion"],
        {"pdf_conversion": {"md_file": str(out_dir / "full.md")}},
        input_path=pdf_path,
    )

    changed = make_pdf_bytes("changed")
    pdf_path.write_bytes(changed)
    run_pipeline(str(pdf_path), str(out_dir), restart=True)

    checkpoint = CheckpointManager(out_dir)
    assert checkpoint.get_input_identity() == {
        "kind": "pdf",
        "name": "book.pdf",
        "sha256": hashlib.sha256(changed).hexdigest(),
    }


def test_stage2_fallback_tree_checkpoint_is_reset_on_next_run(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    seed_checkpoint(
        out_dir,
        ["pdf_conversion", "tree_merging"],
        {
            "pdf_conversion": {"md_file": str(out_dir / "full.md")},
            "tree_merging": {"master_root": {}},
        },
    )

    run_pipeline(str(tmp_path / "book.pdf"), str(out_dir))

    assert FakeMerger.instances[0].build_calls == 1
    cp = CheckpointManager(out_dir)
    assert cp.is_stage_completed("llm_chunking")
    assert cp.is_stage_completed("tree_merging")


def test_malformed_checkpoint_shape_is_reset(tmp_path):
    out_dir = tmp_path / "job"
    out_dir.mkdir()
    (out_dir / ".checkpoint.json").write_text(
        '{"version": 1, "completed_stages": null}', encoding="utf-8"
    )

    cp = CheckpointManager(out_dir)
    assert not cp.is_stage_completed("pdf_conversion")

    cp.mark_stage_completed("pdf_conversion")
    assert CheckpointManager(out_dir).is_stage_completed("pdf_conversion")


def test_stage3_rebuild_drops_stale_skill_checkpoint(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    seed_checkpoint(
        out_dir,
        ["pdf_conversion", "llm_chunking"],
        {
            "pdf_conversion": {"md_file": str(out_dir / "full.md")},
            "llm_chunking": {"base_chunks": []},
        },
    )
    skill_dir = out_dir / "generated_skills"
    skill_dir.mkdir()
    stale = skill_dir / ".checkpoint.json"
    stale.write_text("{}", encoding="utf-8")

    run_pipeline(str(tmp_path / "book.pdf"), str(out_dir))

    assert FakeMerger.instances[0].build_calls == 1
    assert not stale.exists()


def seed_peel_cache(out_dir):
    cache_dir = out_dir / "peeling_cache"
    cache_dir.mkdir(exist_ok=True)
    (cache_dir / "entry.json").write_text("{}", encoding="utf-8")
    return cache_dir


def _seed_pdf_and_chunking(out_dir):
    seed_checkpoint(
        out_dir,
        ["pdf_conversion", "llm_chunking"],
        {
            "pdf_conversion": {"md_file": str(out_dir / "full.md")},
            "llm_chunking": {"base_chunks": []},
        },
    )


def test_merger_receives_peeling_cache_dir(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    _seed_pdf_and_chunking(out_dir)

    run_pipeline(str(tmp_path / "book.pdf"), str(out_dir))

    assert FakeMerger.instances[0].cache_dir == out_dir / "peeling_cache"


def test_restart_clears_peeling_cache(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    cache_dir = seed_peel_cache(out_dir)

    run_pipeline(str(tmp_path / "book.pdf"), str(out_dir), restart=True)

    assert not cache_dir.exists()


def test_from_stage_pdf_conversion_clears_peeling_cache(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    _seed_pdf_and_chunking(out_dir)
    cache_dir = seed_peel_cache(out_dir)

    run_pipeline(
        str(tmp_path / "book.pdf"), str(out_dir), from_stage="pdf_conversion"
    )

    assert not cache_dir.exists()


def test_from_stage_llm_chunking_keeps_peeling_cache(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    _seed_pdf_and_chunking(out_dir)
    cache_dir = seed_peel_cache(out_dir)

    run_pipeline(str(tmp_path / "book.pdf"), str(out_dir), from_stage="llm_chunking")

    assert (cache_dir / "entry.json").exists()


def test_from_stage_tree_merging_keeps_peeling_cache(monkeypatch, tmp_path):
    out_dir = prepare(monkeypatch, tmp_path)
    _seed_pdf_and_chunking(out_dir)
    cache_dir = seed_peel_cache(out_dir)

    run_pipeline(str(tmp_path / "book.pdf"), str(out_dir), from_stage="tree_merging")

    assert (cache_dir / "entry.json").exists()


def test_old_peel_version_tree_checkpoint_is_rebuilt(monkeypatch, tmp_path):
    from core.tree_merger import PEEL_CACHE_VERSION

    out_dir = prepare(monkeypatch, tmp_path)
    seed_checkpoint(
        out_dir,
        ["pdf_conversion", "llm_chunking", "tree_merging"],
        {
            "pdf_conversion": {"md_file": str(out_dir / "full.md")},
            "llm_chunking": {"base_chunks": []},
            "tree_merging": {
                "master_root": {"id": "master", "title": "Stale Root", "parent_path": [], "children": []},
                "peel_cache_version": PEEL_CACHE_VERSION - 1,
            },
        },
    )
    skill_dir = out_dir / "generated_skills"
    skill_dir.mkdir()
    stale = skill_dir / ".checkpoint.json"
    stale.write_text("{}", encoding="utf-8")

    run_pipeline(str(tmp_path / "book.pdf"), str(out_dir))

    assert FakeMerger.instances[0].build_calls == 1
    assert not stale.exists()
    cp = CheckpointManager(out_dir)
    assert cp.get_stage_data("tree_merging")["peel_cache_version"] == PEEL_CACHE_VERSION


def test_legacy_tree_checkpoint_without_peel_version_is_rebuilt(monkeypatch, tmp_path):
    from core.tree_merger import PEEL_CACHE_VERSION

    out_dir = prepare(monkeypatch, tmp_path)
    seed_checkpoint(
        out_dir,
        ["pdf_conversion", "llm_chunking", "tree_merging"],
        {
            "pdf_conversion": {"md_file": str(out_dir / "full.md")},
            "llm_chunking": {"base_chunks": []},
            "tree_merging": {
                "master_root": {"id": "master", "title": "Legacy Root", "parent_path": [], "children": []},
            },
        },
    )

    run_pipeline(str(tmp_path / "book.pdf"), str(out_dir))

    assert FakeMerger.instances[0].build_calls == 1
    cp = CheckpointManager(out_dir)
    assert cp.get_stage_data("tree_merging")["peel_cache_version"] == PEEL_CACHE_VERSION


def test_current_peel_version_tree_checkpoint_is_reused(monkeypatch, tmp_path):
    from core.tree_merger import PEEL_CACHE_VERSION

    out_dir = prepare(monkeypatch, tmp_path)
    seed_checkpoint(
        out_dir,
        ["pdf_conversion", "llm_chunking", "tree_merging"],
        {
            "pdf_conversion": {"md_file": str(out_dir / "full.md")},
            "llm_chunking": {"base_chunks": []},
            "tree_merging": {
                "master_root": {"id": "master", "title": "Document", "parent_path": [], "children": []},
                "peel_cache_version": PEEL_CACHE_VERSION,
            },
        },
    )

    run_pipeline(str(tmp_path / "book.pdf"), str(out_dir))

    assert FakeMerger.instances[0].build_calls == 0
