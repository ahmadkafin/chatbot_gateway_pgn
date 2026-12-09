export class GatewayError extends Error {
    constructor(code, statusCode = 400, message = code, details = null) {
        super(message);
        this.name = 'GatewayError';
        this.code = code;
        this.statusCode = statusCode;
        this.details = details;
    }

    toPayload(conversationId = null) {
        return {
            conversation_id: conversationId ?? this.details?.conversation_id ?? null,
            code: this.code,
            message: this.message,
            ...(this.details ? { details: this.details } : {}),
            timestamp: new Date().toISOString(),
        };
    }
}

export function normalizeGatewayError(err, fallbackMessage = 'Terjadi kesalahan pada server') {
    if (err instanceof GatewayError) {
        return err;
    }
    return new GatewayError(
        'INTERNAL_ERROR',
        500,
        err?.message || fallbackMessage
    );
}
