import 'dotenv/config';
import { Pool } from 'pg';
import { logInfo, logWarn, logError } from '../utils/logger.js';

const PG_SCHEMA_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function validatePgSchema(schema = 'public') {
    const resolved = String(schema || 'public').trim();
    if (!PG_SCHEMA_REGEX.test(resolved)) {
        throw new Error(
            `PG_SCHEMA tidak valid: "${schema}". Gunakan huruf, angka, dan underscore (diawali huruf atau underscore).`
        );
    }
    return resolved;
}

export function isPostgresConfigured(env = process.env) {
    if (!env) return false;
    return Boolean(env.PG_URL || env.DATABASE_URL || (env.PG_HOST && env.PG_DATABASE));
}

export function buildSchemaSql(schema = 'public') {
    const safeSchema = validatePgSchema(schema);
    const statements = [];

    if (safeSchema !== 'public') {
        statements.push(`CREATE SCHEMA IF NOT EXISTS ${safeSchema};`);
    }

    statements.push(
        `CREATE TABLE IF NOT EXISTS ${safeSchema}.chat_conversations (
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
        );`,
        `CREATE INDEX IF NOT EXISTS idx_chat_conversations_user_updated
            ON ${safeSchema}.chat_conversations (user_id, updated_at DESC, id DESC)
            WHERE deleted_at IS NULL;`,
        `CREATE TABLE IF NOT EXISTS ${safeSchema}.chat_messages (
            seq BIGSERIAL NOT NULL UNIQUE,
            id VARCHAR(128) PRIMARY KEY,
            conversation_id VARCHAR(128) NOT NULL REFERENCES ${safeSchema}.chat_conversations(id) ON DELETE CASCADE,
            user_id VARCHAR(128) NOT NULL,
            role VARCHAR(32) NOT NULL,
            content TEXT NOT NULL DEFAULT '',
            client_message_id VARCHAR(128) NULL,
            run_id VARCHAR(128) NULL,
            status VARCHAR(32) NOT NULL DEFAULT 'completed',
            meta JSONB NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );`,
        `CREATE INDEX IF NOT EXISTS idx_chat_messages_conv_seq
            ON ${safeSchema}.chat_messages (conversation_id, seq ASC);`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_conv_client_msg
            ON ${safeSchema}.chat_messages (conversation_id, client_message_id)
            WHERE client_message_id IS NOT NULL;`
    );

    return statements;
}

export function buildAiConfigSchemaSql(schema = 'public') {
    const safeSchema = validatePgSchema(schema);
    const statements = [];

    if (safeSchema !== 'public') {
        statements.push(`CREATE SCHEMA IF NOT EXISTS ${safeSchema};`);
    }

    statements.push(
        `CREATE TABLE IF NOT EXISTS ${safeSchema}.ai_db_tables (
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
        );`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_db_tables_name_active_unique
            ON ${safeSchema}.ai_db_tables (LOWER(table_name))
            WHERE deleted_at IS NULL;`,
        `CREATE INDEX IF NOT EXISTS idx_ai_db_tables_active_sort
            ON ${safeSchema}.ai_db_tables (is_active, sort_order ASC, table_name ASC)
            WHERE deleted_at IS NULL;`,
        `CREATE TABLE IF NOT EXISTS ${safeSchema}.ai_db_table_columns (
            id UUID PRIMARY KEY,
            table_id UUID NOT NULL REFERENCES ${safeSchema}.ai_db_tables(id) ON DELETE CASCADE,
            column_name VARCHAR(100) NOT NULL,
            data_type VARCHAR(50) NULL,
            description TEXT NOT NULL,
            property_key VARCHAR(100) NULL,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT uq_ai_db_table_columns_table_col UNIQUE (table_id, column_name)
        );`,
        `CREATE INDEX IF NOT EXISTS idx_ai_db_table_columns_table_sort
            ON ${safeSchema}.ai_db_table_columns (table_id, sort_order ASC, column_name ASC);`,
        `CREATE TABLE IF NOT EXISTS ${safeSchema}.ai_role_table_permissions (
            id UUID PRIMARY KEY,
            role_name VARCHAR(100) NOT NULL,
            table_id UUID NULL REFERENCES ${safeSchema}.ai_db_tables(id) ON DELETE CASCADE,
            allow_all BOOLEAN NOT NULL DEFAULT FALSE,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            created_by VARCHAR(128) NULL,
            updated_by VARCHAR(128) NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT chk_ai_role_table_permissions_wildcard
                CHECK ((allow_all = TRUE AND table_id IS NULL) OR (allow_all = FALSE AND table_id IS NOT NULL))
        );`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_role_table_permissions_role_table
            ON ${safeSchema}.ai_role_table_permissions (role_name, table_id)
            WHERE table_id IS NOT NULL;`,
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_role_table_permissions_role_allow_all
            ON ${safeSchema}.ai_role_table_permissions (role_name)
            WHERE allow_all = TRUE;`,
        `CREATE INDEX IF NOT EXISTS idx_ai_role_table_permissions_role_name
            ON ${safeSchema}.ai_role_table_permissions (role_name);`
    );

    return statements;
}

