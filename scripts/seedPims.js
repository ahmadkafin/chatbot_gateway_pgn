import { fileURLToPath } from 'node:url';
import { createPgPool, getPgSchema } from '../src/config/postgres.js';
import aiConfigReloadNotifier from '../src/services/aiConfigReloadNotifier.js';
import {
    PIMS_TABLES_SEED,
    PIMS_ROLE_PERMISSIONS_SEED,
} from '../src/data/pimsSeedData.js';
import { seedAiConfig } from './seedAiConfig.js';
import { logInfo, logError } from '../src/utils/logger.js';

export async function seedPims({
    pool,
    schema = getPgSchema(),
    actorUserId = 'seed-pims',
    tablesSeed = PIMS_TABLES_SEED,
    rolesSeed = PIMS_ROLE_PERMISSIONS_SEED,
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
            'SeedPims',
            'PostgreSQL belum dikonfigurasi (cek PG_URL atau PG_HOST/PG_DATABASE).'
        );
        process.exitCode = 1;
        return;
    }

    try {
        const result = await seedPims({
            pool,
            schema: getPgSchema(),
        });
        logInfo('SeedPims', 'Seed integritas pipa PIMS selesai', result);
        await aiConfigReloadNotifier.notifyReload('seed_pims', result);
    } catch (err) {
        logError('SeedPims', 'Gagal menjalankan seed integritas pipa PIMS', {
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
