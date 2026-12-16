import defaultAiConfigRepository from './aiConfigRepository.js';
import defaultAiConfigReloadNotifier from './aiConfigReloadNotifier.js';
import { GatewayError } from '../utils/gatewayError.js';

export const TABLE_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,2}$/;
export const COLUMN_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ROLE_NAME_REGEX = /^[a-z0-9][a-z0-9 _.-]{0,99}$/;

export function validateTableName(value) {
    if (typeof value !== 'string') {
        throw new GatewayError('INVALID_PAYLOAD', 400, 'table_name harus berupa string.');
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 150 || !TABLE_NAME_REGEX.test(trimmed)) {
        throw new GatewayError(
            'INVALID_PAYLOAD',
            400,
            'table_name tidak valid. Gunakan format identifier SQL (maksimal 3 bagian dipisah titik).'
        );
    }
    return trimmed;
}

export function validateColumnName(value, fieldName = 'column_name') {
    if (typeof value !== 'string') {
        throw new GatewayError('INVALID_PAYLOAD', 400, `${fieldName} harus berupa string.`);
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 100 || !COLUMN_NAME_REGEX.test(trimmed)) {
        throw new GatewayError(
            'INVALID_PAYLOAD',
            400,
            `${fieldName} tidak valid. Gunakan huruf, angka, dan underscore (diawali huruf atau underscore).`
        );
    }
    return trimmed;
}

export function validateRequiredGroupByCols(value) {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new GatewayError(
            'INVALID_PAYLOAD',
            400,
            'required_group_by_cols harus berupa array nama kolom.'
        );
    }

    const deduped = [];
    const seen = new Set();
    for (const item of value) {
        const colName = validateColumnName(item, 'required_group_by_cols[]');
        if (!seen.has(colName)) {
            seen.add(colName);
            deduped.push(colName);
        }
    }
    return deduped;
}

export function validateUuid(value, fieldName = 'id') {
    if (typeof value !== 'string' || !UUID_REGEX.test(value.trim())) {
        throw new GatewayError('INVALID_PAYLOAD', 400, `${fieldName} harus berupa UUID yang valid.`);
    }
    return value.trim().toLowerCase();
}

export function normalizeAndValidateRoleName(value) {
    if (typeof value !== 'string') {
        throw new GatewayError('INVALID_PAYLOAD', 400, 'role_name harus berupa string.');
    }
    const normalized = value.trim().toLowerCase();
    if (!normalized || normalized.length > 100 || !ROLE_NAME_REGEX.test(normalized)) {
        throw new GatewayError('INVALID_PAYLOAD', 400, 'role_name tidak valid.');
    }
    return normalized;
}

export function parseBooleanQuery(value, fieldName = 'is_active') {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    if (typeof value === 'boolean') {
        return value;
    }
    const normalized = String(value).trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
    throw new GatewayError(
        'INVALID_PAYLOAD',
        400,
        `Parameter ${fieldName} harus bernilai boolean (true/false).`
    );
}

function parseOptionalNullableString(value, fieldName, maxLen) {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== 'string') {
        throw new GatewayError('INVALID_PAYLOAD', 400, `${fieldName} harus berupa string atau null.`);
    }
    const trimmed = value.trim();
    if (trimmed === '') return null;
    if (maxLen && trimmed.length > maxLen) {
        throw new GatewayError(
            'INVALID_PAYLOAD',
            400,
            `${fieldName} maksimal ${maxLen} karakter.`
        );
    }
    return trimmed;
}

function parseRequiredNonEmptyText(value, fieldName) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new GatewayError('INVALID_PAYLOAD', 400, `${fieldName} wajib diisi.`);
    }
    return value.trim();
}

function parseOptionalBoolean(value, fieldName) {
    if (value === undefined) return undefined;
    if (typeof value !== 'boolean') {
        throw new GatewayError('INVALID_PAYLOAD', 400, `${fieldName} harus berupa boolean.`);
    }
    return value;
}

function parseOptionalInteger(value, fieldName) {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new GatewayError('INVALID_PAYLOAD', 400, `${fieldName} harus berupa bilangan bulat.`);
    }
    return value;
}

