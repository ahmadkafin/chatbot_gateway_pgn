import crypto from 'node:crypto';
import defaultAiEngine from '../api/aiClient.js';
import defaultConversationStore from './conversationStore.js';
import {
    emitStatusToConversation,
    emitAiStreamToConversation,
    emitReceiveMessageToConversation,
} from '../socket/emit/conversation.emit.js';
import { isValidConversationId } from '../utils/identity.js';
import {
    DEFAULT_CLIENT_TYPE,
    normalizeClientType,
    sanitizeLocation,
    extractNearbyAssets,
} from '../utils/clientContext.js';
import { GatewayError } from '../utils/gatewayError.js';
import { logInfo, logError } from '../utils/logger.js';

const TOKEN_TYPES = new Set(['token', 'chunk', 'delta', 'content', 'message']);
const STATUS_TYPES = new Set(['tool_start', 'tool_end', 'tool', 'status', 'thinking', 'progress']);
const META_TYPES = new Set(['nearby_assets', 'metadata', 'meta']);
const DONE_TYPES = new Set(['done', 'complete', 'completed', 'final']);

export function extractStreamEventInfo(eventData = {}) {
    const type = String(eventData?.type || '').toLowerCase();
    const nearbyAssets = extractNearbyAssets(eventData);

    let tokenText = '';
    for (const key of ['content', 'token', 'delta', 'text', 'chunk', 'data']) {
        if (typeof eventData?.[key] === 'string' && eventData[key].length > 0) {
            tokenText = eventData[key];
            break;
        }
    }

    if (DONE_TYPES.has(type)) {
        let answer = '';
        for (const key of ['answer', 'content', 'text', 'message']) {
            if (typeof eventData?.[key] === 'string' && eventData[key].length > 0) {
                answer = eventData[key];
                break;
            }
        }
        return {
            kind: 'done',
            type,
            answer,
            meta: eventData,
            ...(nearbyAssets !== undefined ? { nearbyAssets } : {}),
        };
    }

    if (type === 'error') {
        const message =
            (typeof eventData?.message === 'string' && eventData.message) ||
            (typeof eventData?.error === 'string' && eventData.error) ||
            'Terjadi kesalahan pada AI Engine';
        return {
            kind: 'error',
            type,
            message,
            meta: eventData,
        };
    }

    if (STATUS_TYPES.has(type)) {
        const statusMessage =
            (typeof eventData?.message === 'string' && eventData.message) ||
            (typeof eventData?.status === 'string' && eventData.status) ||
            (typeof eventData?.tool === 'string' && `Memproses ${eventData.tool}`) ||
            (typeof eventData?.name === 'string' && `Memproses ${eventData.name}`) ||
            null;
        const tool = eventData?.tool || eventData?.name || null;

        return {
            kind: 'tool_or_status',
            type,
            statusMessage,
            tool,
            ...(nearbyAssets !== undefined ? { nearbyAssets } : {}),
        };
    }

    if (META_TYPES.has(type)) {
        return {
            kind: 'meta',
            type,
            ...(nearbyAssets !== undefined ? { nearbyAssets } : {}),
        };
    }

    if (TOKEN_TYPES.has(type) || (type === '' && tokenText.length > 0) || tokenText.length > 0) {
        return {
            kind: 'token',
            type: type || 'token',
            tokenText,
        };
    }

    return {
        kind: 'other',
        type,
        ...(nearbyAssets !== undefined ? { nearbyAssets } : {}),
    };
}

export class ChatServices {
    constructor({ aiEngine, store, emitters, historyRepo } = {}) {
        this.aiEngine = aiEngine || defaultAiEngine;
        this.store = store || defaultConversationStore;
        this.historyRepo = historyRepo !== undefined ? historyRepo : this.store.historyRepo;
        this.emitters = emitters || {
            emitStatusToConversation,
            emitAiStreamToConversation,
            emitReceiveMessageToConversation,
        };
    }

