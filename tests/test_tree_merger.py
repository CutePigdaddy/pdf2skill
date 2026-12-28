"""Unit tests for core/tree_merger.py — the pieces with real logic in them.

These mirror the SDK-side cases in packages/sdk/test/treeMerger.test.ts
(title alignment, token estimation, anchor lookup) so the two ports stay
in parity. LLMClient is faked; no network access.
"""
import json
import logging
from pathlib import Path

import pytest

from core.tree_merger import TreeMerger, ChunkNode


class FakeLLM:
    def __init__(self, response=""):
        self.response = response
        self.prompts = []

    def chat(self, prompt):
        self.prompts.append(prompt)
        if isinstance(self.response, list):
            return self.response.pop(0) if len(self.response) > 1 else self.response[0]
        return self.response


@pytest.fixture(autouse=True)
def _stub_llm_client(monkeypatch):
    """TreeMerger.__init__ builds a real LLMClient, which requires configured
    API keys (resolves providers from settings.yaml routers). CI has no .env,
    and these tests never hit the LLM anyway — patch it module-wide."""
    monkeypatch.setattr("core.tree_merger.LLMClient", lambda stage: FakeLLM())


def make_merger(monkeypatch, response="", **overrides):
    fake = FakeLLM(response)
    monkeypatch.setattr("core.tree_merger.LLMClient", lambda stage: fake)
    merger = TreeMerger()
    for attr, value in overrides.items():
        setattr(merger, attr, value)
    return merger, fake


class TestEstimateTokens:
    def test_pure_ascii_uses_quarter(self):
        merger = TreeMerger()
        # 40 latin chars -> ceil(40/4) = 10 tokens
        assert merger.estimate_tokens("abcd" * 10) == 10

    def test_pure_cjk_uses_one_token_per_char(self):
        merger = TreeMerger()
        assert merger.estimate_tokens("中" * 100) == 100

    def test_mixed_text_weights_each_class(self):
        merger = TreeMerger()
        # 50 CJK chars + 40 latin chars -> 50 + ceil(40/4) = 60
        assert merger.estimate_tokens("中" * 50 + "a" * 40) == 60

    def test_kana_and_fullwidth_count_as_cjk(self):
        merger = TreeMerger()
        assert merger.estimate_tokens("あ" * 10 + "Ａ" * 8) == 18

    def test_empty_text(self):
        merger = TreeMerger()
        assert merger.estimate_tokens("") == 0


class TestFindAnchorPosition:
    def setup_method(self):

        self.merger = TreeMerger()

    def test_exact_match(self):
        assert self.merger.find_anchor_position("aaaaTARGETbbbb", "TARGET") == 4

    def test_empty_anchor_returns_minus_one(self):
        assert self.merger.find_anchor_position("content", "   ") == -1

    def test_fuzzy_match_within_threshold(self):
        # threshold for an 11-char anchor = max(2, 11 // 5) = 2
        assert (
            self.merger.find_anchor_position("The beginning here", "The beginning herx") == 0
        )

    def test_fuzzy_beyond_threshold_returns_minus_one(self):
        assert (
            self.merger.find_anchor_position("The beginning here", "xxxxxxxxxg herx") == -1
        )

    def test_match_reports_start_and_reasons(self):
        pos, detail = self.merger.find_anchor_match(
            "## Groups\nWe begin our study", "## Groups\nWe begin our study"
        )
        assert pos == 0
        assert "start" in detail

        pos, detail = self.merger.find_anchor_match("a" * 50001, "z" * 30)
        assert pos == -1
        assert "skipped" in detail

        pos, detail = self.merger.find_anchor_match(
            "The beginning here", "xxxxxxxxxg herx"
        )
        assert pos == -1
        assert "nearest" in detail

    def test_start_anchor_logs_info_not_warning(self, caplog, monkeypatch):
        merger, _ = make_merger(
            monkeypatch,
            json.dumps(
                {
                    "anchors": [
                        {
                            "anchor": "## Groups\nWe begin our study",
                            "description": "",
                            "suggested_title": "Groups",
                        }
                    ],
                    "is_atomic": False,
                }
            ),
            chunk_max_tokens=5,
            chunk_min_threshold=1,
        )
        node = ChunkNode(
            id="chunk_0001",
            title="Root",
            parent_path=[],
            content="## Groups\nWe begin our study " + "x" * 200,
        )
        with caplog.at_level(logging.INFO, logger="pdf2skills"):
            merger.recursive_peel(node)
        assert not any(
            "Could not find anchor" in r.message and r.levelname == "WARNING"
            for r in caplog.records
        )
        assert any(
            "chunk start" in r.message and r.levelname == "INFO"
            for r in caplog.records
        )


