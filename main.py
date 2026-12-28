import argparse
import shutil
import sys
from pathlib import Path

# Add project root to Python path
sys.path.append(str(Path(__file__).parent))

from utils.logger import logger
from utils.llm_client import LLMContentFilterError
from utils.checkpoint import CheckpointManager
from utils.input_guard import InputMismatchError, InputValidationError, inspect_input
from core.pdf_processor import PDFProcessor
from core.llm_chunker import LLMChunker
from core.tree_merger import TreeMerger, ChunkNode, PEEL_CACHE_VERSION
from core.skill_engine import SkillEngine
from core.onboarding import OnboardingWizard


def _clear_skill_checkpoint(out_dir: Path, reason: str):
    """Drop the Stage 4 sub-checkpoint (generated_skills/.checkpoint.json).

    Stage 4 keeps its own checkpoint whose summaries are keyed by
    deterministic chunk ids (chunk_0001, ...). Re-running Stage 2 or 3
    rebuilds the tree with different boundaries under the same ids, so stale
    summaries would silently describe the wrong content in the new run.
    """
    skill_ckpt = out_dir / "generated_skills" / ".checkpoint.json"
    if skill_ckpt.exists():
        skill_ckpt.unlink()
        logger.info(f"{reason}: removed stale generated_skills checkpoint")


def _clear_peeling_cache(out_dir: Path, reason: str):
    """Drop cached peel subtrees when the source markdown is rebuilt."""
    cache_dir = out_dir / "peeling_cache"
    if cache_dir.is_dir():
        shutil.rmtree(cache_dir, ignore_errors=True)
        logger.info(f"{reason}: removed peeling cache")


_EXISTING_ARTIFACTS = (
    ".checkpoint.json",
    "full.md",
    "input.md",
    "full_chunks_original",
    "full_chunks",
    "generated_skills",
    "peeling_cache",
)


def _has_existing_pipeline_artifacts(out_dir: Path) -> bool:
    return any((out_dir / name).exists() for name in _EXISTING_ARTIFACTS)


def _clear_stage1_artifacts(out_dir: Path, reason: str):
    """Remove Stage 1 outputs so a re-run cannot reuse or mix old results.

    Stage 1 skips whenever full.md exists; --restart / --from-stage
    pdf_conversion must also drop the split PDFs and raw conversion zips,
    otherwise a re-run extracts into a directory holding stale files.
    """
    removed = []
    stale_md = out_dir / "full.md"
    if stale_md.exists():
        stale_md.unlink()
        removed.append("full.md")
    splits = out_dir / "splits"
    if splits.is_dir():
        shutil.rmtree(splits, ignore_errors=True)
        removed.append("splits/")
    stale_zips = list(out_dir.glob("*_mineru_output.zip")) + [out_dir / "remote_mineru_output.zip"]
    for zip_path in stale_zips:
        if zip_path.exists():
            zip_path.unlink()
            removed.append(zip_path.name)
    if removed:
        logger.info(f"{reason}: removed stale Stage 1 artifacts: {', '.join(sorted(set(removed)))}")

