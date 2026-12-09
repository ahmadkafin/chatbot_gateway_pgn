import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
    validatePgSchema,
    buildSchemaSql,
    isPostgresConfigured,
    initPostgres,
} from '../src/config/postgres.js';
import {
    ChatHistoryRepository,
    DEFAULT_CONVERSATION_TITLE,
    generateConversationTitle,
    buildMessagePreview,
    encodeConversationCursor,
    decodeConversationCursor,
} from '../src/services/chatHistoryRepository.js';
import { ConversationStore } from '../src/services/conversationStore.js';
import { ChatServices } from '../src/services/chatServices.js';
import { ChatController } from '../src/controllers/chatController.js';
import { GatewayError } from '../src/utils/gatewayError.js';
import { createCorsMiddleware } from '../src/middlewares/cors.js';

function createMockRes() {
    return {
        statusCode: 200,
        body: null,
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

function createFakePgPool() {
    const conversations = new Map();
    const messages = [];
    let nextSeq = 1;
    const queries = [];

    return {
        conversations,
        messages,
        queries,
        async query(sql, params = []) {
            const normalizedSql = sql.replace(/\s+/g, ' ').trim();
            queries.push({ sql: normalizedSql, params });

            if (normalizedSql === 'SELECT 1') {
                return { rows: [{ '?column?': 1 }] };
            }

            if (/^CREATE (SCHEMA|TABLE|INDEX|UNIQUE INDEX)/i.test(normalizedSql)) {
                return { rows: [] };
            }

            if (normalizedSql.startsWith('INSERT INTO') && normalizedSql.includes('chat_conversations')) {
                const [
                    id,
                    userId,
                    title,
                    status,
                    lastRunJson,
                    lastMessagePreview,
                    lastMessageAt,
                    createdAt,
                    updatedAt,
                ] = params;

                const existing = conversations.get(id);
                if (!existing) {
                    conversations.set(id, {
                        id,
                        user_id: userId,
                        title: title || null,
                        status: status || 'idle',
                        last_run: lastRunJson ? JSON.parse(lastRunJson) : null,
                        last_message_preview: lastMessagePreview || null,
                        last_message_at: lastMessageAt || null,
                        created_at: createdAt,
                        updated_at: updatedAt,
                        deleted_at: null,
                    });
                } else if (!existing.deleted_at) {
                    existing.title = existing.title || title || null;
                    existing.status = status || existing.status;
                    existing.last_run = lastRunJson ? JSON.parse(lastRunJson) : existing.last_run;
                    existing.last_message_preview =
                        lastMessagePreview || existing.last_message_preview;
                    existing.last_message_at = lastMessageAt || existing.last_message_at;
                    existing.updated_at = updatedAt;
                }
                return { rows: [] };
            }

            if (normalizedSql.startsWith('INSERT INTO') && normalizedSql.includes('chat_messages')) {
                const [
                    id,
                    conversationId,
                    userId,
                    role,
                    content,
                    clientMessageId,
                    runId,
                    status,
                    metaJson,
                    createdAt,
                ] = params;

                const dupById = messages.some((m) => m.id === id);
                const dupByClient =
                    clientMessageId &&
                    messages.some(
                        (m) =>
                            m.conversation_id === conversationId &&
                            m.client_message_id === clientMessageId
                    );

                if (!dupById && !dupByClient) {
                    messages.push({
                        seq: nextSeq++,
                        id,
                        conversation_id: conversationId,
                        user_id: userId,
                        role,
                        content,
                        client_message_id: clientMessageId || null,
                        run_id: runId || null,
                        status: status || 'completed',
                        meta: metaJson ? JSON.parse(metaJson) : null,
                        created_at: createdAt,
                    });
                }
                return { rows: [] };
            }

            if (normalizedSql.startsWith('SELECT id, user_id, title FROM')) {
                const [id] = params;
                const conv = conversations.get(id);
                return { rows: conv && !conv.deleted_at ? [{ ...conv }] : [] };
            }

            if (normalizedSql.startsWith('SELECT id, user_id, title, status, last_run, created_at, updated_at FROM')) {
                const [id] = params;
                const conv = conversations.get(id);
                return { rows: conv && !conv.deleted_at ? [{ ...conv }] : [] };
            }

            if (normalizedSql.startsWith('SELECT id, title, status, last_message_preview, last_message_at, created_at, updated_at FROM')) {
                const userId = params[0];
                const hasCursor = params.length === 4;
                const cursorUpdatedAt = hasCursor ? Date.parse(params[1]) : null;
                const cursorId = hasCursor ? params[2] : null;
                const limit = params[params.length - 1];

                const rows = Array.from(conversations.values())
                    .filter((c) => c.user_id === userId && !c.deleted_at)
                    .filter((c) => {
                        if (!hasCursor) return true;
                        const ts = Date.parse(c.updated_at);
                        if (ts < cursorUpdatedAt) return true;
                        if (ts === cursorUpdatedAt && c.id < cursorId) return true;
                        return false;
                    })
                    .sort((a, b) => {
                        const diff = Date.parse(b.updated_at) - Date.parse(a.updated_at);
                        if (diff !== 0) return diff;
                        return b.id.localeCompare(a.id);
                    })
                    .slice(0, limit)
                    .map((c) => ({ ...c }));

                return { rows };
            }

            if (normalizedSql.startsWith('SELECT seq FROM')) {
                const [conversationId, msgId] = params;
                const found = messages.find(
                    (m) => m.conversation_id === conversationId && m.id === msgId
                );
                return { rows: found ? [{ seq: found.seq }] : [] };
            }

            if (normalizedSql.startsWith('SELECT seq, id, conversation_id, user_id, role, content, client_message_id, run_id, status, meta, created_at FROM')) {
                const conversationId = params[0];
                const hasBefore = params.length === 3;
                const beforeSeq = hasBefore ? params[1] : null;
                const limit = params[params.length - 1];

                const rows = messages
                    .filter((m) => m.conversation_id === conversationId)
                    .filter((m) => (!hasBefore ? true : m.seq < beforeSeq))
                    .sort((a, b) => b.seq - a.seq)
                    .slice(0, limit)
                    .map((m) => ({ ...m }));

                return { rows };
            }

            if (normalizedSql.includes('SET title = $1')) {
                const [title, id] = params;
                const conv = conversations.get(id);
                if (!conv || conv.deleted_at) return { rows: [] };
                conv.title = title;
                conv.updated_at = new Date().toISOString();
                return { rows: [{ id: conv.id, title: conv.title, updated_at: conv.updated_at }] };
            }

            if (normalizedSql.includes('SET deleted_at = NOW()')) {
                const [id] = params;
                const conv = conversations.get(id);
                if (!conv || conv.deleted_at) return { rows: [] };
                conv.deleted_at = new Date().toISOString();
                conv.updated_at = conv.deleted_at;
                return { rows: [{ id: conv.id, deleted_at: conv.deleted_at }] };
            }

            throw new Error(`Unhandled SQL in fake pool: ${normalizedSql}`);
        },
    };
}

function createInMemoryHistoryRepo({ available = true, failWrites = false, failReads = false } = {}) {
    const conversations = new Map();
    const messages = [];
    let nextSeq = 1;

    return {
        conversations,
        messages,
        available,
        failWrites,
        failReads,
        isAvailable() {
            return this.available;
        },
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
            if (this.failWrites) throw new Error('Simulated PG write outage');
            const existing = conversations.get(id);
            if (!existing) {
                conversations.set(id, {
                    id,
                    user_id: String(userId),
                    title: title || null,
                    status,
                    last_run: lastRun,
                    last_message_preview: lastMessagePreview,
                    last_message_at: lastMessageAt,
                    created_at: createdAt || new Date().toISOString(),
                    updated_at: updatedAt || new Date().toISOString(),
                    deleted_at: null,
                });
            } else if (!existing.deleted_at) {
                existing.title = existing.title || title || null;
                existing.status = status;
                existing.last_run = lastRun || existing.last_run;
                existing.last_message_preview = lastMessagePreview || existing.last_message_preview;
                existing.last_message_at = lastMessageAt || existing.last_message_at;
                existing.updated_at = updatedAt || new Date().toISOString();
            }
        },
        async saveTurnUserMessage({ conversation, userMessage }) {
            if (this.failWrites) throw new Error('Simulated PG write outage');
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
            messages.push({
                seq: nextSeq++,
                id: userMessage.id,
                conversation_id: conversation.conversation_id,
                user_id: conversation.owner_user_id,
                role: userMessage.role,
                content: userMessage.content,
                client_message_id: userMessage.client_message_id || null,
                run_id: userMessage.run_id || null,
                status: userMessage.status || 'completed',
                meta: userMessage.meta || null,
                created_at: userMessage.created_at,
            });
        },
        async saveRunFinalization({ conversation, assistantMessage = null }) {
            if (this.failWrites) throw new Error('Simulated PG write outage');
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
                messages.push({
                    seq: nextSeq++,
                    id: assistantMessage.id,
                    conversation_id: conversation.conversation_id,
                    user_id: conversation.owner_user_id,
                    role: assistantMessage.role,
                    content: assistantMessage.content,
                    client_message_id: assistantMessage.client_message_id || null,
                    run_id: assistantMessage.run_id || null,
                    status: assistantMessage.status || 'completed',
                    meta: assistantMessage.meta || null,
                    created_at: assistantMessage.created_at,
                });
            }
        },
        async getConversationWithRecentMessages(conversationId, { limit = 200 } = {}) {
            if (this.failReads) throw new Error('Simulated PG read outage');
            const conv = conversations.get(conversationId);
            if (!conv || conv.deleted_at) return null;
            const convMessages = messages
                .filter((m) => m.conversation_id === conversationId)
                .sort((a, b) => a.seq - b.seq);
            const hasOlder = convMessages.length > limit;
            const sliced = convMessages.slice(-limit).map(({ seq, conversation_id, user_id, ...rest }) => {
                const out = {
                    id: rest.id,
                    role: rest.role,
                    content: rest.content,
                    created_at: rest.created_at,
                    run_id: rest.run_id,
                    status: rest.status,
                };
                if (rest.client_message_id) out.client_message_id = rest.client_message_id;
                if (rest.meta) out.meta = rest.meta;
                return out;
            });
            const clientMap = {};
            for (const msg of sliced) {
                if (msg.client_message_id) {
                    clientMap[msg.client_message_id] = {
                        user_message_id: msg.id,
                        run_id: msg.run_id || null,
                        created_at: msg.created_at,
                    };
                }
            }
            return {
                conversation_id: conv.id,
                owner_user_id: conv.user_id,
                title: conv.title || null,
                created_at: conv.created_at,
                updated_at: conv.updated_at,
                status: conv.status,
                current_status_message: null,
                messages: sliced,
                active_run: null,
                last_run: conv.last_run,
                client_message_map: clientMap,
                has_older_messages_in_db: hasOlder,
            };
        },
        async listConversationsByUser({ userId, limit = 20, cursor = null }) {
            if (this.failReads) throw new Error('Simulated PG read outage');
            const decoded = cursor ? decodeConversationCursor(cursor) : null;
            const filtered = Array.from(conversations.values())
                .filter((c) => c.user_id === String(userId) && !c.deleted_at)
                .filter((c) => {
                    if (!decoded) return true;
                    const diff = Date.parse(c.updated_at) - Date.parse(decoded.updatedAt);
                    if (diff < 0) return true;
                    if (diff === 0 && c.id < decoded.id) return true;
                    return false;
                })
                .sort((a, b) => {
                    const diff = Date.parse(b.updated_at) - Date.parse(a.updated_at);
                    return diff !== 0 ? diff : b.id.localeCompare(a.id);
                });
            const hasMore = filtered.length > limit;
            const page = filtered.slice(0, limit).map((c) => ({
                conversation_id: c.id,
                title: c.title || DEFAULT_CONVERSATION_TITLE,
                status: c.status,
                last_message_preview: c.last_message_preview,
                last_message_at: c.last_message_at,
                created_at: c.created_at,
                updated_at: c.updated_at,
            }));
            const last = page[page.length - 1];
            return {
                items: page,
                has_more: hasMore,
                next_cursor:
                    hasMore && last
                        ? encodeConversationCursor({
                              updatedAt: last.updated_at,
                              id: last.conversation_id,
                          })
                        : null,
            };
        },
        async getMessagesPage({ conversationId, userId, beforeMessageId = null, limit = 50 }) {
            if (this.failReads) throw new Error('Simulated PG read outage');
            const conv = conversations.get(conversationId);
            if (!conv || conv.deleted_at) {
                throw new GatewayError('CONVERSATION_NOT_FOUND', 404, 'Percakapan tidak ditemukan.');
            }
            if (String(conv.user_id) !== String(userId)) {
                throw new GatewayError('FORBIDDEN', 403, 'Anda tidak memiliki akses ke percakapan ini.');
            }
            let convMessages = messages
                .filter((m) => m.conversation_id === conversationId)
                .sort((a, b) => a.seq - b.seq);
            if (beforeMessageId) {
                const anchor = convMessages.find((m) => m.id === beforeMessageId);
                if (!anchor) {
                    throw new GatewayError(
                        'INVALID_PAYLOAD',
                        400,
                        'before_message_id tidak ditemukan pada percakapan ini.'
                    );
                }
                convMessages = convMessages.filter((m) => m.seq < anchor.seq);
            }
            const hasMore = convMessages.length > limit;
            const slice = convMessages.slice(-limit).map((m) => ({
                id: m.id,
                role: m.role,
                content: m.content,
                created_at: m.created_at,
                run_id: m.run_id,
                status: m.status,
                ...(m.client_message_id ? { client_message_id: m.client_message_id } : {}),
                ...(m.meta ? { meta: m.meta } : {}),
            }));
            return {
                conversation_id: conv.id,
                title: conv.title || DEFAULT_CONVERSATION_TITLE,
                messages: slice,
                has_more: hasMore,
                next_before_message_id: hasMore && slice.length > 0 ? slice[0].id : null,
            };
        },
        async renameConversation({ conversationId, userId, title }) {
            if (this.failWrites) throw new Error('Simulated PG write outage');
            const conv = conversations.get(conversationId);
            if (!conv || conv.deleted_at) {
                throw new GatewayError('CONVERSATION_NOT_FOUND', 404, 'Percakapan tidak ditemukan.');
            }
            if (String(conv.user_id) !== String(userId)) {
                throw new GatewayError('FORBIDDEN', 403, 'Anda tidak memiliki akses ke percakapan ini.');
            }
            conv.title = title;
            conv.updated_at = new Date().toISOString();
            return {
                conversation_id: conv.id,
                title: conv.title,
                updated_at: conv.updated_at,
            };
        },
        async softDeleteConversation({ conversationId, userId }) {
            if (this.failWrites) throw new Error('Simulated PG write outage');
            const conv = conversations.get(conversationId);
            if (!conv || conv.deleted_at) {
                throw new GatewayError('CONVERSATION_NOT_FOUND', 404, 'Percakapan tidak ditemukan.');
            }
            if (String(conv.user_id) !== String(userId)) {
                throw new GatewayError('FORBIDDEN', 403, 'Anda tidak memiliki akses ke percakapan ini.');
            }
            conv.deleted_at = new Date().toISOString();
            conv.updated_at = conv.deleted_at;
            return {
                conversation_id: conv.id,
                deleted: true,
                deleted_at: conv.deleted_at,
            };
        },
    };
}