    _requireHistoryRepo() {
        if (
            !this.historyRepo ||
            typeof this.historyRepo.isAvailable !== 'function' ||
            !this.historyRepo.isAvailable()
        ) {
            throw new GatewayError(
                'HISTORY_UNAVAILABLE',
                503,
                'Layanan riwayat percakapan (PostgreSQL) belum tersedia.'
            );
        }
    }

    async _executeHistoryOp(opName, fn, context = {}) {
        this._requireHistoryRepo();
        try {
            return await fn();
        } catch (err) {
            if (err instanceof GatewayError) {
                throw err;
            }
            logError('ChatServices', `Gagal menjalankan operasi history (${opName})`, {
                ...context,
                error: err.message,
            });
            throw new GatewayError(
                'HISTORY_UNAVAILABLE',
                503,
                'Gagal mengakses database riwayat percakapan.'
            );
        }
    }

    async listConversations({ userId, limit = 20, cursor = null }) {
        if (!userId) {
            throw new GatewayError('UNAUTHORIZED', 401, 'Identitas pengguna tidak ditemukan.');
        }

        return this._executeHistoryOp(
            'listConversations',
            () => this.historyRepo.listConversationsByUser({ userId, limit, cursor }),
            { user_id: userId }
        );
    }

    async getConversationMessages({
        conversationId,
        userId,
        beforeMessageId = null,
        limit = 50,
    }) {
        if (!userId) {
            throw new GatewayError('UNAUTHORIZED', 401, 'Identitas pengguna tidak ditemukan.');
        }
        if (!isValidConversationId(conversationId)) {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'Format conversation_id tidak valid.');
        }

