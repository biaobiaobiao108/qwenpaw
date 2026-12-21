# -*- coding: utf-8 -*-
"""Read a loop mode's persisted loop_config.json."""

from pathlib import Path

from ..utils.json_utils import safe_json_loads


def read_loop_config(loop_dir: Path) -> dict:
    p = Path(loop_dir) / "loop_config.json"
    if not p.exists():
        return {}
    return safe_json_loads(p.read_text(encoding="utf-8"), str(p))
