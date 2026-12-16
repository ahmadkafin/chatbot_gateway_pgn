import 'dotenv/config';
import { logInfo, logWarn } from '../utils/logger.js';

export function resolveReloadConfigUrl(env = process.env) {
    const rawBase = String(
        env?.ULFA_AI_BASE_URL || env?.ULFA_AI_URL || env?.PYTHON_ENGINE_URL || ''
    ).trim();
    if (!rawBase) {
        return null;
    }
    return `${rawBase.replace(/\/+$/, '')}/internal/reload-config`;
}

export function createAiConfigReloadNotifier({ fetchImpl = fetch, env = process.env } = {}) {
    return {
        async notifyReload(reason = 'config_updated', context = {}) {
            const url = resolveReloadConfigUrl(env);
            if (!url) {
                return { skipped: true, reason: 'missing_base_url' };
            }

            const timeoutMs = Number(env?.ULFA_AI_RELOAD_TIMEOUT_MS) || 5000;
            const secret = String(env?.ULFA_AI_INTERNAL_SECRET || '').trim();
            const headers = {
                'Content-Type': 'application/json',
            };
            if (secret) {
                headers['X-Internal-Secret'] = secret;
            }

            try {
                const response = await fetchImpl(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        reason,
                        ...context,
                        timestamp: new Date().toISOString(),
                    }),
                    signal: AbortSignal.timeout(timeoutMs),
                });

                if (!response.ok) {
                    const errBody = await response.text().catch(() => '');
                    logWarn('AiConfigReload', 'Webhook reload-config merespons non-2xx', {
                        url,
                        status: response.status,
                        reason,
                        body_preview: errBody.slice(0, 200),
                    });
                    return { ok: false, status: response.status };
                }

                const data =
                    typeof response.json === 'function'
                        ? await response.json().catch(() => null)
                        : null;

                logInfo('AiConfigReload', 'Berhasil memicu reload-config pada ulfa-ai', {
                    url,
                    status: response.status,
                    reason,
                    ...(data && typeof data === 'object'
                        ? {
                            source: data.source,
                            tables_count: data.tables_count,
                            roles_count: data.roles_count,
                            reloaded_at: data.reloaded_at,
                        }
                        : {}),
                });
                return {
                    ok: true,
                    status: response.status,
                    ...(data && typeof data === 'object' ? { data } : {}),
                };
            } catch (err) {
                logWarn('AiConfigReload', 'Gagal memanggil webhook reload-config (best-effort)', {
                    url,
                    reason,
                    error: err?.message || String(err),
                });
                return { ok: false, error: err?.message || String(err) };
            }
        },
    };
}

const aiConfigReloadNotifier = createAiConfigReloadNotifier();
export default aiConfigReloadNotifier;
