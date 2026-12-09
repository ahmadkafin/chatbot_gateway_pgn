import redisClient from '../config/redis.js';

const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME || 'digio_sessionID';
const SESSION_NAME = process.env.SESSION_NAME || 'digio:sessions';
const DUMMY_LOCAL_SESSION_ID = 'dummy_local_session';
const DUMMY_LOCAL_SESSION = {
    id: DUMMY_LOCAL_SESSION_ID,
    session_id: DUMMY_LOCAL_SESSION_ID,
    usrgpUsrId: 'dummy_local_user',
    usersIdsss: 'dummy_local_user',
    usersNames: 'Local Dev User',
    groupNames: 'ADMINISTRATOR',
    bypassed: true,
};

function isLocalhostOrigin(origin = '') {
    if (!origin) return false;
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(String(origin).trim());
}

function parseCookieHeaderFor(cookieHeader = '', name) {
    if (!cookieHeader) return undefined;
    return cookieHeader.split(';')
        .map(s => s.trim())
        .find(s => s.startsWith(name + '='))
        ?.split('=')[1];
}

export default (io) => {
    io.use(async (socket, next) => {
        try {
            // TODO: SEMENTARA (Hapus/comment blok ini nanti jika sudah selesai testing)
            // Bypass autentikasi jika koneksi berasal dari localhost
            const origin = socket.handshake.headers.origin;
            if (isLocalhostOrigin(origin)) {
                console.warn(`[!] Auth Middleware: Mem-bypass pengecekan untuk ${origin}`);
                socket.sessionId = DUMMY_LOCAL_SESSION_ID;
                socket.session = { ...DUMMY_LOCAL_SESSION };
                return next();
            }

            const cookieHeader = socket.request.headers.cookie;
            const sessionId = parseCookieHeaderFor(cookieHeader, SESSION_COOKIE_NAME);

            if (!sessionId) {
                return next(new Error("Authentication error: No session ID"));
            }

            socket.sessionId = sessionId;

            const sessionKey = `${SESSION_NAME}:${sessionId}`;
            console.log("checking:", sessionKey);

            // Gunakan redisClient.type untuk mengetahui tipe data aslinya di Redis ('string', 'hash', dll)
            // Ini lebih aman daripada menebak dari env SESSION_TYPE
            const type = await redisClient.type(sessionKey);

            if (type === 'none') {
                return next(new Error("Authentication error: Session expired or invalid"));
            }

            let session = null;
            if (type === 'string') {
                session = await redisClient.get(sessionKey);
            } else if (type === 'hash') {
                session = await redisClient.hGetAll(sessionKey);
            } else {
                console.error(`Tipe data session di redis tidak dikenali: ${type}`);
            }

            if (session) {
                try {
                    socket.session =
                        typeof session === 'string'
                            ? JSON.parse(session)
                            : session;
                    // console.log(socket.session);
                } catch {
                    socket.sessionRaw = session;
                }
                return next();
            } else {
                return next(new Error("Authentication error: Session data empty"));
            }

        } catch (e) {
            console.error("Auth Middleware Error:", e);
            return next(new Error("Authentication error: Server error"));
        }
    })
}

export const authHttp = async (req, res, next) => {
    try {
        // TODO: SEMENTARA (Hapus/comment blok ini nanti jika sudah selesai testing)
        // Bypass autentikasi jika koneksi berasal dari localhost
        const origin = req.headers.origin;
        if (isLocalhostOrigin(origin)) {
            console.warn(`[!] HTTP Auth Middleware: Mem-bypass pengecekan untuk ${origin}`);
            req.sessionId = DUMMY_LOCAL_SESSION_ID;
            req.session = { ...DUMMY_LOCAL_SESSION };
            return next();
        }

        const cookieHeader = req.headers.cookie;
        const sessionId = parseCookieHeaderFor(cookieHeader, SESSION_COOKIE_NAME);

        if (!sessionId) {
            return res.status(401).json({
                success: false,
                message: "Authentication error: No session ID"
            });
        }

        req.sessionId = sessionId;

        const sessionKey = `${SESSION_NAME}:${sessionId}`;
        console.log("checking HTTP session:", sessionKey);

        const type = await redisClient.type(sessionKey);

        if (type === 'none') {
            return res.status(401).json({
                success: false,
                message: "Authentication error: Session expired or invalid"
            });
        }

        let session = null;
        if (type === 'string') {
            session = await redisClient.get(sessionKey);
        } else if (type === 'hash') {
            session = await redisClient.hGetAll(sessionKey);
        } else {
            console.error(`Tipe data session di redis tidak dikenali: ${type}`);
        }

        if (session) {
            try {
                req.session =
                    typeof session === 'string'
                        ? JSON.parse(session)
                        : session;
            } catch {
                req.sessionRaw = session;
            }
            return next();
        } else {
            return res.status(401).json({
                success: false,
                message: "Authentication error: Session data empty"
            });
        }
    } catch (e) {
        console.error("HTTP Auth Middleware Error:", e);
        return res.status(500).json({
            success: false,
            message: "Authentication error: Server error"
        });
    }
};