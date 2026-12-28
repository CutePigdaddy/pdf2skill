import hashlib
import json
import os
import re
import shutil
import requests
from pathlib import Path
from dataclasses import dataclass, field
from tqdm import tqdm
from utils.logger import logger, LLMParsingError
from utils.llm_client import LLMClient, LLMContentFilterError
from utils.retry_client import NetworkError, RateLimitError, LLMConnectionError, ServerError
from utils.yaml_util import format_yaml_scalar
from config.config import config
from Levenshtein import distance as levenshtein_distance

# Bump when the peel prompt or split algorithm changes.
PEEL_CACHE_VERSION = 2

# Numbered list items / exercise prompts that MinerU renders as headers but
# which are sub-items, not sections ("1. 间接引用坏指针", "1.原码表示法",
# "(1) …", "2）…", "①…").
_SUBITEM_HEADER_RE = re.compile(
    r'^(?:\d+[\.、．](?!\d)|[\(（]\d+[\)）]|\d+[）)]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮])'
)
_SECTION_NUM_RE = re.compile(r'^\*?(\d+(?:\.\d+)+)')
_CHAPTER_RE = re.compile(
    r'^(?:第\s*[\d一二三四五六七八九十百零〇两]+\s*章|chapter\s+\d+)',
    re.IGNORECASE,
)
_BARE_CHAPTER_RE = re.compile(
    r'^(?:第\s*[\d一二三四五六七八九十百零〇两]+\s*章|chapter\s+\d+)\s*$',
    re.IGNORECASE,
)
# Sidebar callouts MinerU renders as headers; matched exactly or with a trailing
# colon so real named sections (习题 / 本章小结 / 参考文献) are never dropped.
_CALLOUT_LABELS = ('小贴士', '注意', '提示')
# Non-section headings MinerU sometimes emits as ATX headers: numbered
# exercises/theorems/examples, bullet points, code addresses, bare page
# numbers, and inline formulas.
_NOISE_HEADER_RE = re.compile(
    r'^(?:'
    r'(?:exercise|theorem|principle|lemma|corollary|definition|example|problem|proposition|figure|fig\.?|table|algorithm|listing)\s+(?:[a-z]\.?)?\d'
    r'|例(?:题)?\s*\d'
    r'|习题\s*\d'
    r'|(?:证明|解答|答案)\s*[:：.．]?$'
    r'|[-–—•·●▪]\s'
    r'|[0-9a-f]{6,}:\s'
    r'|\d+\s*$'
    r')',
    re.IGNORECASE,
)
_TITLE_MAX_SECTIONS = 4
_TITLE_MAX_CHARS = 120


def _is_noise_header(text: str) -> bool:
    return bool(_NOISE_HEADER_RE.match(text)) or ' = ' in text or '＝' in text


def _cap_title(sections: list[str]) -> str:
    kept: list[str] = []
    for section in sections:
        candidate = ' & '.join(kept + [section])
        if kept and (len(kept) >= _TITLE_MAX_SECTIONS or len(candidate) > _TITLE_MAX_CHARS):
            return ' & '.join(kept) + ' …'
        kept.append(section)
    return ' & '.join(kept)

@dataclass
class ChunkNode:
    id: str
    title: str
    parent_path: list
    children: list = field(default_factory=list)
    content: str = ""
    start_line: int = 0
    end_line: int = 0
    iteration: int = 0
    is_atomic: bool = False

    def to_dict(self):
        return {
            "id": self.id,
            "title": self.title,
            "parent_path": self.parent_path,
            "children": [c.to_dict() for c in self.children],
            "content": self.content,
            "line_range": [self.start_line, self.end_line],
            "iteration": self.iteration,
            "is_atomic": self.is_atomic
        }

    @staticmethod
    def from_dict(data: dict) -> 'ChunkNode':
        node = ChunkNode(
            id=data["id"],
            title=data["title"],
            parent_path=data["parent_path"],
            content=data.get("content", ""),
            start_line=data.get("line_range", [0, 0])[0],
            end_line=data.get("line_range", [0, 0])[1],
            iteration=data.get("iteration", 0),
            is_atomic=data.get("is_atomic", False)
        )
        node.children = [ChunkNode.from_dict(c) for c in data.get("children", [])]
        return node