        return this._executeHistoryOp(
            'getConversationMessages',
            () =>
                this.historyRepo.getMessagesPage({
                    conversationId,
                    userId,
                    beforeMessageId,
                    limit,
                }),
            { conversation_id: conversationId, user_id: userId }
        );
    }

    async renameConversation({ conversationId, userId, title }) {
        if (!userId) {
            throw new GatewayError('UNAUTHORIZED', 401, 'Identitas pengguna tidak ditemukan.');
        }
        if (!isValidConversationId(conversationId)) {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'Format conversation_id tidak valid.');
        }
        if (typeof title !== 'string' || title.trim().length === 0) {
            throw new GatewayError(
                'INVALID_PAYLOAD',
                400,
                'Judul percakapan tidak boleh kosong.'
            );
        }
        const cleanTitle = title.replace(/\s+/g, ' ').trim();
        if (cleanTitle.length > 200) {
            throw new GatewayError(
                'INVALID_PAYLOAD',
                400,
                'Judul percakapan maksimal 200 karakter.'
            );
        }

        const result = await this._executeHistoryOp(
            'renameConversation',
            () =>
                this.historyRepo.renameConversation({
                    conversationId,
                    userId,
                    title: cleanTitle,
                }),
            { conversation_id: conversationId, user_id: userId }
        );

        await this.store.updateCachedTitle(conversationId, result.title);
        return result;
    }

    async deleteConversation({ conversationId, userId }) {
        if (!userId) {
            throw new GatewayError('UNAUTHORIZED', 401, 'Identitas pengguna tidak ditemukan.');
        }
        if (!isValidConversationId(conversationId)) {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'Format conversation_id tidak valid.');
        }

        this._requireHistoryRepo();

        let cached = await this.store.getCachedConversationOnly(conversationId);
        if (cached) {
            cached = await this.store._recoverIfStale(cached);
            this.store.assertOwnership(cached, userId);
            if (cached.active_run) {
                throw new GatewayError(
                    'CONVERSATION_BUSY',
                    409,
                    'Percakapan sedang memproses pesan. Tunggu hingga selesai sebelum menghapus.',
                    {
                        conversation_id: conversationId,
                        active_run_id: cached.active_run.run_id,
                    }
                );
            }
        }

        const result = await this._executeHistoryOp(
            'deleteConversation',
            () =>
                this.historyRepo.softDeleteConversation({
                    conversationId,
                    userId,
                }),
            { conversation_id: conversationId, user_id: userId }
        );

        await this.store.evictConversation(conversationId);
        return result;
    }

    _validateQuestion(question) {
        if (typeof question !== 'string' || question.trim().length === 0) {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'Pesan/pertanyaan tidak boleh kosong.');
        }
        return question.trim();
    }

    _resolveConversationId(rawConversationId) {
        if (rawConversationId === undefined || rawConversationId === null || rawConversationId === '') {
            return crypto.randomUUID();
        }
        if (!isValidConversationId(rawConversationId)) {
            throw new GatewayError(
                'INVALID_PAYLOAD',
                400,
                'Format conversation_id tidak valid (gunakan 1-128 karakter alfanumerik, "-" atau "_").'
            );
        }
        return rawConversationId;
    }

    async joinConversation({
        conversationId,
        userId,
        afterMessageId = null,
        limit = 50,
        createIfMissing = false,
    }) {
        if (!userId) {
            throw new GatewayError('UNAUTHORIZED', 401, 'Identitas pengguna tidak ditemukan.');
        }
        if (!isValidConversationId(conversationId)) {
            throw new GatewayError(
                'INVALID_PAYLOAD',
                400,
                'Format conversation_id tidak valid.'
            );
        }

        let conv = await this.store.getConversation(conversationId);
        if (!conv) {
            if (!createIfMissing) {
                throw new GatewayError(
                    'CONVERSATION_NOT_FOUND',
                    404,
                    'Percakapan tidak ditemukan atau sudah kedaluwarsa.',
                    { conversation_id: conversationId }
                );
            }
            conv = await this.store.createConversation({
                conversationId,
                ownerUserId: userId,
            });
        } else {
            this.store.assertOwnership(conv, userId);
        }

        return this.store.buildSyncSnapshot(conv, { afterMessageId, limit });
    }

    async getSyncSnapshot({ conversationId, userId, afterMessageId = null, limit = 50 }) {
        return this.joinConversation({
            conversationId,
            userId,
            afterMessageId,
            limit,
            createIfMissing: false,
        });
    }

    async submitStreamMessage({
        conversationId,
        userId,
        username = 'User',
        role = 'users',
        question,
        clientMessageId = null,
        clientType = DEFAULT_CLIENT_TYPE,
        location = undefined,
        onConversationReady = null,
    }) {
        if (!userId) {
            throw new GatewayError('UNAUTHORIZED', 401, 'Identitas pengguna tidak ditemukan.');
        }

        const cleanQuestion = this._validateQuestion(question);
        const resolvedConversationId = this._resolveConversationId(conversationId);
        const resolvedClientType = normalizeClientType(clientType) || DEFAULT_CLIENT_TYPE;
        const sanitizedLocation = sanitizeLocation(location, resolvedClientType);

        const runResult = await this.store.beginRun({
            conversationId: resolvedConversationId,
            userId,
            mode: 'stream',
            question: cleanQuestion,
            clientMessageId,
            clientType: resolvedClientType,
        });

        if (typeof onConversationReady === 'function') {
            await onConversationReady(resolvedConversationId, {
                deduplicated: runResult.deduplicated,
            });
        }

        if (runResult.deduplicated) {
            return {
                deduplicated: true,
                conversation_id: resolvedConversationId,
                run_id: runResult.run_id,
                user_message_id: runResult.user_message_id,
                status: runResult.conversation.status,
                client_message_id: clientMessageId,
            };
        }

        const runId = runResult.run.run_id;

        void this._executeStreamRun({
            conversationId: resolvedConversationId,
            runId,
            question: cleanQuestion,
            username,
            role,
            clientType: resolvedClientType,
            location: sanitizedLocation,
        }).catch((err) => {
            logError('ChatServices', 'Unhandled error pada _executeStreamRun', {
                conversation_id: resolvedConversationId,
                run_id: runId,
                error: err.message,
            });
        });

        return {
            deduplicated: false,
            conversation_id: resolvedConversationId,
            run_id: runId,
            user_message_id: runResult.userMessage.id,
            status: 'processing',
            client_message_id: clientMessageId || null,
        };
    }

    async _executeStreamRun({
        conversationId,
        runId,
        question,
        username,
        role,
        clientType = DEFAULT_CLIENT_TYPE,
        location = undefined,
    }) {
        let finalized = false;
        let streamQueue = Promise.resolve();
        let latestNearbyAssets = undefined;

        logInfo('ChatServices', 'Memulai eksekusi stream orchestrator', {
            conversation_id: conversationId,
            run_id: runId,
            mode: 'stream',
            client_type: clientType,
            has_location: Boolean(location),
        });

        try {
            const initSeq = await this.store.recordStatusUpdate(
                conversationId,
                runId,
                'Sedang menyiapkan jawaban'
            );
            this.emitters.emitStatusToConversation(conversationId, {
                message: 'Sedang menyiapkan jawaban',
                status: 'processing',
                run_id: runId,
                seq: initSeq,
            });

            await this.aiEngine.askStream(
                question,
                username,
                conversationId,
                role,
                (eventData) => {
                    streamQueue = streamQueue.then(async () => {
                        if (finalized) return;

                        const info = extractStreamEventInfo(eventData);

                        if (info.kind === 'token') {
                            const seq = this.store.recordStreamToken(conversationId, runId, info.tokenText);
                            this.emitters.emitAiStreamToConversation(conversationId, eventData, {
                                run_id: runId,
                                seq,
                            });
                            return;
                        }

                        if (info.kind === 'tool_or_status') {
                            if (info.nearbyAssets !== undefined) {
                                latestNearbyAssets = info.nearbyAssets;
                            }
                            const seq = await this.store.recordStatusUpdate(
                                conversationId,
                                runId,
                                info.statusMessage,
                                {
                                    tool: info.tool,
                                    ...(info.nearbyAssets !== undefined
                                        ? { nearbyAssets: info.nearbyAssets }
                                        : {}),
                                }
                            );
                            this.emitters.emitAiStreamToConversation(conversationId, eventData, {
                                run_id: runId,
                                seq,
                            });
                            if (info.statusMessage) {
                                this.emitters.emitStatusToConversation(conversationId, {
                                    message: info.statusMessage,
                                    status: 'processing',
                                    run_id: runId,
                                    seq,
                                });
                            }
                            return;
                        }

                        if (info.kind === 'done') {
                            finalized = true;
                            const resolvedNearbyAssets =
                                info.nearbyAssets !== undefined
                                    ? info.nearbyAssets
                                    : latestNearbyAssets;
                            const doneMeta =
                                info.meta && typeof info.meta === 'object'
                                    ? {
                                          ...info.meta,
                                          ...(resolvedNearbyAssets !== undefined &&
                                          info.meta.nearby_assets === undefined
                                              ? { nearby_assets: resolvedNearbyAssets }
                                              : {}),
                                      }
                                    : resolvedNearbyAssets !== undefined
                                      ? { nearby_assets: resolvedNearbyAssets }
                                      : null;

                            const completed = await this.store.completeRun(conversationId, runId, {
                                answer: info.answer,
                                meta: doneMeta,
                            });
                            this.emitters.emitAiStreamToConversation(
                                conversationId,
                                {
                                    ...eventData,
                                    message_id: completed?.assistantMessage?.id || null,
                                    answer: completed?.assistantMessage?.content || info.answer || '',
                                    ...(resolvedNearbyAssets !== undefined &&
                                    eventData?.nearby_assets === undefined
                                        ? { nearby_assets: resolvedNearbyAssets }
                                        : {}),
                                },
                                {
                                    run_id: runId,
                                    seq: completed?.seq ?? null,
                                }
                            );
                            logInfo('ChatServices', 'Stream selesai (event done)', {
                                conversation_id: conversationId,
                                run_id: runId,
                                seq: completed?.seq,
                                message_id: completed?.assistantMessage?.id,
                            });
                            return;
                        }

                        if (info.kind === 'error') {
                            finalized = true;
                            const failed = await this.store.failRun(conversationId, runId, {
                                errorMessage: info.message,
                                errorCode: 'AI_ENGINE_ERROR',
                            });
                            this.emitters.emitAiStreamToConversation(
                                conversationId,
                                {
                                    ...eventData,
                                    type: 'error',
                                    code: 'AI_ENGINE_ERROR',
                                    message: info.message,
                                },
                                {
                                    run_id: runId,
                                    seq: failed?.seq ?? null,
                                }
                            );
                            logError('ChatServices', 'Stream menerima event error dari AI Engine', {
                                conversation_id: conversationId,
                                run_id: runId,
                                error: info.message,
                            });
                            return;
                        }

                        if (info.nearbyAssets !== undefined) {
                            latestNearbyAssets = info.nearbyAssets;
                        }
                        const seq = this.store.recordStreamMetaEvent(
                            conversationId,
                            runId,
                            info.nearbyAssets !== undefined
                                ? { nearbyAssets: info.nearbyAssets }
                                : {}
                        );
                        this.emitters.emitAiStreamToConversation(conversationId, eventData, {
                            run_id: runId,
                            seq,
                        });
                    });
                },
                { clientType, location }
            );

            await streamQueue;

            if (!finalized) {
                finalized = true;
                const completed = await this.store.completeRun(conversationId, runId, {
                    answer: null,
                    meta: {
                        synthetic_done: true,
                        ...(latestNearbyAssets !== undefined
                            ? { nearby_assets: latestNearbyAssets }
                            : {}),
                    },
                });
                this.emitters.emitAiStreamToConversation(
                    conversationId,
                    {
                        type: 'done',
                        answer: completed?.assistantMessage?.content || '',
                        message_id: completed?.assistantMessage?.id || null,
                        ...(latestNearbyAssets !== undefined
                            ? { nearby_assets: latestNearbyAssets }
                            : {}),
                    },
                    {
                        run_id: runId,
                        seq: completed?.seq ?? null,
                    }
                );
                logInfo('ChatServices', 'Stream selesai (synthetic done)', {
                    conversation_id: conversationId,
                    run_id: runId,
                    seq: completed?.seq,
                });
            }
        } catch (err) {
            await streamQueue.catch(() => {});

            if (!finalized) {
                finalized = true;
                const failed = await this.store.failRun(conversationId, runId, {
                    errorMessage: err.message,
                    errorCode: 'AI_ENGINE_ERROR',
                });
                this.emitters.emitAiStreamToConversation(
                    conversationId,
                    {
                        type: 'error',
                        code: 'AI_ENGINE_ERROR',
                        message: 'Maaf, saya gagal mengakses data saat ini.',
                    },
                    {
                        run_id: runId,
                        seq: failed?.seq ?? null,
                    }
                );
            }

            logError('ChatServices', 'Error di ChatServices stream', {
                conversation_id: conversationId,
                run_id: runId,
                error: err.message,
            });
        }
    }

    async submitAskMessage({
        conversationId,
        userId,
        question,
        clientMessageId = null,
        clientType = DEFAULT_CLIENT_TYPE,
        location = undefined,
        onConversationReady = null,
    }) {
        if (!userId) {
            throw new GatewayError('UNAUTHORIZED', 401, 'Identitas pengguna tidak ditemukan.');
        }

        const cleanQuestion = this._validateQuestion(question);
        const resolvedConversationId = this._resolveConversationId(conversationId);
        const resolvedClientType = normalizeClientType(clientType) || DEFAULT_CLIENT_TYPE;
        const sanitizedLocation = sanitizeLocation(location, resolvedClientType);

        const runResult = await this.store.beginRun({
            conversationId: resolvedConversationId,
            userId,
            mode: 'ask',
            question: cleanQuestion,
            clientMessageId,
            clientType: resolvedClientType,
        });

        if (typeof onConversationReady === 'function') {
            await onConversationReady(resolvedConversationId, {
                deduplicated: runResult.deduplicated,
            });
        }

        if (runResult.deduplicated) {
            return {
                deduplicated: true,
                conversation_id: resolvedConversationId,
                run_id: runResult.run_id,
                user_message_id: runResult.user_message_id,
                status: runResult.conversation.status,
                client_message_id: clientMessageId,
            };
        }

        const runId = runResult.run.run_id;

        void this._executeAskRun({
            conversationId: resolvedConversationId,
            runId,
            question: cleanQuestion,
            clientType: resolvedClientType,
            location: sanitizedLocation,
        }).catch((err) => {
            logError('ChatServices', 'Unhandled error pada _executeAskRun', {
                conversation_id: resolvedConversationId,
                run_id: runId,
                error: err.message,
            });
        });

        return {
            deduplicated: false,
            conversation_id: resolvedConversationId,
            run_id: runId,
            user_message_id: runResult.userMessage.id,
            status: 'processing',
            client_message_id: clientMessageId || null,
        };
    }

    async _executeAskRun({
        conversationId,
        runId,
        question,
        clientType = DEFAULT_CLIENT_TYPE,
        location = undefined,
    }) {
        logInfo('ChatServices', 'Memulai eksekusi ask orchestrator', {
            conversation_id: conversationId,
            run_id: runId,
            mode: 'ask',
            client_type: clientType,
            has_location: Boolean(location),
        });

        try {
            const initSeq = await this.store.recordStatusUpdate(
                conversationId,
                runId,
                'Sedang mencari data'
            );
            this.emitters.emitStatusToConversation(conversationId, {
                message: 'Sedang mencari data',
                status: 'processing',
                run_id: runId,
                seq: initSeq,
            });

            const askResponse = await this.aiEngine.ask(question, { clientType, location });
            const rawData = askResponse?.data;
            const answerText =
                typeof rawData === 'string'
                    ? rawData
                    : typeof rawData?.answer === 'string'
                      ? rawData.answer
                      : JSON.stringify(rawData ?? '');

            const nearbyAssets = extractNearbyAssets(rawData);
            const askMeta =
                rawData && typeof rawData === 'object'
                    ? {
                          ...rawData,
                          ...(nearbyAssets !== undefined && rawData.nearby_assets === undefined
                              ? { nearby_assets: nearbyAssets }
                              : {}),
                      }
                    : null;

            const completed = await this.store.completeRun(conversationId, runId, {
                answer: answerText,
                meta: askMeta,
            });

            this.emitters.emitReceiveMessageToConversation(conversationId, {
                answer: rawData,
                message_id: completed?.assistantMessage?.id || null,
                run_id: runId,
                seq: completed?.seq ?? null,
                error: false,
                ...(nearbyAssets !== undefined ? { nearby_assets: nearbyAssets } : {}),
            });

            logInfo('ChatServices', 'Ask orchestrator selesai', {
                conversation_id: conversationId,
                run_id: runId,
                seq: completed?.seq,
                message_id: completed?.assistantMessage?.id,
            });
        } catch (err) {
            const failed = await this.store.failRun(conversationId, runId, {
                errorMessage: err.message,
                errorCode: 'AI_ENGINE_ERROR',
            });

            this.emitters.emitReceiveMessageToConversation(conversationId, {
                answer: 'Maaf, saya gagal mengakses data saat ini.',
                run_id: runId,
                seq: failed?.seq ?? null,
                error: true,
                code: 'AI_ENGINE_ERROR',
            });

            logError('ChatServices', 'Error di ChatServices ask', {
                conversation_id: conversationId,
                run_id: runId,
                error: err.message,
            });
        }
    }
}

const chatServices = new ChatServices();
export default chatServices;