function createSilentEmitters() {
    return {
        emitStatusToConversation() {},
        emitAiStreamToConversation() {},
        emitReceiveMessageToConversation() {},
    };
}

test('Helper unit tests: title, preview, cursor, dan PG schema validation', async () => {
    assert.equal(generateConversationTitle('   '), DEFAULT_CONVERSATION_TITLE);
    assert.equal(generateConversationTitle('  Berapa   total   penjualan bulan ini?  '), 'Berapa total penjualan bulan ini?');
    const longQ = 'A'.repeat(100);
    const shortTitle = generateConversationTitle(longQ, 80);
    assert.equal(shortTitle.length, 80);
    assert.ok(shortTitle.endsWith('…'));

    assert.equal(buildMessagePreview('   '), null);
    assert.equal(buildMessagePreview('Halo   dunia\nbaru', 10), 'Halo duni…');

    const encoded = encodeConversationCursor({
        updatedAt: '2026-12-09T03:00:00.000Z',
        id: 'conv-1',
    });
    assert.deepEqual(decodeConversationCursor(encoded), {
        updatedAt: '2026-12-09T03:00:00.000Z',
        id: 'conv-1',
    });
    assert.throws(() => decodeConversationCursor('not-valid-base64-json'), (err) => {
        assert.equal(err.code, 'INVALID_PAYLOAD');
        assert.equal(err.statusCode, 400);
        return true;
    });

    assert.equal(validatePgSchema('public'), 'public');
    assert.equal(validatePgSchema('chatbot_prod'), 'chatbot_prod');
    assert.throws(() => validatePgSchema('public; DROP TABLE users;'));
    assert.throws(() => validatePgSchema('123bad'));

    assert.equal(isPostgresConfigured({}), false);
    assert.equal(isPostgresConfigured({ PG_URL: 'postgres://localhost/db' }), true);
    assert.equal(isPostgresConfigured({ PG_HOST: 'localhost', PG_DATABASE: 'chat' }), true);

    const publicSql = buildSchemaSql('public');
    assert.equal(publicSql.length, 5);
    assert.ok(publicSql[0].includes('public.chat_conversations'));

    const customSql = buildSchemaSql('chatbot_schema');
    assert.equal(customSql.length, 6);
    assert.equal(customSql[0], 'CREATE SCHEMA IF NOT EXISTS chatbot_schema;');
    assert.ok(customSql[1].includes('chatbot_schema.chat_conversations'));

    const initUnconfigured = await initPostgres({ pool: null });
    assert.equal(initUnconfigured.ready, false);
});

