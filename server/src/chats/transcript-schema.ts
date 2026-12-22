// Copied verbatim from src/qwenpaw/app/chats/event_schema.py and
// transcript_schema.py (SCHEMA = EVENT_SCHEMA + transcript tables).
// Transcript databases are only ever created fresh with this schema;
// validate_database in transcript-schema checks application_id and
// user_version before any read, matching the Python store.
export const TRANSCRIPT_APPLICATION_ID = 0x51504345;
export const TRANSCRIPT_SCHEMA_VERSION = 1;
export const TRANSCRIPT_SCHEMA_SQL = `
CREATE TABLE event_log (
    seq              INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id         TEXT NOT NULL UNIQUE,
    event_type       TEXT NOT NULL,
    payload_version  INTEGER NOT NULL CHECK(payload_version > 0),
    turn_id          TEXT,
    message_id       TEXT,
    block_id         TEXT,
    payload_json     TEXT NOT NULL CHECK(json_valid(payload_json)),
    payload_hash     TEXT NOT NULL,
    idempotency_key  TEXT NOT NULL UNIQUE,
    recorded_at      TEXT NOT NULL
);

CREATE INDEX event_log_turn ON event_log(turn_id, seq);
CREATE INDEX event_log_message ON event_log(message_id, seq);
CREATE INDEX event_log_type ON event_log(event_type, seq);

CREATE TABLE content_objects (
    content_hash  TEXT PRIMARY KEY,
    codec         TEXT NOT NULL,
    payload       BLOB NOT NULL,
    byte_length   INTEGER NOT NULL CHECK(byte_length >= 0)
);

CREATE TABLE projection_watermarks (
    projector_name     TEXT PRIMARY KEY,
    projector_version  INTEGER NOT NULL CHECK(projector_version > 0),
    last_event_seq     INTEGER NOT NULL CHECK(last_event_seq >= 0),
    updated_at         TEXT NOT NULL
);



CREATE TABLE IF NOT EXISTS transcript_sessions (
    session_id       TEXT PRIMARY KEY,
    storage_id       TEXT NOT NULL UNIQUE,
    user_id          TEXT NOT NULL,
    channel          TEXT NOT NULL,
    next_turn_seq    INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS transcript_turns (
    session_id       TEXT NOT NULL,
    turn_seq         INTEGER NOT NULL,
    turn_id          TEXT NOT NULL,
    status           TEXT NOT NULL
                     CHECK(status IN (
                         'running', 'completed',
                         'failed', 'cancelled'
    )),
    error_json       TEXT,
    replaces_turn_id TEXT,
    created_at       TEXT NOT NULL,
    finished_at      TEXT,
    PRIMARY KEY(session_id, turn_seq),
    UNIQUE(session_id, turn_id),
    FOREIGN KEY(session_id)
        REFERENCES transcript_sessions(session_id)
        ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS transcript_messages (
    session_id          TEXT NOT NULL,
    turn_id             TEXT NOT NULL,
    message_id          TEXT NOT NULL,
    ordinal             INTEGER NOT NULL CHECK(ordinal >= 0),
    role                TEXT NOT NULL,
    envelope_json       TEXT NOT NULL CHECK(
        json_valid(envelope_json) AND
        json_type(envelope_json, '$.content') IS NULL
    ),
    client_message_id   TEXT,
    superseded_at       TEXT,
    created_at          TEXT NOT NULL,
    finished_at         TEXT,
    PRIMARY KEY(session_id, message_id),
    UNIQUE(session_id, turn_id, ordinal),
    FOREIGN KEY(session_id, turn_id)
        REFERENCES transcript_turns(session_id, turn_id)
        ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS transcript_messages_client
    ON transcript_messages(
        session_id, client_message_id, created_at DESC
    );

CREATE TABLE IF NOT EXISTS session_runtime (
    session_id          TEXT PRIMARY KEY,
    context_generation  INTEGER NOT NULL DEFAULT 0,
    state_json          TEXT NOT NULL,
    current_usage_json  TEXT,
    updated_at          TEXT NOT NULL,
    FOREIGN KEY(session_id)
        REFERENCES transcript_sessions(session_id)
        ON DELETE CASCADE
);


CREATE TABLE IF NOT EXISTS transcript_blocks (
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    block_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    kind TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
    byte_length INTEGER NOT NULL CHECK(byte_length >= 0),
    version INTEGER NOT NULL CHECK(version > 0),
    PRIMARY KEY(session_id, block_id),
    UNIQUE(session_id, message_id, ordinal),
    FOREIGN KEY(session_id, message_id)
        REFERENCES transcript_messages(session_id, message_id)
        ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS context_nodes (
    node_hash TEXT PRIMARY KEY NOT NULL,
    parent_node_hash TEXT REFERENCES context_nodes(node_hash),
    item_hash TEXT NOT NULL REFERENCES content_objects(content_hash),
    length INTEGER NOT NULL CHECK(length > 0)
);
CREATE TABLE IF NOT EXISTS context_revisions (
    session_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    parent_revision_id TEXT,
    anchor_turn_id TEXT,
    kind TEXT NOT NULL CHECK(kind IN (
        'turn_commit', 'snapshot', 'usage_update', 'state_update',
        'clear', 'restore', 'migration_anchor',
        'migration_approximate'
    )),
    context_generation INTEGER NOT NULL,
    current_usage_json TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY(session_id, revision_id),
    FOREIGN KEY(session_id) REFERENCES transcript_sessions(session_id)
        ON DELETE CASCADE,
    FOREIGN KEY(session_id, parent_revision_id)
        REFERENCES context_revisions(session_id, revision_id)
);
CREATE INDEX IF NOT EXISTS context_revisions_turn
    ON context_revisions(session_id, anchor_turn_id);
CREATE TABLE IF NOT EXISTS revision_components (
    session_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    component_key TEXT NOT NULL,
    content_hash TEXT NOT NULL REFERENCES content_objects(content_hash),
    PRIMARY KEY(session_id, revision_id, component_key),
    FOREIGN KEY(session_id, revision_id)
        REFERENCES context_revisions(session_id, revision_id)
        ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS current_context_revision (
    session_id TEXT PRIMARY KEY NOT NULL,
    revision_id TEXT NOT NULL,
    FOREIGN KEY(session_id, revision_id)
        REFERENCES context_revisions(session_id, revision_id)
        ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS turn_context_revision (
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    PRIMARY KEY(session_id, turn_id),
    FOREIGN KEY(session_id, turn_id)
        REFERENCES transcript_turns(session_id, turn_id) ON DELETE CASCADE,
    FOREIGN KEY(session_id, revision_id)
        REFERENCES context_revisions(session_id, revision_id)
);
CREATE TABLE IF NOT EXISTS projection_turn_usage (
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    usage_json TEXT NOT NULL CHECK(json_valid(usage_json)),
    event_seq INTEGER NOT NULL REFERENCES event_log(seq),
    PRIMARY KEY(session_id, turn_id),
    FOREIGN KEY(session_id, turn_id)
        REFERENCES transcript_turns(session_id, turn_id) ON DELETE CASCADE
);

CREATE VIEW IF NOT EXISTS transcript_message_payloads AS
SELECT m.*, json_set(m.envelope_json, '$.content', json((
    SELECT COALESCE(json_group_array(json(payload_json)), '[]')
    FROM (
        SELECT b.payload_json FROM transcript_blocks b
        WHERE b.session_id = m.session_id AND b.message_id = m.message_id
        ORDER BY b.ordinal
    )
))) AS payload_json
FROM transcript_messages m;
`;
