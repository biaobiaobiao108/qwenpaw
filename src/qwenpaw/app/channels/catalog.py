# -*- coding: utf-8 -*-
"""Builtin channel catalog: console + five in-process official channels."""

from __future__ import annotations

import logging

logger = logging.getLogger(__name__)


def _builtin_rows():
    from .channel_config import channel_config_defaults
    from .inprocess import BUILTIN_CHANNEL_KEYS_TUPLE, builtin_descriptor

    rows = {}
    for key in BUILTIN_CHANNEL_KEYS_TUPLE:
        descriptor = builtin_descriptor(key)
        rows[key] = {
            "label": descriptor.label.get("en", key),
            "description": "",
            "plugin_id": key,
            "owner": "builtin",
            "form_kind": "schema",
            "process_mode": "in_process",
            "config_schema": descriptor.config_schema,
            "config_fields": config_fields(
                descriptor.config_schema, descriptor.config_fields
            ),
            "defaults": channel_config_defaults(descriptor.config_schema),
            "availability": "validated",
            "global_enabled": True,
            "icon": "",
            "doc_url": "https://qwenpaw.agentscope.io/docs/channels",
        }
    return rows


def _assemble_channel_catalog(saved_keys=()):
    from ...config.config import ChannelConfig
    from .registry import BUILTIN_CHANNEL_KEYS

    result = {}
    for key, field in ChannelConfig.model_fields.items():
        model = field.annotation
        result[key] = {
            "label": key,
            "description": "",
            "plugin_id": "",
            "owner": "builtin" if key in BUILTIN_CHANNEL_KEYS else "",
            "form_kind": key,
            "process_mode": "in_process",
            "config_fields": config_fields(model.model_json_schema()),
            "defaults": model().model_dump(mode="json"),
        }
    for key, row in _builtin_rows().items():
        base = result.setdefault(
            key, {"label": key, "description": "", "form_kind": "schema"}
        )
        base.update(row)
    for key in saved_keys:
        result.setdefault(
            key,
            {
                "label": key,
                "description": "",
                "plugin_id": key,
                "owner": key,
                "form_kind": "key_value",
                "process_mode": "in_process",
                "availability": "missing_code",
                "global_enabled": True,
                "config_fields": [],
            },
        )
    return result


def get_configurable_channel_catalog(saved_keys=()):
    """Keep the synchronous CLI catalog available."""
    return _assemble_channel_catalog(saved_keys)


async def get_configurable_channel_catalog_async(saved_keys=()):
    """Assemble the builtin catalog (no filesystem plugin discovery)."""
    return _assemble_channel_catalog(saved_keys)


RESPONSE_FIELDS = frozenset(
    {
        "isBuiltin",
        "owner",
        "form_kind",
        "process_mode",
        "availability",
        "qrcode_available",
        "global_enabled",
        "runtime_state",
        "repair",
        "update",
        "diagnostic",
        "config_schema",
        "config_fields",
        "defaults",
        "label",
        "description",
        "plugin_id",
        "icon",
        "doc_url",
    },
)


def config_fields(schema, names=None):
    """Adapt scalar schema fields to the Console's existing widgets."""
    properties = schema.get("properties", {})
    requested = [
        name
        for name in (names if names is not None else properties)
        if isinstance(name, str) and name in properties
    ]
    presentation = schema.get("x-ui", {})
    layout = (
        presentation.get("config_fields", [])
        if isinstance(presentation, dict)
        else []
    )
    declared = {}
    for item in layout if isinstance(layout, list) else ():
        if isinstance(item, dict) and item.get("name") in requested:
            declared.setdefault(item["name"], item)
    ordered = [
        *declared,
        *(name for name in requested if name not in declared),
    ]
    result = []
    for name in ordered:
        field = dict(properties[name])
        alternatives = field.get("anyOf", [])
        value = next(
            (item for item in alternatives if item.get("type") != "null"),
            field,
        )
        kind = value.get("type")
        if isinstance(kind, list):
            choices = [item for item in kind if item != "null"]
            kind = choices[0] if len(choices) == 1 else None
        if not isinstance(kind, str) or kind not in {
            "boolean",
            "integer",
            "number",
            "string",
            "object",
            "array",
        }:
            continue
        widget = {
            "boolean": "switch",
            "integer": "number",
            "number": "number",
            "object": "json",
            "array": "json",
        }.get(kind, "text")
        row = {"name": name, "label": field.get("title", name), "type": widget}
        if kind in {"object", "array"}:
            row["type"] = "json"
            row["json_type"] = kind
        if kind not in {"object", "array"} and "enum" in value:
            row.update(type="select", options=value["enum"])
        elif kind == "string" and any(
            part in name for part in ("secret", "token", "password")
        ):
            row["type"] = "password"
        local = field.get("x-ui", {})
        ui = {
            **declared.get(name, {}),
            **(local if isinstance(local, dict) else {}),
        }
        for key in ("label", "help", "placeholder"):
            if key in ui:
                row[key] = deepcopy(ui[key])
        if (
            kind == "string"
            and "enum" not in value
            and isinstance(ui.get("type"), str)
            and ui.get("type") in {"text", "password"}
        ):
            row["type"] = ui["type"]
        if type(ui.get("required")) is bool:
            row["required"] = ui["required"]
        if name in schema.get("required", ()):
            row["required"] = True
        if "default" in field:
            row["default"] = field["default"]
        result.append(row)
    return result


def clean_channel_config(value, schema=None):
    """Drop catalogue metadata unless the plugin declares it as a setting."""
    declared = schema.get("properties", {}) if schema is not None else {}
    return {
        key: item
        for key, item in value.items()
        if key not in RESPONSE_FIELDS or key in declared
    }