class TestPeelingCache:
    """Per-subtree cache: successful peels survive a restart; failed peels do not."""

    def _anchored_response(self):
        return json.dumps({
            "anchors": [
                {"anchor": "SECB_ANCHOR", "description": "", "suggested_title": "Title B"},
                {"anchor": "SECC_ANCHOR", "description": "", "suggested_title": "Title C"},
            ],
            "is_atomic": False,
        })

    def _content(self):
        return "a" * 1500 + "SECB_ANCHOR" + "b" * 1500 + "SECC_ANCHOR" + "c" * 1500

    def test_reuses_cached_subtree_without_llm_and_assigns_fresh_ids(
        self, monkeypatch, tmp_path
    ):
        cache_dir = tmp_path / "peeling_cache"
        fake1 = FakeLLM(self._anchored_response())
        monkeypatch.setattr("core.tree_merger.LLMClient", lambda stage: fake1)
        merger1 = TreeMerger(cache_dir=cache_dir)
        merger1.chunk_max_tokens = 500

        content = self._content()
        node1 = ChunkNode(id="chunk_0001", title="Big Chapter", parent_path=[], content=content)
        merger1.recursive_peel(node1)
        assert len(node1.children) == 3
        assert merger1.cache_writes > 0

        class NoCallLLM:
            def __init__(self):
                self.prompts = []

            def chat(self, prompt):
                self.prompts.append(prompt)
                raise AssertionError("cache miss")

        fake2 = NoCallLLM()
        monkeypatch.setattr("core.tree_merger.LLMClient", lambda stage: fake2)
        merger2 = TreeMerger(cache_dir=cache_dir)
        merger2.chunk_max_tokens = 500
        node2 = ChunkNode(id="chunk_0002", title="Big Chapter", parent_path=[], content=content)
        merger2.recursive_peel(node2)

        assert fake2.prompts == []
        assert len(node2.children) == 3
        assert merger2.cache_hits > 0
        ids = [node2.id] + [child.id for child in node2.children]
        assert len(ids) == len(set(ids))
        assert node2.children[1].parent_path == ["Big Chapter"]

    def test_does_not_cache_when_peel_had_errors(self, monkeypatch, tmp_path):
        cache_dir = tmp_path / "peeling_cache"
        fake1 = FakeLLM("not json at all {{{")
        monkeypatch.setattr("core.tree_merger.LLMClient", lambda stage: fake1)
        merger1 = TreeMerger(cache_dir=cache_dir)
        merger1.chunk_max_tokens = 500
        node1 = ChunkNode(
            id="chunk_0001", title="Big", parent_path=[], content="x" * 60000
        )
        merger1.recursive_peel(node1)
        assert merger1.peel_errors == 1
        assert merger1.cache_writes == 0

        fake2 = FakeLLM(json.dumps({"anchors": [], "is_atomic": False}))
        monkeypatch.setattr("core.tree_merger.LLMClient", lambda stage: fake2)
        merger2 = TreeMerger(cache_dir=cache_dir)
        merger2.chunk_max_tokens = 500
        node2 = ChunkNode(
            id="chunk_0001", title="Big", parent_path=[], content="x" * 60000
        )
        merger2.recursive_peel(node2)
        assert len(fake2.prompts) == 1
        assert merger2.cache_hits == 0

    def test_cache_key_invalidated_by_config_change(self, monkeypatch, tmp_path):
        cache_dir = tmp_path / "peeling_cache"
        content = "x" * 60000
        response = json.dumps({"anchors": [], "is_atomic": False})

        fake1 = FakeLLM(response)
        monkeypatch.setattr("core.tree_merger.LLMClient", lambda stage: fake1)
        merger1 = TreeMerger(cache_dir=cache_dir)
        merger1.chunk_max_tokens = 500
        merger1.chunk_min_threshold = 1
        merger1.recursive_peel(
            ChunkNode(id="chunk_0001", title="Big", parent_path=[], content=content)
        )
        assert merger1.cache_writes == 1

        fake2 = FakeLLM(response)
        monkeypatch.setattr("core.tree_merger.LLMClient", lambda stage: fake2)
        merger2 = TreeMerger(cache_dir=cache_dir)
        merger2.chunk_max_tokens = 500
        merger2.chunk_min_threshold = 1000
        merger2.recursive_peel(
            ChunkNode(id="chunk_0001", title="Big", parent_path=[], content=content)
        )
        assert len(fake2.prompts) == 1
        assert merger2.cache_hits == 0