def run_pipeline(pdf_path: str, output_dir: str, from_stage: str = None, restart: bool = False):
    """Execute the full 4-stage pdf2skill pipeline.

    Stages: PDF→Markdown → LLM Chunking → TOC Drilling → Skill Generation.
    Uses checkpointing to skip already-completed stages on re-run.

    Args:
        pdf_path: Path to the input PDF file.
        output_dir: Directory for all pipeline output.
        from_stage: If set, clear this stage and all later stages from
            checkpoint before running (e.g. ``"llm_chunking"`` to re-run
            Stage 2 onwards).
        restart: If ``True``, clear all checkpoint data and run from scratch.
    """
    logger.info(f"Starting pipeline for {pdf_path}")
    input_identity = inspect_input(pdf_path)
    pdf_file = input_identity.path
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    
    checkpoint = CheckpointManager(out_dir)
    recorded_input = checkpoint.get_input_identity()
    if (
        recorded_input is not None
        and recorded_input != input_identity.to_metadata()
        and not restart
    ):
        raise InputMismatchError(
            f"输入内容与已有任务不匹配，拒绝复用旧 checkpoint: {pdf_file}"
        )
    if recorded_input is None and not restart:
        if checkpoint.has_progress() or _has_existing_pipeline_artifacts(out_dir):
            raise InputMismatchError(
                "已有任务缺少输入指纹，无法安全续跑；请使用 --restart 明确清空后重跑"
            )
        checkpoint.set_input_identity(input_identity.to_metadata())

    if restart:
        checkpoint.clear_all()
        # Remove Stage 1 outputs so Stage 1 actually re-runs, and the Stage 4
        # sub-checkpoint so old summaries can't leak into the rebuilt tree.
        _clear_stage1_artifacts(out_dir, "--restart")
        _clear_skill_checkpoint(out_dir, "--restart")
        _clear_peeling_cache(out_dir, "--restart")
        checkpoint.set_input_identity(input_identity.to_metadata())
        logger.info("--restart: all checkpoint data cleared")
    elif from_stage:
        checkpoint.reset_from_stage(from_stage)
        # The tree is rebuilt below, so Stage 4's id-keyed summaries are stale.
        _clear_skill_checkpoint(out_dir, f"--from-stage {from_stage}")
        if from_stage == "pdf_conversion":
            _clear_stage1_artifacts(out_dir, f"--from-stage {from_stage}")
            _clear_peeling_cache(out_dir, f"--from-stage {from_stage}")
        logger.info(f"--from-stage {from_stage}: checkpoint reset from '{from_stage}' onwards")

    # A fallback Stage 2 run never checkpoints, but Stage 3 may still have
    # checkpointed a tree built from those fallback chunks. It must not outlive
    # Stage 2, or the next successful chunking plan is silently discarded.
    if (
        not checkpoint.is_stage_completed("llm_chunking")
        and checkpoint.is_stage_completed("tree_merging")
    ):
        logger.warning(
            "Checkpoint inconsistency: tree_merging completed without llm_chunking. "
            "Resetting from Stage 2."
        )
        checkpoint.reset_from_stage("llm_chunking")

    tree_stage_data = checkpoint.get_stage_data("tree_merging") or {}
    if (
        checkpoint.is_stage_completed("tree_merging")
        and tree_stage_data.get("peel_cache_version") != PEEL_CACHE_VERSION
    ):
        logger.warning(
            "Stage 3 checkpoint was built by an older peel algorithm "
            f"(expected peel_cache_version={PEEL_CACHE_VERSION}); rebuilding tree."
        )
        checkpoint.reset_from_stage("tree_merging")

    # 1. PDF -> Markdown
    if input_identity.kind == "markdown":
        logger.info("--- Stage 1: Markdown input ---")
        md_file = pdf_file
        stage_data = checkpoint.get_stage_data("pdf_conversion") or {}
        if (
            not checkpoint.is_stage_completed("pdf_conversion")
            or stage_data.get("md_file") != str(md_file)
        ):
            checkpoint.mark_stage_completed("pdf_conversion", {"md_file": str(md_file)})
    elif not checkpoint.is_stage_completed("pdf_conversion"):
        logger.info("--- Stage 1: PDF to Markdown ---")
        processor = PDFProcessor()
        md_file = processor.process(pdf_file, out_dir)
        checkpoint.mark_stage_completed("pdf_conversion", {"md_file": str(md_file)})
    else:
        md_file = Path(checkpoint.get_stage_data("pdf_conversion")["md_file"])
        logger.info(f"Loaded existing markdown: {md_file}")

    # 2. LLM Conceptual Chunking
    if not checkpoint.is_stage_completed("llm_chunking"):
        logger.info("--- Stage 2: LLM Chunking Strategy ---")
        chunker = LLMChunker()
        split_data = chunker.split(md_file)
        base_chunks = chunker.extract_chunks(split_data)
        is_fallback = split_data.get("fallback", False)
        if is_fallback:
            logger.warning("Stage 2 used fallback (LLM failed). Checkpoint NOT saved — will retry on next run.")
        else:
            checkpoint.mark_stage_completed("llm_chunking", {"base_chunks": base_chunks})
    else:
        base_chunks = checkpoint.get_stage_data("llm_chunking")["base_chunks"]
        logger.info(f"Loaded {len(base_chunks)} base chunks from checkpoint")

    # Keep raw chunks in a separate folder for parity with the legacy project.
    merger = TreeMerger(cache_dir=out_dir / "peeling_cache")
    raw_chunks_dir = out_dir / "full_chunks_original"
    merger.save_original_chunks(raw_chunks_dir, base_chunks)
    logger.info(f"Original chunks saved to: {raw_chunks_dir}")

    # 3. Tree Merging & TOC Drilling
    if not checkpoint.is_stage_completed("tree_merging"):
        logger.info("--- Stage 3: TOC Drilling & Merging ---")
        # Rebuilding the tree may change chunk boundaries under the same
        # deterministic ids, so Stage 4's summaries would describe old content.
        _clear_skill_checkpoint(out_dir, "Stage 3 rebuild")
        master_root = merger.build_and_merge(base_chunks)
        peeled_chunks_dir = out_dir / "full_chunks"
        merger.save_results(peeled_chunks_dir, master_root)
        logger.info(f"Peeled chunks saved to: {peeled_chunks_dir}")
        logger.info(
            f"Peeling cache: {merger.cache_hits} hit(s), {merger.cache_writes} written."
        )
        if merger.peel_errors > 0:
            logger.warning(
                f"Stage 3 had {merger.peel_errors} LLM error(s) during peeling. "
                "Checkpoint NOT saved — will retry on next run."
            )
        else:
            checkpoint.mark_stage_completed(
                "tree_merging",
                {
                    "master_root": master_root.to_dict(),
                    "peel_cache_version": PEEL_CACHE_VERSION,
                },
            )
    else:
        logger.info("Loading merged tree from checkpoint...")
        tree_data = checkpoint.get_stage_data("tree_merging")["master_root"]
        master_root = ChunkNode.from_dict(tree_data)

    # 4. Skill Generation
    logger.info("--- Stage 4: Skill Generation ---")
    skill_out_dir = out_dir / "generated_skills"
    engine = SkillEngine(skill_out_dir)
    engine.generate(master_root, pdf_file.stem)
    
    logger.info("Pipeline Execution Finished Successfully!")

