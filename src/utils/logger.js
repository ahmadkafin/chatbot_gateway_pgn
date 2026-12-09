function formatValue(val) {
    if (val === undefined || val === null) return null;
    if (Array.isArray(val)) return val.join(',');
    if (typeof val === 'object') {
        try {
            return JSON.stringify(val);
        } catch {
            return String(val);
        }
    }
    return String(val);
}

function formatContext(context = {}) {
    const entries = Object.entries(context)
        .map(([key, value]) => [key, formatValue(value)])
        .filter(([, value]) => value !== null && value !== '');

    if (entries.length === 0) return '';
    return entries.map(([key, value]) => `${key}=${value}`).join(' ');
}

function writeLog(level, scope, message, context = {}) {
    const timestamp = new Date().toISOString();
    const ctxStr = formatContext(context);
    const line = ctxStr
        ? `[${timestamp}] [${level}] [${scope}] ${message} | ${ctxStr}`
        : `[${timestamp}] [${level}] [${scope}] ${message}`;

    if (level === 'ERROR') {
        console.error(line);
    } else if (level === 'WARN') {
        console.warn(line);
    } else {
        console.log(line);
    }
}

export function logInfo(scope, message, context = {}) {
    writeLog('INFO', scope, message, context);
}

export function logWarn(scope, message, context = {}) {
    writeLog('WARN', scope, message, context);
}

export function logError(scope, message, context = {}) {
    writeLog('ERROR', scope, message, context);
}

export default {
    info: logInfo,
    warn: logWarn,
    error: logError,
};
