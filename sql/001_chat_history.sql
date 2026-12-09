-- Persistent Chat History Schema for chatbot_gateway (PostgreSQL)

CREATE TABLE IF NOT EXISTS chat_conversations (
    id VARCHAR(128) PRIMARY KEY,
    user_id VARCHAR(128) NOT NULL,
    title VARCHAR(255) NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'idle',
    last_run JSONB NULL,
    last_message_preview VARCHAR(200) NULL,
    last_message_at TIMESTAMPTZ NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_conversations_user_updated
    ON chat_conversations (user_id, updated_at DESC, id DESC)
    WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS chat_messages (
    seq BIGSERIAL NOT NULL UNIQUE,
    id VARCHAR(128) PRIMARY KEY,
    conversation_id VARCHAR(128) NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    user_id VARCHAR(128) NOT NULL,
    role VARCHAR(32) NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    client_message_id VARCHAR(128) NULL,
    run_id VARCHAR(128) NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'completed',
    meta JSONB NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_conv_seq
    ON chat_messages (conversation_id, seq ASC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_conv_client_msg
    ON chat_messages (conversation_id, client_message_id)
    WHERE client_message_id IS NOT NULL;
