import defaultChatServices from '../services/chatServices.js';
import defaultLogController from '../controllers/logController.js';
import {
    emitConversationSync,
    emitMessageAccepted,
    emitConversationError,
} from './emit/conversation.emit.js';
import {
    getConversationRoom,
    extractConversationIdFromRoom,
    getSocketIdentity,
    isValidConversationId,
} from '../utils/identity.js';
import {
    resolveSocketClientType,
    resolveSocketClientContext,
} from '../utils/clientContext.js';
import { getSocketForwardCookie } from '../middlewares/auth.js';
import { GatewayError, normalizeGatewayError } from '../utils/gatewayError.js';
import { logInfo, logWarn, logError } from '../utils/logger.js';

function safeAck(ack, payload) {
    if (typeof ack === 'function') {
        ack(payload);
    }
}

function normalizeEventArgs(rawData, rawAck) {
    if (typeof rawData === 'function') {
        return { data: {}, ack: rawData };
    }
    const data = rawData && typeof rawData === 'object' ? rawData : {};
    const ack = typeof rawAck === 'function' ? rawAck : null;
    return { data, ack };
}

async function leaveOtherConversationRooms(socket, targetRoom) {
    for (const roomName of socket.rooms) {
        if (roomName === socket.id || roomName === targetRoom) continue;
        const convId = extractConversationIdFromRoom(roomName);
        if (convId) {
            await socket.leave(roomName);
            socket.data.conversationIds?.delete(convId);
        }
    }
}

async function joinRoomIfNeeded(socket, conversationId) {
    if (!socket.data.conversationIds) {
        socket.data.conversationIds = new Set();
    }

    const room = getConversationRoom(conversationId);
    if (!socket.rooms.has(room)) {
        await socket.join(room);
        logInfo('Socket', 'Socket bergabung ke room percakapan', {
            conversation_id: conversationId,
            socket_id: socket.id,
            room,
        });
    }
    socket.data.conversationIds.add(conversationId);
    return room;
}

