import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
    buildSchemaSql,
    buildAiConfigSchemaSql,
} from '../src/config/postgres.js';
import {
    createAuthHttp,
    createRequireAdmin,
    extractSessionRoles,
    isAdministratorSession,
} from '../src/middlewares/auth.js';
import {
    resolveReloadConfigUrl,
    createAiConfigReloadNotifier,
} from '../src/services/aiConfigReloadNotifier.js';
import { AiConfigRepository } from '../src/services/aiConfigRepository.js';
import {
    AiConfigService,
    validateTableName,
    validateColumnName,
    validateRequiredGroupByCols,
    normalizeAndValidateRoleName,
    validateUuid,
} from '../src/services/aiConfigService.js';
import { AdminAiConfigController } from '../src/controllers/adminAiConfigController.js';
import adminAiConfigRoutes from '../src/routes/adminAiConfigRoutes.js';
import {
    AI_DB_TABLES_SEED,
    AI_ROLE_PERMISSIONS_SEED,
} from '../src/data/aiConfigSeedData.js';
import {
    PGASOL_DEFAULT_ACTOR,
    PGASOL_ROLE_NAMES,
    PGASOL_TABLE_IDS,
    PGASOL_ROLE_PERMISSIONS_SEED,
} from '../src/data/pgasolRolePermissionsSeedData.js';
import {
    SALES_DEFAULT_ACTOR,
    SALES_ROLE_NAMES,
    SALES_TABLE_IDS,
    SALES_ROLE_PERMISSIONS_SEED,
} from '../src/data/salesRolePermissionsSeedData.js';
import {
    RENSIS_INISIATIF_TABLES_SEED,
    RENSIS_INISIATIF_ROLE_PERMISSIONS_SEED,
} from '../src/data/rensisInisiatifSeedData.js';
import {
    JADWAL_INSPEKSI_TABLES_SEED,
    JADWAL_INSPEKSI_ROLE_PERMISSIONS_SEED,
} from '../src/data/jadwalInspeksiSeedData.js';
import {
    PIMS_TABLES_SEED,
    PIMS_ROLE_PERMISSIONS_SEED,
} from '../src/data/pimsSeedData.js';
import {
    STATUS_DILAND_TABLES_SEED,
    STATUS_DILAND_ROLE_PERMISSIONS_SEED,
} from '../src/data/statusDilandSeedData.js';
import { seedAiConfig } from '../scripts/seedAiConfig.js';
import { seedPgasolRolePermissions } from '../scripts/seedPgasolRolePermissions.js';
import { seedSalesRolePermissions } from '../scripts/seedSalesRolePermissions.js';
import { seedRensisInisiatif } from '../scripts/seedRensisInisiatif.js';
import { seedJadwalInspeksi } from '../scripts/seedJadwalInspeksi.js';
import { seedPims } from '../scripts/seedPims.js';
import { seedStatusDiland } from '../scripts/seedStatusDiland.js';

