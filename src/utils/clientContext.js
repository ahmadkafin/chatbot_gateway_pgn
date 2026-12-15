export const DEFAULT_CLIENT_TYPE = 'web';

const WEB_CLIENT_ALIASES = new Set(['web', 'browser', 'desktop', 'webapp']);
const MOBILE_CLIENT_ALIASES = new Set(['mobile', 'android', 'ios', 'app', 'digio_mobile']);

/**
 * Normalize client_type / platform alias into 'web' | 'mobile' | null.
 */
export function normalizeClientType(raw) {
    if (typeof raw !== 'string') {
        return null;
    }
    const normalized = raw.trim().toLowerCase();
    if (!normalized) {
        return null;
    }
    if (WEB_CLIENT_ALIASES.has(normalized)) {
        return 'web';
    }
    if (MOBILE_CLIENT_ALIASES.has(normalized)) {
        return 'mobile';
    }
    return null;
}

function getNormalizedHeaders(headers) {
    if (!headers || typeof headers !== 'object') {
        return {};
    }
    const out = {};
    for (const [key, value] of Object.entries(headers)) {
        out[String(key).toLowerCase()] = Array.isArray(value) ? value[0] : value;
    }
    return out;
}

/**
 * Resolve client_type from payload > handshakeAuth > handshakeQuery > headers > defaultType.
 */
export function resolveClientTypeFromSources({
    payload = {},
    handshakeAuth = {},
    handshakeQuery = {},
    headers = {},
    defaultType = DEFAULT_CLIENT_TYPE,
} = {}) {
    const normalizedHeaders = getNormalizedHeaders(headers);
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const safeAuth = handshakeAuth && typeof handshakeAuth === 'object' ? handshakeAuth : {};
    const safeQuery = handshakeQuery && typeof handshakeQuery === 'object' ? handshakeQuery : {};

    const candidates = [
        safePayload.client_type,
        safePayload.clientType,
        safePayload.platform,
        safeAuth.client_type,
        safeAuth.clientType,
        safeAuth.platform,
        safeQuery.client_type,
        safeQuery.clientType,
        safeQuery.platform,
        normalizedHeaders['x-client-type'],
        normalizedHeaders['x-platform'],
    ];

    for (const candidate of candidates) {
        const resolved = normalizeClientType(candidate);
        if (resolved) {
            return resolved;
        }
    }

    return normalizeClientType(defaultType) || DEFAULT_CLIENT_TYPE;
}

function parseFiniteNumber(raw) {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw : null;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) {
            return null;
        }
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

function parseTimestampMs(raw) {
    const numeric = parseFiniteNumber(raw);
    if (numeric !== null) {
        return numeric > 0 ? numeric : null;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) {
            return null;
        }
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }
    return null;
}

/**
 * Defensive validation and whitelisting of mobile location payload.
 * Returns undefined for non-mobile clients or malformed/out-of-range coordinates.
 */
export function sanitizeLocation(rawLocation, clientType = DEFAULT_CLIENT_TYPE) {
    if (normalizeClientType(clientType) !== 'mobile') {
        return undefined;
    }

    if (!rawLocation || typeof rawLocation !== 'object' || Array.isArray(rawLocation)) {
        return undefined;
    }

    const latitude = parseFiniteNumber(rawLocation.latitude);
    const longitude = parseFiniteNumber(rawLocation.longitude);

    if (
        latitude === null ||
        longitude === null ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180
    ) {
        return undefined;
    }

    const sanitized = {
        latitude,
        longitude,
    };

    const accuracy = parseFiniteNumber(rawLocation.accuracy);
    if (accuracy !== null && accuracy >= 0) {
        sanitized.accuracy = accuracy;
    }

    const timestamp = parseTimestampMs(rawLocation.timestamp);
    if (timestamp !== null) {
        sanitized.timestamp = timestamp;
    }

    return sanitized;
}

export function resolveSocketClientType(socket, payload = {}) {
    return resolveClientTypeFromSources({
        payload,
        handshakeAuth: socket?.handshake?.auth,
        handshakeQuery: socket?.handshake?.query,
        headers: socket?.handshake?.headers || socket?.request?.headers,
    });
}

export function resolveSocketClientContext(socket, payload = {}) {
    const clientType = resolveSocketClientType(socket, payload);
    const location = sanitizeLocation(payload?.location, clientType);
    return { clientType, location };
}

export function resolveHttpClientType(req) {
    return resolveClientTypeFromSources({
        payload: req?.body,
        handshakeQuery: req?.query,
        headers: req?.headers,
    });
}

export function resolveHttpClientContext(req) {
    const clientType = resolveHttpClientType(req);
    const location = sanitizeLocation(req?.body?.location, clientType);
    return { clientType, location };
}

/**
 * Extract nearby_assets metadata from AI Engine stream or ask payloads.
 */
export function extractNearbyAssets(eventData) {
    if (!eventData || typeof eventData !== 'object') {
        return undefined;
    }

    if (eventData.nearby_assets !== undefined && eventData.nearby_assets !== null) {
        return eventData.nearby_assets;
    }

    if (eventData.metadata?.nearby_assets !== undefined && eventData.metadata?.nearby_assets !== null) {
        return eventData.metadata.nearby_assets;
    }

    if (eventData.meta?.nearby_assets !== undefined && eventData.meta?.nearby_assets !== null) {
        return eventData.meta.nearby_assets;
    }

    if (String(eventData.type || '').toLowerCase() === 'nearby_assets') {
        for (const key of ['assets', 'items', 'data']) {
            if (eventData[key] !== undefined && eventData[key] !== null) {
                return eventData[key];
            }
        }
    }

    return undefined;
}
