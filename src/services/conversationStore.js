import crypto from 'node:crypto';
import redisClient from '../config/redis.js';
import defaultChatHistoryRepository, {
    DEFAULT_CONVERSATION_TITLE,
    generateConversationTitle,
} from './chatHistoryRepository.js';
import { DEFAULT_CLIENT_TYPE, normalizeClientType } from '../utils/clientContext.js';
import { GatewayError } from '../utils/gatewayError.js';
import { logInfo, logWarn, logError } from '../utils/logger.js';

const DEFAULT_REDIS_PREFIX = process.env.CONVERSATION_REDIS_PREFIX || 'chatbot:conv';
const DEFAULT_TTL_SEC = Number(process.env.CONVERSATION_TTL_SEC) || 86400; // 24 jam
const DEFAULT_RUN_STALE_MS = Number(process.env.CONVERSATION_RUN_STALE_MS) || 300000; // 5 menit
const DEFAULT_MAX_MESSAGES = Number(process.env.CONVERSATION_MAX_MESSAGES) || 200;
const DEFAULT_FLUSH_INTERVAL_MS = Number(process.env.STREAM_FLUSH_INTERVAL_MS) || 250;
const MAX_CLIENT_MESSAGE_MAP = 100;

export class ConversationStore {
    constructor(options = {}) {
        this.redis = options.redis !== undefined ? options.redis : redisClient;
        this.historyRepo =
            options.historyRepo !== undefined ? options.historyRepo : defaultChatHistoryRepository;
        this.redisPrefix = options.redisPrefix || DEFAULT_REDIS_PREFIX;
        this.ttlSec = options.ttlSec || DEFAULT_TTL_SEC;
        this.runStaleMs = options.runStaleMs || DEFAULT_RUN_STALE_MS;
        this.maxMessages = options.maxMessages || DEFAULT_MAX_MESSAGES;
        this.flushIntervalMs = options.flushIntervalMs || DEFAULT_FLUSH_INTERVAL_MS;
        this.instanceId = options.instanceId || crypto.randomUUID();

        this.memoryStore = new Map();
        this.activeCache = new Map();
        this.flushTimers = new Map();
        this._warnedFallback = false;
    }

    _isHistoryAvailable() {
        return Boolean(
            this.historyRepo &&
                typeof this.historyRepo.isAvailable === 'function' &&
                this.historyRepo.isAvailable()
        );
    }

    async _safeHistoryWrite(opName, fn, context = {}) {
        if (!this._isHistoryAvailable()) {
            return;
        }
        try {
            await fn();
        } catch (err) {
            logError('ConversationStore', `Gagal menulis history (${opName}) ke PostgreSQL`, {
                ...context,
                error: err.message,
            });
        }
    }

    _getRedisKey(conversationId) {
        return `${this.redisPrefix}:${conversationId}`;
    }

    _isRedisReady() {
        return Boolean(this.redis && this.redis.isOpen);
    }

    _warnRedisFallbackOnce(reason) {
        if (!this._warnedFallback) {
            this._warnedFallback = true;
            logWarn('ConversationStore', 'Redis tidak tersedia, menggunakan fallback in-memory', {
                reason,
            });
        }
    }

    async _persistConversation(conv) {
        const serialized = JSON.stringify(conv);
        this.memoryStore.set(conv.conversation_id, serialized);

        if (!this._isRedisReady()) {
            this._warnRedisFallbackOnce('redis_not_open');
            return;
        }

        try {
            await this.redis.set(this._getRedisKey(conv.conversation_id), serialized, {
                EX: this.ttlSec,
            });
        } catch (err) {
            logError('ConversationStore', 'Gagal menyimpan state ke Redis, fallback ke in-memory', {
                conversation_id: conv.conversation_id,
                error: err.message,
            });
        }
    }

