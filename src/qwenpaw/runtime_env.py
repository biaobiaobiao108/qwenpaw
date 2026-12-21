# -*- coding: utf-8 -*-
"""Runtime environment variable names shared across server modules."""

DESKTOP_APP_ENV = "QWENPAW_DESKTOP_APP"
DESKTOP_CORS_ORIGINS_ENV = "QWENPAW_CORS_ORIGINS"
RUNTIME_CONTROL_TOKEN_ENV = "QWENPAW_RUNTIME_CONTROL_TOKEN"
DESKTOP_MANAGED_PLAYWRIGHT_ENV = "QWENPAW_DESKTOP_MANAGED_PLAYWRIGHT"

DESKTOP_CORS_ORIGINS = (
    "tauri://localhost",
    "https://tauri.localhost",
    "http://tauri.localhost",
)