function createMockRes() {
    const headers = {};
    return {
        statusCode: 200,
        body: null,
        headers,
        getHeader(name) {
            return headers[name];
        },
        setHeader(name, value) {
            headers[name] = value;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
}

function createFakeAiConfigPgPool() {
    let tables = [];
    let columns = [];
    let permissions = [];
    const queries = [];

    const cloneState = () => ({
        tables: tables.map((t) => ({ ...t, required_group_by_cols: [...t.required_group_by_cols] })),
        columns: columns.map((c) => ({ ...c })),
        permissions: permissions.map((p) => ({ ...p })),
    });

    const restoreState = (snap) => {
        tables = snap.tables;
        columns = snap.columns;
        permissions = snap.permissions;
    };

    const runQuery = async (sql, params = []) => {
        const normalizedSql = sql.replace(/\s+/g, ' ').trim();
        queries.push({ sql: normalizedSql, params });

        if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(normalizedSql)) {
            return { rows: [] };
        }

        if (/^CREATE (SCHEMA|TABLE|INDEX|UNIQUE INDEX)/i.test(normalizedSql)) {
            return { rows: [] };
        }

        // 1. ai_db_tables INSERT (seed upsert or regular create)
        if (normalizedSql.startsWith('INSERT INTO') && normalizedSql.includes('.ai_db_tables')) {
            if (normalizedSql.includes('ON CONFLICT (LOWER(table_name))')) {
                const [
                    id,
                    tableName,
                    displayName,
                    description,
                    requiredColsJson,
                    sortOrder,
                    createdBy,
                    updatedBy,
                ] = params;
                const existing = tables.find(
                    (t) =>
                        t.deleted_at === null &&
                        t.table_name.toLowerCase() === tableName.toLowerCase()
                );
                const now = new Date().toISOString();
                if (existing) {
                    existing.display_name = displayName;
                    existing.description = description;
                    existing.required_group_by_cols = JSON.parse(requiredColsJson);
                    existing.is_active = true;
                    existing.sort_order = sortOrder;
                    existing.updated_by = updatedBy;
                    existing.updated_at = now;
                    return { rows: [{ ...existing }] };
                }
                const row = {
                    id,
                    table_name: tableName,
                    display_name: displayName,
                    description,
                    required_group_by_cols: JSON.parse(requiredColsJson),
                    is_active: true,
                    sort_order: sortOrder,
                    created_by: createdBy,
                    updated_by: updatedBy,
                    created_at: now,
                    updated_at: now,
                    deleted_at: null,
                };
                tables.push(row);
                return { rows: [{ ...row }] };
            }

            const [
                id,
                tableName,
                displayName,
                description,
                requiredColsJson,
                isActive,
                sortOrder,
                createdBy,
                updatedBy,
            ] = params;

            const dup = tables.find(
                (t) =>
                    t.deleted_at === null &&
                    t.table_name.toLowerCase() === tableName.toLowerCase()
            );
            if (dup) {
                const err = new Error('duplicate key value violates unique constraint');
                err.code = '23505';
                err.constraint = 'idx_ai_db_tables_name_active_unique';
                throw err;
            }

            const now = new Date().toISOString();
            const row = {
                id,
                table_name: tableName,
                display_name: displayName,
                description,
                required_group_by_cols: JSON.parse(requiredColsJson),
                is_active: isActive,
                sort_order: sortOrder,
                created_by: createdBy,
                updated_by: updatedBy,
                created_at: now,
                updated_at: now,
                deleted_at: null,
            };
            tables.push(row);
            return { rows: [{ ...row }] };
        }

        // 2. ai_db_table_columns INSERT
        if (
            normalizedSql.startsWith('INSERT INTO') &&
            normalizedSql.includes('.ai_db_table_columns')
        ) {
            if (normalizedSql.includes('ON CONFLICT (table_id, column_name)')) {
                const [id, tableId, columnName, dataType, description, propertyKey, sortOrder] =
                    params;
                const existing = columns.find(
                    (c) => c.table_id === tableId && c.column_name === columnName
                );
                const now = new Date().toISOString();
                if (existing) {
                    existing.data_type = dataType;
                    existing.description = description;
                    existing.property_key = propertyKey;
                    existing.is_active = true;
                    existing.sort_order = sortOrder;
                    existing.updated_at = now;
                    return { rows: [{ ...existing }] };
                }
                const row = {
                    id,
                    table_id: tableId,
                    column_name: columnName,
                    data_type: dataType,
                    description,
                    property_key: propertyKey,
                    is_active: true,
                    sort_order: sortOrder,
                    created_at: now,
                    updated_at: now,
                };
                columns.push(row);
                return { rows: [{ ...row }] };
            }

            const [
                id,
                tableId,
                columnName,
                dataType,
                description,
                propertyKey,
                isActive,
                sortOrder,
            ] = params;

            const dup = columns.find(
                (c) => c.table_id === tableId && c.column_name === columnName
            );
            if (dup) {
                const err = new Error('duplicate key value violates unique constraint');
                err.code = '23505';
                err.constraint = 'uq_ai_db_table_columns_table_col';
                throw err;
            }

            const now = new Date().toISOString();
            const row = {
                id,
                table_id: tableId,
                column_name: columnName,
                data_type: dataType,
                description,
                property_key: propertyKey,
                is_active: isActive,
                sort_order: sortOrder,
                created_at: now,
                updated_at: now,
            };
            columns.push(row);
            return { rows: [{ ...row }] };
        }

        // 3. ai_db_tables SELECT list / getById / _ensureActiveTableRow / ANY($1::uuid[])
        if (normalizedSql.startsWith('SELECT id FROM') && normalizedSql.includes('.ai_db_tables')) {
            if (normalizedSql.includes('id = ANY($1::uuid[])')) {
                const [ids] = params;
                const idSet = new Set(ids);
                return {
                    rows: tables
                        .filter((t) => idSet.has(t.id) && t.deleted_at === null)
                        .map((t) => ({ id: t.id })),
                };
            }
            const [id] = params;
            const found = tables.find((t) => t.id === id && t.deleted_at === null);
            return { rows: found ? [{ id: found.id }] : [] };
        }

        if (
            normalizedSql.startsWith('SELECT id, table_name, display_name, description') &&
            normalizedSql.includes('.ai_db_tables')
        ) {
            if (normalizedSql.includes('WHERE id = $1 AND deleted_at IS NULL')) {
                const [id] = params;
                const found = tables.find((t) => t.id === id && t.deleted_at === null);
                return { rows: found ? [{ ...found }] : [] };
            }

            let paramIdx = 0;
            let filterActive = null;
            let filterSearch = null;
            if (normalizedSql.includes('is_active = $')) {
                filterActive = params[paramIdx++];
            }
            if (normalizedSql.includes('table_name ILIKE $')) {
                filterSearch = String(params[paramIdx++]).replace(/%/g, '').toLowerCase();
            }

            const rows = tables
                .filter((t) => t.deleted_at === null)
                .filter((t) => (filterActive === null ? true : t.is_active === filterActive))
                .filter((t) => {
                    if (!filterSearch) return true;
                    return (
                        t.table_name.toLowerCase().includes(filterSearch) ||
                        (t.display_name || '').toLowerCase().includes(filterSearch) ||
                        t.description.toLowerCase().includes(filterSearch)
                    );
                })
                .sort((a, b) => a.sort_order - b.sort_order || a.table_name.localeCompare(b.table_name))
                .map((t) => ({ ...t }));

            return { rows };
        }

        // 4. ai_db_table_columns SELECT
        if (
            normalizedSql.startsWith('SELECT id, table_id, column_name, data_type') &&
            normalizedSql.includes('.ai_db_table_columns')
        ) {
            const [tableIds] = params;
            const idSet = new Set(tableIds);
            const rows = columns
                .filter((c) => idSet.has(c.table_id))
                .sort(
                    (a, b) => a.sort_order - b.sort_order || a.column_name.localeCompare(b.column_name)
                )
                .map((c) => ({ ...c }));
            return { rows };
        }

        // 5. ai_db_tables UPDATE (soft delete or metadata patch)
        if (normalizedSql.startsWith('UPDATE') && normalizedSql.includes('.ai_db_tables')) {
            if (normalizedSql.includes('SET deleted_at = NOW()')) {
                const [id, updatedBy] = params;
                const found = tables.find((t) => t.id === id && t.deleted_at === null);
                if (!found) return { rows: [] };
                const now = new Date().toISOString();
                found.deleted_at = now;
                found.is_active = false;
                found.updated_by = updatedBy;
                found.updated_at = now;
                return {
                    rows: [
                        {
                            id: found.id,
                            table_name: found.table_name,
                            deleted_at: found.deleted_at,
                        },
                    ],
                };
            }

            const id = params[0];
            const found = tables.find((t) => t.id === id && t.deleted_at === null);
            if (!found) return { rows: [] };

            const setPart = normalizedSql.split(' SET ')[1].split(' WHERE ')[0];
            const assignments = setPart.split(',').map((s) => s.trim());
            for (const assign of assignments) {
                const match = assign.match(/^([a-z_]+)\s*=\s*\$(\d+)/);
                if (!match) continue;
                const col = match[1];
                const val = params[Number(match[2]) - 1];
                if (col === 'required_group_by_cols') {
                    found.required_group_by_cols = JSON.parse(val);
                } else {
                    found[col] = val;
                }
            }
            found.updated_at = new Date().toISOString();
            return { rows: [{ ...found }] };
        }

        // 6. ai_db_table_columns UPDATE / DELETE
        if (normalizedSql.startsWith('UPDATE') && normalizedSql.includes('.ai_db_table_columns')) {
            const [columnId, tableId] = params;
            const found = columns.find((c) => c.id === columnId && c.table_id === tableId);
            if (!found) return { rows: [] };

            const setPart = normalizedSql.split(' SET ')[1].split(' WHERE ')[0];
            const assignments = setPart.split(',').map((s) => s.trim());
            for (const assign of assignments) {
                const match = assign.match(/^([a-z_]+)\s*=\s*\$(\d+)/);
                if (!match) continue;
                const col = match[1];
                found[col] = params[Number(match[2]) - 1];
            }
            found.updated_at = new Date().toISOString();
            return { rows: [{ ...found }] };
        }

        if (
            normalizedSql.startsWith('DELETE FROM') &&
            normalizedSql.includes('.ai_db_table_columns')
        ) {
            const [columnId, tableId] = params;
            const idx = columns.findIndex((c) => c.id === columnId && c.table_id === tableId);
            if (idx === -1) return { rows: [] };
            const [removed] = columns.splice(idx, 1);
            return {
                rows: [
                    {
                        id: removed.id,
                        table_id: removed.table_id,
                        column_name: removed.column_name,
                    },
                ],
            };
        }

        // 7. ai_role_table_permissions SELECT / INSERT / DELETE
        if (
            normalizedSql.startsWith('SELECT p.id AS permission_id') &&
            normalizedSql.includes('.ai_role_table_permissions')
        ) {
            const filterRole = normalizedSql.includes('WHERE p.role_name = $1') ? params[0] : null;
            const rows = permissions
                .filter((p) => (filterRole === null ? true : p.role_name === filterRole))
                .map((p) => {
                    const t = p.table_id ? tables.find((tbl) => tbl.id === p.table_id) : null;
                    return { p, t };
                })
                .filter(({ p, t }) => p.allow_all === true || (t && t.deleted_at === null))
                .sort((a, b) => {
                    const r = a.p.role_name.localeCompare(b.p.role_name);
                    if (r !== 0) return r;
                    const sa = a.t ? a.t.sort_order : -1;
                    const sb = b.t ? b.t.sort_order : -1;
                    if (sa !== sb) return sa - sb;
                    return (a.t?.table_name || '').localeCompare(b.t?.table_name || '');
                })
                .map(({ p, t }) => ({
                    permission_id: p.id,
                    role_name: p.role_name,
                    table_id: p.table_id,
                    allow_all: p.allow_all,
                    permission_is_active: p.is_active,
                    created_by: p.created_by,
                    updated_by: p.updated_by,
                    permission_created_at: p.created_at,
                    permission_updated_at: p.updated_at,
                    table_name: t ? t.table_name : null,
                    display_name: t ? t.display_name : null,
                    table_is_active: t ? t.is_active : null,
                    table_sort_order: t ? t.sort_order : null,
                }));

            return { rows };
        }

        if (
            normalizedSql.startsWith('SELECT id, allow_all') &&
            normalizedSql.includes('.ai_role_table_permissions')
        ) {
            const [roleName] = params;
            return {
                rows: permissions
                    .filter((p) => p.role_name === roleName)
                    .map((p) => ({ id: p.id, allow_all: p.allow_all })),
            };
        }

        if (
            normalizedSql.startsWith('DELETE FROM') &&
            normalizedSql.includes('.ai_role_table_permissions')
        ) {
            const [roleName] = params;
            const removed = permissions.filter((p) => p.role_name === roleName);
            permissions = permissions.filter((p) => p.role_name !== roleName);
            return { rows: removed.map((p) => ({ id: p.id })) };
        }

        if (
            normalizedSql.startsWith('INSERT INTO') &&
            normalizedSql.includes('.ai_role_table_permissions')
        ) {
            const now = new Date().toISOString();

            if (
                normalizedSql.includes('NULL, TRUE, TRUE') ||
                normalizedSql.includes('NULL, TRUE, $3, $4, $5')
            ) {
                const isParameterizedActive = normalizedSql.includes('NULL, TRUE, $3, $4, $5');
                const [id, roleName, isActiveOrCreatedBy, createdByOrUpdatedBy, maybeUpdatedBy] =
                    params;
                const isActive = isParameterizedActive ? Boolean(isActiveOrCreatedBy) : true;
                const createdBy = isParameterizedActive
                    ? createdByOrUpdatedBy
                    : isActiveOrCreatedBy;
                const updatedBy = isParameterizedActive ? maybeUpdatedBy : createdByOrUpdatedBy;
                const existing = permissions.find(
                    (p) => p.role_name === roleName && p.allow_all === true
                );
                if (existing) {
                    existing.is_active = isActive;
                    existing.updated_by = updatedBy;
                    existing.updated_at = now;
                    return { rows: [{ ...existing }] };
                }
                const row = {
                    id,
                    role_name: roleName,
                    table_id: null,
                    allow_all: true,
                    is_active: isActive,
                    created_by: createdBy,
                    updated_by: updatedBy,
                    created_at: now,
                    updated_at: now,
                };
                permissions.push(row);
                return { rows: [{ ...row }] };
            }

            const isParameterizedActive = normalizedSql.includes('FALSE, $4, $5, $6');
            const [id, roleName, tableId, isActiveOrCreatedBy, createdByOrUpdatedBy, maybeUpdatedBy] =
                params;
            const isActive = isParameterizedActive ? Boolean(isActiveOrCreatedBy) : true;
            const createdBy = isParameterizedActive
                ? createdByOrUpdatedBy
                : isActiveOrCreatedBy;
            const updatedBy = isParameterizedActive ? maybeUpdatedBy : createdByOrUpdatedBy;
            const existing = permissions.find(
                (p) => p.role_name === roleName && p.table_id === tableId
            );
            if (existing) {
                existing.is_active = isActive;
                existing.updated_by = updatedBy;
                existing.updated_at = now;
                return { rows: [{ ...existing }] };
            }
            const row = {
                id,
                role_name: roleName,
                table_id: tableId,
                allow_all: false,
                is_active: isActive,
                created_by: createdBy,
                updated_by: updatedBy,
                created_at: now,
                updated_at: now,
            };
            permissions.push(row);
            return { rows: [{ ...row }] };
        }

        throw new Error(`Unhandled SQL in fake AI config pool: ${normalizedSql}`);
    };

    return {
        get tables() {
            return tables;
        },
        get columns() {
            return columns;
        },
        get permissions() {
            return permissions;
        },
        queries,
        query: runQuery,
        async connect() {
            let txSnapshot = null;
            return {
                async query(sql, params = []) {
                    const trimmed = sql.trim().toUpperCase();
                    if (trimmed === 'BEGIN') {
                        txSnapshot = cloneState();
                        return { rows: [] };
                    }
                    if (trimmed === 'COMMIT') {
                        txSnapshot = null;
                        return { rows: [] };
                    }
                    if (trimmed === 'ROLLBACK') {
                        if (txSnapshot) {
                            restoreState(txSnapshot);
                            txSnapshot = null;
                        }
                        return { rows: [] };
                    }
                    return runQuery(sql, params);
                },
                release() {},
            };
        },
    };
}

test('DDL helpers: buildAiConfigSchemaSql valid dan tidak mengubah buildSchemaSql', () => {
    assert.equal(buildSchemaSql('public').length, 5);
    assert.equal(buildSchemaSql('custom_schema').length, 6);

    const publicSql = buildAiConfigSchemaSql('public');
    assert.equal(publicSql.length, 9);
    const joined = publicSql.join('\n');
    assert.ok(joined.includes('public.ai_db_tables'));
    assert.ok(joined.includes('public.ai_db_table_columns'));
    assert.ok(joined.includes('public.ai_role_table_permissions'));
    assert.ok(joined.includes('WHERE deleted_at IS NULL'));
    assert.ok(joined.includes('WHERE allow_all = TRUE'));
    assert.ok(joined.includes('WHERE table_id IS NOT NULL'));
    assert.ok(joined.includes('chk_ai_role_table_permissions_wildcard'));

    const customSql = buildAiConfigSchemaSql('ai_cfg');
    assert.equal(customSql.length, 10);
    assert.equal(customSql[0], 'CREATE SCHEMA IF NOT EXISTS ai_cfg;');
    assert.ok(customSql[1].includes('ai_cfg.ai_db_tables'));
});

test('requireAdmin middleware: otorisasi ketat dari req.session.groupNames dan DUMMY_LOCAL_ROLE', async () => {
    assert.deepEqual(extractSessionRoles({ groupNames: 'Administrator' }), ['administrator']);
    assert.deepEqual(extractSessionRoles({ groupNames: 'omm, Administrator ' }), [
        'omm',
        'administrator',
    ]);
    assert.deepEqual(extractSessionRoles({ groupNames: ['User', 'ADMINISTRATOR'] }), [
        'user',
        'administrator',
    ]);
    assert.equal(isAdministratorSession({ groupNames: 'users' }), false);
    assert.equal(isAdministratorSession({ groupNames: 'Administrator' }), true);

    const requireAdmin = createRequireAdmin();

    // Unauthenticated
    const res401 = createMockRes();
    let next401 = false;
    requireAdmin({}, res401, () => {
        next401 = true;
    });
    assert.equal(next401, false);
    assert.equal(res401.statusCode, 401);
    assert.equal(res401.body.code, 'UNAUTHORIZED');

    // Non-admin user trying privilege escalation via body.groupname
    const res403 = createMockRes();
    let next403 = false;
    requireAdmin(
        {
            session: { usrgpUsrId: 'u-1', groupNames: 'users' },
            body: { groupname: 'administrator' },
        },
        res403,
        () => {
            next403 = true;
        }
    );
    assert.equal(next403, false);
    assert.equal(res403.statusCode, 403);
    assert.equal(res403.body.code, 'FORBIDDEN');

    // Admin allowed
    const res200 = createMockRes();
    let next200 = false;
    requireAdmin(
        { session: { usrgpUsrId: 'u-admin', groupNames: 'omm, Administrator' } },
        res200,
        () => {
            next200 = true;
        }
    );
    assert.equal(next200, true);

    // Localhost authHttp bypass defaults to 'users' (blocked by requireAdmin) unless DUMMY_LOCAL_ROLE=administrator
    const prevDummyRole = process.env.DUMMY_LOCAL_ROLE;
    try {
        delete process.env.DUMMY_LOCAL_ROLE;
        const authHttp = createAuthHttp(null);
        const reqLocal = { headers: { origin: 'http://localhost:5173' } };
        const resLocal = createMockRes();
        await authHttp(reqLocal, resLocal, () => {});
        assert.equal(reqLocal.session.groupNames, 'users');
        assert.equal(isAdministratorSession(reqLocal.session), false);

        process.env.DUMMY_LOCAL_ROLE = 'administrator';
        const reqLocalAdmin = { headers: { origin: 'http://localhost:5173' } };
        await authHttp(reqLocalAdmin, createMockRes(), () => {});
        assert.equal(isAdministratorSession(reqLocalAdmin.session), true);
    } finally {
        if (prevDummyRole === undefined) {
            delete process.env.DUMMY_LOCAL_ROLE;
        } else {
            process.env.DUMMY_LOCAL_ROLE = prevDummyRole;
        }
    }
});

test('Validasi ketat table_name, column_name, required_group_by_cols, dan role_name', () => {
    assert.equal(validateTableName('ptm_pipadiameter'), 'ptm_pipadiameter');
    assert.equal(validateTableName('pgn.ptm_pipadiameter'), 'pgn.ptm_pipadiameter');
    assert.equal(validateTableName('APP_PGN.pgn.ptm_pipadiameter'), 'APP_PGN.pgn.ptm_pipadiameter');

    for (const badTable of [
        '',
        'APP_PGN.pgn.tbl; DROP TABLE users',
        '123invalid',
        'a.b.c.d',
        'bad table',
    ]) {
        assert.throws(() => validateTableName(badTable), (err) => err.statusCode === 400);
    }

    assert.equal(validateColumnName('POINT_X'), 'POINT_X');
    for (const badCol of ['', '1col', 'col name', 'col;SELECT 1']) {
        assert.throws(() => validateColumnName(badCol), (err) => err.statusCode === 400);
    }

    assert.deepEqual(validateRequiredGroupByCols(['owner', 'owner', 'JenisPipa']), [
        'owner',
        'JenisPipa',
    ]);
    assert.throws(
        () => validateRequiredGroupByCols(['owner', 'bad col']),
        (err) => err.statusCode === 400
    );

    assert.equal(normalizeAndValidateRoleName('  OMM  '), 'omm');
    assert.throws(() => normalizeAndValidateRoleName('   '), (err) => err.statusCode === 400);
});

test('Admin Schema, Column & RBAC CRUD + reload webhook best-effort', async () => {
    const fakePool = createFakeAiConfigPgPool();
    const repo = new AiConfigRepository({ pool: fakePool, schema: 'public' });

    const reloadCalls = [];
    const notifier = createAiConfigReloadNotifier({
        env: {
            ULFA_AI_BASE_URL: 'http://ulfa-ai.internal:8000/',
            ULFA_AI_INTERNAL_SECRET: 'top-secret',
        },
        fetchImpl: async (url, init) => {
            reloadCalls.push({ url, init });
            if (reloadCalls.length === 2) {
                throw new Error('Connection refused');
            }
            return { ok: true, status: 200, text: async () => 'ok' };
        },
    });

    const service = new AiConfigService({ repository: repo, reloadNotifier: notifier });
    const controller = new AdminAiConfigController({ aiConfigService: service });
    const adminReq = (extras = {}) => ({
        session: { usrgpUsrId: 'admin-1', groupNames: 'administrator' },
        sessionId: 'sess-admin',
        query: {},
        params: {},
        body: {},
        ...extras,
    });

    // 1. Create table with initial columns in transaction
    const createRes = createMockRes();
    await controller.createSchema(
        adminReq({
            body: {
                table_name: 'APP_PGN.pgn.test_assets',
                display_name: 'Test Assets',
                description: 'Deskripsi tabel test',
                required_group_by_cols: ['owner'],
                sort_order: 1,
                columns: [
                    {
                        column_name: 'owner',
                        data_type: 'string',
                        description: 'Pemilik aset',
                        property_key: 'PIPE_MATERIAL_OWNER',
                    },
                    {
                        column_name: 'panjang',
                        data_type: 'float',
                        description: 'Panjang aset',
                    },
                ],
            },
        }),
        createRes
    );
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.body.success, true);
    const createdTable = createRes.body.data;
    assert.equal(createdTable.table_name, 'APP_PGN.pgn.test_assets');
    assert.equal(createdTable.columns.length, 2);
    assert.equal(createdTable.created_by, 'admin-1');

    // Wait a microtask for fire-and-forget notifier
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(reloadCalls.length, 1);
    assert.equal(reloadCalls[0].url, 'http://ulfa-ai.internal:8000/internal/reload-config');
    assert.equal(reloadCalls[0].init.headers['X-Internal-Secret'], 'top-secret');

    // 2. Duplicate table_name returns 409
    const dupRes = createMockRes();
    await controller.createSchema(
        adminReq({
            body: {
                table_name: 'app_pgn.pgn.TEST_ASSETS',
                description: 'Duplicate',
            },
        }),
        dupRes
    );
    assert.equal(dupRes.statusCode, 409);
    assert.equal(dupRes.body.code, 'TABLE_ALREADY_EXISTS');

    // 3. Create inactive table & test GET filters (is_active, search)
    const createInactiveRes = createMockRes();
    await controller.createSchema(
        adminReq({
            body: {
                table_name: 'APP_PGN.pgn.inactive_assets',
                description: 'Inactive table',
                is_active: false,
            },
        }),
        createInactiveRes
    );
    assert.equal(createInactiveRes.statusCode, 201);
    const inactiveTableId = createInactiveRes.body.data.id;

    // Notifier threw on call #2, yet createSchema still succeeded!
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(reloadCalls.length, 2);

    const listActiveRes = createMockRes();
    await controller.listSchemas(adminReq({ query: { is_active: 'true' } }), listActiveRes);
    assert.equal(listActiveRes.statusCode, 200);
    assert.equal(listActiveRes.body.data.length, 1);
    assert.equal(listActiveRes.body.data[0].id, createdTable.id);

    const listSearchRes = createMockRes();
    await controller.listSchemas(adminReq({ query: { search: 'inactive' } }), listSearchRes);
    assert.equal(listSearchRes.body.data.length, 1);
    assert.equal(listSearchRes.body.data[0].id, inactiveTableId);

    // 4. PATCH table: reject immutable table_name, allow metadata update
    const patchBadRes = createMockRes();
    await controller.updateSchema(
        adminReq({
            params: { id: createdTable.id },
            body: { table_name: 'APP_PGN.pgn.other' },
        }),
        patchBadRes
    );
    assert.equal(patchBadRes.statusCode, 400);

    const patchOkRes = createMockRes();
    await controller.updateSchema(
        adminReq({
            params: { id: createdTable.id },
            body: { display_name: 'Test Assets Updated', required_group_by_cols: ['owner'] },
        }),
        patchOkRes
    );
    assert.equal(patchOkRes.statusCode, 200);
    assert.equal(patchOkRes.body.data.display_name, 'Test Assets Updated');

    // 5. Column CRUD: add, patch (immutable column_name rejected), delete
    const addColRes = createMockRes();
    await controller.addColumn(
        adminReq({
            params: { id: createdTable.id },
            body: {
                column_name: 'area',
                data_type: 'string',
                description: 'Area operasi',
                property_key: 'AREA_OPERASI',
            },
        }),
        addColRes
    );
    assert.equal(addColRes.statusCode, 201);
    const addedColId = addColRes.body.data.id;

    const patchColBadRes = createMockRes();
    await controller.updateColumn(
        adminReq({
            params: { id: createdTable.id, columnId: addedColId },
            body: { column_name: 'renamed_area' },
        }),
        patchColBadRes
    );
    assert.equal(patchColBadRes.statusCode, 400);

    const patchColOkRes = createMockRes();
    await controller.updateColumn(
        adminReq({
            params: { id: createdTable.id, columnId: addedColId },
            body: { is_active: false, description: 'Area operasi updated' },
        }),
        patchColOkRes
    );
    assert.equal(patchColOkRes.statusCode, 200);
    assert.equal(patchColOkRes.body.data.is_active, false);

    // GET single table still includes inactive column
    const getOneRes = createMockRes();
    await controller.getSchema(adminReq({ params: { id: createdTable.id } }), getOneRes);
    assert.equal(getOneRes.statusCode, 200);
    assert.equal(getOneRes.body.data.columns.length, 3);

    const delColRes = createMockRes();
    await controller.deleteColumn(
        adminReq({ params: { id: createdTable.id, columnId: addedColId } }),
        delColRes
    );
    assert.equal(delColRes.statusCode, 200);
    assert.equal(delColRes.body.data.deleted, true);

    // 6. RBAC Role CRUD
    // Put administrator wildcard
    const putAdminRes = createMockRes();
    await controller.replaceRole(
        adminReq({
            params: { roleName: 'Administrator' },
            body: { allow_all: true, table_ids: [] },
        }),
        putAdminRes
    );
    assert.equal(putAdminRes.statusCode, 200);
    assert.equal(putAdminRes.body.data.role_name, 'administrator');
    assert.equal(putAdminRes.body.data.allow_all, true);

    // Reject allow_all=true with non-empty table_ids
    const putBadWildcardRes = createMockRes();
    await controller.replaceRole(
        adminReq({
            params: { roleName: 'omm' },
            body: { allow_all: true, table_ids: [createdTable.id] },
        }),
        putBadWildcardRes
    );
    assert.equal(putBadWildcardRes.statusCode, 400);

    // Reject missing/unknown table_id
    const putMissingTableRes = createMockRes();
    await controller.replaceRole(
        adminReq({
            params: { roleName: 'omm' },
            body: {
                allow_all: false,
                table_ids: ['00000000-0000-4000-8000-000000000999'],
            },
        }),
        putMissingTableRes
    );
    assert.equal(putMissingTableRes.statusCode, 400);
    assert.equal(putMissingTableRes.body.code, 'INVALID_TABLE_IDS');

    // Allow assigning both active and inactive non-deleted tables
    const putOmmRes = createMockRes();
    await controller.replaceRole(
        adminReq({
            params: { roleName: '  OMM  ' },
            body: { allow_all: false, table_ids: [createdTable.id, inactiveTableId] },
        }),
        putOmmRes
    );
    assert.equal(putOmmRes.statusCode, 200);
    assert.equal(putOmmRes.body.data.role_name, 'omm');
    assert.equal(putOmmRes.body.data.tables.length, 2);

    // Allow empty table_ids when allow_all=false
    const putViewerRes = createMockRes();
    await controller.replaceRole(
        adminReq({
            params: { roleName: 'viewer' },
            body: { allow_all: false, table_ids: [] },
        }),
        putViewerRes
    );
    assert.equal(putViewerRes.statusCode, 200);
    assert.deepEqual(putViewerRes.body.data.tables, []);

    // Soft-delete inactiveTableId -> hidden from GET /api/admin/ai-rbac/roles/omm
    const delSchemaRes = createMockRes();
    await controller.deleteSchema(adminReq({ params: { id: inactiveTableId } }), delSchemaRes);
    assert.equal(delSchemaRes.statusCode, 200);
    assert.equal(delSchemaRes.body.data.deleted, true);

    const getOmmRes = createMockRes();
    await controller.getRole(adminReq({ params: { roleName: 'omm' } }), getOmmRes);
    assert.equal(getOmmRes.statusCode, 200);
    assert.equal(getOmmRes.body.data.tables.length, 1);
    assert.equal(getOmmRes.body.data.tables[0].id, createdTable.id);

    // Assigning soft-deleted table_id in PUT is rejected with 400
    const putSoftDeletedRes = createMockRes();
    await controller.replaceRole(
        adminReq({
            params: { roleName: 'omm' },
            body: { allow_all: false, table_ids: [inactiveTableId] },
        }),
        putSoftDeletedRes
    );
    assert.equal(putSoftDeletedRes.statusCode, 400);

    // Soft-deleted table_name can be re-created cleanly
    const recreateRes = createMockRes();
    await controller.createSchema(
        adminReq({
            body: {
                table_name: 'APP_PGN.pgn.inactive_assets',
                description: 'Recreated after soft delete',
            },
        }),
        recreateRes
    );
    assert.equal(recreateRes.statusCode, 201);

    // DELETE administrator wildcard blocked without ?force=true
    const delAdminBlockedRes = createMockRes();
    await controller.deleteRole(
        adminReq({ params: { roleName: 'administrator' }, query: {} }),
        delAdminBlockedRes
    );
    assert.equal(delAdminBlockedRes.statusCode, 400);
    assert.equal(delAdminBlockedRes.body.code, 'PROTECTED_ROLE');

    // DELETE administrator wildcard allowed with ?force=true
    const delAdminForcedRes = createMockRes();
    await controller.deleteRole(
        adminReq({ params: { roleName: 'administrator' }, query: { force: 'true' } }),
        delAdminForcedRes
    );
    assert.equal(delAdminForcedRes.statusCode, 200);
    assert.equal(delAdminForcedRes.body.data.deleted, true);

    // List roles returns remaining omm role
    const listRolesRes = createMockRes();
    await controller.listRoles(adminReq(), listRolesRes);
    assert.equal(listRolesRes.statusCode, 200);
    assert.equal(listRolesRes.body.data.length, 1);
    assert.equal(listRolesRes.body.data[0].role_name, 'omm');
});