    async _loadRawFromCacheOrRedis(conversationId) {
        if (this.activeCache.has(conversationId)) {
            return this.activeCache.get(conversationId);
        }

        if (this._isRedisReady()) {
            try {
                const raw = await this.redis.get(this._getRedisKey(conversationId));
                if (raw) {
                    return JSON.parse(raw);
                }
            } catch (err) {
                logError('ConversationStore', 'Gagal membaca state dari Redis, mencoba fallback in-memory', {
                    conversation_id: conversationId,
                    error: err.message,
                });
            }
        } else {
            this._warnRedisFallbackOnce('redis_not_open');
        }

        const memRaw = this.memoryStore.get(conversationId);
        return memRaw ? JSON.parse(memRaw) : null;
    }

    async getCachedConversationOnly(conversationId) {
        return this._loadRawFromCacheOrRedis(conversationId);
    }

    async _loadRawConversation(conversationId) {
        const cached = await this._loadRawFromCacheOrRedis(conversationId);
        if (cached) {
            return cached;
        }

        if (this._isHistoryAvailable()) {
            try {
                const fromDb = await this.historyRepo.getConversationWithRecentMessages(
                    conversationId,
                    { limit: this.maxMessages }
                );
                if (fromDb) {
                    await this._persistConversation(fromDb);
                    return fromDb;
                }
            } catch (err) {
                logError('ConversationStore', 'Gagal membaca history dari PostgreSQL', {
                    conversation_id: conversationId,
                    error: err.message,
                });
            }
        }

        return null;
    }

    _clearFlushTimer(conversationId) {
        const timer = this.flushTimers.get(conversationId);
        if (timer) {
            clearTimeout(timer);
            this.flushTimers.delete(conversationId);
        }
    }

    _scheduleThrottledFlush(conv) {
        const conversationId = conv.conversation_id;
        if (this.flushTimers.has(conversationId)) {
            return;
        }

        const timer = setTimeout(async () => {
            this.flushTimers.delete(conversationId);
            const current = this.activeCache.get(conversationId);
            if (current) {
                await this._persistConversation(current);
            }
        }, this.flushIntervalMs);

        if (typeof timer.unref === 'function') {
            timer.unref();
        }

        this.flushTimers.set(conversationId, timer);
    }

    _trimMessages(conv) {
        if (conv.messages.length > this.maxMessages) {
            conv.messages = conv.messages.slice(-this.maxMessages);
        }
    }

    _trimClientMessageMap(conv) {
        const entries = Object.entries(conv.client_message_map || {});
        if (entries.length > MAX_CLIENT_MESSAGE_MAP) {
            const kept = entries.slice(-MAX_CLIENT_MESSAGE_MAP);
            conv.client_message_map = Object.fromEntries(kept);
        }
    }

    async _recoverIfStale(conv) {
        if (!conv || !conv.active_run) {
            return conv;
        }

        const activeRun = conv.active_run;
        const lastUpdatedMs = Date.parse(activeRun.updated_at || activeRun.started_at || conv.updated_at);
        const ageMs = Number.isFinite(lastUpdatedMs) ? Date.now() - lastUpdatedMs : this.runStaleMs + 1;

        const isForeignInstance =
            Boolean(activeRun.owner_instance_id) &&
            activeRun.owner_instance_id !== this.instanceId &&
            !this.activeCache.has(conv.conversation_id);
        const isExpired = ageMs > this.runStaleMs;

        if (!isForeignInstance && !isExpired) {
            return conv;
        }

        const now = new Date().toISOString();
        const nextSeq = (activeRun.last_seq || 0) + 1;
        let assistantMessageId = null;
        let assistantMessage = null;

        if (activeRun.partial_text && activeRun.partial_text.trim().length > 0) {
            assistantMessageId = crypto.randomUUID();
            const interruptedMeta =
                activeRun.nearby_assets !== undefined && activeRun.nearby_assets !== null
                    ? { nearby_assets: activeRun.nearby_assets }
                    : null;
            assistantMessage = {
                id: assistantMessageId,
                role: 'assistant',
                content: activeRun.partial_text,
                created_at: now,
                run_id: activeRun.run_id,
                status: 'interrupted',
                ...(interruptedMeta ? { meta: interruptedMeta } : {}),
            };
            conv.messages.push(assistantMessage);
            this._trimMessages(conv);
        }

        conv.status = 'error';
        conv.current_status_message = null;
        conv.updated_at = now;
        conv.last_run = {
            run_id: activeRun.run_id,
            mode: activeRun.mode,
            status: 'interrupted',
            last_seq: nextSeq,
            finished_at: now,
            assistant_message_id: assistantMessageId,
            error: {
                code: 'RUN_INTERRUPTED',
                message: 'Proses sebelumnya terhenti sebelum selesai (server restart atau timeout).',
            },
        };
        conv.active_run = null;

        this._clearFlushTimer(conv.conversation_id);
        this.activeCache.delete(conv.conversation_id);
        await this._persistConversation(conv);

        await this._safeHistoryWrite(
            'saveRunFinalization',
            () =>
                this.historyRepo.saveRunFinalization({
                    conversation: conv,
                    assistantMessage,
                }),
            { conversation_id: conv.conversation_id, run_id: activeRun.run_id }
        );

        logWarn('ConversationStore', 'Memulihkan active_run yang stale/interrupted', {
            conversation_id: conv.conversation_id,
            run_id: conv.last_run.run_id,
            foreign_instance: isForeignInstance,
            expired: isExpired,
        });

        return conv;
    }

