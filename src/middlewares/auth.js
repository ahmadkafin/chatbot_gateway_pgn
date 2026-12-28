import redisClient from '../config/redis.js';
import { resolveUserIdentity } from '../utils/identity.js';

export const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME || 'digio_sessionID';
const SESSION_NAME = process.env.SESSION_NAME || 'digio:sessions';
export const USER_NAME_COOKIE_NAME = 'ULFA_USER_NAME';

const DUMMY_LOCAL_SESSION_ID = 'dummy_local_session';
const DUMMY_LOCAL_SESSION = {
    id: DUMMY_LOCAL_SESSION_ID,
    session_id: DUMMY_LOCAL_SESSION_ID,
    usrgpUsrId: 'dummy_local_user',
    usersIdsss: 'dummy_local_user',
    usersNames: 'Local Dev User',
    groupNames: 'users',
    bypassed: true,
};

function isLocalhostOrigin(origin = '') {
    if (!origin) return false;
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(String(origin).trim());
}

function parseCookieHeaderFor(cookieHeader = '', name) {
    if (!cookieHeader) return undefined;
    return cookieHeader
        .split(';')
        .map((s) => s.trim())
        .find((s) => s.startsWith(name + '='))
        ?.split('=')[1];
}

export function buildUserNameCookie(username, options = {}) {
    const cleanName = String(username || '').trim() || 'User';
    const sameSite = options.sameSite || process.env.USER_COOKIE_SAMESITE || 'Lax';
    const secure = options.secure ?? process.env.USER_COOKIE_SECURE === 'true';
    const domain = options.domain || process.env.USER_COOKIE_DOMAIN || '';
    const path = options.path || '/';

    const parts = [
        `${USER_NAME_COOKIE_NAME}=${encodeURIComponent(cleanName)}`,
        `Path=${path}`,
        `SameSite=${sameSite}`,
    ];

    if (domain) {
        parts.push(`Domain=${domain}`);
    }
    if (secure) {
        parts.push('Secure');
    }

    return parts.join('; ');
}

function appendSetCookieHeader(headers, cookieStr) {
    if (!headers || !cookieStr) return;
    const existing = headers['Set-Cookie'];
    if (!existing) {
        headers['Set-Cookie'] = cookieStr;
        return;
    }
    if (Array.isArray(existing)) {
        existing.push(cookieStr);
        return;
    }
    headers['Set-Cookie'] = [existing, cookieStr];
}

function setResponseCookie(res, cookieStr) {
    if (!res || !cookieStr) return;
    if (typeof res.append === 'function') {
        res.append('Set-Cookie', cookieStr);
        return;
    }
    if (typeof res.getHeader === 'function' && typeof res.setHeader === 'function') {
        const existing = res.getHeader('Set-Cookie');
        if (!existing) {
            res.setHeader('Set-Cookie', cookieStr);
        } else if (Array.isArray(existing)) {
            res.setHeader('Set-Cookie', [...existing, cookieStr]);
        } else {
            res.setHeader('Set-Cookie', [existing, cookieStr]);
        }
    }
}

async function resolveAuthFromHeaders({
    origin,
    cookieHeader,
    redis = redisClient,
    logPrefix = 'Auth Middleware',
}) {
    try {
        // TODO: SEMENTARA (Hapus/comment blok ini nanti jika sudah selesai testing)
        // Bypass autentikasi jika koneksi berasal dari localhost
        if (isLocalhostOrigin(origin)) {
            console.warn(`[!] ${logPrefix}: Mem-bypass pengecekan untuk ${origin}`);
            const localRole =
                String(process.env.DUMMY_LOCAL_ROLE || '').trim() || DUMMY_LOCAL_SESSION.groupNames;
            const session = {
                ...DUMMY_LOCAL_SESSION,
                groupNames: localRole,
            };
            return {
                ok: true,
                sessionId: DUMMY_LOCAL_SESSION_ID,
                session,
                sessionRaw: undefined,
                username: resolveUserIdentity({
                    session,
                    sessionId: DUMMY_LOCAL_SESSION_ID,
                }).username,
            };
        }

        const sessionId = parseCookieHeaderFor(cookieHeader, SESSION_COOKIE_NAME);
        if (!sessionId) {
            return {
                ok: false,
                statusCode: 401,
                message: 'Authentication error: No session ID',
            };
        }

        const sessionKey = `${SESSION_NAME}:${sessionId}`;
        console.log('checking:', sessionKey);

        // Gunakan redisClient.type untuk mengetahui tipe data aslinya di Redis ('string', 'hash', dll)
        // Ini lebih aman daripada menebak dari env SESSION_TYPE
        const type = await redis.type(sessionKey);
        if (type === 'none') {
            return {
                ok: false,
                statusCode: 401,
                message: 'Authentication error: Session expired or invalid',
            };
        }

        let rawSession = null;
        if (type === 'string') {
            rawSession = await redis.get(sessionKey);
        } else if (type === 'hash') {
            rawSession = await redis.hGetAll(sessionKey);
        } else {
            console.error(`Tipe data session di redis tidak dikenali: ${type}`);
        }

        if (!rawSession) {
            return {
                ok: false,
                statusCode: 401,
                message: 'Authentication error: Session data empty',
            };
        }

        let session = null;
        let sessionRaw = undefined;
        try {
            session = typeof rawSession === 'string' ? JSON.parse(rawSession) : rawSession;
        } catch {
            sessionRaw = rawSession;
        }

        const { username } = resolveUserIdentity({ session, sessionId });

        return {
            ok: true,
            sessionId,
            session,
            sessionRaw,
            username,
        };
    } catch (e) {
        console.error(`${logPrefix} Error:`, e);
        return {
            ok: false,
            statusCode: 500,
            message: 'Authentication error: Server error',
        };
    }
}

