# -*- coding: utf-8 -*-
"""Bounded task custody helpers."""

import asyncio
from typing import Any

TASK_STOP_SECONDS = 5.0


async def stop_task(task: asyncio.Task[Any], desc: str) -> None:
    """Cancel *task* and wait until it finishes or the budget expires."""
    if task.done():
        return
    if not task.cancelling():
        task.cancel()
    _, pending = await asyncio.wait({task}, timeout=TASK_STOP_SECONDS)
    if pending:
        raise TimeoutError(
            f"task {desc!r} did not stop in {TASK_STOP_SECONDS:g}s",
        )
    try:
        task.result()
    except asyncio.CancelledError:
        return