    async getConversation(conversationId) {
        const conv = await this._loadRawConversation(conversationId);
        if (!conv) return null;
        return this._recoverIfStale(conv);
    }

    async createConversation({ conversationId, ownerUserId, title = null }) {
        const resolvedId = conversationId || crypto.randomUUID();
        const now = new Date().toISOString();

        const conv = {
            conversation_id: resolvedId,
            owner_user_id: String(ownerUserId),
            title: title || null,
            created_at: now,
            updated_at: now,
            status: 'idle',
            current_status_message: null,
            messages: [],
            active_run: null,
            last_run: null,
            client_message_map: {},
            has_older_messages_in_db: false,
        };

        await this._persistConversation(conv);

        await this._safeHistoryWrite(
            'upsertConversation',
            () =>
                this.historyRepo.upsertConversation({
                    id: conv.conversation_id,
                    userId: conv.owner_user_id,
                    title: conv.title,
                    status: conv.status,
                    createdAt: conv.created_at,
                    updatedAt: conv.updated_at,
                }),
            { conversation_id: conv.conversation_id }
        );

        logInfo('ConversationStore', 'Percakapan baru dibuat', {
            conversation_id: resolvedId,
            user_id: conv.owner_user_id,
        });

        return conv;
    }

    assertOwnership(conv, userId) {
        if (!userId) {
            throw new GatewayError('UNAUTHORIZED', 401, 'Identitas pengguna tidak ditemukan.');
        }
        if (String(conv.owner_user_id) !== String(userId)) {
            throw new GatewayError(
                'FORBIDDEN',
                403,
                'Anda tidak memiliki akses ke percakapan ini.',
                { conversation_id: conv.conversation_id }
            );
        }
    }

