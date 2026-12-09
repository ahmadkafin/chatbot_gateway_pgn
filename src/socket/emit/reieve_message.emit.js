import { emitReceiveMessageToConversation } from './conversation.emit.js';

export const receiveMessage = (conversationId, answer, meta = {}) => {
    emitReceiveMessageToConversation(conversationId, {
        answer,
        ...meta,
    });
};
