import {
    getPgPool,
    getPgSchema,
    validatePgSchema,
    buildSchemaSql,
} from '../config/postgres.js';
import { GatewayError } from '../utils/gatewayError.js';

export const DEFAULT_CONVERSATION_TITLE = 'Percakapan Baru';

function toIsoString(val) {
    if (!val) return null;
    if (val instanceof Date) return val.toISOString();
    const parsed = new Date(val);
    return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

function parseJsonColumn(val) {
    if (val === undefined || val === null) return null;
    if (typeof val === 'string') {
        try {
            return JSON.parse(val);
        } catch {
            return null;
        }
    }
    return val;
}

function clampLimit(rawLimit, defaultLimit, maxLimit) {
    if (rawLimit === undefined || rawLimit === null || rawLimit === '') {
        return defaultLimit;
    }
    const parsed = Number(rawLimit);
    if (!Number.isFinite(parsed)) {
        return defaultLimit;
    }
    return Math.min(Math.max(Math.trunc(parsed), 1), maxLimit);
}

export function generateConversationTitle(question, maxLength = 80) {
    if (typeof question !== 'string') {
        return DEFAULT_CONVERSATION_TITLE;
    }
    const cleaned = question.replace(/\s+/g, ' ').trim();
    if (!cleaned) {
        return DEFAULT_CONVERSATION_TITLE;
    }
    if (cleaned.length <= maxLength) {
        return cleaned;
    }
    return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function buildMessagePreview(content, maxLength = 160) {
    if (typeof content !== 'string') {
        return null;
    }
    const cleaned = content.replace(/\s+/g, ' ').trim();
    if (!cleaned) {
        return null;
    }
    if (cleaned.length <= maxLength) {
        return cleaned;
    }
    return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function encodeConversationCursor({ updatedAt, id }) {
    const payload = JSON.stringify({
        updated_at: toIsoString(updatedAt),
        id: String(id),
    });
    return Buffer.from(payload, 'utf8').toString('base64url');
}

export function decodeConversationCursor(cursor) {
    if (typeof cursor !== 'string' || cursor.trim().length === 0) {
        throw new GatewayError('INVALID_PAYLOAD', 400, 'Format cursor tidak valid.');
    }

    try {
        const json = Buffer.from(cursor.trim(), 'base64url').toString('utf8');
        const parsed = JSON.parse(json);
        const updatedAt = parsed?.updated_at;
        const id = parsed?.id;
        const ts = Date.parse(updatedAt);
        if (!updatedAt || !Number.isFinite(ts) || typeof id !== 'string' || id.trim().length === 0) {
            throw new Error('Missing cursor fields');
        }
        return {
            updatedAt: new Date(ts).toISOString(),
            id: id.trim(),
        };
    } catch {
        throw new GatewayError('INVALID_PAYLOAD', 400, 'Format cursor tidak valid.');
    }
}

function mapDbMessageRow(row) {
    const msg = {
        id: row.id,
        role: row.role,
        content: row.content ?? '',
        created_at: toIsoString(row.created_at),
        run_id: row.run_id || null,
        status: row.status || 'completed',
    };
    if (row.client_message_id) {
        msg.client_message_id = row.client_message_id;
    }
    const meta = parseJsonColumn(row.meta);
    if (meta !== null && meta !== undefined) {
        msg.meta = meta;
    }
    return msg;
}

export class ChatHistoryRepository {
    constructor({ pool, schema, maxHydrateMessages = 200 } = {}) {
        this.pool = pool !== undefined ? pool : getPgPool();
        this.schema = validatePgSchema(schema !== undefined ? schema : getPgSchema());
        this.maxHydrateMessages = maxHydrateMessages;
        this.conversationsTable = `${this.schema}.chat_conversations`;
        this.messagesTable = `${this.schema}.chat_messages`;
    }

    isAvailable() {
        return Boolean(this.pool);
    }

    async ensureSchema() {
        if (!this.pool) return false;
        const statements = buildSchemaSql(this.schema);
        for (const sql of statements) {
            await this.pool.query(sql);
        }
        return true;
    }

    async _getAuthorizedConversation(conversationId, userId) {
        const { rows } = await this.pool.query(
            `SELECT id, user_id, title
             FROM ${this.conversationsTable}
             WHERE id = $1 AND deleted_at IS NULL
             LIMIT 1`,
            [conversationId]
        );

        const conv = rows[0];
        if (!conv) {
            throw new GatewayError(
                'CONVERSATION_NOT_FOUND',
                404,
                'Percakapan tidak ditemukan.',
                { conversation_id: conversationId }
            );
        }

        if (String(conv.user_id) !== String(userId)) {
            throw new GatewayError(
                'FORBIDDEN',
                403,
                'Anda tidak memiliki akses ke percakapan ini.',
                { conversation_id: conversationId }
            );
        }

        return conv;
    }

    async upsertConversation({
        id,
        userId,
        title = null,
        status = 'idle',
        lastRun = null,
        lastMessagePreview = null,
        lastMessageAt = null,
        createdAt,
        updatedAt,
    }) {
        const nowIso = new Date().toISOString();
        const resolvedCreatedAt = toIsoString(createdAt) || nowIso;
        const resolvedUpdatedAt = toIsoString(updatedAt) || nowIso;
        const resolvedLastMessageAt = lastMessageAt ? toIsoString(lastMessageAt) : null;
        const lastRunJson = lastRun ? JSON.stringify(lastRun) : null;

        await this.pool.query(
            `INSERT INTO ${this.conversationsTable} (
                id,
                user_id,
                title,
                status,
                last_run,
                last_message_preview,
                last_message_at,
                created_at,
                updated_at
            )
            VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
            ON CONFLICT (id) DO UPDATE SET
                title = COALESCE(${this.conversationsTable}.title, EXCLUDED.title),
                status = EXCLUDED.status,
                last_run = COALESCE(EXCLUDED.last_run, ${this.conversationsTable}.last_run),
                last_message_preview = COALESCE(EXCLUDED.last_message_preview, ${this.conversationsTable}.last_message_preview),
                last_message_at = COALESCE(EXCLUDED.last_message_at, ${this.conversationsTable}.last_message_at),
                updated_at = EXCLUDED.updated_at
            WHERE ${this.conversationsTable}.deleted_at IS NULL`,
            [
                id,
                String(userId),
                title || null,
                status || 'idle',
                lastRunJson,
                lastMessagePreview || null,
                resolvedLastMessageAt,
                resolvedCreatedAt,
                resolvedUpdatedAt,
            ]
        );
    }

    async insertMessage({
        id,
        conversationId,
        userId,
        role,
        content,
        clientMessageId = null,
        runId = null,
        status = 'completed',
        meta = null,
        createdAt,
    }) {
        const resolvedCreatedAt = toIsoString(createdAt) || new Date().toISOString();
        const metaJson = meta !== null && meta !== undefined ? JSON.stringify(meta) : null;

        await this.pool.query(
            `INSERT INTO ${this.messagesTable} (
                id,
                conversation_id,
                user_id,
                role,
                content,
                client_message_id,
                run_id,
                status,
                meta,
                created_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
            ON CONFLICT DO NOTHING`,
            [
                id,
                conversationId,
                String(userId),
                role,
                typeof content === 'string' ? content : String(content ?? ''),
                clientMessageId || null,
                runId || null,
                status || 'completed',
                metaJson,
                resolvedCreatedAt,
            ]
        );
    }

    async saveTurnUserMessage({ conversation, userMessage }) {
        await this.upsertConversation({
            id: conversation.conversation_id,
            userId: conversation.owner_user_id,
            title: conversation.title || null,
            status: conversation.status,
            lastRun: conversation.last_run || null,
            lastMessagePreview: buildMessagePreview(userMessage.content),
            lastMessageAt: userMessage.created_at,
            createdAt: conversation.created_at,
            updatedAt: conversation.updated_at,
        });

        await this.insertMessage({
            id: userMessage.id,
            conversationId: conversation.conversation_id,
            userId: conversation.owner_user_id,
            role: userMessage.role || 'user',
            content: userMessage.content,
            clientMessageId: userMessage.client_message_id || null,
            runId: userMessage.run_id || null,
            status: userMessage.status || 'completed',
            meta: userMessage.meta || null,
            createdAt: userMessage.created_at,
        });
    }

    async saveRunFinalization({ conversation, assistantMessage = null }) {
        await this.upsertConversation({
            id: conversation.conversation_id,
            userId: conversation.owner_user_id,
            title: conversation.title || null,
            status: conversation.status,
            lastRun: conversation.last_run || null,
            lastMessagePreview: assistantMessage
                ? buildMessagePreview(assistantMessage.content)
                : null,
            lastMessageAt: assistantMessage ? assistantMessage.created_at : null,
            createdAt: conversation.created_at,
            updatedAt: conversation.updated_at,
        });

        if (assistantMessage) {
            await this.insertMessage({
                id: assistantMessage.id,
                conversationId: conversation.conversation_id,
                userId: conversation.owner_user_id,
                role: assistantMessage.role || 'assistant',
                content: assistantMessage.content,
                clientMessageId: assistantMessage.client_message_id || null,
                runId: assistantMessage.run_id || null,
                status: assistantMessage.status || 'completed',
                meta: assistantMessage.meta || null,
                createdAt: assistantMessage.created_at,
            });
        }
    }

    async getConversationWithRecentMessages(
        conversationId,
        { limit = this.maxHydrateMessages } = {}
    ) {
        const safeLimit = clampLimit(limit, this.maxHydrateMessages, 500);

        const convResult = await this.pool.query(
            `SELECT id, user_id, title, status, last_run, created_at, updated_at
             FROM ${this.conversationsTable}
             WHERE id = $1 AND deleted_at IS NULL
             LIMIT 1`,
            [conversationId]
        );

        const convRow = convResult.rows[0];
        if (!convRow) {
            return null;
        }

        const msgResult = await this.pool.query(
            `SELECT seq, id, conversation_id, user_id, role, content, client_message_id, run_id, status, meta, created_at
             FROM ${this.messagesTable}
             WHERE conversation_id = $1
             ORDER BY seq DESC
             LIMIT $2`,
            [conversationId, safeLimit + 1]
        );

        const hasOlder = msgResult.rows.length > safeLimit;
        const selectedRows = msgResult.rows.slice(0, safeLimit).reverse();
        const messages = selectedRows.map(mapDbMessageRow);

        const clientMessageMap = {};
        for (const msg of messages) {
            if (msg.client_message_id) {
                clientMessageMap[msg.client_message_id] = {
                    user_message_id: msg.id,
                    run_id: msg.run_id || null,
                    created_at: msg.created_at,
                };
            }
        }

        return {
            conversation_id: convRow.id,
            owner_user_id: String(convRow.user_id),
            title: convRow.title || null,
            created_at: toIsoString(convRow.created_at),
            updated_at: toIsoString(convRow.updated_at),
            status: convRow.status || 'idle',
            current_status_message: null,
            messages,
            active_run: null,
            last_run: parseJsonColumn(convRow.last_run),
            client_message_map: clientMessageMap,
            has_older_messages_in_db: hasOlder,
        };
    }

    async listConversationsByUser({ userId, limit = 20, cursor = null }) {
        const safeLimit = clampLimit(limit, 20, 100);
        const params = [String(userId)];
        let cursorClause = '';

        if (cursor) {
            const decoded = decodeConversationCursor(cursor);
            params.push(decoded.updatedAt, decoded.id);
            cursorClause = `AND (updated_at, id) < ($2::timestamptz, $3::varchar)`;
        }

        params.push(safeLimit + 1);
        const limitParamIdx = params.length;

        const { rows } = await this.pool.query(
            `SELECT id, title, status, last_message_preview, last_message_at, created_at, updated_at
             FROM ${this.conversationsTable}
             WHERE user_id = $1 AND deleted_at IS NULL
             ${cursorClause}
             ORDER BY updated_at DESC, id DESC
             LIMIT $${limitParamIdx}`,
            params
        );

        const hasMore = rows.length > safeLimit;
        const pageRows = rows.slice(0, safeLimit);

        const items = pageRows.map((row) => ({
            conversation_id: row.id,
            title: row.title || DEFAULT_CONVERSATION_TITLE,
            status: row.status || 'idle',
            last_message_preview: row.last_message_preview || null,
            last_message_at: toIsoString(row.last_message_at),
            created_at: toIsoString(row.created_at),
            updated_at: toIsoString(row.updated_at),
        }));

        const lastItem = items[items.length - 1];
        const nextCursor =
            hasMore && lastItem
                ? encodeConversationCursor({
                      updatedAt: lastItem.updated_at,
                      id: lastItem.conversation_id,
                  })
                : null;

        return {
            items,
            has_more: hasMore,
            next_cursor: nextCursor,
        };
    }

    async getMessagesPage({ conversationId, userId, beforeMessageId = null, limit = 50 }) {
        const conv = await this._getAuthorizedConversation(conversationId, userId);
        const safeLimit = clampLimit(limit, 50, 100);

        const params = [conversationId];
        let beforeClause = '';

        if (beforeMessageId) {
            const anchorResult = await this.pool.query(
                `SELECT seq
                 FROM ${this.messagesTable}
                 WHERE conversation_id = $1 AND id = $2
                 LIMIT 1`,
                [conversationId, beforeMessageId]
            );
            const anchorRow = anchorResult.rows[0];
            if (!anchorRow) {
                throw new GatewayError(
                    'INVALID_PAYLOAD',
                    400,
                    'before_message_id tidak ditemukan pada percakapan ini.',
                    {
                        conversation_id: conversationId,
                        before_message_id: beforeMessageId,
                    }
                );
            }
            params.push(anchorRow.seq);
            beforeClause = `AND seq < $2`;
        }

        params.push(safeLimit + 1);
        const limitParamIdx = params.length;

        const { rows } = await this.pool.query(
            `SELECT seq, id, conversation_id, user_id, role, content, client_message_id, run_id, status, meta, created_at
             FROM ${this.messagesTable}
             WHERE conversation_id = $1
             ${beforeClause}
             ORDER BY seq DESC
             LIMIT $${limitParamIdx}`,
            params
        );

        const hasMore = rows.length > safeLimit;
        const selectedRows = rows.slice(0, safeLimit).reverse();
        const messages = selectedRows.map(mapDbMessageRow);

        return {
            conversation_id: conv.id,
            title: conv.title || DEFAULT_CONVERSATION_TITLE,
            messages,
            has_more: hasMore,
            next_before_message_id: hasMore && messages.length > 0 ? messages[0].id : null,
        };
    }

    async renameConversation({ conversationId, userId, title }) {
        await this._getAuthorizedConversation(conversationId, userId);

        const { rows } = await this.pool.query(
            `UPDATE ${this.conversationsTable}
             SET title = $1, updated_at = NOW()
             WHERE id = $2 AND deleted_at IS NULL
             RETURNING id, title, updated_at`,
            [title, conversationId]
        );

        const updated = rows[0];
        if (!updated) {
            throw new GatewayError(
                'CONVERSATION_NOT_FOUND',
                404,
                'Percakapan tidak ditemukan.',
                { conversation_id: conversationId }
            );
        }

        return {
            conversation_id: updated.id,
            title: updated.title || DEFAULT_CONVERSATION_TITLE,
            updated_at: toIsoString(updated.updated_at),
        };
    }

    async softDeleteConversation({ conversationId, userId }) {
        await this._getAuthorizedConversation(conversationId, userId);

        const { rows } = await this.pool.query(
            `UPDATE ${this.conversationsTable}
             SET deleted_at = NOW(), updated_at = NOW()
             WHERE id = $1 AND deleted_at IS NULL
             RETURNING id, deleted_at`,
            [conversationId]
        );

        const deleted = rows[0];
        if (!deleted) {
            throw new GatewayError(
                'CONVERSATION_NOT_FOUND',
                404,
                'Percakapan tidak ditemukan.',
                { conversation_id: conversationId }
            );
        }

        return {
            conversation_id: deleted.id,
            deleted: true,
            deleted_at: toIsoString(deleted.deleted_at),
        };
    }
}

const chatHistoryRepository = new ChatHistoryRepository();
export default chatHistoryRepository;
