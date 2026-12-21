import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
    createPgPool,
    getPgSchema,
    validatePgSchema,
    ensurePgSchema,
} from '../src/config/postgres.js';
import aiConfigReloadNotifier from '../src/services/aiConfigReloadNotifier.js';
import {
    normalizeAndValidateRoleName,
    validateUuid,
} from '../src/services/aiConfigService.js';
import {
    PGASOL_DEFAULT_ACTOR,
    PGASOL_ROLE_PERMISSIONS_SEED,
} from '../src/data/pgasolRolePermissionsSeedData.js';
import { logInfo, logError } from '../src/utils/logger.js';

export async function seedPgasolRolePermissions({
    pool,
    schema = getPgSchema(),
    actorUserId = PGASOL_DEFAULT_ACTOR,
    rolesSeed = PGASOL_ROLE_PERMISSIONS_SEED,
} = {}) {
    if (!pool) {
        throw new Error(
            'PostgreSQL pool belum tersedia untuk menjalankan seedPgasolRolePermissions.'
        );
    }

    const safeSchema = validatePgSchema(schema);
    await ensurePgSchema(pool, safeSchema);

    const normalizedRoles = [];
    const allTableIdSet = new Set();

    for (const role of rolesSeed) {
        const roleName = normalizeAndValidateRoleName(role.role_name);
        const allowAll = Boolean(role.allow_all);
        const isActive = role.is_active !== undefined ? Boolean(role.is_active) : true;
        const createdBy = role.created_by ?? actorUserId;
        const updatedBy = role.updated_by ?? actorUserId;

        let tableIds = [];
        if (!allowAll) {
            const rawTableIds = Array.isArray(role.table_ids) ? role.table_ids : [];
            const seenForRole = new Set();
            for (const rawId of rawTableIds) {
                const tableId = validateUuid(rawId, 'table_id');
                if (!seenForRole.has(tableId)) {
                    seenForRole.add(tableId);
                    tableIds.push(tableId);
                    allTableIdSet.add(tableId);
                }
            }
        }

        normalizedRoles.push({
            roleName,
            allowAll,
            isActive,
            createdBy,
            updatedBy,
            tableIds,
        });
    }

    const allTableIds = Array.from(allTableIdSet);
    const tablesTable = `${safeSchema}.ai_db_tables`;
    const permissionsTable = `${safeSchema}.ai_role_table_permissions`;

    const client = await pool.connect();
    let permissionCount = 0;

    try {
        await client.query('BEGIN');

        if (allTableIds.length > 0) {
            const { rows: foundRows } = await client.query(
                `SELECT id
                 FROM ${tablesTable}
                 WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
                [allTableIds]
            );
            const foundSet = new Set(foundRows.map((row) => String(row.id).toLowerCase()));
            const missingTableIds = allTableIds.filter((id) => !foundSet.has(id));
            if (missingTableIds.length > 0) {
                throw new Error(
                    `Seed PGASOL RBAC gagal: table_id tidak ditemukan atau sudah dihapus di ${tablesTable}: ${missingTableIds.join(', ')}`
                );
            }
        }

        for (const role of normalizedRoles) {
            if (role.allowAll) {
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
                    VALUES ($1, $2, NULL, TRUE, $3, $4, $5)
                    ON CONFLICT (role_name) WHERE allow_all = TRUE
                    DO UPDATE SET
                        is_active = EXCLUDED.is_active,
                        updated_by = EXCLUDED.updated_by,
                        updated_at = NOW()`,
                    [
                        crypto.randomUUID(),
                        role.roleName,
                        role.isActive,
                        role.createdBy,
                        role.updatedBy,
                    ]
                );
                permissionCount += 1;
            } else {
                for (const tableId of role.tableIds) {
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
                        VALUES ($1, $2, $3, FALSE, $4, $5, $6)
                        ON CONFLICT (role_name, table_id) WHERE table_id IS NOT NULL
                        DO UPDATE SET
                            is_active = EXCLUDED.is_active,
                            updated_by = EXCLUDED.updated_by,
                            updated_at = NOW()`,
                        [
                            crypto.randomUUID(),
                            role.roleName,
                            tableId,
                            role.isActive,
                            role.createdBy,
                            role.updatedBy,
                        ]
                    );
                    permissionCount += 1;
                }
            }
        }

        await client.query('COMMIT');
        return {
            schema: safeSchema,
            roles: normalizedRoles.length,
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
        logError(
            'SeedPgasolRolePermissions',
            'PostgreSQL belum dikonfigurasi (cek PG_URL atau PG_HOST/PG_DATABASE).'
        );
        process.exitCode = 1;
        return;
    }

    try {
        const result = await seedPgasolRolePermissions({
            pool,
            schema: getPgSchema(),
        });
        logInfo('SeedPgasolRolePermissions', 'Seed PGASOL role permissions selesai', result);
        await aiConfigReloadNotifier.notifyReload('seed_pgasol_role_permissions', result);
    } catch (err) {
        logError('SeedPgasolRolePermissions', 'Gagal menjalankan seed PGASOL role permissions', {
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
