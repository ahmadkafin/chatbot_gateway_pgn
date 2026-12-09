import 'dotenv/config';
import moment from 'moment';
import UsersLog from '../models/usersLogModel.js';
import redisClient from '../config/redis.js';

const SESSION_NAME = process.env.SESSION_NAME || 'digio:sessions';
const SESSION_EXP_MIN = Number(process.env.SESSION_EXP_MIN) || 120;

function normalizeIp(rawIp = '') {
    if (!rawIp) return '0.0.0.0';
    const firstIp = String(rawIp).split(',')[0].trim();
    if (firstIp === '::1') return '127.0.0.1';
    return firstIp.replace(/^::ffff:/, '');
}

export function getIpFromSocket(socket) {
    const headers = socket?.handshake?.headers || socket?.request?.headers || {};
    const rawIp =
        headers['x-forwarded-for'] ||
        headers['x-real-ip'] ||
        socket?.handshake?.address ||
        socket?.request?.socket?.remoteAddress ||
        '0.0.0.0';
    return normalizeIp(rawIp);
}

export function getIpFromRequest(req) {
    const headers = req?.headers || {};
    const rawIp =
        headers['x-forwarded-for'] ||
        headers['x-real-ip'] ||
        req?.socket?.remoteAddress ||
        req?.ip ||
        '0.0.0.0';
    return normalizeIp(rawIp);
}

class LogController {
    /**
     * Mencatat log ke tabel USERS_LOG hanya sekali per sesi (non-blocking).
     */
    async recordFirstMessageLog({ session, sessionId, payload = {}, ipAddress }) {
        try {
            if (session?.bypassed === true) {
                console.log('[UsersLog] Mode bypass localhost aktif, lewati pencatatan log ke MSSQL.');
                return { logged: false, reason: 'bypassed_localhost' };
            }

            const resolvedSessionId =
                sessionId ||
                session?.session_id ||
                session?.id ||
                payload?.sessionid ||
                payload?.sessionId;

            if (!resolvedSessionId) {
                console.warn('[UsersLog] Session ID tidak ditemukan, lewati pencatatan log.');
                return { logged: false, reason: 'no_session_id' };
            }

            const redisLogKey = `${SESSION_NAME}:logged:${resolvedSessionId}`;

            if (redisClient?.isOpen) {
                const alreadyLogged = await redisClient.get(redisLogKey);
                if (alreadyLogged) {
                    return { logged: false, reason: 'already_logged' };
                }
            }

            const usersIdsss =
                session?.usrgpUsrId ||
                payload?.usrgpUsrId ||
                payload?.usersIdsss ||
                session?.usersIdsss ||
                payload?.username ||
                session?.usersNames;

            if (!usersIdsss) {
                console.warn('[UsersLog] usrgpUsrId / usersIdsss tidak ditemukan pada session maupun payload.');
                return { logged: false, reason: 'no_user_id' };
            }

            const logontime = moment().format('YYYY-MM-DD HH:mm:ss');
            const keterangan = `ulfa_ai: ${ipAddress || '0.0.0.0'}`.slice(0, 250);

            const created = await UsersLog.create({
                usersIdsss: String(usersIdsss),
                logontime,
                keterangan,
            });

            if (redisClient?.isOpen) {
                const ttlSeconds = SESSION_EXP_MIN * 60;
                await redisClient.set(redisLogKey, '1', { EX: ttlSeconds });
            }

            console.log(`[UsersLog] Log berhasil dicatat untuk user ${usersIdsss} (session: ${resolvedSessionId})`);
            return { logged: true, data: created };
        } catch (error) {
            console.error('[UsersLog] Gagal mencatat log ke MSSQL (non-blocking):', error.message);
            return { logged: false, reason: 'error', error: error.message };
        }
    }

    /**
     * Helper untuk dipanggil dari Socket.IO event handler
     */
    async logFromSocket(socket, payload = {}) {
        const ipAddress = getIpFromSocket(socket);
        return this.recordFirstMessageLog({
            session: socket?.session,
            sessionId: socket?.sessionId,
            payload,
            ipAddress,
        });
    }

    /**
     * Handler HTTP untuk endpoint POST /logs/
     */
    createLog = async (req, res) => {
        try {
            const ipAddress = getIpFromRequest(req);
            const result = await this.recordFirstMessageLog({
                session: req.session,
                sessionId: req.sessionId,
                payload: req.body || {},
                ipAddress,
            });

            return res.status(200).json({
                status: 200,
                logged: result.logged,
                reason: result.reason || null,
                data: result.data || null,
                timestamps: new Date(),
            });
        } catch (e) {
            console.error(`Error pada LogController.createLog: ${e.message}`);
            return res.status(500).json({
                status: 500,
                message: 'Server error',
                timestamps: new Date(),
            });
        }
    };
}

const logController = new LogController();
export default logController;
