import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
    createPgPool,
    getPgSchema,
    validatePgSchema,
    ensurePgSchema,
} from '../src/config/postgres.js';
import aiConfigReloadNotifier from '../src/services/aiConfigReloadNotifier.js';
import { AI_DB_TABLES_SEED, AI_ROLE_PERMISSIONS_SEED } from '../src/data/aiConfigSeedData.js';
import { logInfo, logError } from '../src/utils/logger.js';

export async function seedAiConfig({
    pool,
    schema = getPgSchema(),
    actorUserId = 'seed-script',
    tablesSeed = AI_DB_TABLES_SEED,
    rolesSeed = AI_ROLE_PERMISSIONS_SEED,
} = {}) {
    if (!pool) {
        throw new Error('PostgreSQL pool belum tersedia untuk menjalankan seedAiConfig.');
    }

    const safeSchema = validatePgSchema(schema);
    await ensurePgSchema(pool, safeSchema);

    const tablesTable = `${safeSchema}.ai_db_tables`;
    const columnsTable = `${safeSchema}.ai_db_table_columns`;
    const permissionsTable = `${safeSchema}.ai_role_table_permissions`;

    const client = await pool.connect();
    let tableCount = 0;
    let columnCount = 0;
    let permissionCount = 0;

    try {
        await client.query('BEGIN');

        const tableIdByLowerName = new Map();

        for (const table of tablesSeed) {
            const { rows } = await client.query(
                `INSERT INTO ${tablesTable} (
                    id,
                    table_name,
                    display_name,
                    description,
                    required_group_by_cols,
                    is_active,
                    sort_order,
                    created_by,
                    updated_by
                )
                VALUES ($1, $2, $3, $4, $5::jsonb, TRUE, $6, $7, $8)
                ON CONFLICT (LOWER(table_name)) WHERE deleted_at IS NULL
                DO UPDATE SET
                    display_name = EXCLUDED.display_name,
                    description = EXCLUDED.description,
                    required_group_by_cols = EXCLUDED.required_group_by_cols,
                    is_active = EXCLUDED.is_active,
                    sort_order = EXCLUDED.sort_order,
                    updated_by = EXCLUDED.updated_by,
                    updated_at = NOW()
                RETURNING id, table_name`,
                [
                    crypto.randomUUID(),
                    table.table_name,
                    table.display_name ?? null,
                    table.description,
                    JSON.stringify(table.required_group_by_cols || []),
                    Number(table.sort_order ?? 0),
                    actorUserId,
                    actorUserId,
                ]
            );

            const tableId = rows[0].id;
            tableIdByLowerName.set(table.table_name.toLowerCase(), tableId);
            tableCount += 1;

            const columns = Array.isArray(table.columns) ? table.columns : [];
            for (let idx = 0; idx < columns.length; idx += 1) {
                const col = columns[idx];
                await client.query(
                    `INSERT INTO ${columnsTable} (
                        id,
                        table_id,
                        column_name,
                        data_type,
                        description,
                        property_key,
                        is_active,
                        sort_order
                    )
                    VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7)
                    ON CONFLICT (table_id, column_name)
                    DO UPDATE SET
                        data_type = EXCLUDED.data_type,
                        description = EXCLUDED.description,
                        property_key = EXCLUDED.property_key,
                        is_active = EXCLUDED.is_active,
                        sort_order = EXCLUDED.sort_order,
                        updated_at = NOW()`,
                    [
                        crypto.randomUUID(),
                        tableId,
                        col.column_name,
                        col.data_type ?? null,
                        col.description,
                        col.property_key ?? null,
                        Number(col.sort_order ?? idx + 1),
                    ]
                );
                columnCount += 1;
            }
        }

        for (const role of rolesSeed) {
            const roleName = String(role.role_name || '')
                .trim()
                .toLowerCase();

            if (role.allow_all) {
                await client.query(
                    `INSERT INTO ${permissionsTable} (
                        id,
                        role_name,
                        table_id,
                        allow_all,
                        is_active,
                        created_by,
                        updated_by
                    )
                    VALUES ($1, $2, NULL, TRUE, TRUE, $3, $4)
                    ON CONFLICT (role_name) WHERE allow_all = TRUE
                    DO UPDATE SET
                        is_active = TRUE,
                        updated_by = EXCLUDED.updated_by,
                        updated_at = NOW()`,
                    [crypto.randomUUID(), roleName, actorUserId, actorUserId]
                );
                permissionCount += 1;
            } else {
                const tableNames = Array.isArray(role.table_names) ? role.table_names : [];
                for (const tableName of tableNames) {
                    const tableId = tableIdByLowerName.get(String(tableName).toLowerCase());
                    if (!tableId) {
                        throw new Error(
                            `Seed RBAC gagal: tabel "${tableName}" untuk role "${roleName}" tidak ditemukan di tablesSeed.`
                        );
                    }
                    await client.query(
                        `INSERT INTO ${permissionsTable} (
                            id,
                            role_name,
                            table_id,
                            allow_all,
                            is_active,
                            created_by,
                            updated_by
                        )
                        VALUES ($1, $2, $3, FALSE, TRUE, $4, $5)
                        ON CONFLICT (role_name, table_id) WHERE table_id IS NOT NULL
                        DO UPDATE SET
                            is_active = TRUE,
                            updated_by = EXCLUDED.updated_by,
                            updated_at = NOW()`,
                        [crypto.randomUUID(), roleName, tableId, actorUserId, actorUserId]
                    );
                    permissionCount += 1;
                }
            }
        }

        await client.query('COMMIT');
        return {
            schema: safeSchema,
            tables: tableCount,
            columns: columnCount,
            permissions: permissionCount,
        };
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

async function runCli() {
    await import('dotenv/config');
    const pool = createPgPool(process.env);
    if (!pool) {
        logError('SeedAiConfig', 'PostgreSQL belum dikonfigurasi (cek PG_URL atau PG_HOST/PG_DATABASE).');
        process.exitCode = 1;
        return;
    }

    try {
        const result = await seedAiConfig({
            pool,
            schema: getPgSchema(),
        });
        logInfo('SeedAiConfig', 'Seed AI schema & RBAC selesai', result);
        await aiConfigReloadNotifier.notifyReload('seed_ai_config', result);
    } catch (err) {
        logError('SeedAiConfig', 'Gagal menjalankan seed AI schema & RBAC', {
            error: err?.message || String(err),
        });
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
}

const isDirectExecution =
    process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution) {
    void runCli();
}