export default (io, deps = {}) => {
    const redis = deps.redis || redisClient;

    if (io?.engine && typeof io.engine.use === 'function' && typeof io.engine.on === 'function') {
        io.engine.use(async (req, _res, next) => {
            if (req?._query?.sid) {
                return next();
            }

            const result = await resolveAuthFromHeaders({
                origin: req?.headers?.origin,
                cookieHeader: req?.headers?.cookie,
                redis,
                logPrefix: 'Socket Engine Auth',
            });

            if (result.ok) {
                req._authResolved = result;
                req._ulfaUserName = result.username;
            }

            return next();
        });

        io.engine.on('initial_headers', (headers, req) => {
            if (req?._ulfaUserName) {
                appendSetCookieHeader(headers, buildUserNameCookie(req._ulfaUserName));
            }
        });
    }

    io.use(async (socket, next) => {
        const result =
            socket.request?._authResolved ||
            (await resolveAuthFromHeaders({
                origin: socket.handshake?.headers?.origin,
                cookieHeader: socket.request?.headers?.cookie,
                redis,
                logPrefix: 'Auth Middleware',
            }));

        if (!result.ok) {
            return next(new Error(result.message));
        }

        socket.sessionId = result.sessionId;
        if (result.session !== null && result.session !== undefined) {
            socket.session = result.session;
        }
        if (result.sessionRaw !== undefined) {
            socket.sessionRaw = result.sessionRaw;
        }

        return next();
    });
};

export function createAuthHttp(redis = redisClient) {
    return async (req, res, next) => {
        const result = await resolveAuthFromHeaders({
            origin: req.headers?.origin,
            cookieHeader: req.headers?.cookie,
            redis,
            logPrefix: 'HTTP Auth Middleware',
        });

        if (!result.ok) {
            return res.status(result.statusCode).json({
                success: false,
                message: result.message,
            });
        }

        req.sessionId = result.sessionId;
        if (result.session !== null && result.session !== undefined) {
            req.session = result.session;
        }
        if (result.sessionRaw !== undefined) {
            req.sessionRaw = result.sessionRaw;
        }

        setResponseCookie(res, buildUserNameCookie(result.username));
        return next();
    };
}

export const authHttp = createAuthHttp(redisClient);

/**
 * Extract normalized lowercase roles strictly from session.groupNames.
 * Supports single string, comma-separated string, or array of strings.
 */
export function extractSessionRoles(session) {
    const raw = session?.groupNames;
    if (!raw) return [];

    if (Array.isArray(raw)) {
        return raw
            .flatMap((entry) => String(entry ?? '').split(','))
            .map((item) => item.trim().toLowerCase())
            .filter(Boolean);
    }

    if (typeof raw === 'string') {
        return raw
            .split(',')
            .map((item) => item.trim().toLowerCase())
            .filter(Boolean);
    }

    return [];
}

export function isAdministratorSession(session) {
    return extractSessionRoles(session).includes('administrator');
}

export function createRequireAdmin() {
    return (req, res, next) => {
        if (!req?.session) {
            return res.status(401).json({
                success: false,
                code: 'UNAUTHORIZED',
                message: 'Authentication required',
            });
        }

        if (!isAdministratorSession(req.session)) {
            return res.status(403).json({
                success: false,
                code: 'FORBIDDEN',
                message: 'Akses ditolak: hanya role administrator yang diizinkan.',
            });
        }

        return next();
    };
}

export const requireAdmin = createRequireAdmin();

export function isGuestSession(session) {
    if (!session || typeof session !== 'object') {
        return true;
    }

    const roles = extractSessionRoles(session);
    if (roles.length === 0 || roles.includes('guest')) {
        return true;
    }

    const { userId } = resolveUserIdentity({ session });
    if (!userId || userId.toLowerCase() === 'guest') {
        return true;
    }

    return false;
}

export function createRequireNonGuest() {
    return (req, res, next) => {
        if (!req?.session || isGuestSession(req.session)) {
            return res.status(403).json({
                success: false,
                code: 'FORBIDDEN',
                message: 'Akses ditolak: pengguna guest atau sesi tidak valid tidak diizinkan mengunggah file.',
            });
        }

        return next();
    };
}

export const requireNonGuest = createRequireNonGuest();

export function resolveForwardCookie({ cookieHeader, sessionId } = {}) {
    if (typeof cookieHeader === 'string' && cookieHeader.trim().length > 0) {
        return cookieHeader.trim();
    }
    if (typeof sessionId === 'string' && sessionId.trim().length > 0) {
        return `${SESSION_COOKIE_NAME}=${sessionId.trim()}`;
    }
    return '';
}

export function getHttpForwardCookie(req) {
    return resolveForwardCookie({
        cookieHeader: req?.headers?.cookie,
        sessionId: req?.sessionId,
    });
}

export function getSocketForwardCookie(socket) {
    return resolveForwardCookie({
        cookieHeader: socket?.request?.headers?.cookie || socket?.handshake?.headers?.cookie,
        sessionId: socket?.sessionId,
    });
}