test('ChatHistoryRepository SQL execution & mapping dengan fake pg Pool', async () => {
    const fakePool = createFakePgPool();
    const repo = new ChatHistoryRepository({ pool: fakePool, schema: 'chatbot_app' });
    assert.equal(repo.isAvailable(), true);
    await repo.ensureSchema();

    const t1 = '2026-12-09T01:00:00.000Z';
    const t2 = '2026-12-09T02:00:00.000Z';
    const t3 = '2026-12-09T03:00:00.000Z';

    await repo.saveTurnUserMessage({
        conversation: {
            conversation_id: 'conv-a',
            owner_user_id: 'u1',
            title: 'Pertanyaan Pertama',
            status: 'processing',
            created_at: t1,
            updated_at: t1,
        },
        userMessage: {
            id: 'm1',
            role: 'user',
            content: 'Pertanyaan Pertama',
            client_message_id: 'cm-1',
            run_id: 'r1',
            created_at: t1,
        },
    });
    await repo.saveRunFinalization({
        conversation: {
            conversation_id: 'conv-a',
            owner_user_id: 'u1',
            title: 'Pertanyaan Pertama',
            status: 'completed',
            last_run: { run_id: 'r1', status: 'completed' },
            created_at: t1,
            updated_at: t1,
        },
        assistantMessage: {
            id: 'm2',
            role: 'assistant',
            content: 'Jawaban Pertama',
            run_id: 'r1',
            status: 'completed',
            meta: { export_id: 'exp-1' },
            created_at: t1,
        },
    });
    await repo.insertMessage({
        id: 'm3',
        conversationId: 'conv-a',
        userId: 'u1',
        role: 'user',
        content: 'Pertanyaan Lanjutan',
        runId: 'r2',
        createdAt: t1,
    });

    // Dua percakapan lain untuk uji cursor pagination
    await repo.upsertConversation({
        id: 'conv-b',
        userId: 'u1',
        title: 'Conv B',
        status: 'completed',
        createdAt: t2,
        updatedAt: t2,
    });
    await repo.upsertConversation({
        id: 'conv-c',
        userId: 'u1',
        title: 'Conv C',
        status: 'completed',
        createdAt: t3,
        updatedAt: t3,
    });

    const page1 = await repo.listConversationsByUser({ userId: 'u1', limit: 2 });
    assert.equal(page1.items.length, 2);
    assert.equal(page1.has_more, true);
    assert.equal(page1.items[0].conversation_id, 'conv-c');
    assert.equal(page1.items[1].conversation_id, 'conv-b');

    const page2 = await repo.listConversationsByUser({
        userId: 'u1',
        limit: 2,
        cursor: page1.next_cursor,
    });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.has_more, false);
    assert.equal(page2.items[0].conversation_id, 'conv-a');

    // Pagination pesan mundur berbasis before_message_id (urutan deterministik via seq)
    const msgPage1 = await repo.getMessagesPage({
        conversationId: 'conv-a',
        userId: 'u1',
        limit: 2,
    });
    assert.equal(msgPage1.messages.length, 2);
    assert.equal(msgPage1.has_more, true);
    assert.deepEqual(
        msgPage1.messages.map((m) => m.id),
        ['m2', 'm3']
    );

    const msgPage2 = await repo.getMessagesPage({
        conversationId: 'conv-a',
        userId: 'u1',
        beforeMessageId: msgPage1.next_before_message_id,
        limit: 2,
    });
    assert.equal(msgPage2.has_more, false);
    assert.deepEqual(
        msgPage2.messages.map((m) => m.id),
        ['m1']
    );

    // Ownership 403 & missing 404
    await assert.rejects(
        () => repo.getMessagesPage({ conversationId: 'conv-a', userId: 'u2' }),
        (err) => err.code === 'FORBIDDEN' && err.statusCode === 403
    );

    const renamed = await repo.renameConversation({
        conversationId: 'conv-a',
        userId: 'u1',
        title: 'Judul Baru',
    });
    assert.equal(renamed.title, 'Judul Baru');

    const deleted = await repo.softDeleteConversation({
        conversationId: 'conv-a',
        userId: 'u1',
    });
    assert.equal(deleted.deleted, true);

    await assert.rejects(
        () => repo.getMessagesPage({ conversationId: 'conv-a', userId: 'u1' }),
        (err) => err.code === 'CONVERSATION_NOT_FOUND' && err.statusCode === 404
    );
});