test('Seed data integrity & seedAiConfig idempotency', async () => {
    assert.equal(AI_DB_TABLES_SEED.length, 10);
    assert.equal(AI_ROLE_PERMISSIONS_SEED.length, 3);

    // Validate all seeded table_name, column_name, and required_group_by_cols against strict regexes
    for (const tbl of AI_DB_TABLES_SEED) {
        assert.equal(validateTableName(tbl.table_name), tbl.table_name);
        assert.deepEqual(
            validateRequiredGroupByCols(tbl.required_group_by_cols),
            tbl.required_group_by_cols
        );
        for (const col of tbl.columns) {
            assert.equal(validateColumnName(col.column_name), col.column_name);
        }
    }

    const fakePool = createFakeAiConfigPgPool();

    // Run 1
    const first = await seedAiConfig({ pool: fakePool, schema: 'public' });
    assert.equal(first.tables, 10);
    assert.equal(first.columns, 119);
    assert.equal(first.permissions, 12); // 1 (admin) + 6 (omm) + 5 (user)

    // Run 2 (idempotent upsert)
    const second = await seedAiConfig({ pool: fakePool, schema: 'public' });
    assert.equal(second.tables, 10);
    assert.equal(second.columns, 119);
    assert.equal(second.permissions, 12);

    // No duplicate rows created
    assert.equal(fakePool.tables.length, 10);
    assert.equal(fakePool.columns.length, 119);
    assert.equal(fakePool.permissions.length, 12);

    const repo = new AiConfigRepository({ pool: fakePool, schema: 'public' });
    const roles = await repo.listRoles();
    assert.equal(roles.length, 3);
    const admin = roles.find((r) => r.role_name === 'administrator');
    const omm = roles.find((r) => r.role_name === 'omm');
    const user = roles.find((r) => r.role_name === 'user');
    assert.equal(admin.allow_all, true);
    assert.equal(omm.tables.length, 6);
    assert.equal(user.tables.length, 5);
});