class TreeMerger:
    """Stage 3: TOC Drilling & Merging.

    Recursively "peels" large chunks into smaller logical sub-chunks by
    identifying sub-headers using an LLM, until all chunks are within
    the token limit.
    """
    def __init__(self, cache_dir: Path | None = None):
        self.chunk_max_tokens = config.get("pdf.chunk_max_tokens", 10000)
        self.chunk_max_iterations = config.get("pdf.chunk_max_iterations", 5)
        self.chunk_anchor_length = config.get("pdf.chunk_anchor_length", 30)
        self.chunk_min_threshold = config.get("pdf.chunk_min_threshold", 1000)
        self.output_language = config.get("system.output_language", "English")
        self.llm = LLMClient(stage="peeling")
        self.chunk_counter = 0
        self.peel_errors = 0  # Track LLM failures during peeling
        self.cache_hits = 0
        self.cache_writes = 0
        self.cache_dir = Path(cache_dir) if cache_dir is not None else None
        self._peel_bar = None  # tqdm bar for build_and_merge

    def _generate_chunk_id(self) -> str:
        self.chunk_counter += 1
        return f"chunk_{self.chunk_counter:04d}"

    def _ensure_counter_above(self, chunk_id: str) -> None:
        """Keep generated ids above an existing node id (manual/test trees)."""
        match = re.fullmatch(r"chunk_(\d+)", chunk_id)
        if match:
            self.chunk_counter = max(self.chunk_counter, int(match.group(1)))

    def _cache_key(self, chunk: ChunkNode, iteration: int) -> str:
        payload = {
            "v": PEEL_CACHE_VERSION,
            "content": chunk.content,
            "title": chunk.title,
            "parentPath": chunk.parent_path,
            "startLine": chunk.start_line,
            "endLine": chunk.end_line,
            "iteration": iteration,
            "config": [
                self.chunk_max_tokens,
                self.chunk_max_iterations,
                self.chunk_anchor_length,
                self.chunk_min_threshold,
            ],
        }
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def _load_cached_subtree(self, key: str) -> ChunkNode | None:
        if self.cache_dir is None:
            return None
        path = self.cache_dir / f"{key}.json"
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict) or data.get("version") != PEEL_CACHE_VERSION:
                return None
            node = data.get("node")
            if not isinstance(node, dict):
                return None
            return ChunkNode.from_dict(node)
        except (OSError, json.JSONDecodeError, KeyError, TypeError, AttributeError):
            return None

    def _save_cached_subtree(
        self, key: str | None, chunk: ChunkNode, errors_before: int
    ) -> None:
        if self.cache_dir is None or not key or self.peel_errors != errors_before:
            return
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self.cache_dir / f"{key}.json.tmp"
        final_path = self.cache_dir / f"{key}.json"
        try:
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(
                    {"version": PEEL_CACHE_VERSION, "node": chunk.to_dict()},
                    f,
                    ensure_ascii=False,
                    separators=(",", ":"),
                )
            os.replace(tmp_path, final_path)
            self.cache_writes += 1
        except OSError as e:
            logger.warning(f"    Cache write failed for {chunk.id}: {e}")
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass

    def _adopt_cached_subtree(self, target: ChunkNode, source: ChunkNode) -> None:
        """Copy a cached subtree onto the current node, assigning fresh ids."""
        target.is_atomic = source.is_atomic
        parent_path = target.parent_path + [target.title]
        target.children = [
            self._clone_cached_node(child, parent_path) for child in source.children
        ]

    def _clone_cached_node(self, source: ChunkNode, parent_path: list) -> ChunkNode:
        node = ChunkNode(
            id=self._generate_chunk_id(),
            title=source.title,
            parent_path=list(parent_path),
            content=source.content,
            start_line=source.start_line,
            end_line=source.end_line,
            iteration=source.iteration,
            is_atomic=source.is_atomic,
        )
        node.children = [
            self._clone_cached_node(child, list(parent_path) + [node.title])
            for child in source.children
        ]
        return node

    def _collect_leaves(self, node: ChunkNode) -> list[ChunkNode]:
        if not node.children:
            return [node]
        leaves = []
        for child in node.children:
            leaves.extend(self._collect_leaves(child))
        return leaves

    def estimate_tokens(self, text: str) -> int:
        """Rough token estimate weighted by character composition.

        CJK characters encode ≈1 token each in modern tokenizers while
        Latin text averages ≈4 chars/token, so the previous flat
        ``chars / 2`` divisor underestimated Chinese text by 2-4x and let
        oversized chunks pass the token limit.

        Args:
            text: Input text.

        Returns:
            Estimated token count (CJK ≈1 token/char, other ≈0.25/char).
        """
        cjk = sum(1 for ch in text if self._is_cjk(ch))
        other = len(text) - cjk
        return cjk + (other + 3) // 4

    @staticmethod
    def _is_cjk(ch: str) -> bool:
        """True for CJK ideographs, kana, hangul, and fullwidth forms."""
        return (
            '\u4e00' <= ch <= '\u9fff'      # CJK Unified Ideographs
            or '\u3400' <= ch <= '\u4dbf'   # CJK Extension A
            or '\u3040' <= ch <= '\u30ff'   # Hiragana / Katakana
            or '\xac00' <= ch <= '\ud7af'   # Hangul syllables
            or '\uff00' <= ch <= '\uffef'   # Fullwidth forms
        )

    def find_anchor_match(self, content: str, anchor: str) -> tuple[int, str]:
        """Locate an anchor and explain the outcome for logs.

        Returns ``(position, detail)``. A position of 0 is a valid text match
        but not a usable split point; callers must distinguish it from -1.
        """
        anchor = anchor.strip()
        if not anchor:
            return -1, "empty anchor"

        pos = content.find(anchor)
        if pos != -1:
            return pos, "exact match at chunk start" if pos == 0 else "exact match"

        # Skip expensive fuzzy matching for very large content to prevent CPU DoS
        content_len = len(content)
        anchor_len = len(anchor)
        if content_len > 50000:
            return -1, (
                f"exact miss; fuzzy skipped "
                f"(content {content_len} > 50000, anchor {anchor_len})"
            )
        if anchor_len > content_len:
            return -1, (
                f"exact miss; anchor longer than content "
                f"(content {content_len}, anchor {anchor_len})"
            )

        # Fuzzy match if exact match fails
        best_pos = -1
        best_distance = float('inf')
        nearest_pos = -1
        nearest_distance = float('inf')
        threshold = max(2, anchor_len // 5)

        # Limit search window to first and last 20% of content for large texts
        narrowed = content_len > 20000
        if narrowed:
            search_ranges = [(0, int(content_len * 0.2)), (int(content_len * 0.8), content_len)]
        else:
            search_ranges = [(0, content_len)]

        for rng_start, rng_end in search_ranges:
            for i in range(rng_start, min(rng_end, content_len - anchor_len + 1)):
                window = content[i:i + anchor_len]
                dist = levenshtein_distance(anchor, window)
                if dist < nearest_distance:
                    nearest_distance = dist
                    nearest_pos = i
                if dist < best_distance and dist <= threshold:
                    best_distance = dist
                    best_pos = i

        if best_pos != -1:
            where = "fuzzy match at chunk start" if best_pos == 0 else "fuzzy match"
            return best_pos, f"{where} (distance {best_distance}, threshold {threshold})"

        range_note = "first/last 20%" if narrowed else "full content"
        nearest = (
            f", nearest distance {nearest_distance} at {nearest_pos}"
            if nearest_pos >= 0
            else ""
        )
        return -1, (
            f"exact miss; fuzzy miss in {range_note} "
            f"(content {content_len}, anchor {anchor_len}, "
            f"threshold {threshold}{nearest})"
        )

    def find_anchor_position(self, content: str, anchor: str) -> int:
        """Locate a sub-header anchor in the text; -1 when unusable."""
        return self.find_anchor_match(content, anchor)[0]

    @staticmethod
    def _normalize_header(text: str) -> str:
        return text.replace('\\*', '*').strip()

    @staticmethod
    def _extract_headers(content: str) -> list[str]:
        """ATX headers outside fenced code blocks.

        Hash-prefixed lines inside ``` / ~~~ fences are code comments, not
        section headings; treating them as titles hides the real sections.
        Parity: packages/sdk/src/stages/treeMerger.ts::extractHeaders.
        """
        headers: list[str] = []
        fence_char = ''
        fence_len = 0
        for raw_line in content.split('\n'):
            line = raw_line[:-1] if raw_line.endswith('\r') else raw_line
            if fence_char:
                stripped = line.lstrip(' ')
                if len(line) - len(stripped) <= 3:
                    n = 0
                    while n < len(stripped) and stripped[n] == fence_char:
                        n += 1
                    if n >= fence_len and stripped[n:].strip(' \t') == '':
                        fence_char = ''
                        fence_len = 0
                continue
            fence = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
            if fence:
                fence_char = fence.group(1)[0]
                fence_len = len(fence.group(1))
                continue
            match = re.match(r'^#+[ \t]+(.+)$', line)
            if match:
                headers.append(match.group(1))
        return headers

    @staticmethod
    def _merge_titles(existing: str, incoming: str) -> str:
        """Append incoming title sections not already named in existing."""
        parts = existing.split(' & ')
        for part in incoming.split(' & '):
            if part and part not in parts:
                parts.append(part)
        return ' & '.join(parts)

    @classmethod
    def _section_depth(cls, text: str) -> int:
        """Heading depth from its section number: 第N章=1, N.M=2, N.M.K=3.
        Unnumbered named sections (习题 / 本章小结) count as section level 2."""
        if _CHAPTER_RE.match(text):
            return 1
        match = _SECTION_NUM_RE.match(text)
        if match:
            return match.group(1).count('.') + 1
        return 2

    @staticmethod
    def _is_callout_header(text: str) -> bool:
        return any(
            text == label or text.startswith(label + '：') or text.startswith(label + ':')
            for label in _CALLOUT_LABELS
        )

    def _derive_title(self, sub_content: str, parent_title: str) -> str | None:
        """Title naming the top-level sections this segment actually covers.

        Returns None when the segment has no section headers (caller falls
        back to the LLM suggestion / "(Part N)"). Numbered sub-items are
        filtered out so they never pollute the title, and a leading header
        duplicating the parent title is skipped so the first sub-chunk isn't
        labelled with the whole chapter name.
        """
        headers = self._extract_headers(sub_content)
        sections = [self._normalize_header(h) for h in headers]
        sections = [
            h for h in sections
            if h
            and not _SUBITEM_HEADER_RE.match(h)
            and not self._is_callout_header(h)
            and not _is_noise_header(h)
        ]
        sections = list(dict.fromkeys(sections))

        # Promote a bare chapter marker + following unnumbered header
        # ("# 第1章" / "# 二进制编码") into one chapter label.
        entries: list[tuple[str, str]] = []
        idx = 0
        while idx < len(sections):
            header = sections[idx]
            if (
                _BARE_CHAPTER_RE.match(header)
                and idx + 1 < len(sections)
                and self._section_depth(sections[idx + 1]) == 2
                and not _SECTION_NUM_RE.match(sections[idx + 1])
            ):
                entries.append((f"{header} {sections[idx + 1]}", header))
                idx += 2
                continue
            entries.append((header, header))
            idx += 1

        seen_labels: set[str] = set()
        deduped: list[tuple[str, str]] = []
        for entry in entries:
            if entry[0] not in seen_labels:
                seen_labels.add(entry[0])
                deduped.append(entry)
        entries = deduped

        parent = self._normalize_header(parent_title)
        while entries and entries[0][0] == parent:
            entries.pop(0)
        if not entries:
            return None
        depths = [self._section_depth(src) for _, src in entries]
        shallowest = min(depths)
        keep = {
            i for i, depth in enumerate(depths)
            if depth == shallowest or (shallowest == 1 and depth == 2)
        }
        keep.add(0)
        return _cap_title([entries[i][0] for i in sorted(keep)])

    def _child_line_range(self, parent: ChunkNode, start_pos: int, end_pos: int) -> tuple[int, int]:
        """Map a [start_pos, end_pos) character span back to source line numbers."""
        content = parent.content
        start_line = parent.start_line + content[:start_pos].count('\n')
        if end_pos >= len(content):
            end_line = parent.end_line
        else:
            end_line = parent.start_line + content[:max(end_pos - 1, start_pos)].count('\n')
        return start_line, max(end_line, start_line)

    def recursive_peel(self, chunk: ChunkNode, current_iteration: int = 2) -> list[ChunkNode]:
        """Recursively split a ChunkNode if it exceeds token limits.

        Asks the LLM for split anchors or an atomic declaration, then
        splits the content at those anchors and recurses on each child.

        Args:
            chunk: The ChunkNode to process.
            current_iteration: Current recursion depth (starts at 2).

        Returns:
            List of smaller sub-chunks (leaf nodes).
        """
        self._ensure_counter_above(chunk.id)
        if getattr(chunk, 'is_atomic', False):
            logger.debug(f"  [Atomic Protection] Skipping recursive peel for: {chunk.title} (ID: {chunk.id})")
            tqdm.write(f"  [Atomic] {chunk.title}")
            return [chunk]

        if current_iteration > self.chunk_max_iterations:
            logger.warning(f"  Max iterations ({self.chunk_max_iterations}) reached for {chunk.id}. Stopping split.")
            return [chunk]

        estimated_tokens = self.estimate_tokens(chunk.content)
        if estimated_tokens <= self.chunk_max_tokens:
            logger.debug(f"  Chunk {chunk.id} is small enough ({estimated_tokens:,} tokens)")
            return [chunk]

        errors_before = self.peel_errors
        cache_key = (
            self._cache_key(chunk, current_iteration) if self.cache_dir is not None else None
        )
        if cache_key:
            cached = self._load_cached_subtree(cache_key)
            if cached is not None:
                self._adopt_cached_subtree(chunk, cached)
                self.cache_hits += 1
                logger.info(f"  [Cache] {chunk.title}")
                return self._collect_leaves(chunk)

        logger.info(f"  Peeling {chunk.id} (iteration {current_iteration}, ~{estimated_tokens:,} tokens)...")
        if self._peel_bar is not None:
            self._peel_bar.set_postfix_str(f"{chunk.id} iter={current_iteration}")

        # LLM-assisted splitting prompt.
        # It asks the model to either provide split anchors or mark the section as atomic.
        prompt = f"""You are a document chunking assistant. Your task is to identify logical split points within this text.

## Chunk Information
- Parent path: {' > '.join(chunk.parent_path) if chunk.parent_path else 'Root'}
- Current title: {chunk.title}
- Content length: {len(chunk.content):,} characters (~{estimated_tokens:,} tokens)
- Target chunk size: {self.chunk_max_tokens:,} tokens

## Content to Split
(Note: Content is truncated or summarized if too long for prompt, focusing on representative sections)
```
{chunk.content[:40000]}
```

## Your Task
Identify 2-5 split points (anchors) where this content should be divided.

## Special Focus: Atomic Units
- **ATOMIC RULE**: Identify coherent "Atomic Units" that should NEVER be split internally. These include:
    - **TECHNICAL BLOCKS**: Code listings, large tables, data sheets, mathematical proofs.
    - **INSTRUCTIONAL BLOCKS**: Lab procedures, step-by-step guides, complete recipes.
    - **ASSESSMENT BLOCKS**: Exercise sets, problem sets, quiz questions.
- **LEAD-IN RULE**: If a section ends with an Atomic Unit (e.g., Exercises), you MUST find an anchor at the start of the next section (the next # Header) AND an anchor at the start of the Atomic Unit itself.
- **NO FRAGMENTATION**: Do NOT split an Atomic Unit in the middle. If a chunk consists primarily of one Atomic Unit and exceeds the token limit, mark `is_atomic: true` rather than breaking the sequence.
- **DENSITY**: Avoid creating chunks smaller than 100 characters unless it is the very end of a chapter.

Rules:
1. SPLIT POINTS: Choose anchors at logical boundaries (between sections, topics, paragraphs).
2. The anchor should be EXACTLY {self.chunk_anchor_length} characters from the text (including punctuation and spaces).
3. Do NOT hallucinate anchors. The anchor MUST exist in the provided text snippet.
4. IMPORTANT: Only use text from the FIRST 40,000 characters provided above to find anchors. If the text is longer than that, simply find anchors as close to the 20,000 - 35,000 char range as possible.
5. GENERATE TITLES: For each resulting sub-chunk (the parts between anchors), suggest a descriptive title. If a sub-chunk contains multiple headers, generate a title like "Section A & Section B" or "Problems (1.1 to 1.5)".

## Output Format
Return a JSON object:
```json
{{
  "anchors": [
    {{
      "anchor": "exactly {self.chunk_anchor_length} chars from text", 
      "description": "Start of Exercises",
      "suggested_title": "Section 17.4 & Exercises"
    }},
    {{
      "anchor": "exactly {self.chunk_anchor_length} chars from text", 
      "description": "Start of Section 17.5",
      "suggested_title": "Section 17.5: Advanced Topics"
    }} 
  ],
  "is_atomic": false
}}
```

IMPORTANT: Use a string of exactly {self.chunk_anchor_length} characters for each anchor.
Return ONLY the JSON object. No prose."""

        try:
            # LLMClient already has its stage set in __init__
            response = self.llm.chat(prompt)
            if not response or not response.strip():
                logger.warning(f"    Empty response from LLM for {chunk.id}")
                self.peel_errors += 1
                return [chunk]

            json_match = re.search(r'(\{.*\})', response, re.DOTALL)
            if json_match:
                result = json.loads(json_match.group(1))
            else:
                result = json.loads(response)

            if result.get("is_atomic", False):
                logger.debug(f"  [AI Decision] Chunk {chunk.id} marked as ATOMIC. Skipping split.")
                tqdm.write(f"  [Atomic] {chunk.title} (AI decision)")
                chunk.is_atomic = True
                self._save_cached_subtree(cache_key, chunk, errors_before)
                return [chunk]

            anchors = result.get("anchors", [])

        except LLMContentFilterError:
            raise
        except (
            json.JSONDecodeError,
            LLMParsingError,
            LLMConnectionError,
            NetworkError,
            RateLimitError,
            ServerError,
            ValueError,
            requests.RequestException,
        ) as e:
            # llm_client wraps HTTP/timeout failures as ValueError and
            # RetrySession wraps connection/429 failures as NetworkError /
            # RateLimitError — a single transient 5xx must degrade this chunk
            # to peel_errors, not crash the whole Stage 3.
            logger.warning(f"    Could not parse LLM response: {e}")
            self.peel_errors += 1
            return [chunk]

        if not anchors:
            logger.debug("    No anchors found, keeping chunk as-is")
            self._save_cached_subtree(cache_key, chunk, errors_before)
            return [chunk]

        split_positions = [0]
        suggested_titles = []
        for anchor_info in anchors:
            anchor_text = anchor_info.get("anchor", "")
            pos, detail = self.find_anchor_match(chunk.content, anchor_text)
            if pos > 0:
                split_positions.append(pos)
                suggested_titles.append(anchor_info.get("suggested_title", ""))
                logger.info(f"    Found anchor at position {pos}: '{anchor_text[:30]}...'")
            elif pos == 0:
                logger.info(
                    f"    Anchor at chunk start ignored: "
                    f"'{anchor_text[:30]}...' ({detail})"
                )
            else:
                logger.warning(
                    f"    Could not find anchor: '{anchor_text[:30]}...' ({detail})"
                )

        split_positions.append(len(chunk.content))
        # Anchor i's title describes the segment STARTING at anchor i, so the
        # first segment (before any anchor) has no LLM title: prepend rather
        # than append, otherwise every title shifts one segment up and the
        # last segment falls to the "(Part N)" fallback.
        suggested_titles = [None] + suggested_titles
        while len(suggested_titles) < len(split_positions) - 1:
            suggested_titles.append(None)

        # Sort positions and corresponding titles together
        combined = sorted(zip(split_positions[:-1], suggested_titles), key=lambda x: x[0])
        split_positions = [x[0] for x in combined] + [split_positions[-1]]
        suggested_titles = [x[1] for x in combined]

        if len(split_positions) <= 2:
            logger.debug("    No valid split positions found")
            self._save_cached_subtree(cache_key, chunk, errors_before)
            return [chunk]

        raw_child_chunks = []
        for i in range(len(split_positions) - 1):
            raw_start = split_positions[i]
            raw_end = split_positions[i + 1]
            raw = chunk.content[raw_start:raw_end]
            sub_content = raw.strip()
            if not sub_content:
                continue
            # Map to the trimmed source span so child line ranges and merged
            # content stay exact slices of the parent text.
            start_pos = raw_start + (len(raw) - len(raw.lstrip()))
            end_pos = start_pos + len(sub_content)

            # Prefer the section headers actually present in this segment over
            # the LLM suggestion: a wrong-but-present suggestion otherwise wins
            # and the title lands one section ahead of the content.
            derived = self._derive_title(sub_content, chunk.title)
            title = derived or (
                suggested_titles[i] if (i < len(suggested_titles) and suggested_titles[i])
                else f"{chunk.title} (Part {i + 1})"
            )

            raw_child_chunks.append({
                "content": sub_content,
                "title": title,
                "start_pos": start_pos,
                "end_pos": end_pos,
            })

        # Tiny Chunk Auto-Merging
        min_threshold = self.chunk_min_threshold
        child_chunks = []
        child_spans: list[tuple[int, int]] = []
        
        i = 0
        while i < len(raw_child_chunks):
            current = raw_child_chunks[i]
            
            # If current chunk is too small, try to merge it
            if len(current["content"]) < min_threshold:
                # Merge with NEXT if available
                if i + 1 < len(raw_child_chunks):
                    next_chunk = raw_child_chunks[i+1]
                    logger.debug(f"    Merging small chunk '{current['title']}' ({len(current['content'])} chars) with next chunk.")
                    next_chunk["start_pos"] = current["start_pos"]
                    next_chunk["content"] = chunk.content[next_chunk["start_pos"]:next_chunk["end_pos"]]
                    next_chunk["title"] = self._merge_titles(current["title"], next_chunk["title"])
                    i += 1
                    continue
                # Merge with PREVIOUS if no next
                elif child_chunks:
                    prev_chunk = child_chunks[-1]
                    prev_start = child_spans[-1][0]
                    logger.debug(f"    Merging small trailing chunk '{current['title']}' ({len(current['content'])} chars) with previous chunk.")
                    prev_chunk.content = chunk.content[prev_start:current["end_pos"]]
                    child_spans[-1] = (prev_start, current["end_pos"])
                    prev_chunk.end_line = self._child_line_range(chunk, prev_start, current["end_pos"])[1]
                    prev_chunk.title = self._merge_titles(prev_chunk.title, current["title"])
                    i += 1
                    continue

            # Create the actual ChunkNode
            child_start, child_end = self._child_line_range(chunk, current["start_pos"], current["end_pos"])
            child = ChunkNode(
                id=self._generate_chunk_id(),
                title=current["title"],
                parent_path=chunk.parent_path + [chunk.title],
                content=current["content"],
                start_line=child_start,
                end_line=child_end,
                iteration=current_iteration,
                is_atomic=False # Default to false, let recursion or build_and_merge handle it
            )
            child_chunks.append(child)
            child_spans.append((current["start_pos"], current["end_pos"]))
            i += 1

        final_chunks = []
        for child in child_chunks:
            final_chunks.extend(self.recursive_peel(child, current_iteration + 1))

        chunk.children = child_chunks
        self._save_cached_subtree(cache_key, chunk, errors_before)

        return final_chunks

    def build_and_merge(self, llm_chunks: list) -> ChunkNode:
        """Peel all base chunks and assemble them under a master root.

        Args:
            llm_chunks: List of base chunk dicts from ``LLMChunker.extract_chunks``.

        Returns:
            A ``ChunkNode`` tree rooted at the master node.
        """
        self.peel_errors = 0  # Reset error counter for this run
        self.cache_hits = 0
        self.cache_writes = 0
        master_root = ChunkNode(id="master", title="Document", parent_path=[])
        self._peel_bar = tqdm(total=len(llm_chunks), desc="Peeling", unit="chunk", ncols=80)

        try:
            for idx, c in enumerate(llm_chunks):
                # Try to get the real title from content or fallback
                title = "Document Section"
                content = c["content"]
                lines = content.strip().split('\n')
                for line in lines:
                    header_match = re.search(r'^(#{1,6})\s+(.+)$', line)
                    if header_match:
                        title = header_match.group(2).strip()
                        break

                # Detect if this chunk should be atomic based on content patterns
                is_atomic = c.get("is_atomic", False)

                # Use LLM decision if available, only fallback to basic sanity check for TOC
                if not is_atomic:
                    content_lower = content.lower()
                    # We only force atomic for very specific, non-content heavy headers if LLM didn't catch it
                    if re.search(r'^(#+)\s+(目录|table of contents|toc)$', content_lower, re.MULTILINE):
                        is_atomic = True
                        logger.info(f"  Fallback: Auto-detected TOC as ATOMIC for chunk {idx}")

                node = ChunkNode(
                    id=self._generate_chunk_id(),
                    title=title,
                    parent_path=[],
                    content=content,
                    start_line=c.get("start_line", 0),
                    end_line=c.get("end_line", 0),
                    is_atomic=is_atomic
                )

                # Recurse into peeling for the node, then attach the node
                # itself (not just its peeled leaves) so the master tree
                # keeps the intermediate hierarchy.  The flat leaf files
                # are derived from the tree in save_results().
                self.recursive_peel(node)
                master_root.children.append(node)
                self._peel_bar.update(1)
        except KeyboardInterrupt:
            self._peel_bar.close()
            self._peel_bar = None
            logger.warning(
                f"用户中断 Peeling 阶段 (Ctrl+C) — "
                f"已完成 {idx}/{len(llm_chunks)} 个 chunk"
            )
            raise

        self._peel_bar.close()
        self._peel_bar = None
        if self.cache_hits > 0:
            logger.info(f"  [Cache] reused {self.cache_hits} peeled subtree(s)")
        return master_root

    def _write_chunk_files(self, output_dir: Path, chunks: list[ChunkNode], include_tree: bool = False, root: ChunkNode = None) -> Path:
        """Write chunk Markdown files and an optional tree.json to disk.

        Args:
            output_dir: Target directory.
            chunks: Flat list of ChunkNode objects to write.
            include_tree: Whether to write ``tree.json``.
            root: Root node for the tree JSON (required if *include_tree*).

        Returns:
            The output directory Path.
        """
        output_dir.mkdir(parents=True, exist_ok=True)

        if include_tree and root is not None:
            tree_path = output_dir / "tree.json"
            with open(tree_path, "w", encoding="utf-8") as f:
                json.dump(root.to_dict(), f, ensure_ascii=False, indent=2)

        chunks_dir = output_dir / "chunks"
        if chunks_dir.exists():
            shutil.rmtree(chunks_dir)
        chunks_dir.mkdir(exist_ok=True)

        chunk_index = []
        for chunk in chunks:
            chunk_path = chunks_dir / f"{chunk.id}.md"
            path_str = " > ".join(chunk.parent_path) if chunk.parent_path else "Root"
            metadata = f"""---
id: {chunk.id}
title: {format_yaml_scalar(chunk.title)}
parent_path: {format_yaml_scalar(path_str)}
start_line: {chunk.start_line}
end_line: {chunk.end_line}
iteration: {chunk.iteration}
tokens: ~{self.estimate_tokens(chunk.content)}
---

"""
            with open(chunk_path, "w", encoding="utf-8") as f:
                f.write(metadata + chunk.content)

            chunk_index.append({
                "id": chunk.id,
                "title": chunk.title,
                "parent_path": chunk.parent_path,
                "start_line": chunk.start_line,
                "end_line": chunk.end_line,
                "file": str(chunk_path.relative_to(output_dir)),
                "tokens": self.estimate_tokens(chunk.content)
            })

        index_path = output_dir / "chunks_index.json"
        with open(index_path, "w", encoding="utf-8") as f:
            json.dump(chunk_index, f, ensure_ascii=False, indent=2)

        return output_dir

    def save_results(self, output_dir: str | Path, root: ChunkNode) -> Path:
        """Save the final peeled chunk tree to disk.

        Args:
            output_dir: Target directory.
            root: Root ChunkNode of the tree.

        Returns:
            The output directory Path.
        """
        output_dir = Path(output_dir)
        flat_chunks = []

        def collect_chunks(node: ChunkNode):
            # Only leaf nodes are written as flat chunk files — the
            # intermediate hierarchy is preserved in tree.json and in
            # the parent_path metadata of each leaf.
            if node.id not in {"root", "master"} and not node.children:
                flat_chunks.append(node)
                return
            for child in node.children:
                collect_chunks(child)

        collect_chunks(root)
        return self._write_chunk_files(output_dir, flat_chunks, include_tree=True, root=root)

    def save_original_chunks(self, output_dir: str | Path, base_chunks: list[dict]) -> Path:
        """Save the un-peeled base chunks to disk for reference.

        Args:
            output_dir: Target directory.
            base_chunks: List of base chunk dicts from ``LLMChunker``.

        Returns:
            The output directory Path.
        """
        output_dir = Path(output_dir)
        original_nodes = []

        for idx, c in enumerate(base_chunks, start=1):
            node = ChunkNode(
                id=f"chunk_{idx:04d}",
                title=f"Original Chunk {idx}",
                parent_path=[],
                content=c.get("content", ""),
                start_line=c.get("start_line", 0),
                end_line=c.get("end_line", 0),
                iteration=1,
                is_atomic=c.get("is_atomic", False)
            )
            original_nodes.append(node)

        return self._write_chunk_files(output_dir, original_nodes, include_tree=False)