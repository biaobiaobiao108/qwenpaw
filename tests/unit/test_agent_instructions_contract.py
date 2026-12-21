# -*- coding: utf-8 -*-
"""Contract tests for agent-facing instructions and bundled skills.

Rules under test (stated in AGENTS.md):

* every bundled skill ships as an ``<name>-en`` / ``<name>-zh`` pair
  with identical file sets and byte-identical ``scripts/``;
* the runtime workspace templates keep their heartbeat markers;
* lint/pre-commit configuration must not reference deleted paths
  (``website/``, ``e2e/``, ``plugins/``, ``console/src-tauri/``,
  ``scripts/pack/``).
"""

from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SKILLS_ROOT = REPO_ROOT / "src/qwenpaw/agents/skills"

DELETED_PATH_MARKERS = (
    "website/",
    "e2e/",
    "plugins/",
    "console/src-tauri/",
    "scripts/pack/",
    "src-tauri",
    "dist-tauri",
)


def _skill_pairs() -> dict[str, dict[str, Path]]:
    pairs: dict[str, dict[str, Path]] = {}
    for entry in sorted(SKILLS_ROOT.iterdir()):
        if not entry.is_dir():
            continue
        if entry.name.endswith("-en"):
            pairs.setdefault(entry.name[:-3], {})["en"] = entry
        elif entry.name.endswith("-zh"):
            pairs.setdefault(entry.name[:-3], {})["zh"] = entry
    return pairs


def _relative_files(root: Path) -> set[str]:
    return {
        str(path.relative_to(root))
        for path in root.rglob("*")
        if path.is_file() and "__pycache__" not in path.parts
    }


def test_bundled_skills_ship_en_zh_pairs_with_identical_scripts() -> None:
    pairs = _skill_pairs()
    assert pairs, "no bundled skills found"
    for name, variants in sorted(pairs.items()):
        assert set(variants) == {"en", "zh"}, f"{name}: missing language variant"
        en_files = _relative_files(variants["en"])
        zh_files = _relative_files(variants["zh"])
        assert en_files == zh_files, (
            f"{name}: en/zh file sets differ: "
            f"en-only={sorted(en_files - zh_files)} "
            f"zh-only={sorted(zh_files - en_files)}"
        )
        for rel in sorted(en_files):
            if rel.startswith("scripts/"):
                assert (variants["en"] / rel).read_bytes() == (
                    variants["zh"] / rel
                ).read_bytes(), f"{name}: {rel} differs between en/zh"


def test_runtime_templates_keep_heartbeat_markers() -> None:
    for lang in ("en", "zh"):
        text = (
            REPO_ROOT
            / f"src/qwenpaw/agents/md_files/{lang}/AGENTS.md"
        ).read_text(encoding="utf-8")
        assert "<!-- heartbeat:start -->" in text, lang
        assert "<!-- heartbeat:end -->" in text, lang


def test_check_configs_do_not_reference_deleted_paths() -> None:
    configs = [
        ".pre-commit-config.yaml",
        "console/eslint.config.js",
    ]
    for rel in configs:
        text = (REPO_ROOT / rel).read_text(encoding="utf-8")
        for marker in DELETED_PATH_MARKERS:
            assert marker not in text, f"{rel}: stale reference {marker!r}"