test('Seed data integrity & seedPgasolRolePermissions idempotency', async () => {
    assert.equal(PGASOL_ROLE_NAMES.length, 19);
    assert.equal(new Set(PGASOL_ROLE_NAMES).size, 19);
    for (const roleName of PGASOL_ROLE_NAMES) {
        assert.equal(normalizeAndValidateRoleName(roleName), roleName);
    }

    assert.equal(PGASOL_TABLE_IDS.length, 14);
    assert.equal(new Set(PGASOL_TABLE_IDS).size, 14);
    for (const tableId of PGASOL_TABLE_IDS) {
        assert.equal(validateUuid(tableId, 'table_id'), tableId);
    }

    assert.equal(PGASOL_ROLE_PERMISSIONS_SEED.length, 19);
    for (const entry of PGASOL_ROLE_PERMISSIONS_SEED) {
        assert.equal(entry.allow_all, false);
        assert.equal(entry.is_active, true);
        assert.equal(entry.created_by, PGASOL_DEFAULT_ACTOR);
        assert.equal(entry.updated_by, PGASOL_DEFAULT_ACTOR);
        assert.equal(entry.table_ids.length, 14);
    }

    const fakePool = createFakeAiConfigPgPool();

    // Missing tables -> rejects and leaves permissions empty (rollback)
    await assert.rejects(
        () => seedPgasolRolePermissions({ pool: fakePool, schema: 'public' }),
        /table_id tidak ditemukan/
    );
    assert.equal(fakePool.permissions.length, 0);

    // Populate all 14 tables as non-deleted
    const now = new Date().toISOString();
    PGASOL_TABLE_IDS.forEach((id, idx) => {
        fakePool.tables.push({
            id,
            table_name: `APP_PGN.pgn.table_${idx + 1}`,
            display_name: `Table ${idx + 1}`,
            description: `Description ${idx + 1}`,
            required_group_by_cols: [],
            is_active: true,
            sort_order: idx + 1,
            created_by: PGASOL_DEFAULT_ACTOR,
            updated_by: PGASOL_DEFAULT_ACTOR,
            created_at: now,
            updated_at: now,
            deleted_at: null,
        });
    });

    // Run 1
    const first = await seedPgasolRolePermissions({ pool: fakePool, schema: 'public' });
    assert.deepEqual(first, { schema: 'public', roles: 19, permissions: 266 });
    assert.equal(fakePool.permissions.length, 266);
    for (const perm of fakePool.permissions) {
        assert.equal(perm.allow_all, false);
        assert.equal(perm.is_active, true);
        assert.equal(perm.created_by, PGASOL_DEFAULT_ACTOR);
        assert.equal(perm.updated_by, PGASOL_DEFAULT_ACTOR);
    }

    // Run 2 (idempotent upsert)
    const second = await seedPgasolRolePermissions({ pool: fakePool, schema: 'public' });
    assert.deepEqual(second, { schema: 'public', roles: 19, permissions: 266 });
    assert.equal(fakePool.permissions.length, 266);

    const repo = new AiConfigRepository({ pool: fakePool, schema: 'public' });
    const roles = await repo.listRoles();
    assert.equal(roles.length, 19);
    for (const role of roles) {
        assert.equal(role.allow_all, false);
        assert.equal(role.tables.length, 14);
        assert.equal(role.updated_by, PGASOL_DEFAULT_ACTOR);
    }
});