class TestSuggestedTitleAlignment:
    """Anchor i's title describes the segment STARTING at anchor i — the
    first segment has no LLM title. Guards against the off-by-one where
    every title shifted one segment up."""

    def test_titles_align_to_anchor_segments(self, monkeypatch):
        anchors = json.dumps({
            "anchors": [
                {"anchor": "SECB_ANCHOR", "description": "", "suggested_title": "Title B"},
                {"anchor": "SECC_ANCHOR", "description": "", "suggested_title": "Title C"},
            ],
            "is_atomic": False,
        })
        merger, fake = make_merger(monkeypatch, anchors, chunk_max_tokens=500)

        content = "a" * 1500 + "SECB_ANCHOR" + "b" * 1500 + "SECC_ANCHOR" + "c" * 1500
        node = ChunkNode(id="chunk_0001", title="Big Chapter", parent_path=[], content=content)
        merger.recursive_peel(node)

        assert node.children is not None
        assert len(node.children) == 3
        # First segment: no LLM title, no headers -> "(Part 1)" fallback
        assert node.children[0].title == "Big Chapter (Part 1)"
        # Anchor titles land on their own segments, not the previous one
        assert node.children[1].title == "Title B"
        assert node.children[2].title == "Title C"
        assert merger.peel_errors == 0

    def test_single_anchor_title_starts_at_anchor(self, monkeypatch):
        anchors = json.dumps({
            "anchors": [
                {"anchor": "SECB_ANCHOR", "description": "", "suggested_title": "Title B"},
            ],
            "is_atomic": False,
        })
        merger, fake = make_merger(monkeypatch, anchors, chunk_max_tokens=500)

        content = "a" * 1500 + "SECB_ANCHOR" + "b" * 2500
        node = ChunkNode(id="chunk_0001", title="Chapter", parent_path=[], content=content)
        merger.recursive_peel(node)

        assert len(node.children) == 2
        assert node.children[0].title == "Chapter (Part 1)"
        assert node.children[1].title == "Title B"

    def test_atomic_decision_sets_flag(self, monkeypatch):
        anchors = json.dumps({"anchors": [], "is_atomic": True})
        merger, fake = make_merger(monkeypatch, anchors, chunk_max_tokens=500)
        node = ChunkNode(id="chunk_0001", title="Exercises", parent_path=[], content="q" * 60000)
        result = merger.recursive_peel(node)
        assert result == [node]
        assert node.is_atomic is True

    def test_unparseable_response_counts_peel_error(self, monkeypatch):
        merger, fake = make_merger(monkeypatch, "This is not JSON {{{", chunk_max_tokens=500)
        node = ChunkNode(id="chunk_0001", title="Big", parent_path=[], content="x" * 60000)
        result = merger.recursive_peel(node)
        assert result == [node]
        assert merger.peel_errors == 1

    def test_network_error_counts_as_peel_error_not_crash(self, monkeypatch):
        """llm_client wraps HTTP/timeout failures as ValueError; RetrySession
        raises NetworkError/RateLimitError/ServerError — a transient failure
        must degrade to peel_errors instead of crashing Stage 3."""
        from utils.retry_client import NetworkError, RateLimitError, ServerError

        for exc in (
            ValueError("boom"),
            NetworkError("down"),
            RateLimitError("429"),
            ServerError("HTTP 503: upstream"),
        ):
            fake = FakeLLM()
            fake.chat = lambda prompt, _e=exc: (_ for _ in ()).throw(_e)
            monkeypatch.setattr("core.tree_merger.LLMClient", lambda stage: fake)
            merger = TreeMerger()
            merger.chunk_max_tokens = 500
            node = ChunkNode(id="chunk_0001", title="Big", parent_path=[], content="x" * 60000)
            result = merger.recursive_peel(node)
            assert result == [node]
            assert merger.peel_errors == 1