    async beginRun({
        conversationId,
        userId,
        mode,
        question,
        displayContent = null,
        attachments = null,
        clientMessageId = null,
        clientType = DEFAULT_CLIENT_TYPE,
    }) {
        let conv = await this.getConversation(conversationId);
        if (!conv) {
            conv = await this.createConversation({
                conversationId,
                ownerUserId: userId,
            });
        } else {
            this.assertOwnership(conv, userId);
        }

        if (clientMessageId && conv.client_message_map?.[clientMessageId]) {
            const existing = conv.client_message_map[clientMessageId];
            logInfo('ConversationStore', 'Permintaan duplikat terdeteksi via client_message_id', {
                conversation_id: conv.conversation_id,
                client_message_id: clientMessageId,
                run_id: existing.run_id,
            });
            return {
                deduplicated: true,
                conversation: conv,
                run_id: existing.run_id,
                user_message_id: existing.user_message_id,
            };
        }

        if (conv.active_run) {
            throw new GatewayError(
                'CONVERSATION_BUSY',
                409,
                'Percakapan masih memproses pesan sebelumnya. Tunggu hingga selesai.',
                {
                    conversation_id: conv.conversation_id,
                    active_run_id: conv.active_run.run_id,
                    status: conv.status,
                }
            );
        }

        const now = new Date().toISOString();
        const runId = crypto.randomUUID();
        const userMessageId = crypto.randomUUID();
        const resolvedClientType = normalizeClientType(clientType) || DEFAULT_CLIENT_TYPE;
        const storedContent =
            typeof displayContent === 'string' && displayContent.length > 0
                ? displayContent
                : question;
        const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

        const userMessage = {
            id: userMessageId,
            role: 'user',
            content: storedContent,
            created_at: now,
            ...(clientMessageId ? { client_message_id: clientMessageId } : {}),
            run_id: runId,
            meta: {
                client_type: resolvedClientType,
                ...(hasAttachments ? { attachments } : {}),
            },
        };

        conv.messages.push(userMessage);
        this._trimMessages(conv);

        if (clientMessageId) {
            conv.client_message_map = conv.client_message_map || {};
            conv.client_message_map[clientMessageId] = {
                user_message_id: userMessageId,
                run_id: runId,
                created_at: now,
            };
            this._trimClientMessageMap(conv);
        }

        if (!conv.title) {
            conv.title = generateConversationTitle(storedContent);
        }

        conv.status = 'processing';
        conv.current_status_message = null;
        conv.updated_at = now;
        conv.active_run = {
            run_id: runId,
            mode,
            client_type: resolvedClientType,
            client_message_id: clientMessageId || null,
            user_message_id: userMessageId,
            status: 'processing',
            current_status_message: null,
            partial_text: '',
            nearby_assets: null,
            last_seq: 0,
            last_tool: null,
            started_at: now,
            updated_at: now,
            owner_instance_id: this.instanceId,
        };

        this.activeCache.set(conv.conversation_id, conv);
        await this._persistConversation(conv);

        await this._safeHistoryWrite(
            'saveTurnUserMessage',
            () =>
                this.historyRepo.saveTurnUserMessage({
                    conversation: conv,
                    userMessage,
                }),
            { conversation_id: conv.conversation_id, run_id: runId }
        );

        return {
            deduplicated: false,
            conversation: conv,
            run: conv.active_run,
            userMessage,
        };
    }

    async recordStatusUpdate(conversationId, runId, statusMessage, extra = {}) {
        const conv = this.activeCache.get(conversationId) || await this._loadRawConversation(conversationId);
        if (!conv || !conv.active_run || conv.active_run.run_id !== runId) {
            return null;
        }

        const now = new Date().toISOString();
        conv.active_run.last_seq += 1;
        conv.active_run.updated_at = now;
        if (statusMessage) {
            conv.active_run.current_status_message = statusMessage;
            conv.current_status_message = statusMessage;
        }
        if (extra.tool) {
            conv.active_run.last_tool = extra.tool;
        }
        if (extra.nearbyAssets !== undefined) {
            conv.active_run.nearby_assets = extra.nearbyAssets;
        }
        conv.updated_at = now;

        this.activeCache.set(conversationId, conv);
        this._clearFlushTimer(conversationId);
        await this._persistConversation(conv);

        return conv.active_run.last_seq;
    }

    recordStreamToken(conversationId, runId, tokenText) {
        const conv = this.activeCache.get(conversationId);
        if (!conv || !conv.active_run || conv.active_run.run_id !== runId) {
            return null;
        }

        const wasProcessing = conv.active_run.status !== 'streaming';
        const now = new Date().toISOString();

        conv.active_run.status = 'streaming';
        conv.status = 'streaming';
        conv.active_run.partial_text += tokenText;
        conv.active_run.last_seq += 1;
        conv.active_run.updated_at = now;
        conv.updated_at = now;

        if (wasProcessing) {
            this._clearFlushTimer(conversationId);
            void this._persistConversation(conv);
        } else {
            this._scheduleThrottledFlush(conv);
        }

        return conv.active_run.last_seq;
    }

