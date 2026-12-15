import 'dotenv/config'
import { Server } from 'socket.io';
import { parseAllowedOrigins, isOriginAllowed } from '../middlewares/cors.js';

/**
 * Listen socket connection
 */

let io;

export const initSocket = (server) => {
    const allowList = parseAllowedOrigins(process.env.CORS_ORIGINS);
    io = new Server(server, {
        path: process.env.APP_PATH,
        cors: {
            origin: (origin, callback) => {
                if (!origin || isOriginAllowed(origin, allowList)) {
                    return callback(null, true);
                }
                return callback(null, false);
            },
            credentials: true,
        },
    });
    return io;
}

export const getIO = () => {
    if (!io) throw new Error("Socket belum di inisialisasi");
    return io;
}