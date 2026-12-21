# -*- coding: utf-8 -*-
"""Channel registry: built-in console + in-process official channels."""

from __future__ import annotations

import importlib

from .base import BaseChannel
from .inprocess import BUILTIN_CHANNEL_FACTORIES

_BUILTIN_SPECS: dict[str, tuple[str, str]] = {
    "console": (".console", "ConsoleChannel"),
}

_BUILTIN_CHANNEL_CACHE: dict[str, type[BaseChannel]] | None = None


def _load_builtin_channels() -> dict[str, type[BaseChannel]]:
    out: dict[str, type[BaseChannel]] = {}
    for key, (module_name, class_name) in _BUILTIN_SPECS.items():
        mod = importlib.import_module(module_name, package=__package__)
        cls = getattr(mod, class_name)
        if not (
            isinstance(cls, type)
            and issubclass(cls, BaseChannel)
            and cls is not BaseChannel
        ):
            raise TypeError(
                f"{module_name}.{class_name} is not a BaseChannel subtype",
            )
        out[key] = cls
    return out


def _get_cached_builtin_channels() -> dict[str, type[BaseChannel]]:
    global _BUILTIN_CHANNEL_CACHE
    if _BUILTIN_CHANNEL_CACHE is None:
        _BUILTIN_CHANNEL_CACHE = _load_builtin_channels()
    return dict(_BUILTIN_CHANNEL_CACHE)


def clear_builtin_channel_cache() -> None:
    """Reset built-in channel cache. Primarily for tests."""
    global _BUILTIN_CHANNEL_CACHE
    _BUILTIN_CHANNEL_CACHE = None


BUILTIN_CHANNEL_KEYS = frozenset(
    {*_BUILTIN_SPECS.keys(), *BUILTIN_CHANNEL_FACTORIES.keys()}
)

OFFICIAL_CHANNEL_KEYS = frozenset(BUILTIN_CHANNEL_FACTORIES.keys())


def get_channel_registry() -> dict[str, type[BaseChannel]]:
    """Console + the five builtin official channels (in-process drivers)."""
    out: dict[str, type[BaseChannel]] = dict(_get_cached_builtin_channels())
    for key, factory in BUILTIN_CHANNEL_FACTORIES.items():
        out[key] = factory  # type: ignore[assignment]
    return out


def selected_process_channels() -> frozenset[str]:
    """Channels routed through the in-process proxy (name kept for callers)."""
    return OFFICIAL_CHANNEL_KEYS