test('Integrasi Hybrid Store + Services + Controller: auto-title, fallback Redis expired, CRUD, dan graceful degrade', async () => {
    const historyRepo = createInMemoryHistoryRepo();
    const store = new ConversationStore({
        redis: null,
        historyRepo,
        flushIntervalMs: 10,
    });

    const mockAiEngine = {
        async askStream(question, _name, _convId, _role, onData) {
            onData({ type: 'token', content: `Jawaban untuk: ${question}` });
            onData({ type: 'done' });
        },
        async ask() {
            return { data: { answer: 'ok' } };
        },
    };

    const services = new ChatServices({
        aiEngine: mockAiEngine,
        store,
        emitters: createSilentEmitters(),
        historyRepo,
    });
    const controller = new ChatController({ chatServices: services });

    // 1. Kirim pertanyaan pertama (auto-title dari pertanyaan pertama)
    const firstAsk = await services.submitStreamMessage({
        conversationId: 'conv-hybrid-1',
        userId: 'user-1',
        question: 'Bagaimana tren penjualan Q1 di wilayah Jawa Timur?',
        clientMessageId: 'cm-first',
    });
    await new Promise((r) => setTimeout(r, 25));

    // Pertanyaan kedua tidak menimpa title yang sudah terbentuk
    await services.submitStreamMessage({
        conversationId: 'conv-hybrid-1',
        userId: 'user-1',
        question: 'Lanjutkan dengan detail per kota',
        clientMessageId: 'cm-second',
    });
    await new Promise((r) => setTimeout(r, 25));

    const persistedConv = historyRepo.conversations.get('conv-hybrid-1');
    assert.equal(persistedConv.title, 'Bagaimana tren penjualan Q1 di wilayah Jawa Timur?');
    assert.equal(historyRepo.messages.length, 4);

    // 2. Simulasi Redis / memory cache expired -> fallback load dari PostgreSQL + hydrate cache
    store.clearMemoryForTests();
    const syncedFromDb = await services.getSyncSnapshot({
        conversationId: 'conv-hybrid-1',
        userId: 'user-1',
    });
    assert.equal(syncedFromDb.title, 'Bagaimana tren penjualan Q1 di wilayah Jawa Timur?');
    assert.equal(syncedFromDb.messages.length, 4);
    assert.ok(store.memoryStore.has('conv-hybrid-1'));

    // Idempotency client_message_id tetap bekerja setelah hydrate dari DB
    const dedupAfterReload = await services.submitStreamMessage({
        conversationId: 'conv-hybrid-1',
        userId: 'user-1',
        question: 'Bagaimana tren penjualan Q1 di wilayah Jawa Timur?',
        clientMessageId: 'cm-first',
    });
    assert.equal(dedupAfterReload.deduplicated, true);

    // 3. HTTP Controller CRUD
    const listRes = createMockRes();
    await controller.listConversations(
        {
            query: { limit: '10' },
            sessionId: 's1',
            session: { usrgpUsrId: 'user-1' },
        },
        listRes
    );
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.data.items.length, 1);
    assert.equal(listRes.body.data.items[0].conversation_id, 'conv-hybrid-1');

    // Isolasi antar user (user-2 tidak melihat chat user-1)
    const listUser2Res = createMockRes();
    await controller.listConversations(
        {
            query: {},
            sessionId: 's2',
            session: { usrgpUsrId: 'user-2' },
        },
        listUser2Res
    );
    assert.equal(listUser2Res.statusCode, 200);
    assert.equal(listUser2Res.body.data.items.length, 0);

    // Rename memperbarui DB & cache aktif
    const renameRes = createMockRes();
    await controller.renameConversation(
        {
            params: { conversationId: 'conv-hybrid-1' },
            body: { title: 'Laporan Penjualan Jatim Q1' },
            sessionId: 's1',
            session: { usrgpUsrId: 'user-1' },
        },
        renameRes
    );
    assert.equal(renameRes.statusCode, 200);
    assert.equal(renameRes.body.data.title, 'Laporan Penjualan Jatim Q1');
    const cachedAfterRename = await store.getCachedConversationOnly('conv-hybrid-1');
    assert.equal(cachedAfterRename.title, 'Laporan Penjualan Jatim Q1');

    // Delete diblokir (409) jika ada active_run
    cachedAfterRename.active_run = {
        run_id: 'run-busy',
        mode: 'stream',
        status: 'streaming',
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        owner_instance_id: store.instanceId,
    };
    await store._persistConversation(cachedAfterRename);
    const deleteBusyRes = createMockRes();
    await controller.deleteConversation(
        {
            params: { conversationId: 'conv-hybrid-1' },
            sessionId: 's1',
            session: { usrgpUsrId: 'user-1' },
        },
        deleteBusyRes
    );
    assert.equal(deleteBusyRes.statusCode, 409);
    assert.equal(deleteBusyRes.body.code, 'CONVERSATION_BUSY');

    // Setelah run selesai, delete sukses dan evict cache
    cachedAfterRename.active_run = null;
    await store._persistConversation(cachedAfterRename);
    const deleteOkRes = createMockRes();
    await controller.deleteConversation(
        {
            params: { conversationId: 'conv-hybrid-1' },
            sessionId: 's1',
            session: { usrgpUsrId: 'user-1' },
        },
        deleteOkRes
    );
    assert.equal(deleteOkRes.statusCode, 200);
    assert.equal(deleteOkRes.body.data.deleted, true);
    assert.equal(await store.getCachedConversationOnly('conv-hybrid-1'), null);

    // 4. Graceful degrade: saat PG gagal tulis/baca, live stream tetap sukses
    historyRepo.failWrites = true;
    historyRepo.failReads = true;
    const liveDuringOutage = await services.submitStreamMessage({
        conversationId: crypto.randomUUID(),
        userId: 'user-1',
        question: 'Chat tetap jalan saat PG down',
    });
    assert.equal(liveDuringOutage.status, 'processing');
    await new Promise((r) => setTimeout(r, 25));

    // Endpoint history mengembalikan 503 HISTORY_UNAVAILABLE saat PG down / tidak tersedia
    const listOutageRes = createMockRes();
    await controller.listConversations(
        {
            query: {},
            sessionId: 's1',
            session: { usrgpUsrId: 'user-1' },
        },
        listOutageRes
    );
    assert.equal(listOutageRes.statusCode, 503);
    assert.equal(listOutageRes.body.code, 'HISTORY_UNAVAILABLE');

    historyRepo.available = false;
    const listDisabledRes = createMockRes();
    await controller.listConversations(
        {
            query: {},
            sessionId: 's1',
            session: { usrgpUsrId: 'user-1' },
        },
        listDisabledRes
    );
    assert.equal(listDisabledRes.statusCode, 503);
    assert.equal(listDisabledRes.body.code, 'HISTORY_UNAVAILABLE');
});

