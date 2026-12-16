-- AI Database Schema Metadata & Role-to-Table RBAC Schema for chatbot_gateway (PostgreSQL)

CREATE TABLE IF NOT EXISTS ai_db_tables (
    id UUID PRIMARY KEY,
    table_name VARCHAR(150) NOT NULL,
    display_name VARCHAR(150) NULL,
    description TEXT NOT NULL,
    required_group_by_cols JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_by VARCHAR(128) NULL,
    updated_by VARCHAR(128) NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_db_tables_name_active_unique
    ON ai_db_tables (LOWER(table_name))
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ai_db_tables_active_sort
    ON ai_db_tables (is_active, sort_order ASC, table_name ASC)
    WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS ai_db_table_columns (
    id UUID PRIMARY KEY,
    table_id UUID NOT NULL REFERENCES ai_db_tables(id) ON DELETE CASCADE,
    column_name VARCHAR(100) NOT NULL,
    data_type VARCHAR(50) NULL,
    description TEXT NOT NULL,
    property_key VARCHAR(100) NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_ai_db_table_columns_table_col UNIQUE (table_id, column_name)
);

CREATE INDEX IF NOT EXISTS idx_ai_db_table_columns_table_sort
    ON ai_db_table_columns (table_id, sort_order ASC, column_name ASC);

CREATE TABLE IF NOT EXISTS ai_role_table_permissions (
    id UUID PRIMARY KEY,
    role_name VARCHAR(100) NOT NULL,
    table_id UUID NULL REFERENCES ai_db_tables(id) ON DELETE CASCADE,
    allow_all BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_by VARCHAR(128) NULL,
    updated_by VARCHAR(128) NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_ai_role_table_permissions_wildcard
        CHECK ((allow_all = TRUE AND table_id IS NULL) OR (allow_all = FALSE AND table_id IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_role_table_permissions_role_table
    ON ai_role_table_permissions (role_name, table_id)
    WHERE table_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_role_table_permissions_role_allow_all
    ON ai_role_table_permissions (role_name)
    WHERE allow_all = TRUE;

CREATE INDEX IF NOT EXISTS idx_ai_role_table_permissions_role_name
    ON ai_role_table_permissions (role_name);
