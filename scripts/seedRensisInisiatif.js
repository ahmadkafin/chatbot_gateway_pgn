import { fileURLToPath } from 'node:url';
import { createPgPool, getPgSchema } from '../src/config/postgres.js';
import aiConfigReloadNotifier from '../src/services/aiConfigReloadNotifier.js';
import {
    RENSIS_INISIATIF_TABLES_SEED,
    RENSIS_INISIATIF_ROLE_PERMISSIONS_SEED,
} from '../src/data/rensisInisiatifSeedData.js';
import { seedAiConfig } from './seedAiConfig.js';
import { logInfo, logError } from '../src/utils/logger.js';

export async function seedRensisInisiatif({
    pool,
    schema = getPgSchema(),
    actorUserId = 'seed-rensis-inisiatif',
    tablesSeed = RENSIS_INISIATIF_TABLES_SEED,
    rolesSeed = RENSIS_INISIATIF_ROLE_PERMISSIONS_SEED,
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
            'SeedRensisInisiatif',
            'PostgreSQL belum dikonfigurasi (cek PG_URL atau PG_HOST/PG_DATABASE).'
        );
        process.exitCode = 1;
        return;
    }

    try {
        const result = await seedRensisInisiatif({
            pool,
            schema: getPgSchema(),
        });
        logInfo('SeedRensisInisiatif', 'Seed inisiatif proyek RENSIS selesai', result);
        await aiConfigReloadNotifier.notifyReload('seed_rensis_inisiatif', result);
    } catch (err) {
        logError('SeedRensisInisiatif', 'Gagal menjalankan seed inisiatif proyek RENSIS', {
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
