export const CONVERSATION_ROOM_PREFIX = 'conversation:';

const CONVERSATION_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export function getConversationRoom(conversationId) {
    return `${CONVERSATION_ROOM_PREFIX}${conversationId}`;
}

export function extractConversationIdFromRoom(roomName) {
    if (typeof roomName !== 'string' || !roomName.startsWith(CONVERSATION_ROOM_PREFIX)) {
        return null;
    }
    return roomName.slice(CONVERSATION_ROOM_PREFIX.length) || null;
}

export function isValidConversationId(value) {
    return typeof value === 'string' && CONVERSATION_ID_REGEX.test(value);
}

export function resolveUserIdentity({ session, sessionId, payload = {} } = {}) {
    const rawUserId =
        session?.usrgpUsrId ??
        session?.usersIdsss ??
        session?.id ??
        sessionId;

    const userId = rawUserId !== undefined && rawUserId !== null ? String(rawUserId).trim() : '';

    const username = String(
        session?.usersNames ||
        payload?.username ||
        'User'
    );

    const role = String(
        session?.groupNames ||
        payload?.groupname ||
        'users'
    );

    const authSessionId = String(
        sessionId ||
        session?.session_id ||
        payload?.sessionid ||
        '00000000'
    );

    return {
        userId,
        username,
        role,
        authSessionId,
    };
}

export function getSocketIdentity(socket, payload = {}) {
    return resolveUserIdentity({
        session: socket?.session,
        sessionId: socket?.sessionId,
        payload,
    });
}

export function getHttpIdentity(req) {
    return resolveUserIdentity({
        session: req?.session,
        sessionId: req?.sessionId,
        payload: req?.body || {},
    });
}
