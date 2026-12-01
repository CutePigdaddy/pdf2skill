import json
import os
from pathlib import Path
from utils.logger import logger

CHECKPOINT_VERSION = 1

class CheckpointManager:
    """Persistent, versioned stage-completion tracker.

    Saves pipeline progress to ``.checkpoint.json`` inside the output
    directory so that interrupted runs can resume from the last
    completed stage.
    """

    STAGE_ORDER = ["pdf_conversion", "llm_chunking", "tree_merging"]

    def __init__(self, output_dir: Path):
        """Initialise and load an existing checkpoint if present.

        Args:
            output_dir: Directory where the checkpoint file is stored.
        """
        self.output_dir = Path(output_dir)
        self.checkpoint_file = self.output_dir / ".checkpoint.json"
        self.state = self._load()

    def _load(self):
        """Load checkpoint from disk, resetting on version mismatch or corruption."""
        if self.checkpoint_file.exists():
            try:
                with open(self.checkpoint_file, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                if (
                    not isinstance(data, dict)
                    or data.get("version") != CHECKPOINT_VERSION
                    or not isinstance(data.get("completed_stages"), list)
                    or not isinstance(data.get("data"), dict)
                ):
                    logger.warning(
                        f"Checkpoint invalid or version mismatch (expected {CHECKPOINT_VERSION}). "
                        "Resetting checkpoint."
                    )
                    return {"version": CHECKPOINT_VERSION, "completed_stages": [], "data": {}}
                return data
            except (json.JSONDecodeError, UnicodeDecodeError) as e:
                logger.warning(f"Failed to parse checkpoint: {e}. Resetting.")
            except OSError as e:
                # AV scanners / Windows file locks are transient; silently
                # resetting would make the next save() overwrite a valid
                # checkpoint and lose completed stages.
                logger.error(f"Failed to read checkpoint due to an I/O error: {e}")
                raise RuntimeError(
                    f"无法读取 checkpoint（{self.checkpoint_file}）：{e}"
                ) from e
        return {"version": CHECKPOINT_VERSION, "completed_stages": [], "data": {}}

    def save(self):
        """Persist current checkpoint state to disk.

        Writes to a temp file and atomically replaces the checkpoint so
        a crash mid-write cannot corrupt it (matching the atomic write
        used for settings.yaml in the frontend server).
        """
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.state["version"] = CHECKPOINT_VERSION
        tmp_file = self.checkpoint_file.with_suffix(".json.tmp")
        with open(tmp_file, 'w', encoding='utf-8') as f:
            json.dump(self.state, f, ensure_ascii=False, indent=2)
        os.replace(tmp_file, self.checkpoint_file)
            
    def mark_stage_completed(self, stage_name: str, stage_data: dict = None):
        """Record a pipeline stage as completed and persist.

        Args:
            stage_name: Identifier, e.g. ``"pdf_conversion"``.
            stage_data: Optional payload to store alongside the stage.
        """
        if stage_name not in self.state["completed_stages"]:
            self.state["completed_stages"].append(stage_name)
        if stage_data:
            self.state["data"][stage_name] = stage_data
        self.save()
        logger.info(f"Checkpoint saved: Stage '{stage_name}' completed.")

    def has_progress(self) -> bool:
        """True when the checkpoint records any completed stage or stage data."""
        return bool(self.state.get("completed_stages")) or bool(self.state.get("data"))

    def get_input_identity(self) -> dict | None:
        """Return the recorded source fingerprint, if present and well-formed."""
        value = self.state.get("input")
        if not isinstance(value, dict):
            return None
        if not all(isinstance(value.get(key), str) for key in ("kind", "name", "sha256")):
            return None
        return {
            "kind": value["kind"],
            "name": value["name"],
            "sha256": value["sha256"],
        }

    def set_input_identity(self, identity: dict):
        """Persist the source fingerprint that all checkpointed stages belong to."""
        required = ("kind", "name", "sha256")
        if not all(isinstance(identity.get(key), str) for key in required):
            raise ValueError(f"Invalid input identity: {identity}")
        self.state["input"] = {key: identity[key] for key in required}
        self.save()

    def is_stage_completed(self, stage_name: str) -> bool:
        """Check whether a stage has been previously completed.

        Args:
            stage_name: Identifier to check.

        Returns:
            ``True`` if the stage is in the completed list.
        """
        return stage_name in self.state.get("completed_stages", [])

    def get_stage_data(self, stage_name: str):
        """Retrieve the data payload stored for a completed stage.

        Args:
            stage_name: Identifier to look up.

        Returns:
            The stored dict, or ``None`` if the stage has no data.
        """
        return self.state.get("data", {}).get(stage_name)

    def reset_from_stage(self, stage_name: str):
        """Remove *stage_name* and all subsequent stages from checkpoint.

        Used to re-run the pipeline from a specific stage while keeping
        earlier stage results intact.

        Args:
            stage_name: Stage to reset from (inclusive).

        Raises:
            ValueError: If *stage_name* is not in ``STAGE_ORDER``.
        """
        if stage_name not in self.STAGE_ORDER:
            raise ValueError(f"Unknown stage: {stage_name}. Valid: {self.STAGE_ORDER}")
        idx = self.STAGE_ORDER.index(stage_name)
        stages_to_remove = self.STAGE_ORDER[idx:]
        for s in stages_to_remove:
            if s in self.state["completed_stages"]:
                self.state["completed_stages"].remove(s)
            self.state["data"].pop(s, None)
        self.save()
        logger.info(f"Checkpoint reset from '{stage_name}': removed {stages_to_remove}")

    def clear_all(self):
        """Remove all stage completion records and data."""
        self.state = {"version": CHECKPOINT_VERSION, "completed_stages": [], "data": {}}
        self.save()
        logger.info("Checkpoint cleared completely")
