import crypto from 'node:crypto';
import {
    getPgPool,
    getPgSchema,
    validatePgSchema,
    buildAiConfigSchemaSql,
} from '../config/postgres.js';
import { GatewayError } from '../utils/gatewayError.js';

function toIsoString(val) {
    if (!val) return null;
    if (val instanceof Date) return val.toISOString();
    const parsed = new Date(val);
    return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

function parseJsonArray(val) {
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') {
        try {
            const parsed = JSON.parse(val);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }
    return [];
}

function mapColumnRow(row) {
    return {
        id: row.id,
        table_id: row.table_id,
        column_name: row.column_name,
        data_type: row.data_type ?? null,
        description: row.description,
        property_key: row.property_key ?? null,
        is_active: Boolean(row.is_active),
        sort_order: Number(row.sort_order ?? 0),
        created_at: toIsoString(row.created_at),
        updated_at: toIsoString(row.updated_at),
    };
}

function mapTableRow(row, columns = []) {
    return {
        id: row.id,
        table_name: row.table_name,
        display_name: row.display_name ?? null,
        description: row.description,
        required_group_by_cols: parseJsonArray(row.required_group_by_cols),
        is_active: Boolean(row.is_active),
        sort_order: Number(row.sort_order ?? 0),
        created_by: row.created_by ?? null,
        updated_by: row.updated_by ?? null,
        created_at: toIsoString(row.created_at),
        updated_at: toIsoString(row.updated_at),
        deleted_at: toIsoString(row.deleted_at),
        columns,
    };
}

function buildRoleGroups(rows) {
    const grouped = new Map();

    for (const row of rows) {
        let entry = grouped.get(row.role_name);
        if (!entry) {
            entry = {
                role_name: row.role_name,
                allow_all: false,
                tables: [],
                updated_at: null,
                updated_by: null,
            };
            grouped.set(row.role_name, entry);
        }

        const updatedAtIso = toIsoString(row.permission_updated_at);
        if (updatedAtIso && (!entry.updated_at || updatedAtIso > entry.updated_at)) {
            entry.updated_at = updatedAtIso;
            entry.updated_by = row.updated_by ?? null;
        }

        if (row.allow_all) {
            entry.allow_all = true;
        } else if (row.table_id) {
            entry.tables.push({
                id: row.table_id,
                table_name: row.table_name,
                display_name: row.display_name ?? null,
                is_active: Boolean(row.table_is_active),
                sort_order: Number(row.table_sort_order ?? 0),
            });
        }
    }

    return Array.from(grouped.values());
}

export class AiConfigRepository {
    constructor({ pool, schema } = {}) {
        this.pool = pool !== undefined ? pool : getPgPool();
        this.schema = validatePgSchema(schema !== undefined ? schema : getPgSchema());
        this.tablesTable = `${this.schema}.ai_db_tables`;
        this.columnsTable = `${this.schema}.ai_db_table_columns`;
        this.permissionsTable = `${this.schema}.ai_role_table_permissions`;
    }

    isAvailable() {
        return Boolean(this.pool);
    }

    async ensureSchema() {
        if (!this.pool) return false;
        const statements = buildAiConfigSchemaSql(this.schema);
        for (const sql of statements) {
            await this.pool.query(sql);
        }
        return true;
    }

    async _withTransaction(fn) {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            const result = await fn(client);
            await client.query('COMMIT');
            return result;
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    }

    _mapPgError(err, context = 'table') {
        if (err instanceof GatewayError) {
            return err;
        }
        if (err?.code === '23505') {
            const constraint = String(err.constraint || '').toLowerCase();
            if (context === 'column' || constraint.includes('column')) {
                return new GatewayError(
                    'COLUMN_ALREADY_EXISTS',
                    409,
                    'Nama kolom sudah terdaftar pada tabel ini.'
                );
            }
            if (context === 'permission' || constraint.includes('permission')) {
                return new GatewayError(
                    'PERMISSION_CONFLICT',
                    409,
                    'Konflik aturan permission role.'
                );
            }
            return new GatewayError(
                'TABLE_ALREADY_EXISTS',
                409,
                'Nama tabel sudah terdaftar.'
            );
        }
        if (err?.code === '23503') {
            return new GatewayError('INVALID_REFERENCE', 400, 'Referensi data tidak valid.');
        }
        if (err?.code === '22P02') {
            return new GatewayError(
                'INVALID_PAYLOAD',
                400,
                'Format identifier atau payload tidak valid.'
            );
        }
        return err;
    }

    async _ensureActiveTableRow(db, tableId) {
        const { rows } = await db.query(
            `SELECT id
             FROM ${this.tablesTable}
             WHERE id = $1 AND deleted_at IS NULL
             LIMIT 1`,
            [tableId]
        );
        if (!rows[0]) {
            throw new GatewayError('SCHEMA_NOT_FOUND', 404, 'Tabel schema tidak ditemukan.', {
                table_id: tableId,
            });
        }
        return rows[0];
    }

    async _getColumnsForTableIds(db, tableIds) {
        if (!tableIds || tableIds.length === 0) {
            return new Map();
        }

        const { rows } = await db.query(
            `SELECT id, table_id, column_name, data_type, description, property_key, is_active, sort_order, created_at, updated_at
             FROM ${this.columnsTable}
             WHERE table_id = ANY($1::uuid[])
             ORDER BY sort_order ASC, column_name ASC`,
            [tableIds]
        );

        const byTable = new Map();
        for (const row of rows) {
            const mapped = mapColumnRow(row);
            const list = byTable.get(mapped.table_id) || [];
            list.push(mapped);
            byTable.set(mapped.table_id, list);
        }
        return byTable;
    }

    async listTables({ isActive = null, search = null } = {}) {
        const conditions = ['deleted_at IS NULL'];
        const params = [];

        if (typeof isActive === 'boolean') {
            params.push(isActive);
            conditions.push(`is_active = $${params.length}`);
        }

        if (typeof search === 'string' && search.trim() !== '') {
            params.push(`%${search.trim()}%`);
            const idx = params.length;
            conditions.push(
                `(table_name ILIKE $${idx} OR COALESCE(display_name, '') ILIKE $${idx} OR description ILIKE $${idx})`
            );
        }

        const whereSql = conditions.join(' AND ');
        const { rows } = await this.pool.query(
            `SELECT id, table_name, display_name, description, required_group_by_cols, is_active, sort_order, created_by, updated_by, created_at, updated_at, deleted_at
             FROM ${this.tablesTable}
             WHERE ${whereSql}
             ORDER BY sort_order ASC, table_name ASC`,
            params
        );

        if (rows.length === 0) {
            return [];
        }

        const tableIds = rows.map((r) => r.id);
        const columnsMap = await this._getColumnsForTableIds(this.pool, tableIds);

        return rows.map((row) => mapTableRow(row, columnsMap.get(row.id) || []));
    }

    async getTableById(id) {
        const { rows } = await this.pool.query(
            `SELECT id, table_name, display_name, description, required_group_by_cols, is_active, sort_order, created_by, updated_by, created_at, updated_at, deleted_at
             FROM ${this.tablesTable}
             WHERE id = $1 AND deleted_at IS NULL
             LIMIT 1`,
            [id]
        );

        const row = rows[0];
        if (!row) {
            return null;
        }

        const columnsMap = await this._getColumnsForTableIds(this.pool, [row.id]);
        return mapTableRow(row, columnsMap.get(row.id) || []);
    }

    async createTable({
        tableName,
        displayName = null,
        description,
        requiredGroupByCols = [],
        isActive = true,
        sortOrder = 0,
        columns = [],
        actorUserId = null,
    }) {
        try {
            return await this._withTransaction(async (client) => {
                const tableId = crypto.randomUUID();
                const { rows: tableRows } = await client.query(
                    `INSERT INTO ${this.tablesTable} (
                        id,
                        table_name,
                        display_name,
                        description,
                        required_group_by_cols,
                        is_active,
                        sort_order,
                        created_by,
                        updated_by
                    )
                    VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
                    RETURNING id, table_name, display_name, description, required_group_by_cols, is_active, sort_order, created_by, updated_by, created_at, updated_at, deleted_at`,
                    [
                        tableId,
                        tableName,
                        displayName ?? null,
                        description,
                        JSON.stringify(requiredGroupByCols),
                        Boolean(isActive),
                        Number(sortOrder ?? 0),
                        actorUserId ?? null,
                        actorUserId ?? null,
                    ]
                );

                const insertedCols = [];
                for (let idx = 0; idx < columns.length; idx += 1) {
                    const col = columns[idx];
                    const colId = crypto.randomUUID();
                    const { rows: colRows } = await client.query(
                        `INSERT INTO ${this.columnsTable} (
                            id,
                            table_id,
                            column_name,
                            data_type,
                            description,
                            property_key,
                            is_active,
                            sort_order
                        )
                        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                        RETURNING id, table_id, column_name, data_type, description, property_key, is_active, sort_order, created_at, updated_at`,
                        [
                            colId,
                            tableId,
                            col.columnName,
                            col.dataType ?? null,
                            col.description,
                            col.propertyKey ?? null,
                            col.isActive !== undefined ? Boolean(col.isActive) : true,
                            col.sortOrder !== undefined ? Number(col.sortOrder) : idx + 1,
                        ]
                    );
                    insertedCols.push(mapColumnRow(colRows[0]));
                }

                insertedCols.sort(
                    (a, b) => a.sort_order - b.sort_order || a.column_name.localeCompare(b.column_name)
                );

                return mapTableRow(tableRows[0], insertedCols);
            });
        } catch (err) {
            throw this._mapPgError(err, 'table');
        }
    }

    async updateTable(id, updates, actorUserId = null) {
        const setClauses = [];
        const params = [id];

        const addParam = (val) => {
            params.push(val);
            return `$${params.length}`;
        };

        if (Object.prototype.hasOwnProperty.call(updates, 'display_name')) {
            setClauses.push(`display_name = ${addParam(updates.display_name ?? null)}`);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'description')) {
            setClauses.push(`description = ${addParam(updates.description)}`);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'required_group_by_cols')) {
            setClauses.push(
                `required_group_by_cols = ${addParam(JSON.stringify(updates.required_group_by_cols))}::jsonb`
            );
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'is_active')) {
            setClauses.push(`is_active = ${addParam(Boolean(updates.is_active))}`);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'sort_order')) {
            setClauses.push(`sort_order = ${addParam(Number(updates.sort_order))}`);
        }

        setClauses.push(`updated_by = ${addParam(actorUserId ?? null)}`);
        setClauses.push('updated_at = NOW()');

        try {
            const { rows } = await this.pool.query(
                `UPDATE ${this.tablesTable}
                 SET ${setClauses.join(', ')}
                 WHERE id = $1 AND deleted_at IS NULL
                 RETURNING id, table_name, display_name, description, required_group_by_cols, is_active, sort_order, created_by, updated_by, created_at, updated_at, deleted_at`,
                params
            );

            const row = rows[0];
            if (!row) {
                return null;
            }

            const columnsMap = await this._getColumnsForTableIds(this.pool, [row.id]);
            return mapTableRow(row, columnsMap.get(row.id) || []);
        } catch (err) {
            throw this._mapPgError(err, 'table');
        }
    }

    async softDeleteTable(id, actorUserId = null) {
        const { rows } = await this.pool.query(
            `UPDATE ${this.tablesTable}
             SET deleted_at = NOW(),
                 is_active = FALSE,
                 updated_by = $2,
                 updated_at = NOW()
             WHERE id = $1 AND deleted_at IS NULL
             RETURNING id, table_name, deleted_at`,
            [id, actorUserId ?? null]
        );

        const row = rows[0];
        if (!row) {
            return null;
        }

        return {
            id: row.id,
            table_name: row.table_name,
            deleted: true,
            deleted_at: toIsoString(row.deleted_at),
        };
    }

    async addColumn(
        tableId,
        { columnName, dataType = null, description, propertyKey = null, isActive = true, sortOrder = 0 }
    ) {
        await this._ensureActiveTableRow(this.pool, tableId);

        try {
            const colId = crypto.randomUUID();
            const { rows } = await this.pool.query(
                `INSERT INTO ${this.columnsTable} (
                    id,
                    table_id,
                    column_name,
                    data_type,
                    description,
                    property_key,
                    is_active,
                    sort_order
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                RETURNING id, table_id, column_name, data_type, description, property_key, is_active, sort_order, created_at, updated_at`,
                [
                    colId,
                    tableId,
                    columnName,
                    dataType ?? null,
                    description,
                    propertyKey ?? null,
                    Boolean(isActive),
                    Number(sortOrder ?? 0),
                ]
            );
            return mapColumnRow(rows[0]);
        } catch (err) {
            throw this._mapPgError(err, 'column');
        }
    }

    async updateColumn(tableId, columnId, updates) {
        await this._ensureActiveTableRow(this.pool, tableId);

        const setClauses = [];
        const params = [columnId, tableId];

        const addParam = (val) => {
            params.push(val);
            return `$${params.length}`;
        };

        if (Object.prototype.hasOwnProperty.call(updates, 'data_type')) {
            setClauses.push(`data_type = ${addParam(updates.data_type ?? null)}`);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'description')) {
            setClauses.push(`description = ${addParam(updates.description)}`);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'property_key')) {
            setClauses.push(`property_key = ${addParam(updates.property_key ?? null)}`);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'is_active')) {
            setClauses.push(`is_active = ${addParam(Boolean(updates.is_active))}`);
        }
        if (Object.prototype.hasOwnProperty.call(updates, 'sort_order')) {
            setClauses.push(`sort_order = ${addParam(Number(updates.sort_order))}`);
        }

        setClauses.push('updated_at = NOW()');

        try {
            const { rows } = await this.pool.query(
                `UPDATE ${this.columnsTable}
                 SET ${setClauses.join(', ')}
                 WHERE id = $1 AND table_id = $2
                 RETURNING id, table_id, column_name, data_type, description, property_key, is_active, sort_order, created_at, updated_at`,
                params
            );

            const row = rows[0];
            return row ? mapColumnRow(row) : null;
        } catch (err) {
            throw this._mapPgError(err, 'column');
        }
    }

    async deleteColumn(tableId, columnId) {
        await this._ensureActiveTableRow(this.pool, tableId);

        const { rows } = await this.pool.query(
            `DELETE FROM ${this.columnsTable}
             WHERE id = $1 AND table_id = $2
             RETURNING id, table_id, column_name`,
            [columnId, tableId]
        );

        const row = rows[0];
        if (!row) {
            return null;
        }

        return {
            id: row.id,
            table_id: row.table_id,
            column_name: row.column_name,
            deleted: true,
        };
    }

    async listRoles() {
        const { rows } = await this.pool.query(
            `SELECT
                p.id AS permission_id,
                p.role_name,
                p.table_id,
                p.allow_all,
                p.is_active AS permission_is_active,
                p.created_by,
                p.updated_by,
                p.created_at AS permission_created_at,
                p.updated_at AS permission_updated_at,
                t.table_name,
                t.display_name,
                t.is_active AS table_is_active,
                t.sort_order AS table_sort_order
             FROM ${this.permissionsTable} p
             LEFT JOIN ${this.tablesTable} t ON t.id = p.table_id
             WHERE (p.allow_all = TRUE OR t.deleted_at IS NULL)
             ORDER BY p.role_name ASC, t.sort_order ASC NULLS FIRST, t.table_name ASC NULLS FIRST`
        );

        return buildRoleGroups(rows);
    }

    async getRolePermissions(roleName, db = this.pool) {
        const { rows } = await db.query(
            `SELECT
                p.id AS permission_id,
                p.role_name,
                p.table_id,
                p.allow_all,
                p.is_active AS permission_is_active,
                p.created_by,
                p.updated_by,
                p.created_at AS permission_created_at,
                p.updated_at AS permission_updated_at,
                t.table_name,
                t.display_name,
                t.is_active AS table_is_active,
                t.sort_order AS table_sort_order
             FROM ${this.permissionsTable} p
             LEFT JOIN ${this.tablesTable} t ON t.id = p.table_id
             WHERE p.role_name = $1
               AND (p.allow_all = TRUE OR t.deleted_at IS NULL)
             ORDER BY t.sort_order ASC NULLS FIRST, t.table_name ASC NULLS FIRST`,
            [roleName]
        );

        if (rows.length === 0) {
            return null;
        }

        return buildRoleGroups(rows)[0];
    }

    async replaceRolePermissions(roleName, { allowAll, tableIds = [], actorUserId = null }) {
        try {
            return await this._withTransaction(async (client) => {
                if (!allowAll && tableIds.length > 0) {
                    const { rows: foundRows } = await client.query(
                        `SELECT id
                         FROM ${this.tablesTable}
                         WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
                        [tableIds]
                    );
                    const foundSet = new Set(foundRows.map((r) => r.id));
                    const missing = tableIds.filter((id) => !foundSet.has(id));
                    if (missing.length > 0) {
                        throw new GatewayError(
                            'INVALID_TABLE_IDS',
                            400,
                            'Sebagian table_id tidak ditemukan atau sudah dihapus.',
                            { missing_table_ids: missing }
                        );
                    }
                }

                await client.query(
                    `DELETE FROM ${this.permissionsTable}
                     WHERE role_name = $1`,
                    [roleName]
                );

                if (allowAll) {
                    await client.query(
                        `INSERT INTO ${this.permissionsTable} (
                            id,
                            role_name,
                            table_id,
                            allow_all,
                            is_active,
                            created_by,
                            updated_by
                        )
                        VALUES ($1, $2, NULL, TRUE, TRUE, $3, $4)`,
                        [crypto.randomUUID(), roleName, actorUserId ?? null, actorUserId ?? null]
                    );
                } else {
                    for (const tableId of tableIds) {
                        await client.query(
                            `INSERT INTO ${this.permissionsTable} (
                                id,
                                role_name,
                                table_id,
                                allow_all,
                                is_active,
                                created_by,
                                updated_by
                            )
                            VALUES ($1, $2, $3, FALSE, TRUE, $4, $5)`,
                            [
                                crypto.randomUUID(),
                                roleName,
                                tableId,
                                actorUserId ?? null,
                                actorUserId ?? null,
                            ]
                        );
                    }
                }

                const roleData = await this.getRolePermissions(roleName, client);
                if (roleData) {
                    return roleData;
                }

                return {
                    role_name: roleName,
                    allow_all: Boolean(allowAll),
                    tables: [],
                    updated_at: new Date().toISOString(),
                    updated_by: actorUserId ?? null,
                };
            });
        } catch (err) {
            throw this._mapPgError(err, 'permission');
        }
    }

    async deleteRolePermissions(roleName, { force = false } = {}) {
        return this._withTransaction(async (client) => {
            const { rows: existing } = await client.query(
                `SELECT id, allow_all
                 FROM ${this.permissionsTable}
                 WHERE role_name = $1`,
                [roleName]
            );

            if (existing.length === 0) {
                return null;
            }

            if (
                roleName === 'administrator' &&
                existing.some((r) => Boolean(r.allow_all)) &&
                !force
            ) {
                throw new GatewayError(
                    'PROTECTED_ROLE',
                    400,
                    'Tidak dapat menghapus wildcard permission untuk role administrator tanpa parameter force=true.',
                    { role_name: roleName }
                );
            }

            const { rows: deletedRows } = await client.query(
                `DELETE FROM ${this.permissionsTable}
                 WHERE role_name = $1
                 RETURNING id`,
                [roleName]
            );

            return {
                role_name: roleName,
                deleted: true,
                deleted_count: deletedRows.length,
            };
        });
    }
}

const aiConfigRepository = new AiConfigRepository();
export default aiConfigRepository;