function validateColumnPayloadForCreate(col, index) {
    if (!col || typeof col !== 'object' || Array.isArray(col)) {
        throw new GatewayError(
            'INVALID_PAYLOAD',
            400,
            `Item columns[${index}] harus berupa object.`
        );
    }

    const columnName = validateColumnName(col.column_name, `columns[${index}].column_name`);
    const description = parseRequiredNonEmptyText(
        col.description,
        `columns[${index}].description`
    );
    const dataType = parseOptionalNullableString(
        col.data_type,
        `columns[${index}].data_type`,
        50
    );
    const propertyKey = parseOptionalNullableString(
        col.property_key,
        `columns[${index}].property_key`,
        100
    );
    const isActive = parseOptionalBoolean(col.is_active, `columns[${index}].is_active`);
    const sortOrder = parseOptionalInteger(col.sort_order, `columns[${index}].sort_order`);

    return {
        columnName,
        dataType: dataType === undefined ? null : dataType,
        description,
        propertyKey: propertyKey === undefined ? null : propertyKey,
        isActive: isActive === undefined ? true : isActive,
        sortOrder: sortOrder === undefined ? index + 1 : sortOrder,
    };
}

export class AiConfigService {
    constructor({ repository, reloadNotifier } = {}) {
        this.repo = repository || defaultAiConfigRepository;
        this.reloadNotifier = reloadNotifier || defaultAiConfigReloadNotifier;
    }

    _assertAvailable() {
        if (!this.repo?.isAvailable()) {
            throw new GatewayError(
                'DATABASE_UNAVAILABLE',
                503,
                'PostgreSQL belum dikonfigurasi atau tidak tersedia.'
            );
        }
    }

    _triggerReload(reason, context = {}) {
        void this.reloadNotifier?.notifyReload?.(reason, context);
    }

    async listSchemas({ isActive, search } = {}) {
        this._assertAvailable();
        const parsedIsActive = parseBooleanQuery(isActive, 'is_active');
        const cleanedSearch = typeof search === 'string' && search.trim() ? search.trim() : null;
        return this.repo.listTables({
            isActive: parsedIsActive,
            search: cleanedSearch,
        });
    }

    async getSchema(id) {
        this._assertAvailable();
        const validId = validateUuid(id, 'id');
        const table = await this.repo.getTableById(validId);
        if (!table) {
            throw new GatewayError('SCHEMA_NOT_FOUND', 404, 'Tabel schema tidak ditemukan.', {
                id: validId,
            });
        }
        return table;
    }