    recordStreamMetaEvent(conversationId, runId, extra = {}) {
        const conv = this.activeCache.get(conversationId);
        if (!conv || !conv.active_run || conv.active_run.run_id !== runId) {
            return null;
        }

        const now = new Date().toISOString();
        conv.active_run.last_seq += 1;
        conv.active_run.updated_at = now;
        conv.updated_at = now;
        if (extra.statusMessage) {
            conv.active_run.current_status_message = extra.statusMessage;
            conv.current_status_message = extra.statusMessage;
        }
        if (extra.nearbyAssets !== undefined) {
            conv.active_run.nearby_assets = extra.nearbyAssets;
            this._clearFlushTimer(conversationId);
            void this._persistConversation(conv);
        } else {
            this._scheduleThrottledFlush(conv);
        }
        return conv.active_run.last_seq;
    }

    async completeRun(conversationId, runId, { answer = null, meta = null, incrementSeq = true } = {}) {
        const conv = this.activeCache.get(conversationId) || await this._loadRawConversation(conversationId);
        if (!conv || !conv.active_run || conv.active_run.run_id !== runId) {
            return null;
        }

        const activeRun = conv.active_run;
        const now = new Date().toISOString();
        const seq = incrementSeq ? activeRun.last_seq + 1 : activeRun.last_seq;

        const finalContent =
            typeof answer === 'string' && answer.length > 0
                ? answer
                : activeRun.partial_text || '';

        let finalMeta = meta && typeof meta === 'object' ? { ...meta } : null;
        if (
            activeRun.nearby_assets !== undefined &&
            activeRun.nearby_assets !== null &&
            finalMeta?.nearby_assets === undefined
        ) {
            finalMeta = {
                ...(finalMeta || {}),
                nearby_assets: activeRun.nearby_assets,
            };
        }

        const assistantMessage = {
            id: crypto.randomUUID(),
            role: 'assistant',
            content: finalContent,
            created_at: now,
            run_id: runId,
            status: 'completed',
            ...(finalMeta ? { meta: finalMeta } : {}),
        };

        conv.messages.push(assistantMessage);
        this._trimMessages(conv);

        conv.status = 'completed';
        conv.current_status_message = null;
        conv.updated_at = now;
        conv.last_run = {
            run_id: runId,
            mode: activeRun.mode,
            status: 'completed',
            last_seq: seq,
            finished_at: now,
            assistant_message_id: assistantMessage.id,
            error: null,
        };
        conv.active_run = null;

        this._clearFlushTimer(conversationId);
        this.activeCache.delete(conversationId);
        await this._persistConversation(conv);

        await this._safeHistoryWrite(
            'saveRunFinalization',
            () =>
                this.historyRepo.saveRunFinalization({
                    conversation: conv,
                    assistantMessage,
                }),
            { conversation_id: conversationId, run_id: runId }
        );

        return {
            seq,
            assistantMessage,
            conversation: conv,
        };
    }

    async failRun(conversationId, runId, { errorMessage, errorCode = 'AI_ENGINE_ERROR' } = {}) {
        const conv = this.activeCache.get(conversationId) || await this._loadRawConversation(conversationId);
        if (!conv || !conv.active_run || conv.active_run.run_id !== runId) {
            return null;
        }

        const activeRun = conv.active_run;
        const now = new Date().toISOString();
        const seq = activeRun.last_seq + 1;
        let assistantMessageId = null;
        let assistantMessage = null;

        if (activeRun.partial_text && activeRun.partial_text.trim().length > 0) {
            assistantMessageId = crypto.randomUUID();
            const interruptedMeta =
                activeRun.nearby_assets !== undefined && activeRun.nearby_assets !== null
                    ? { nearby_assets: activeRun.nearby_assets }
                    : null;
            assistantMessage = {
                id: assistantMessageId,
                role: 'assistant',
                content: activeRun.partial_text,
                created_at: now,
                run_id: runId,
                status: 'interrupted',
                ...(interruptedMeta ? { meta: interruptedMeta } : {}),
            };
            conv.messages.push(assistantMessage);
            this._trimMessages(conv);
        }

        conv.status = 'error';
        conv.current_status_message = null;
        conv.updated_at = now;
        conv.last_run = {
            run_id: runId,
            mode: activeRun.mode,
            status: 'error',
            last_seq: seq,
            finished_at: now,
            assistant_message_id: assistantMessageId,
            error: {
                code: errorCode,
                message: errorMessage || 'Gagal memproses permintaan AI.',
            },
        };
        conv.active_run = null;

        this._clearFlushTimer(conversationId);
        this.activeCache.delete(conversationId);
        await this._persistConversation(conv);

        await this._safeHistoryWrite(
            'saveRunFinalization',
            () =>
                this.historyRepo.saveRunFinalization({
                    conversation: conv,
                    assistantMessage,
                }),
            { conversation_id: conversationId, run_id: runId }
        );

        return {
            seq,
            conversation: conv,
        };
    }

