-- Anonymous Stranger Platform - PostgreSQL Schema
-- Run this against your PostgreSQL database when DATABASE_URL is configured.

CREATE TABLE IF NOT EXISTS anonymous_users (
    user_id VARCHAR(20) PRIMARY KEY,               -- e.g. USER-829451
    session_token_hash VARCHAR(128) NOT NULL UNIQUE,
    display_alias VARCHAR(40) NOT NULL DEFAULT 'Stranger',
    avatar_color VARCHAR(16) NOT NULL DEFAULT '#6366f1',
    avatar_icon VARCHAR(16) NOT NULL DEFAULT '✦',
    is_online BOOLEAN NOT NULL DEFAULT FALSE,
    last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    age_verified BOOLEAN NOT NULL DEFAULT FALSE,
    birth_year INTEGER,
    is_banned BOOLEAN NOT NULL DEFAULT FALSE,
    ban_reason TEXT,
    banned_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS blocks (
    blocker_id VARCHAR(20) NOT NULL REFERENCES anonymous_users(user_id) ON DELETE CASCADE,
    blocked_id VARCHAR(20) NOT NULL REFERENCES anonymous_users(user_id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (blocker_id, blocked_id)
);

CREATE TABLE IF NOT EXISTS private_messages (
    id VARCHAR(64) PRIMARY KEY,
    sender_id VARCHAR(20) NOT NULL REFERENCES anonymous_users(user_id) ON DELETE CASCADE,
    recipient_id VARCHAR(20) NOT NULL REFERENCES anonymous_users(user_id) ON DELETE CASCADE,
    body TEXT,
    media_data TEXT,
    media_type VARCHAR(64),
    status VARCHAR(16) NOT NULL DEFAULT 'sent',      -- sent, delivered, read
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_private_messages_pair
    ON private_messages (sender_id, recipient_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_private_messages_recipient
    ON private_messages (recipient_id, created_at DESC);

CREATE TABLE IF NOT EXISTS reports (
    id VARCHAR(64) PRIMARY KEY,
    reporter_id VARCHAR(20) NOT NULL,
    reported_id VARCHAR(20) NOT NULL,
    context VARCHAR(32) NOT NULL DEFAULT 'random_chat', -- random_chat, video_chat, voice_chat, private_message
    reason VARCHAR(120) NOT NULL,
    details TEXT,
    message_excerpt TEXT,
    status VARCHAR(24) NOT NULL DEFAULT 'pending',      -- pending, reviewed, dismissed, action_taken
    admin_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_reports_status
    ON reports (status, created_at DESC);

CREATE TABLE IF NOT EXISTS platform_settings (
    key VARCHAR(64) PRIMARY KEY,
    value_json JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO platform_settings (key, value_json) VALUES
    ('general', '{"maintenanceMode": false, "allowTextChat": true, "allowVoiceChat": true, "allowVideoChat": true, "allowPrivateMessages": true, "allowImageUploads": true, "requireAgeVerification": true, "minAgeYears": 18, "profanityFilterEnabled": true, "announcement": ""}'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS stats_counters (
    key VARCHAR(64) PRIMARY KEY,
    value BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO stats_counters (key, value) VALUES
    ('total_matches', 0),
    ('total_messages', 0),
    ('total_calls', 0)
ON CONFLICT (key) DO NOTHING;
