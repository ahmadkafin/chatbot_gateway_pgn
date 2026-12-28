import { getIO } from '../initSocket.js';
import { getConversationRoom } from '../../utils/identity.js';

export function createConversationEmitters(resolveIO = getIO) {
    function emitStatusToConversation(
        conversationId,
        { message, status = 'processing', run_id = null, seq = null } = {}
    ) {
        const io = resolveIO();
        const room = getConversationRoom(conversationId);
        io.to(room).emit('status', {
            success: true,
            conversation_id: conversationId,
            run_id,
            seq,
            status,
            message,
            timestamps: new Date().toISOString(),
        });
    }

    function emitAiStreamToConversation(
        conversationId,
        eventData = {},
        { run_id = null, seq = null } = {}
    ) {
        const io = resolveIO();
        const room = getConversationRoom(conversationId);
        io.to(room).emit('ai_stream', {
            ...eventData,
            conversation_id: conversationId,
            run_id,
            seq,
            timestamp: new Date().toISOString(),
        });
    }

    function emitReceiveMessageToConversation(
        conversationId,
        {
            answer,
            message_id = null,
            run_id = null,
            seq = null,
            error = false,
            code = null,
            nearby_assets = undefined,
            ticket = undefined,
        } = {}
    ) {
        const io = resolveIO();
        const room = getConversationRoom(conversationId);
        io.to(room).emit('receive_message', {
            conversation_id: conversationId,
            message_id,
            run_id,
            seq,
            answer,
            error,
            ...(code ? { code } : {}),
            ...(nearby_assets !== undefined ? { nearby_assets } : {}),
            ...(ticket !== undefined ? { ticket } : {}),
            timestamp: new Date().toISOString(),
        });
    }

    return {
        emitStatusToConversation,
        emitAiStreamToConversation,
        emitReceiveMessageToConversation,
    };
}

const defaultEmitters = createConversationEmitters(getIO);

export const emitStatusToConversation = defaultEmitters.emitStatusToConversation;
export const emitAiStreamToConversation = defaultEmitters.emitAiStreamToConversation;
export const emitReceiveMessageToConversation = defaultEmitters.emitReceiveMessageToConversation;

export function emitConversationSync(socket, syncPayload) {
    socket.emit('conversation_sync', syncPayload);
}

export function emitMessageAccepted(socket, payload) {
    socket.emit('message_accepted', payload);
}

export function emitConversationError(socket, { conversation_id = null, code, message, details = null } = {}) {
    socket.emit('conversation_error', {
        conversation_id,
        code,
        message,
        ...(details ? { details } : {}),
        timestamp: new Date().toISOString(),
    });
}
