import { fileURLToPath } from 'node:url';
import { createPgPool, getPgSchema } from '../src/config/postgres.js';
import aiConfigReloadNotifier from '../src/services/aiConfigReloadNotifier.js';
import {
    JADWAL_INSPEKSI_TABLES_SEED,
    JADWAL_INSPEKSI_ROLE_PERMISSIONS_SEED,
} from '../src/data/jadwalInspeksiSeedData.js';
import { seedAiConfig } from './seedAiConfig.js';
import { logInfo, logError } from '../src/utils/logger.js';

export async function seedJadwalInspeksi({
    pool,
    schema = getPgSchema(),
    actorUserId = 'seed-jadwal-inspeksi',
    tablesSeed = JADWAL_INSPEKSI_TABLES_SEED,
    rolesSeed = JADWAL_INSPEKSI_ROLE_PERMISSIONS_SEED,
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
            'SeedJadwalInspeksi',
            'PostgreSQL belum dikonfigurasi (cek PG_URL atau PG_HOST/PG_DATABASE).'
        );
        process.exitCode = 1;
        return;
    }

    try {
        const result = await seedJadwalInspeksi({
            pool,
            schema: getPgSchema(),
        });
        logInfo('SeedJadwalInspeksi', 'Seed jadwal inspeksi aset selesai', result);
        await aiConfigReloadNotifier.notifyReload('seed_jadwal_inspeksi', result);
    } catch (err) {
        logError('SeedJadwalInspeksi', 'Gagal menjalankan seed jadwal inspeksi aset', {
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