class TestDeriveTitleFromSections:
    """A chunk's title must name the top-level sections it actually covers,
    so the SKILL.md index link text doesn't hide content (a 7.6+7.7 chunk
    titled only '7.6' makes an agent miss the heap-allocation half). Catches:
    fusing numbered sub-items/exercises into the title, and naming only the
    first section of a multi-section chunk."""

    def setup_method(self):
        self.merger = TreeMerger()

    def test_multi_section_chunk_names_all_top_level_sections(self):
        content = (
            "## 7.6 实例:Intel Core i7+Linux 存储系统\n正文\n"
            "## 7.6.1 层次化结构\n正文\n"
            "## 7.7 堆区动态分配\n正文\n"
            "## 7.7.3 隐式动态分配\n正文"
        )
        assert self.merger._derive_title(content, "第 7 章 虚拟存储器") == (
            "7.6 实例:Intel Core i7+Linux 存储系统 & 7.7 堆区动态分配"
        )

    def test_numbered_subitems_are_not_fused_into_title(self):
        content = (
            "## 7.7.4 与存储访问相关的常见错误\n正文\n"
            "## 1. 间接引用坏指针\n正文\n"
            "## 10. 忘记释放已分配块而造成内存泄漏\n正文"
        )
        assert self.merger._derive_title(content, "7.7 堆区动态分配") == (
            "7.7.4 与存储访问相关的常见错误"
        )

    def test_skips_leading_header_duplicating_parent_title(self):
        content = "## 第 7 章 虚拟存储器\n正文\n## 7.1 虚拟存储器概述\n正文"
        assert self.merger._derive_title(content, "第 7 章 虚拟存储器") == "7.1 虚拟存储器概述"

    def test_named_sections_join_span(self):
        content = "## 7.8 本章小结\n正文\n## 习题\n正文\n## 1. 给出以下概念的解释说明。\n正文"
        assert self.merger._derive_title(content, "第 7 章 虚拟存储器") == "7.8 本章小结 & 习题"

    def test_no_headers_returns_none(self):
        assert self.merger._derive_title("plain paragraph with no headers", "X") is None

    def test_only_subitems_returns_none(self):
        content = "## 1. 间接引用坏指针\n正文\n## 2. 对堆中未初始化变量进行读操作\n正文"
        assert self.merger._derive_title(content, "X") is None

    def test_unescapes_leading_asterisk(self):
        content = "## \\*7.6 实例:Intel Core i7\n正文"
        assert self.merger._derive_title(content, "X") == "*7.6 实例:Intel Core i7"

    def test_sidebar_callout_excluded_from_title(self):
        content = "## 7.1 虚拟存储器概述\n正文\n## 小贴士\n正文"
        assert self.merger._derive_title(content, "第 7 章 虚拟存储器") == "7.1 虚拟存储器概述"

    def test_callout_with_colon_excluded(self):
        content = "## 7.1 概述\n正文\n## 注意：边界情况\n正文"
        assert self.merger._derive_title(content, "X") == "7.1 概述"

    def test_real_named_sections_not_treated_as_callouts(self):
        content = "## 本章小结\n正文\n## 习题\n正文\n## 参考文献\n正文"
        assert self.merger._derive_title(content, "X") == "本章小结 & 习题 & 参考文献"

    def test_ignores_hash_lines_inside_fenced_code_blocks(self):
        content = "```awk\n# define N 1000\n```\n## 7.6.1 层次化结构\n正文"
        assert self.merger._derive_title(content, "第 7 章 虚拟存储器") == "7.6.1 层次化结构"

    def test_fenced_code_only_returns_none(self):
        content = "```awk\n# define N 1000\n```\n正文"
        assert self.merger._derive_title(content, "X") is None

    def test_ignores_tilde_fenced_blocks(self):
        content = "~~~python\n## 7.9 fake heading\n~~~\n## 7.1 概述\n正文"
        assert self.merger._derive_title(content, "X") == "7.1 概述"

    def test_duplicate_headers_are_deduplicated(self):
        content = "## 7.7 堆区动态分配\n正文\n## 7.7 堆区动态分配\n正文"
        assert self.merger._derive_title(content, "X") == "7.7 堆区动态分配"

    def test_bare_hash_line_is_not_a_header(self):
        content = "#\n正文\n## 7.8 本章小结\n正文"
        assert self.merger._derive_title(content, "X") == "7.8 本章小结"

    def test_handles_crlf_headers(self):
        content = "## 7.6 A\r\n正文\r\n## 7.7 B\r\n正文"
        assert self.merger._derive_title(content, "X") == "7.6 A & 7.7 B"

    def test_subitems_without_space_and_fullwidth_paren_are_filtered(self):
        content = (
            "## 7.7.4 与存储访问相关的常见错误\n正文\n"
            "## 1.间接引用坏指针\n正文\n"
            "## 2）调用系统调用处理函数\n正文"
        )
        assert self.merger._derive_title(content, "7.7 堆区动态分配") == "7.7.4 与存储访问相关的常见错误"

    def test_chinese_numeral_and_english_chapter_headings_are_depth_one(self):
        content = "## 第七章 图论\n正文\n## 7.1 基本概念\n正文"
        assert self.merger._derive_title(content, "X") == "第七章 图论 & 7.1 基本概念"
        content = "## CHAPTER 2 Cryptography\n正文\n## 2.1 数论\n正文"
        assert self.merger._derive_title(content, "X") == "CHAPTER 2 Cryptography & 2.1 数论"

    def test_fullwidth_digits_are_parsed(self):
        assert self.merger._derive_title("## １. 题目\n正文", "X") is None
        assert self.merger._derive_title("## 第７章 导论\n正文\n## 7.1 小节\n正文", "X") == "第７章 导论 & 7.1 小节"
        assert self.merger._derive_title(
            "## ７.８ 二级\n正文\n## ７.８.９ 三级\n正文", "X"
        ) == "７.８ 二级"

    def test_bare_chapter_header_combines_with_following_chapter_name(self):
        content = "## 第1章\n正文\n## 二进制编码\n正文\n## 1.1 计算机系统概述\n正文"
        assert self.merger._derive_title(content, "X") == "第1章 二进制编码 & 1.1 计算机系统概述"

    def test_leading_deeper_section_is_kept_with_shallower_sections(self):
        content = (
            "## 7.5.2 线性地址到物理地址的转换\n正文\n"
            "## \\*7.6 实例\n正文\n"
            "## 7.6.1 层次化结构\n正文\n"
            "## \\*7.7 堆区动态分配\n正文"
        )
        assert self.merger._derive_title(content, "第 7 章 虚拟存储器") == (
            "7.5.2 线性地址到物理地址的转换 & *7.6 实例 & *7.7 堆区动态分配"
        )

    def test_noise_headers_are_filtered(self):
        content = (
            "## 6.3 欧拉图\n正文\n"
            "## Exercise 6.3-1\n正文\n"
            "## Theorem 6.10\n正文\n"
            "## Principle 1.1 (Sum Principle)\n正文\n"
            "## 例 2.30 计算\n正文\n"
            "## 80483d2: 89 85 a0 fe ff ff mov\n正文\n"
            "## - 保留多少附加位才能保证运算的精度？\n正文\n"
            "## 执行时间的归一化值 = X / Y\n正文"
        )
        assert self.merger._derive_title(content, "X") == "6.3 欧拉图"

    def test_noise_only_returns_none(self):
        content = "## Exercise 1.1-1\n正文\n## 例 2.30 计算\n正文"
        assert self.merger._derive_title(content, "X") is None

    def test_title_is_capped_by_section_count_and_length(self):
        content = "## 1.1 甲\n## 1.2 乙\n## 1.3 丙\n## 1.4 丁\n## 1.5 戊\n正文"
        assert self.merger._derive_title(content, "X") == "1.1 甲 & 1.2 乙 & 1.3 丙 & 1.4 丁 …"
        long_content = "## 1.1 " + "a" * 60 + "\n正文\n## 1.2 " + "b" * 60 + "\n正文"
        assert self.merger._derive_title(long_content, "X") == "1.1 " + "a" * 60 + " …"