test('Seed data integrity & seedSalesRolePermissions idempotency', async () => {
    assert.equal(SALES_ROLE_NAMES.length, 18);
    assert.equal(new Set(SALES_ROLE_NAMES).size, 18);
    for (const roleName of SALES_ROLE_NAMES) {
        assert.equal(normalizeAndValidateRoleName(roleName), roleName);
    }

    assert.equal(SALES_TABLE_IDS.length, 6);
    assert.equal(new Set(SALES_TABLE_IDS).size, 6);
    for (const tableId of SALES_TABLE_IDS) {
        assert.equal(validateUuid(tableId, 'table_id'), tableId);
    }

    assert.equal(SALES_ROLE_PERMISSIONS_SEED.length, 18);
    for (const entry of SALES_ROLE_PERMISSIONS_SEED) {
        assert.equal(entry.allow_all, false);
        assert.equal(entry.is_active, true);
        assert.equal(entry.created_by, SALES_DEFAULT_ACTOR);
        assert.equal(entry.updated_by, SALES_DEFAULT_ACTOR);
        assert.equal(entry.table_ids.length, 6);
    }

    const fakePool = createFakeAiConfigPgPool();

    // Missing tables -> rejects and leaves permissions empty (rollback)
    await assert.rejects(
        () => seedSalesRolePermissions({ pool: fakePool, schema: 'public' }),
        /table_id tidak ditemukan/
    );
    assert.equal(fakePool.permissions.length, 0);

    // Populate all 6 tables as non-deleted
    const now = new Date().toISOString();
    SALES_TABLE_IDS.forEach((id, idx) => {
        fakePool.tables.push({
            id,
            table_name: `APP_PGN.pgn.sales_table_${idx + 1}`,
            display_name: `Sales Table ${idx + 1}`,
            description: `Description ${idx + 1}`,
            required_group_by_cols: [],
            is_active: true,
            sort_order: idx + 1,
            created_by: SALES_DEFAULT_ACTOR,
            updated_by: SALES_DEFAULT_ACTOR,
            created_at: now,
            updated_at: now,
            deleted_at: null,
        });
    });

    // Run 1
    const first = await seedSalesRolePermissions({ pool: fakePool, schema: 'public' });
    assert.deepEqual(first, { schema: 'public', roles: 18, permissions: 108 });
    assert.equal(fakePool.permissions.length, 108);
    for (const perm of fakePool.permissions) {
        assert.equal(perm.allow_all, false);
        assert.equal(perm.is_active, true);
        assert.equal(perm.created_by, SALES_DEFAULT_ACTOR);
        assert.equal(perm.updated_by, SALES_DEFAULT_ACTOR);
    }

    // Run 2 (idempotent upsert)
    const second = await seedSalesRolePermissions({ pool: fakePool, schema: 'public' });
    assert.deepEqual(second, { schema: 'public', roles: 18, permissions: 108 });
    assert.equal(fakePool.permissions.length, 108);

    const repo = new AiConfigRepository({ pool: fakePool, schema: 'public' });
    const roles = await repo.listRoles();
    assert.equal(roles.length, 18);
    for (const role of roles) {
        assert.equal(role.allow_all, false);
        assert.equal(role.tables.length, 6);
        assert.equal(role.updated_by, SALES_DEFAULT_ACTOR);
    }
});

