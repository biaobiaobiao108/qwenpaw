# -*- coding: utf-8 -*-
"""Resolve declared credential aliases through core providers."""

from ...credentials.bindings import resolve_credentials


class CredentialResolver:
    """Adapt a provider dict to the shape the MCP handler needs."""

    def __init__(self, providers):
        self._providers = providers

    async def resolve(self):
        return await resolve_credentials(self._providers)