class TestTitleOverridesWrongLlm:
    """When a segment has real section headers, the content-derived title
    must win over a wrong-but-present LLM suggested_title. Catches the
    'title one section ahead' bug (0065 titled Core i7 but containing 7.5.2)."""

    def test_content_section_title_overrides_wrong_llm_title(self, monkeypatch):
        anchors = json.dumps({
            "anchors": [
                {"anchor": "## 7.5.2 线性地址到物理地址的转换", "description": "",
                 "suggested_title": "Core i7 Address Translation"},
            ],
            "is_atomic": False,
        })
        merger, _ = make_merger(monkeypatch, anchors, chunk_max_tokens=500, chunk_min_threshold=1)
        content = (
            "## 7.4 存储保护机制\n" + "x" * 1500 + "\n"
            "## 7.5.2 线性地址到物理地址的转换\n" + "y" * 1500 + "\n"
            "## 1. 控制寄存器\n" + "z" * 1500
        )
        node = ChunkNode(id="chunk_0001", title="第 7 章 虚拟存储器", parent_path=[],
                         content=content, start_line=100, end_line=105)
        merger.recursive_peel(node)
        assert len(node.children) == 2
        assert node.children[1].title == "7.5.2 线性地址到物理地址的转换"


class TestChildLineRanges:
    """Children must carry their own source line span, not the parent's
    whole-chapter range. Catches the frozen start_line/end_line copy."""

    def test_children_get_distinct_nested_line_ranges(self, monkeypatch):
        anchors = json.dumps({
            "anchors": [{"anchor": "## 7.7 Section B", "description": "", "suggested_title": "Title B"}],
            "is_atomic": False,
        })
        merger, _ = make_merger(monkeypatch, anchors, chunk_max_tokens=500, chunk_min_threshold=1)
        content = "## 7.6 Section A\n" + "a" * 1500 + "\n## 7.7 Section B\n" + "b" * 1500
        node = ChunkNode(id="chunk_0001", title="Big Chapter", parent_path=[],
                         content=content, start_line=100, end_line=103)
        merger.recursive_peel(node)
        assert len(node.children) == 2
        assert (node.children[0].start_line, node.children[0].end_line) == (100, 101)
        assert (node.children[1].start_line, node.children[1].end_line) == (102, 103)

    def test_merged_child_line_range_spans_both_segments(self, monkeypatch):
        anchors = json.dumps({
            "anchors": [
                {"anchor": "## 7.7 B", "description": "", "suggested_title": "B"},
                {"anchor": "## 7.8 C", "description": "", "suggested_title": "C"},
            ],
            "is_atomic": False,
        })
        merger, _ = make_merger(monkeypatch, anchors, chunk_max_tokens=500, chunk_min_threshold=1000)
        content = (
            "## 7.6 A\n" + "a" * 1500 + "\n"
            "## 7.7 B\n" + "b" * 1500 + "\n"
            "## 7.8 C\n" + "c" * 50
        )
        node = ChunkNode(id="chunk_0001", title="Big Chapter", parent_path=[],
                         content=content, start_line=100, end_line=105)
        merger.recursive_peel(node)
        # tiny third segment merges into the second; its span must cover both
        assert len(node.children) == 2
        assert (node.children[0].start_line, node.children[0].end_line) == (100, 101)
        assert (node.children[1].start_line, node.children[1].end_line) == (102, 105)


