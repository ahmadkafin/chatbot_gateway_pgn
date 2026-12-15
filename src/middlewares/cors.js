export function parseAllowedOrigins(rawOrigins) {
    if (typeof rawOrigins !== 'string' || rawOrigins.trim() === '') {
        return [];
    }
    return rawOrigins
        .split(',')
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
}

export function isOriginAllowed(origin, allowList) {
    if (!origin || typeof origin !== 'string') {
        return false;
    }
    if (allowList.length === 0 || allowList.includes('*')) {
        return true;
    }
    return allowList.includes(origin.trim().toLowerCase());
}

export function createCorsMiddleware({ allowedOrigins } = {}) {
    const raw =
        allowedOrigins !== undefined ? allowedOrigins : process.env.CORS_ORIGINS;
    const allowList = parseAllowedOrigins(raw);

    return function corsMiddleware(req, res, next) {
        const origin = req.headers?.origin;

        if (origin && isOriginAllowed(origin, allowList)) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
            res.setHeader('Access-Control-Allow-Credentials', 'true');
            res.setHeader(
                'Access-Control-Allow-Methods',
                'GET, POST, PATCH, PUT, DELETE, OPTIONS'
            );
            res.setHeader(
                'Access-Control-Allow-Headers',
                'Content-Type, Authorization, X-Requested-With, X-Client-Type, X-Platform'
            );
        }

        if (req.method === 'OPTIONS') {
            return res.status(204).end();
        }

        return next();
    };
}

export default createCorsMiddleware();