export function createPgPool(env = process.env) {
    if (!isPostgresConfigured(env)) {
        return null;
    }

    const connectionString = env.PG_URL || env.DATABASE_URL;
    const poolConfig = connectionString
        ? { connectionString }
        : {
              host: env.PG_HOST,
              port: Number(env.PG_PORT) || 5432,
              user: env.PG_USER || 'postgres',
              password: env.PG_PASSWORD || '',
              database: env.PG_DATABASE,
          };

    poolConfig.max = Number(env.PG_POOL_MAX) || 10;
    poolConfig.idleTimeoutMillis = 30000;
    poolConfig.connectionTimeoutMillis = Number(env.PG_CONNECT_TIMEOUT_MS) || 5000;
    poolConfig.ssl = env.PG_SSL === 'true' ? { rejectUnauthorized: false } : false;

    const pool = new Pool(poolConfig);
    pool.on('error', (err) => {
        logError('Postgres', 'Idle pool error', { error: err.message });
    });

    return pool;
}

let pgSchema = 'public';
try {
    pgSchema = validatePgSchema(process.env.PG_SCHEMA || 'public');
} catch (err) {
    logError('Postgres', 'Konfigurasi PG_SCHEMA tidak valid, fallback ke public', {
        error: err.message,
    });
}

let singletonPool =
    process.env.NODE_ENV !== 'test' && isPostgresConfigured(process.env)
        ? createPgPool(process.env)
        : null;

let postgresReady = false;

export function getPgPool() {
    return singletonPool;
}

export function getPgSchema() {
    return pgSchema;
}

export function isPostgresReady() {
    return Boolean(singletonPool && postgresReady);
}

export async function ensurePgSchema(pool = singletonPool, schema = pgSchema) {
    if (!pool) return false;
    const statements = [
        ...buildSchemaSql(schema),
        ...buildAiConfigSchemaSql(schema),
    ];
    for (const sql of statements) {
        await pool.query(sql);
    }
    return true;
}

export async function initPostgres({
    pool = singletonPool,
    schema = pgSchema,
    autoMigrate = process.env.PG_AUTO_MIGRATE !== 'false',
} = {}) {
    if (!pool) {
        postgresReady = false;
        logInfo('Postgres', 'PostgreSQL belum dikonfigurasi, history DB dinonaktifkan (graceful degrade)');
        return { ready: false };
    }

    try {
        await pool.query('SELECT 1');
        if (autoMigrate) {
            await ensurePgSchema(pool, schema);
        }
        postgresReady = true;
        logInfo('Postgres', 'PostgreSQL siap digunakan untuk chat history', {
            schema,
            auto_migrate: Boolean(autoMigrate),
        });
        return { ready: true, schema };
    } catch (err) {
        postgresReady = false;
        logWarn('Postgres', 'PostgreSQL tidak dapat diakses saat startup, chat tetap berjalan via Redis/in-memory', {
            schema,
            error: err.message,
        });
        return { ready: false, error: err.message };
    }
}

export async function closePgPool() {
    if (singletonPool) {
        const toClose = singletonPool;
        singletonPool = null;
        postgresReady = false;
        await toClose.end();
    }
}

export default {
    validatePgSchema,
    isPostgresConfigured,
    buildSchemaSql,
    buildAiConfigSchemaSql,
    createPgPool,
    getPgPool,
    getPgSchema,
    isPostgresReady,
    ensurePgSchema,
    initPostgres,
    closePgPool,
};