class TestTinyMergeKeepsTitles:
    """Merging a tiny chunk must not drop section names when the adjacent
    title already contains ' & ' (multi-section derived titles)."""

    def test_tiny_leadin_merged_into_multisection_chunk_keeps_title(self, monkeypatch):
        anchors = json.dumps({
            "anchors": [{"anchor": "## 7.7 B", "description": "", "suggested_title": "B"}],
            "is_atomic": False,
        })
        merger, _ = make_merger(monkeypatch, anchors, chunk_max_tokens=500, chunk_min_threshold=1000)
        content = (
            "## 7.6 A\n短\n"
            "## 7.7 B\n" + "b" * 2200 + "\n"
            "## 7.8 C\n" + "c" * 200
        )
        node = ChunkNode(id="chunk_0001", title="Big Chapter", parent_path=[],
                         content=content, start_line=100, end_line=105)
        merger.recursive_peel(node)
        assert len(node.children) == 1
        assert (node.children[0].start_line, node.children[0].end_line) == (100, 105)
        assert node.children[0].title == "7.6 A & 7.7 B & 7.8 C"

    def test_tiny_tail_merged_into_multisection_chunk_keeps_title(self, monkeypatch):
        anchors = json.dumps({
            "anchors": [
                {"anchor": "## 7.7 B", "description": "", "suggested_title": "B"},
                {"anchor": "## 7.9 D", "description": "", "suggested_title": "D"},
            ],
            "is_atomic": False,
        })
        merger, _ = make_merger(monkeypatch, anchors, chunk_max_tokens=500, chunk_min_threshold=1000)
        content = (
            "## 7.6 A\n" + "a" * 1500 + "\n"
            "## 7.7 B\n" + "b" * 2200 + "\n"
            "## 7.8 C\n" + "c" * 200 + "\n"
            "## 7.9 D\n短"
        )
        node = ChunkNode(id="chunk_0001", title="Big Chapter", parent_path=[],
                         content=content, start_line=100, end_line=107)
        merger.recursive_peel(node)
        assert len(node.children) == 2
        assert node.children[1].title == "7.7 B & 7.8 C & 7.9 D"