test('Seed data integrity & seedRensisInisiatif idempotency', async () => {
    assert.equal(RENSIS_INISIATIF_TABLES_SEED.length, 1);
    assert.equal(RENSIS_INISIATIF_ROLE_PERMISSIONS_SEED.length, 0);

    const [tbl] = RENSIS_INISIATIF_TABLES_SEED;
    assert.equal(tbl.table_name, 'RENSIS.pgn.inisiatif_project_evw');
    assert.equal(validateTableName(tbl.table_name), tbl.table_name);
    assert.deepEqual(tbl.required_group_by_cols, ['entitas']);
    assert.deepEqual(
        validateRequiredGroupByCols(tbl.required_group_by_cols),
        tbl.required_group_by_cols
    );
    assert.equal(tbl.columns.length, 18);

    const colByName = new Map();
    for (const col of tbl.columns) {
        assert.equal(validateColumnName(col.column_name), col.column_name);
        colByName.set(col.column_name, col);
    }

    assert.equal(colByName.get('kategori').property_key, 'RENSIS_KATEGORI');
    assert.equal(colByName.get('maturitas').property_key, 'RENSIS_MATURITAS');
    assert.equal(colByName.get('status').property_key, 'RENSIS_STATUS');
    assert.equal(colByName.get('approved').property_key, 'RENSIS_APPROVED');

    const fakePool = createFakeAiConfigPgPool();

    // Run 1
    const first = await seedRensisInisiatif({ pool: fakePool, schema: 'public' });
    assert.deepEqual(first, { schema: 'public', tables: 1, columns: 18, permissions: 0 });
    assert.equal(fakePool.tables.length, 1);
    assert.equal(fakePool.columns.length, 18);
    assert.equal(fakePool.permissions.length, 0);

    // Run 2 (idempotent upsert)
    const second = await seedRensisInisiatif({ pool: fakePool, schema: 'public' });
    assert.deepEqual(second, { schema: 'public', tables: 1, columns: 18, permissions: 0 });
    assert.equal(fakePool.tables.length, 1);
    assert.equal(fakePool.columns.length, 18);
    assert.equal(fakePool.permissions.length, 0);
});

