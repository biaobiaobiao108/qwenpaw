# -*- coding: utf-8 -*-
"""Setuptools package discovery."""

from setuptools import find_namespace_packages, setup

packages = find_namespace_packages(
    "src",
    exclude=["qwenpaw.harnesses", "qwenpaw.harnesses.*"],
)
packages.append("qwenpawmail_mcp")
packages.extend(
    f"qwenpawmail_mcp.{name}"
    for name in find_namespace_packages(
        "packages/qwenpawmail-mcp/src/qwenpawmail_mcp"
    )
)

setup(packages=packages)