class TestChildLineRangePrecision:
    """Child line ranges must map trimmed segments back to real source lines,
    survive merges + deeper recursion, and never invert."""

    def test_leading_blank_lines_are_excluded_from_start_line(self, monkeypatch):
        anchors = json.dumps({
            "anchors": [{"anchor": "## 7.7 B", "description": "", "suggested_title": "B"}],
            "is_atomic": False,
        })
        merger, _ = make_merger(monkeypatch, anchors, chunk_max_tokens=500, chunk_min_threshold=1)
        content = "\n\n## 7.6 A\n" + "a" * 1500 + "\n## 7.7 B\n" + "b" * 1500
        node = ChunkNode(id="chunk_0001", title="Big Chapter", parent_path=[],
                         content=content, start_line=10, end_line=15)
        merger.recursive_peel(node)
        assert len(node.children) == 2
        assert (node.children[0].start_line, node.children[0].end_line) == (12, 13)
        assert (node.children[1].start_line, node.children[1].end_line) == (14, 15)

    def test_merged_child_content_preserves_original_source_slice(self, monkeypatch):
        anchors = json.dumps({
            "anchors": [
                {"anchor": "## 7.7 B", "description": "", "suggested_title": "B"},
                {"anchor": "## 7.8 C", "description": "", "suggested_title": "C"},
            ],
            "is_atomic": False,
        })
        merger, _ = make_merger(monkeypatch, anchors, chunk_max_tokens=500, chunk_min_threshold=1000)
        content = (
            "## 7.6 A\n" + "a" * 1500 + "\n"
            "## 7.7 B\n" + "b" * 1500 + "\n"
            "## 7.8 C\n" + "c" * 50
        )
        node = ChunkNode(id="chunk_0001", title="Big Chapter", parent_path=[],
                         content=content, start_line=100, end_line=105)
        merger.recursive_peel(node)
        assert node.children[1].content == "## 7.7 B\n" + "b" * 1500 + "\n## 7.8 C\n" + "c" * 50

    def test_recursive_split_after_merge_keeps_line_mapping(self, monkeypatch):
        responses = [
            json.dumps({
                "anchors": [{"anchor": "## 7.7 B", "description": "", "suggested_title": "B"}],
                "is_atomic": False,
            }),
            json.dumps({
                "anchors": [{"anchor": "## 7.8 C", "description": "", "suggested_title": "C"}],
                "is_atomic": False,
            }),
            json.dumps({"anchors": [], "is_atomic": False}),
        ]
        merger, _ = make_merger(monkeypatch, responses, chunk_max_tokens=500, chunk_min_threshold=1000)
        content = (
            "## 7.6 A\n短\n"
            "## 7.7 B\n" + "b" * 2200 + "\n"
            "## 7.8 C\n" + "c" * 1500
        )
        node = ChunkNode(id="chunk_0001", title="Big Chapter", parent_path=[],
                         content=content, start_line=100, end_line=105)
        merger.recursive_peel(node)
        assert len(node.children) == 1
        merged = node.children[0]
        assert len(merged.children) == 2
        assert (merged.children[0].start_line, merged.children[0].end_line) == (100, 103)
        assert (merged.children[1].start_line, merged.children[1].end_line) == (104, 105)

    def test_end_line_never_precedes_start_line_for_empty_parent_range(self, monkeypatch):
        anchors = json.dumps({
            "anchors": [{"anchor": "## 7.7 B", "description": "", "suggested_title": "B"}],
            "is_atomic": False,
        })
        merger, _ = make_merger(monkeypatch, anchors, chunk_max_tokens=500, chunk_min_threshold=1)
        content = "## 7.6 A\n" + "a" * 1500 + "\n## 7.7 B\n" + "b" * 1500
        node = ChunkNode(id="chunk_0001", title="Chapter", parent_path=[],
                         content=content, start_line=0, end_line=0)
        merger.recursive_peel(node)
        assert (node.children[1].start_line, node.children[1].end_line) == (2, 2)