test('CORS middleware: preflight OPTIONS, GET dengan credentials, dan pembatasan origin', () => {
    function createHeaderMockRes() {
        const headers = {};
        let ended = false;
        return {
            statusCode: 200,
            headers,
            get ended() {
                return ended;
            },
            setHeader(name, value) {
                headers[name] = value;
            },
            status(code) {
                this.statusCode = code;
                return this;
            },
            end() {
                ended = true;
                return this;
            },
        };
    }

    const defaultCors = createCorsMiddleware({ allowedOrigins: '' });

    // 1. Preflight OPTIONS dari http://localhost:5173
    const optRes = createHeaderMockRes();
    let nextCalled = false;
    defaultCors(
        { method: 'OPTIONS', headers: { origin: 'http://localhost:5173' } },
        optRes,
        () => {
            nextCalled = true;
        }
    );
    assert.equal(optRes.statusCode, 204);
    assert.equal(optRes.ended, true);
    assert.equal(nextCalled, false);
    assert.equal(optRes.headers['Access-Control-Allow-Origin'], 'http://localhost:5173');
    assert.equal(optRes.headers['Access-Control-Allow-Credentials'], 'true');
    assert.ok(optRes.headers['Access-Control-Allow-Methods'].includes('PATCH'));
    assert.ok(optRes.headers['Access-Control-Allow-Methods'].includes('DELETE'));

    // 2. Request GET dari origin yang diizinkan meneruskan ke next()
    const getRes = createHeaderMockRes();
    let getNextCalled = false;
    defaultCors(
        { method: 'GET', headers: { origin: 'http://localhost:5173' } },
        getRes,
        () => {
            getNextCalled = true;
        }
    );
    assert.equal(getNextCalled, true);
    assert.equal(getRes.headers['Access-Control-Allow-Origin'], 'http://localhost:5173');
    assert.equal(getRes.headers['Access-Control-Allow-Credentials'], 'true');

    // 3. Explicit allowedOrigins hanya mengizinkan origin terdaftar
    const restrictedCors = createCorsMiddleware({
        allowedOrigins: 'https://app.example.com',
    });

    const allowedRes = createHeaderMockRes();
    restrictedCors(
        { method: 'GET', headers: { origin: 'https://app.example.com' } },
        allowedRes,
        () => {}
    );
    assert.equal(allowedRes.headers['Access-Control-Allow-Origin'], 'https://app.example.com');

    const blockedRes = createHeaderMockRes();
    restrictedCors(
        { method: 'GET', headers: { origin: 'http://evil.local' } },
        blockedRes,
        () => {}
    );
    assert.equal(blockedRes.headers['Access-Control-Allow-Origin'], undefined);
});