export default (io, deps = {}) => {
    const services = deps.chatServices || defaultChatServices;
    const logs = deps.logController || defaultLogController;

    async function handleJoinConversation(socket, data = {}, ack = null) {
        const conversationId = data?.conversation_id || data?.conversationId;
        const identity = getSocketIdentity(socket, data);

        try {
            const snapshot = await services.joinConversation({
                conversationId,
                userId: identity.userId,
                afterMessageId: data?.after_message_id || data?.afterMessageId || null,
                limit: data?.limit,
                createIfMissing: Boolean(data?.create_if_missing ?? data?.createIfMissing),
            });

            const targetRoom = getConversationRoom(conversationId);
            if (!data?.keep_existing_rooms) {
                await leaveOtherConversationRooms(socket, targetRoom);
            }

            await joinRoomIfNeeded(socket, conversationId);
            emitConversationSync(socket, snapshot);
            safeAck(ack, { ok: true, ...snapshot });

            logInfo('Socket', 'Sinkronisasi & join percakapan berhasil', {
                conversation_id: conversationId,
                socket_id: socket.id,
                user_id: identity.userId,
                status: snapshot.status,
                has_active_run: Boolean(snapshot.active_run),
                last_seq: snapshot.active_run?.last_seq ?? snapshot.last_run?.last_seq ?? 0,
            });
        } catch (err) {
            const gwErr = normalizeGatewayError(err);
            const payload = gwErr.toPayload(conversationId || null);

            logWarn('Socket', 'Gagal join/sync percakapan', {
                conversation_id: conversationId || null,
                socket_id: socket.id,
                user_id: identity.userId,
                code: gwErr.code,
                error: gwErr.message,
            });

            emitConversationError(socket, payload);
            safeAck(ack, { ok: false, error: payload });
        }
    }

    io.on('connection', (socket) => {
        socket.data.conversationIds = new Set();
        const initialIdentity = getSocketIdentity(socket);
        const initialClientType = resolveSocketClientType(socket);
        socket.data.clientType = initialClientType;

        logInfo('Socket', 'Klien terhubung', {
            socket_id: socket.id,
            user_id: initialIdentity.userId,
            auth_session_id: initialIdentity.authSessionId,
            client_type: initialClientType,
        });

        const handshakeConvId =
            socket.handshake?.auth?.conversation_id ||
            socket.handshake?.query?.conversation_id;

        if (typeof handshakeConvId === 'string' && handshakeConvId.trim().length > 0) {
            void handleJoinConversation(socket, {
                conversation_id: handshakeConvId.trim(),
                after_message_id:
                    socket.handshake?.auth?.after_message_id ||
                    socket.handshake?.query?.after_message_id ||
                    null,
            });
        }

        socket.on('join_conversation', async (rawData, rawAck) => {
            const { data, ack } = normalizeEventArgs(rawData, rawAck);
            await handleJoinConversation(socket, data, ack);
        });

        socket.on('resume_conversation', async (rawData, rawAck) => {
            const { data, ack } = normalizeEventArgs(rawData, rawAck);
            await handleJoinConversation(socket, data, ack);
        });

        socket.on('leave_conversation', async (rawData, rawAck) => {
            const { data, ack } = normalizeEventArgs(rawData, rawAck);
            const conversationId = data?.conversation_id || data?.conversationId;
            const identity = getSocketIdentity(socket, data);

            try {
                if (!isValidConversationId(conversationId)) {
                    throw new GatewayError('INVALID_PAYLOAD', 400, 'Format conversation_id tidak valid.');
                }

                await socket.leave(getConversationRoom(conversationId));
                socket.data.conversationIds.delete(conversationId);

                logInfo('Socket', 'Socket keluar dari room percakapan', {
                    conversation_id: conversationId,
                    socket_id: socket.id,
                    user_id: identity.userId,
                });

                safeAck(ack, { ok: true, conversation_id: conversationId });
            } catch (err) {
                const gwErr = normalizeGatewayError(err);
                const payload = gwErr.toPayload(conversationId || null);
                emitConversationError(socket, payload);
                safeAck(ack, { ok: false, error: payload });
            }
        });

        socket.on('user_ask', async (rawData, rawAck) => {
            const { data, ack } = normalizeEventArgs(rawData, rawAck);
            const conversationId = data?.conversation_id || data?.conversationId || null;
            const clientMessageId = data?.client_message_id || data?.clientMessageId || null;
            const question = data?.question ?? data?.message;
            const attachments = data?.attachments;
            const identity = getSocketIdentity(socket, data);
            const cookieHeader = getSocketForwardCookie(socket);
            const { clientType, location } = resolveSocketClientContext(socket, data);

            try {
                const result = await services.submitStreamMessage({
                    conversationId,
                    userId: identity.userId,
                    username: identity.username,
                    role: identity.role,
                    question,
                    attachments,
                    cookieHeader,
                    clientMessageId,
                    clientType,
                    location,
                    onConversationReady: async (resolvedConvId) => {
                        await joinRoomIfNeeded(socket, resolvedConvId);
                    },
                });

                void logs.logFromSocket(socket, data).catch((err) => {
                    logWarn('Socket', 'Non-blocking logFromSocket gagal', {
                        conversation_id: result.conversation_id,
                        socket_id: socket.id,
                        error: err.message,
                    });
                });

                emitMessageAccepted(socket, result);
                safeAck(ack, { ok: true, ...result });

                logInfo('Socket', 'user_ask diterima dan diproses async', {
                    conversation_id: result.conversation_id,
                    socket_id: socket.id,
                    user_id: identity.userId,
                    run_id: result.run_id,
                    deduplicated: result.deduplicated,
                    client_type: clientType,
                    has_location: Boolean(location),
                });
            } catch (err) {
                const gwErr = normalizeGatewayError(err);
                const errPayload = gwErr.toPayload(conversationId);

                logError('Socket', 'user_ask gagal', {
                    conversation_id: conversationId,
                    socket_id: socket.id,
                    user_id: identity.userId,
                    code: gwErr.code,
                    error: gwErr.message,
                });

                socket.emit('ai_stream', {
                    type: 'error',
                    code: gwErr.code,
                    conversation_id: conversationId,
                    message: gwErr.message,
                    ...(gwErr.details ? { details: gwErr.details } : {}),
                });
                emitConversationError(socket, errPayload);
                safeAck(ack, { ok: false, error: errPayload });
            }
        });

        socket.on('send_message', async (rawData, rawAck) => {
            const { data, ack } = normalizeEventArgs(rawData, rawAck);
            const conversationId = data?.conversation_id || data?.conversationId || null;
            const clientMessageId = data?.client_message_id || data?.clientMessageId || null;
            const question = data?.message ?? data?.question;
            const attachments = data?.attachments;
            const identity = getSocketIdentity(socket, data);
            const cookieHeader = getSocketForwardCookie(socket);
            const { clientType, location } = resolveSocketClientContext(socket, data);

            try {
                const result = await services.submitAskMessage({
                    conversationId,
                    userId: identity.userId,
                    username: identity.username,
                    role: identity.role,
                    question,
                    attachments,
                    cookieHeader,
                    clientMessageId,
                    clientType,
                    location,
                    onConversationReady: async (resolvedConvId) => {
                        await joinRoomIfNeeded(socket, resolvedConvId);
                    },
                });

                void logs.logFromSocket(socket, data).catch((err) => {
                    logWarn('Socket', 'Non-blocking logFromSocket gagal', {
                        conversation_id: result.conversation_id,
                        socket_id: socket.id,
                        error: err.message,
                    });
                });

                emitMessageAccepted(socket, result);
                safeAck(ack, { ok: true, ...result });

                logInfo('Socket', 'send_message diterima dan diproses async', {
                    conversation_id: result.conversation_id,
                    socket_id: socket.id,
                    user_id: identity.userId,
                    run_id: result.run_id,
                    deduplicated: result.deduplicated,
                    client_type: clientType,
                    has_location: Boolean(location),
                });
            } catch (err) {
                const gwErr = normalizeGatewayError(err);
                const errPayload = gwErr.toPayload(conversationId);

                logError('Socket', 'send_message gagal', {
                    conversation_id: conversationId,
                    socket_id: socket.id,
                    user_id: identity.userId,
                    code: gwErr.code,
                    error: gwErr.message,
                });

                socket.emit('receive_message', {
                    conversation_id: conversationId,
                    answer: gwErr.message,
                    error: true,
                    code: gwErr.code,
                    ...(gwErr.details ? { details: gwErr.details } : {}),
                    timestamp: new Date().toISOString(),
                });
                emitConversationError(socket, errPayload);
                safeAck(ack, { ok: false, error: errPayload });
            }
        });

        socket.on('disconnect', (reason) => {
            const conversationIds = Array.from(socket.data.conversationIds || []);
            logInfo('Socket', 'Klien terputus (proses orchestrator tetap dilanjutkan)', {
                socket_id: socket.id,
                user_id: initialIdentity.userId,
                reason,
                conversation_ids: conversationIds,
            });
        });
    });
};
