# -*- coding: utf-8 -*-
"""Stable errors formerly raised by the plugin SDK."""


class SDKError(RuntimeError):
    """Base error for SDK contract violations."""


class SDKCompatibilityError(SDKError):
    """The declared SDK version or capability is unavailable."""


class SDKAccessError(SDKError):
    """The requested object is outside this caller's authorized scope."""


class SDKRestartRequiredError(SDKCompatibilityError):
    """A dependency change requires a fresh host process."""

    needs_restart = True


class StaleContextError(SDKError):
    """An operation belongs to a stopped or superseded instance."""


class ResourceError(SDKError):
    """A managed resource cannot be created or stopped safely."""


class ToolInputError(SDKError):
    """Tool arguments do not satisfy the declared schema."""


class PluginBusyError(RuntimeError):
    """A lifecycle operation cannot replace resources used by a command."""

    def __init__(self, plugin_id, count, *, can_interrupt=True):
        message = (
            "插件正在执行任务"
            if can_interrupt
            else "插件任务尚未停止，请稍后重试；若持续无法停止，请重启后再操作"
        )
        super().__init__(message)
        self.detail = {
            "code": "plugin_busy",
            "plugin_id": plugin_id,
            "message": message,
            "active_tasks": count,
            "can_interrupt": can_interrupt,
            "quiescent": False,
            "needs_restart": not can_interrupt,
        }
