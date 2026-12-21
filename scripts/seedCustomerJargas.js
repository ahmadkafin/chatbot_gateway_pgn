import { fileURLToPath } from 'node:url';
import { createPgPool, getPgSchema } from '../src/config/postgres.js';
import aiConfigReloadNotifier from '../src/services/aiConfigReloadNotifier.js';
import {
    CUSTOMER_JARGAS_TABLES_SEED,
    CUSTOMER_JARGAS_ROLE_PERMISSIONS_SEED,
} from '../src/data/customerJargasSeedData.js';
import { seedAiConfig } from './seedAiConfig.js';
import { logInfo, logError } from '../src/utils/logger.js';

export async function seedCustomerJargas({
    pool,
    schema = getPgSchema(),
    actorUserId = 'seed-customer-jargas',
    tablesSeed = CUSTOMER_JARGAS_TABLES_SEED,
    rolesSeed = CUSTOMER_JARGAS_ROLE_PERMISSIONS_SEED,
} = {}) {
    return seedAiConfig({
        pool,
        schema,
        actorUserId,
        tablesSeed,
        rolesSeed,
    });
}

async function runCli() {
    await import('dotenv/config');
    const pool = createPgPool(process.env);
    if (!pool) {
        logError(
            'SeedCustomerJargas',
            'PostgreSQL belum dikonfigurasi (cek PG_URL atau PG_HOST/PG_DATABASE).'
        );
        process.exitCode = 1;
        return;
    }

    try {
        const result = await seedCustomerJargas({
            pool,
            schema: getPgSchema(),
        });
        logInfo('SeedCustomerJargas', 'Seed customer & jargas selesai', result);
        await aiConfigReloadNotifier.notifyReload('seed_customer_jargas', result);
    } catch (err) {
        logError('SeedCustomerJargas', 'Gagal menjalankan seed customer & jargas', {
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