    async createSchema(body, actorUserId = null) {
        this._assertAvailable();
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'Request body harus berupa JSON object.');
        }

        const tableName = validateTableName(body.table_name);
        const displayName = parseOptionalNullableString(body.display_name, 'display_name', 150);
        const description = parseRequiredNonEmptyText(body.description, 'description');
        const requiredGroupByCols = validateRequiredGroupByCols(body.required_group_by_cols);
        const isActive = parseOptionalBoolean(body.is_active, 'is_active');
        const sortOrder = parseOptionalInteger(body.sort_order, 'sort_order');

        let columns = [];
        if (body.columns !== undefined) {
            if (!Array.isArray(body.columns)) {
                throw new GatewayError('INVALID_PAYLOAD', 400, 'columns harus berupa array.');
            }
            const seenCols = new Set();
            columns = body.columns.map((col, idx) => {
                const validated = validateColumnPayloadForCreate(col, idx);
                if (seenCols.has(validated.columnName)) {
                    throw new GatewayError(
                        'INVALID_PAYLOAD',
                        400,
                        `Duplikat column_name dalam request: ${validated.columnName}`
                    );
                }
                seenCols.add(validated.columnName);
                return validated;
            });
        }

        const created = await this.repo.createTable({
            tableName,
            displayName: displayName === undefined ? null : displayName,
            description,
            requiredGroupByCols,
            isActive: isActive === undefined ? true : isActive,
            sortOrder: sortOrder === undefined ? 0 : sortOrder,
            columns,
            actorUserId,
        });

        this._triggerReload('schema_created', { table_id: created.id, table_name: created.table_name });
        return created;
    }

    async updateSchema(id, body, actorUserId = null) {
        this._assertAvailable();
        const validId = validateUuid(id, 'id');

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'Request body harus berupa JSON object.');
        }

        if (Object.prototype.hasOwnProperty.call(body, 'table_name')) {
            throw new GatewayError(
                'INVALID_PAYLOAD',
                400,
                'table_name bersifat immutable dan tidak dapat diubah melalui PATCH.'
            );
        }

        const updates = {};

        if (Object.prototype.hasOwnProperty.call(body, 'display_name')) {
            updates.display_name = parseOptionalNullableString(
                body.display_name,
                'display_name',
                150
            );
        }
        if (Object.prototype.hasOwnProperty.call(body, 'description')) {
            updates.description = parseRequiredNonEmptyText(body.description, 'description');
        }
        if (Object.prototype.hasOwnProperty.call(body, 'required_group_by_cols')) {
            updates.required_group_by_cols = validateRequiredGroupByCols(
                body.required_group_by_cols
            );
        }
        if (Object.prototype.hasOwnProperty.call(body, 'is_active')) {
            updates.is_active = parseOptionalBoolean(body.is_active, 'is_active');
        }
        if (Object.prototype.hasOwnProperty.call(body, 'sort_order')) {
            updates.sort_order = parseOptionalInteger(body.sort_order, 'sort_order');
        }

        if (Object.keys(updates).length === 0) {
            throw new GatewayError(
                'INVALID_PAYLOAD',
                400,
                'Minimal satu field valid harus dikirim untuk pembaruan.'
            );
        }

        const updated = await this.repo.updateTable(validId, updates, actorUserId);
        if (!updated) {
            throw new GatewayError('SCHEMA_NOT_FOUND', 404, 'Tabel schema tidak ditemukan.', {
                id: validId,
            });
        }

        this._triggerReload('schema_updated', { table_id: updated.id, table_name: updated.table_name });
        return updated;
    }

    async deleteSchema(id, actorUserId = null) {
        this._assertAvailable();
        const validId = validateUuid(id, 'id');
        const deleted = await this.repo.softDeleteTable(validId, actorUserId);
        if (!deleted) {
            throw new GatewayError('SCHEMA_NOT_FOUND', 404, 'Tabel schema tidak ditemukan.', {
                id: validId,
            });
        }

        this._triggerReload('schema_deleted', { table_id: deleted.id, table_name: deleted.table_name });
        return deleted;
    }

    async addColumn(tableId, body) {
        this._assertAvailable();
        const validTableId = validateUuid(tableId, 'id');

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'Request body harus berupa JSON object.');
        }

        const columnName = validateColumnName(body.column_name, 'column_name');
        const description = parseRequiredNonEmptyText(body.description, 'description');
        const dataType = parseOptionalNullableString(body.data_type, 'data_type', 50);
        const propertyKey = parseOptionalNullableString(body.property_key, 'property_key', 100);
        const isActive = parseOptionalBoolean(body.is_active, 'is_active');
        const sortOrder = parseOptionalInteger(body.sort_order, 'sort_order');

        const created = await this.repo.addColumn(validTableId, {
            columnName,
            dataType: dataType === undefined ? null : dataType,
            description,
            propertyKey: propertyKey === undefined ? null : propertyKey,
            isActive: isActive === undefined ? true : isActive,
            sortOrder: sortOrder === undefined ? 0 : sortOrder,
        });

        this._triggerReload('column_created', {
            table_id: validTableId,
            column_id: created.id,
            column_name: created.column_name,
        });
        return created;
    }

    async updateColumn(tableId, columnId, body) {
        this._assertAvailable();
        const validTableId = validateUuid(tableId, 'id');
        const validColumnId = validateUuid(columnId, 'columnId');

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'Request body harus berupa JSON object.');
        }

        if (Object.prototype.hasOwnProperty.call(body, 'column_name')) {
            throw new GatewayError(
                'INVALID_PAYLOAD',
                400,
                'column_name bersifat immutable dan tidak dapat diubah melalui PATCH.'
            );
        }

        const updates = {};

        if (Object.prototype.hasOwnProperty.call(body, 'data_type')) {
            updates.data_type = parseOptionalNullableString(body.data_type, 'data_type', 50);
        }
        if (Object.prototype.hasOwnProperty.call(body, 'description')) {
            updates.description = parseRequiredNonEmptyText(body.description, 'description');
        }
        if (Object.prototype.hasOwnProperty.call(body, 'property_key')) {
            updates.property_key = parseOptionalNullableString(
                body.property_key,
                'property_key',
                100
            );
        }
        if (Object.prototype.hasOwnProperty.call(body, 'is_active')) {
            updates.is_active = parseOptionalBoolean(body.is_active, 'is_active');
        }
        if (Object.prototype.hasOwnProperty.call(body, 'sort_order')) {
            updates.sort_order = parseOptionalInteger(body.sort_order, 'sort_order');
        }

        if (Object.keys(updates).length === 0) {
            throw new GatewayError(
                'INVALID_PAYLOAD',
                400,
                'Minimal satu field valid harus dikirim untuk pembaruan kolom.'
            );
        }

        const updated = await this.repo.updateColumn(validTableId, validColumnId, updates);
        if (!updated) {
            throw new GatewayError('COLUMN_NOT_FOUND', 404, 'Kolom tidak ditemukan.', {
                table_id: validTableId,
                column_id: validColumnId,
            });
        }

        this._triggerReload('column_updated', {
            table_id: validTableId,
            column_id: updated.id,
            column_name: updated.column_name,
        });
        return updated;
    }

    async deleteColumn(tableId, columnId) {
        this._assertAvailable();
        const validTableId = validateUuid(tableId, 'id');
        const validColumnId = validateUuid(columnId, 'columnId');

        const deleted = await this.repo.deleteColumn(validTableId, validColumnId);
        if (!deleted) {
            throw new GatewayError('COLUMN_NOT_FOUND', 404, 'Kolom tidak ditemukan.', {
                table_id: validTableId,
                column_id: validColumnId,
            });
        }

        this._triggerReload('column_deleted', {
            table_id: validTableId,
            column_id: deleted.id,
            column_name: deleted.column_name,
        });
        return deleted;
    }

    async listRoles() {
        this._assertAvailable();
        return this.repo.listRoles();
    }

    async getRole(roleName) {
        this._assertAvailable();
        const normalizedRole = normalizeAndValidateRoleName(roleName);
        const roleData = await this.repo.getRolePermissions(normalizedRole);
        if (!roleData) {
            throw new GatewayError('ROLE_NOT_FOUND', 404, 'Role permission tidak ditemukan.', {
                role_name: normalizedRole,
            });
        }
        return roleData;
    }

    async replaceRole(roleName, body, actorUserId = null) {
        this._assertAvailable();
        const normalizedRole = normalizeAndValidateRoleName(roleName);

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'Request body harus berupa JSON object.');
        }

        if (typeof body.allow_all !== 'boolean') {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'allow_all wajib berupa boolean.');
        }

        const allowAll = body.allow_all;
        let tableIds = [];

        if (body.table_ids !== undefined) {
            if (!Array.isArray(body.table_ids)) {
                throw new GatewayError('INVALID_PAYLOAD', 400, 'table_ids harus berupa array UUID.');
            }
            const seen = new Set();
            for (let i = 0; i < body.table_ids.length; i += 1) {
                const validTableId = validateUuid(body.table_ids[i], `table_ids[${i}]`);
                if (!seen.has(validTableId)) {
                    seen.add(validTableId);
                    tableIds.push(validTableId);
                }
            }
        }

        if (allowAll && tableIds.length > 0) {
            throw new GatewayError(
                'INVALID_PAYLOAD',
                400,
                'table_ids harus kosong ketika allow_all bernilai true.'
            );
        }

        const updated = await this.repo.replaceRolePermissions(normalizedRole, {
            allowAll,
            tableIds,
            actorUserId,
        });

        this._triggerReload('role_permissions_updated', {
            role_name: normalizedRole,
            allow_all: allowAll,
            table_count: tableIds.length,
        });
        return updated;
    }

    async deleteRole(roleName, { force = false } = {}) {
        this._assertAvailable();
        const normalizedRole = normalizeAndValidateRoleName(roleName);
        const parsedForce =
            typeof force === 'boolean' ? force : Boolean(parseBooleanQuery(force, 'force'));

        const deleted = await this.repo.deleteRolePermissions(normalizedRole, {
            force: parsedForce,
        });
        if (!deleted) {
            throw new GatewayError('ROLE_NOT_FOUND', 404, 'Role permission tidak ditemukan.', {
                role_name: normalizedRole,
            });
        }

        this._triggerReload('role_permissions_deleted', {
            role_name: normalizedRole,
            force: parsedForce,
        });
        return deleted;
    }
}

const aiConfigService = new AiConfigService();
export default aiConfigService;
