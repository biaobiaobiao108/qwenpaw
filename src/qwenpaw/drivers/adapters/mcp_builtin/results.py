# -*- coding: utf-8 -*-
"""Convert MCP wire values to plain values for the AgentScope adapter."""

from collections.abc import Mapping
from types import SimpleNamespace


def plain(value):
    if hasattr(value, "model_dump"):
        return value.model_dump(mode="json", by_alias=True, exclude_none=True)
    if isinstance(value, Mapping):
        return {key: plain(item) for key, item in value.items()}
    if isinstance(value, (tuple, list)):
        return [plain(item) for item in value]
    return value


def call_result(value):
    """Return a namespace whose content items carry .text/.data/.mimeType.

    ``drivers.adapters.agentscope_tool._blocks_from_value`` reads
    ``content``/``isError``/``structuredContent`` attributes, so plain
    dicts converted to namespaces keep that branch working.
    """
    raw = plain(value)
    if not isinstance(raw, Mapping):
        raw = {"content": [raw]}
    content = []
    for item in raw.get("content", ()) or ():
        if isinstance(item, Mapping):
            content.append(SimpleNamespace(**item))
        else:
            content.append(item)
    return SimpleNamespace(
        content=content,
        isError=bool(raw.get("isError", raw.get("is_error", False))),
        structuredContent=raw.get(
            "structuredContent", raw.get("structured_content")
        ),
        metadata={
            "mcp": {
                key: item
                for key, item in raw.items()
                if key
                not in {
                    "content",
                    "isError",
                    "is_error",
                    "structuredContent",
                    "structured_content",
                }
            }
        },
    )