test('Seed data integrity & seedJadwalInspeksi idempotency', async () => {
    assert.equal(JADWAL_INSPEKSI_TABLES_SEED.length, 1);
    assert.equal(JADWAL_INSPEKSI_ROLE_PERMISSIONS_SEED.length, 0);

    const [tbl] = JADWAL_INSPEKSI_TABLES_SEED;
    assert.equal(tbl.table_name, 'NICO.pgn.ULFANICO_v_jadwal_inspeksi');
    assert.equal(validateTableName(tbl.table_name), tbl.table_name);
    assert.deepEqual(tbl.required_group_by_cols, []);
    assert.deepEqual(
        validateRequiredGroupByCols(tbl.required_group_by_cols),
        tbl.required_group_by_cols
    );
    assert.equal(tbl.columns.length, 14);

    const intCols = new Set(['wilayah', 'bulan', 'tahun']);
    for (const col of tbl.columns) {
        assert.equal(validateColumnName(col.column_name), col.column_name);
        assert.equal(col.data_type, intCols.has(col.column_name) ? 'integer' : 'string');
    }

    const fakePool = createFakeAiConfigPgPool();

    // Run 1
    const first = await seedJadwalInspeksi({ pool: fakePool, schema: 'public' });
    assert.deepEqual(first, { schema: 'public', tables: 1, columns: 14, permissions: 0 });
    assert.equal(fakePool.tables.length, 1);
    assert.equal(fakePool.columns.length, 14);
    assert.equal(fakePool.permissions.length, 0);

    // Run 2 (idempotent upsert)
    const second = await seedJadwalInspeksi({ pool: fakePool, schema: 'public' });
    assert.deepEqual(second, { schema: 'public', tables: 1, columns: 14, permissions: 0 });
    assert.equal(fakePool.tables.length, 1);
    assert.equal(fakePool.columns.length, 14);
    assert.equal(fakePool.permissions.length, 0);
});