def main():
    """CLI entry point. Handles onboarding and delegates to ``run_pipeline``."""
    parser = argparse.ArgumentParser(description="PDF2Skills v2 - Refactored Pipeline")
    parser.add_argument("pdf_path", type=str, nargs='?', help="Path to the PDF or Markdown file")
    parser.add_argument("--output", type=str, default="outputs", help="Output directory")
    parser.add_argument("--setup", action="store_true", help="Run the onboarding wizard to configure settings")
    resume_group = parser.add_mutually_exclusive_group()
    resume_group.add_argument("--from-stage", type=str, default=None,
                        choices=["pdf_conversion", "llm_chunking", "tree_merging"],
                        help="Restart from this stage (clears it and all later stages from checkpoint)")
    resume_group.add_argument("--restart", action="store_true",
                        help="Clear all checkpoint data and run from scratch")
    args = parser.parse_args()

    project_root = Path(__file__).parent
    wizard = OnboardingWizard(project_root)

    if args.setup or wizard.needs_onboarding():
        if not wizard.run():
            sys.exit(0)

    if not args.pdf_path:
        parser.error("pdf_path is required after setup")

    try:
        run_pipeline(args.pdf_path, args.output, from_stage=args.from_stage, restart=args.restart)
    except KeyboardInterrupt:
        logger.warning("用户中断执行 (Ctrl+C) — 已保存的 checkpoint 数据不会丢失，重新运行将从断点继续")
        sys.exit(130)
    except InputValidationError as e:
        logger.error(f"输入错误: {e}")
        sys.exit(1)
    except LLMContentFilterError as e:
        logger.error(f"内容安全过滤: {e}")
        sys.exit(1)
    except ValueError as e:
        # Config/auth errors from LLMClient — already have friendly messages
        logger.error(f"配置错误: {e}")
        sys.exit(1)
    except ImportError as e:
        logger.error(f"依赖缺失: {e}\n请运行: pip install -r requirements.txt")
        sys.exit(1)
    except FileNotFoundError as e:
        logger.error(f"文件未找到: {e}")
        sys.exit(1)
    except Exception as e:
        err_name = type(e).__name__
        if err_name == "LLMConnectionError":
            logger.error(f"LLM 连接失败:\n{e}")
        elif err_name == "NetworkError":
            logger.error(f"网络请求失败:\n{e}")
        else:
            logger.exception(f"Pipeline 崩溃: {e}")
        sys.exit(1)

if __name__ == "__main__":
    main()
