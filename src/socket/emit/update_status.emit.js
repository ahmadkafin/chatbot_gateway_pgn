/**
 * update status to send to conversation room
 */
import { emitStatusToConversation } from './conversation.emit.js';

export const updateStatus = (conversationId, message, meta = {}) => {
    emitStatusToConversation(conversationId, {
        message,
        ...meta,
    });
};