test('Seed data integrity & seedPims idempotency', async () => {
    assert.equal(PIMS_TABLES_SEED.length, 1);
    assert.equal(PIMS_ROLE_PERMISSIONS_SEED.length, 0);

    const [tbl] = PIMS_TABLES_SEED;
    assert.equal(tbl.table_name, 'PIMS.sde.tbl_PIMS_2024_monthly');
    assert.equal(validateTableName(tbl.table_name), tbl.table_name);
    assert.deepEqual(tbl.required_group_by_cols, ['Owner']);
    assert.deepEqual(
        validateRequiredGroupByCols(tbl.required_group_by_cols),
        tbl.required_group_by_cols
    );
    assert.equal(tbl.columns.length, 13);

    const colByName = new Map();
    for (const col of tbl.columns) {
        assert.equal(validateColumnName(col.column_name), col.column_name);
        assert.equal(col.data_type, col.column_name === 'Tahun' ? 'integer' : 'string');
        colByName.set(col.column_name, col);
    }

    assert.equal(colByName.get('Owner').property_key, 'PIMS_OWNER');
    assert.equal(colByName.get('IDWilayah').property_key, 'PIMS_WILAYAH');
    assert.equal(colByName.get('Risk_Cat').property_key, 'PIMS_RISK_CAT');

    const fakePool = createFakeAiConfigPgPool();

    // Run 1
    const first = await seedPims({ pool: fakePool, schema: 'public' });
    assert.deepEqual(first, { schema: 'public', tables: 1, columns: 13, permissions: 0 });
    assert.equal(fakePool.tables.length, 1);
    assert.equal(fakePool.columns.length, 13);
    assert.equal(fakePool.permissions.length, 0);

    // Run 2 (idempotent upsert)
    const second = await seedPims({ pool: fakePool, schema: 'public' });
    assert.deepEqual(second, { schema: 'public', tables: 1, columns: 13, permissions: 0 });
    assert.equal(fakePool.tables.length, 1);
    assert.equal(fakePool.columns.length, 13);
    assert.equal(fakePool.permissions.length, 0);
});

test('Seed data integrity & seedStatusDiland idempotency', async () => {
    assert.equal(STATUS_DILAND_TABLES_SEED.length, 1);
    assert.equal(STATUS_DILAND_ROLE_PERMISSIONS_SEED.length, 0);

    const [tbl] = STATUS_DILAND_TABLES_SEED;
    assert.equal(tbl.table_name, 'APP_PGN.pgn.ULFADILAND_v_statusdiland');
    assert.equal(validateTableName(tbl.table_name), tbl.table_name);
    assert.deepEqual(tbl.required_group_by_cols, []);
    assert.deepEqual(
        validateRequiredGroupByCols(tbl.required_group_by_cols),
        tbl.required_group_by_cols
    );
    assert.equal(tbl.columns.length, 14);

    const expectedTypes = {
        tanggal_mulai: 'datetime',
        tanggal_berakhir: 'datetime',
        tanggal_milestone: 'datetime',
        nilai: 'float',
        status_approval_milestone: 'integer',
    };
    const colByName = new Map();
    for (const col of tbl.columns) {
        assert.equal(validateColumnName(col.column_name), col.column_name);
        assert.equal(col.data_type, expectedTypes[col.column_name] || 'string');
        colByName.set(col.column_name, col);
    }

    assert.equal(colByName.get('jenis').property_key, 'DILAND_JENIS');
    assert.equal(colByName.get('status').property_key, 'DILAND_STATUS');
    assert.equal(colByName.get('wilayah').property_key, 'DILAND_WILAYAH');
    assert.equal(colByName.get('area').property_key, 'DILAND_AREA');

    const fakePool = createFakeAiConfigPgPool();

    // Run 1
    const first = await seedStatusDiland({ pool: fakePool, schema: 'public' });
    assert.deepEqual(first, { schema: 'public', tables: 1, columns: 14, permissions: 0 });
    assert.equal(fakePool.tables.length, 1);
    assert.equal(fakePool.columns.length, 14);
    assert.equal(fakePool.permissions.length, 0);

    // Run 2 (idempotent upsert)
    const second = await seedStatusDiland({ pool: fakePool, schema: 'public' });
    assert.deepEqual(second, { schema: 'public', tables: 1, columns: 14, permissions: 0 });
    assert.equal(fakePool.tables.length, 1);
    assert.equal(fakePool.columns.length, 14);
    assert.equal(fakePool.permissions.length, 0);
});

test('resolveReloadConfigUrl fallback dan adminAiConfigRoutes wiring', () => {
    assert.equal(resolveReloadConfigUrl({}), null);
    assert.equal(
        resolveReloadConfigUrl({ PYTHON_ENGINE_URL: 'http://localhost:8000/' }),
        'http://localhost:8000/internal/reload-config'
    );
    assert.equal(
        resolveReloadConfigUrl({
            ULFA_AI_URL: 'http://ulfa-ai-alt:8002/',
            PYTHON_ENGINE_URL: 'http://ignored:8000',
        }),
        'http://ulfa-ai-alt:8002/internal/reload-config'
    );
    assert.equal(
        resolveReloadConfigUrl({
            ULFA_AI_BASE_URL: 'http://ulfa-ai:8001///',
            ULFA_AI_URL: 'http://ignored:8002',
            PYTHON_ENGINE_URL: 'http://ignored:8000',
        }),
        'http://ulfa-ai:8001/internal/reload-config'
    );

    const app = express();
    adminAiConfigRoutes(app);
    assert.ok(app.router);
});

test('createAiConfigReloadNotifier sesuai kontrak ulfa-ai (200 JSON, tanpa secret, 401/403/503 non-blocking)', async () => {
    // 1. 200 OK with JSON payload & omitted X-Internal-Secret when unset
    let seenHeaders = null;
    const notifierOk = createAiConfigReloadNotifier({
        env: { ULFA_AI_URL: 'http://ulfa-ai.local:8000' },
        fetchImpl: async (_url, init) => {
            seenHeaders = init.headers;
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    success: true,
                    source: 'postgres',
                    tables_count: 8,
                    roles_count: 3,
                    reloaded_at: '2026-12-16T04:00:00Z',
                }),
            };
        },
    });
    const okRes = await notifierOk.notifyReload('schema_updated');
    assert.equal(seenHeaders['X-Internal-Secret'], undefined);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.tables_count, 8);

    // 2. Non-2xx (401, 403, 503) never throw and return ok=false with status
    for (const status of [401, 403, 503]) {
        const notifierErr = createAiConfigReloadNotifier({
            env: {
                ULFA_AI_BASE_URL: 'http://ulfa-ai.local:8000',
                ULFA_AI_INTERNAL_SECRET: 'secret-1',
            },
            fetchImpl: async () => ({
                ok: false,
                status,
                text: async () => JSON.stringify({ success: false, error: `HTTP ${status}` }),
            }),
        });
        const errRes = await notifierErr.notifyReload('role_permissions_updated');
        assert.equal(errRes.ok, false);
        assert.equal(errRes.status, status);
    }
});