class TestContentFilterPropagation:
    def test_content_filter_error_is_not_swallowed(self, monkeypatch):
        from utils.llm_client import LLMContentFilterError

        class FilterLLM:
            def chat(self, prompt):
                raise LLMContentFilterError("安全过滤")

        monkeypatch.setattr("core.tree_merger.LLMClient", lambda stage: FilterLLM())
        merger = TreeMerger()
        merger.chunk_max_tokens = 500
        node = ChunkNode(id="chunk_0001", title="Big", parent_path=[], content="x" * 60000)
        with pytest.raises(LLMContentFilterError):
            merger.recursive_peel(node)
        assert merger.peel_errors == 0


TITLE_FIXTURE_PATH = (
    Path(__file__).resolve().parent.parent
    / "packages" / "sdk" / "test" / "fixtures" / "tree_title_parity.json"
)
TITLE_FIXTURE_CASES = json.loads(TITLE_FIXTURE_PATH.read_text(encoding="utf-8"))["cases"]


class TestDeriveTitleParityFixture:
    @pytest.mark.parametrize("case", TITLE_FIXTURE_CASES, ids=lambda c: c["name"])
    def test_matches_shared_fixture(self, case):
        merger = TreeMerger()
        assert merger._derive_title(case["content"], case["parent"]) == case["expected"]

    def test_old_version_cache_entry_is_ignored(self, monkeypatch, tmp_path):
        cache_dir = tmp_path / "peeling_cache"
        cache_dir.mkdir()
        merger, fake = make_merger(monkeypatch, json.dumps({"anchors": [], "is_atomic": False}))
        merger.cache_dir = cache_dir
        merger.chunk_max_tokens = 500
        node = ChunkNode(id="chunk_0001", title="Big", parent_path=[], content="x" * 60000)
        key = merger._cache_key(node, 2)
        (cache_dir / f"{key}.json").write_text(
            json.dumps({"version": 1, "node": node.to_dict()}), encoding="utf-8"
        )
        merger.recursive_peel(node)
        assert len(fake.prompts) == 1
        assert merger.cache_hits == 0
        assert merger.cache_writes == 1


class TestFrontmatterYamlQuoting:
    def test_unsafe_titles_and_paths_are_single_quoted(self, tmp_path):
        merger = TreeMerger()
        root = ChunkNode(id="master", title="Document", parent_path=[])
        root.children = [
            ChunkNode(
                id="chunk_0001",
                title="*7.6 注意: 边界",
                parent_path=["Part: One", "*2"],
                content="body",
                iteration=2,
            ),
            ChunkNode(
                id="chunk_0002",
                title="Plain Safe Title",
                parent_path=["Chapter 1"],
                content="body",
                iteration=2,
            ),
        ]
        merger.save_results(tmp_path, root)

        unsafe = (tmp_path / "chunks" / "chunk_0001.md").read_text(encoding="utf-8")
        assert "title: '*7.6 注意: 边界'" in unsafe
        assert "parent_path: 'Part: One > *2'" in unsafe

        safe = (tmp_path / "chunks" / "chunk_0002.md").read_text(encoding="utf-8")
        assert "title: Plain Safe Title" in safe
        assert "parent_path: Chapter 1" in safe
