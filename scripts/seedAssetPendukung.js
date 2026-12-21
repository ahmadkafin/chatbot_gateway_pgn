import { fileURLToPath } from 'node:url';
import { createPgPool, getPgSchema } from '../src/config/postgres.js';
import aiConfigReloadNotifier from '../src/services/aiConfigReloadNotifier.js';
import {
    ASSET_PENDUKUNG_TABLES_SEED,
    ASSET_PENDUKUNG_ROLE_PERMISSIONS_SEED,
} from '../src/data/assetPendukungSeedData.js';
import { seedAiConfig } from './seedAiConfig.js';
import { logInfo, logError } from '../src/utils/logger.js';

export async function seedAssetPendukung({
    pool,
    schema = getPgSchema(),
    actorUserId = 'seed-asset-pendukung',
    tablesSeed = ASSET_PENDUKUNG_TABLES_SEED,
    rolesSeed = ASSET_PENDUKUNG_ROLE_PERMISSIONS_SEED,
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
            'SeedAssetPendukung',
            'PostgreSQL belum dikonfigurasi (cek PG_URL atau PG_HOST/PG_DATABASE).'
        );
        process.exitCode = 1;
        return;
    }

    try {
        const result = await seedAssetPendukung({
            pool,
            schema: getPgSchema(),
        });
        logInfo('SeedAssetPendukung', 'Seed aset pendukung selesai', result);
        await aiConfigReloadNotifier.notifyReload('seed_asset_pendukung', result);
    } catch (err) {
        logError('SeedAssetPendukung', 'Gagal menjalankan seed aset pendukung', {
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
