import { fileURLToPath } from 'node:url';
import { createPgPool, getPgSchema } from '../src/config/postgres.js';
import aiConfigReloadNotifier from '../src/services/aiConfigReloadNotifier.js';
import {
    KATODIK_PROTEKSI_CEK_TABLES_SEED,
    KATODIK_PROTEKSI_CEK_ROLE_PERMISSIONS_SEED,
} from '../src/data/katodikProteksiCekSeedData.js';
import { seedAiConfig } from './seedAiConfig.js';
import { logInfo, logError } from '../src/utils/logger.js';

export async function seedKatodikProteksiCek({
    pool,
    schema = getPgSchema(),
    actorUserId = 'seed-katodik-proteksi-cek',
    tablesSeed = KATODIK_PROTEKSI_CEK_TABLES_SEED,
    rolesSeed = KATODIK_PROTEKSI_CEK_ROLE_PERMISSIONS_SEED,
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
            'SeedKatodikProteksiCek',
            'PostgreSQL belum dikonfigurasi (cek PG_URL atau PG_HOST/PG_DATABASE).'
        );
        process.exitCode = 1;
        return;
    }

    try {
        const result = await seedKatodikProteksiCek({
            pool,
            schema: getPgSchema(),
        });
        logInfo('SeedKatodikProteksiCek', 'Seed cek proteksi katodik selesai', result);
        await aiConfigReloadNotifier.notifyReload('seed_katodik_proteksi_cek', result);
    } catch (err) {
        logError('SeedKatodikProteksiCek', 'Gagal menjalankan seed cek proteksi katodik', {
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
