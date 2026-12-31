import { fileURLToPath } from 'node:url';
import { createPgPool, getPgSchema } from '../src/config/postgres.js';
import aiConfigReloadNotifier from '../src/services/aiConfigReloadNotifier.js';
import {
    STATUS_DILAND_TABLES_SEED,
    STATUS_DILAND_ROLE_PERMISSIONS_SEED,
} from '../src/data/statusDilandSeedData.js';
import { seedAiConfig } from './seedAiConfig.js';
import { logInfo, logError } from '../src/utils/logger.js';

export async function seedStatusDiland({
    pool,
    schema = getPgSchema(),
    actorUserId = 'seed-status-diland',
    tablesSeed = STATUS_DILAND_TABLES_SEED,
    rolesSeed = STATUS_DILAND_ROLE_PERMISSIONS_SEED,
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
            'SeedStatusDiland',
            'PostgreSQL belum dikonfigurasi (cek PG_URL atau PG_HOST/PG_DATABASE).'
        );
        process.exitCode = 1;
        return;
    }

    try {
        const result = await seedStatusDiland({
            pool,
            schema: getPgSchema(),
        });
        logInfo('SeedStatusDiland', 'Seed status sewa lahan DILAND selesai', result);
        await aiConfigReloadNotifier.notifyReload('seed_status_diland', result);
    } catch (err) {
        logError('SeedStatusDiland', 'Gagal menjalankan seed status sewa lahan DILAND', {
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