    buildSyncSnapshot(conv, { afterMessageId = null, limit = 50 } = {}) {
        const parsedLimit = Number(limit);
        const safeLimit = Number.isFinite(parsedLimit)
            ? Math.min(Math.max(Math.trunc(parsedLimit), 1), 200)
            : 50;

        const allMessages = Array.isArray(conv.messages) ? conv.messages : [];
        let messages = allMessages;
        let hasMoreMessages = false;

        if (afterMessageId) {
            const idx = allMessages.findIndex((msg) => msg.id === afterMessageId);
            if (idx !== -1) {
                messages = allMessages.slice(idx + 1);
            } else if (allMessages.length > safeLimit) {
                hasMoreMessages = true;
                messages = allMessages.slice(-safeLimit);
            } else if (conv.has_older_messages_in_db) {
                hasMoreMessages = true;
            }
        } else if (allMessages.length > safeLimit) {
            hasMoreMessages = true;
            messages = allMessages.slice(-safeLimit);
        } else if (conv.has_older_messages_in_db) {
            hasMoreMessages = true;
        }

        const activeRun = conv.active_run
            ? {
                  run_id: conv.active_run.run_id,
                  mode: conv.active_run.mode,
                  ...(conv.active_run.client_type ? { client_type: conv.active_run.client_type } : {}),
                  client_message_id: conv.active_run.client_message_id,
                  user_message_id: conv.active_run.user_message_id,
                  status: conv.active_run.status,
                  current_status_message: conv.active_run.current_status_message,
                  partial_text: conv.active_run.partial_text,
                  ...(conv.active_run.nearby_assets !== undefined && conv.active_run.nearby_assets !== null
                      ? { nearby_assets: conv.active_run.nearby_assets }
                      : {}),
                  last_seq: conv.active_run.last_seq,
                  last_tool: conv.active_run.last_tool,
                  started_at: conv.active_run.started_at,
                  updated_at: conv.active_run.updated_at,
              }
            : null;

        return {
            conversation_id: conv.conversation_id,
            title: conv.title || DEFAULT_CONVERSATION_TITLE,
            status: conv.status,
            current_status_message: conv.current_status_message,
            active_run: activeRun,
            last_run: conv.last_run || null,
            messages,
            has_more_messages: hasMoreMessages,
            synced_at: new Date().toISOString(),
        };
    }

    async updateCachedTitle(conversationId, title) {
        const cached = await this._loadRawFromCacheOrRedis(conversationId);
        if (!cached) {
            return;
        }
        cached.title = title;
        cached.updated_at = new Date().toISOString();
        await this._persistConversation(cached);
    }

    async evictConversation(conversationId) {
        this._clearFlushTimer(conversationId);
        this.activeCache.delete(conversationId);
        this.memoryStore.delete(conversationId);

        if (this._isRedisReady()) {
            try {
                await this.redis.del(this._getRedisKey(conversationId));
            } catch (err) {
                logError('ConversationStore', 'Gagal menghapus state percakapan dari Redis', {
                    conversation_id: conversationId,
                    error: err.message,
                });
            }
        }
    }

    clearMemoryForTests() {
        for (const timer of this.flushTimers.values()) {
            clearTimeout(timer);
        }
        this.flushTimers.clear();
        this.activeCache.clear();
        this.memoryStore.clear();
    }
}

const conversationStore = new ConversationStore();
export default conversationStore;
