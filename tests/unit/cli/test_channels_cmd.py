# -*- coding: utf-8 -*-
# pylint: disable=protected-access,redefined-outer-name
"""Tests for interactive plugin channel configuration."""

import json
from pathlib import Path
import sys
from unittest.mock import patch

import click
from click.testing import CliRunner
import pytest

from qwenpaw.cli import channels_cmd
from qwenpaw.config.config import WeChatConfig


@pytest.mark.parametrize("path", ["", "custom-token"])
def test_wechat_configurator_keeps_the_token_file_input(path, monkeypatch):
    config = WeChatConfig(enabled=True, bot_token_file=path)
    monkeypatch.setattr(channels_cmd, f"prompt_confirm", lambda *a, **kw: True)

    @click.command()
    def configure():
        channels_cmd.configure_wechat(config)

    result = CliRunner().invoke(configure, input=f"\n" * 12)
    assert result.exit_code == 0, result.output
    assert config.bot_token_file == path
    assert f"in this agent's workspace" in result.output
    assert (
        f"~/.qwenpaw/workspaces/default/wechat/wechat_bot_token"
        in result.output
    )


def test_interactive_config_loads_plugins_before_building_menu():
    """Build the menu from a single catalog read after plugin registration."""
    calls = []

    def load_plugins():
        calls.append("load")

    def read_catalog():
        calls.append("catalog")
        return {}

    with (
        patch.object(
            channels_cmd,
            "_load_channel_plugins_for_cli",
            side_effect=load_plugins,
        ),
        patch.object(
            channels_cmd,
            "get_configurable_channel_catalog",
            side_effect=read_catalog,
        ),
        patch.object(channels_cmd, "get_channel_registry", return_value={}),
        patch.object(channels_cmd, "prompt_select", return_value="exit"),
    ):
        channels_cmd.configure_channels_interactive(channels_cmd.Config())

    assert calls == ["load", "catalog"]
