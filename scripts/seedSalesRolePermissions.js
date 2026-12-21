import { fileURLToPath } from 'node:url';
import { createPgPool, getPgSchema } from '../src/config/postgres.js';
import aiConfigReloadNotifier from '../src/services/aiConfigReloadNotifier.js';
import {
    SALES_DEFAULT_ACTOR,
    SALES_ROLE_PERMISSIONS_SEED,
} from '../src/data/salesRolePermissionsSeedData.js';
import { seedPgasolRolePermissions } from './seedPgasolRolePermissions.js';
import { logInfo, logError } from '../src/utils/logger.js';

export async function seedSalesRolePermissions({
    pool,
    schema = getPgSchema(),
    actorUserId = SALES_DEFAULT_ACTOR,
    rolesSeed = SALES_ROLE_PERMISSIONS_SEED,
} = {}) {
    return seedPgasolRolePermissions({
        pool,
        schema,
        actorUserId,
        rolesSeed,
    });
}

async function runCli() {
    await import('dotenv/config');
    const pool = createPgPool(process.env);
    if (!pool) {
        logError(
            'SeedSalesRolePermissions',
            'PostgreSQL belum dikonfigurasi (cek PG_URL atau PG_HOST/PG_DATABASE).'
        );
        process.exitCode = 1;
        return;
    }

    try {
        const result = await seedSalesRolePermissions({
            pool,
            schema: getPgSchema(),
        });
        logInfo('SeedSalesRolePermissions', 'Seed SALES role permissions selesai', result);
        await aiConfigReloadNotifier.notifyReload('seed_sales_role_permissions', result);
    } catch (err) {
        logError('SeedSalesRolePermissions', 'Gagal menjalankan seed SALES role permissions', {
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
