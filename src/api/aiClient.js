import 'dotenv/config';
import axios from 'axios';
import { logInfo, logError } from '../utils/logger.js';

const pythonEngineUrl = process.env.PYTHON_ENGINE_URL;

export function parseSseChunkBuffer(buffer, onData, flushAll = false) {
    if (!buffer) return '';

    const parts = buffer.split(/\r?\n\r?\n/);
    const remaining = flushAll ? '' : (parts.pop() ?? '');

    for (const block of parts) {
        const trimmedBlock = block.trim();
        if (!trimmedBlock) continue;

        const dataLines = [];
        for (const line of trimmedBlock.split(/\r?\n/)) {
            if (line.startsWith('data:')) {
                dataLines.push(line.replace(/^data:\s?/, ''));
            }
        }

        if (dataLines.length === 0) continue;

        const payloadStr = dataLines.join('\n').trim();
        if (!payloadStr || payloadStr === '[DONE]') continue;

        try {
            const eventData = JSON.parse(payloadStr);
            onData(eventData);
        } catch (err) {
            logError('AiEngine', 'Error parsing SSE JSON payload', {
                error: err.message,
                payload_preview: payloadStr.slice(0, 120),
            });
        }
    }

    return remaining;
}

/**
 * This class responsibility is to communicate with AI Engine
 * There's several method on this class.
 * each class throw an error.
 */
class AiEngine {
    async ask(q) {
        try {
            const response = await axios.post(`${pythonEngineUrl}/api/chat/ask`, {
                question: q,
            });
            return response;
        } catch (e) {
            logError('AiEngine', 'AI Engine /ask error', {
                error: e.message,
                response_data: e.response?.data,
            });
            throw new Error('Gagal ambil data dari AI Engine');
        }
    }

    async askStream(q, name, conversationId, role, onData) {
        try {
            logInfo('AiEngine', 'Memanggil AI Engine /stream', {
                conversation_id: conversationId,
                user_role: role,
                name,
            });

            const response = await fetch(`${pythonEngineUrl}/api/chat/stream`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    question: q,
                    name,
                    session_id: conversationId,
                    user_role: role,
                }),
            });

            if (!response.ok) {
                const errBody = await response.text().catch(() => '');
                throw new Error(
                    `AI Engine HTTP ${response.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`
                );
            }

            if (!response.body) {
                throw new Error('No response body');
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                buffer = parseSseChunkBuffer(buffer, onData, false);
            }

            buffer += decoder.decode();
            parseSseChunkBuffer(buffer, onData, true);
        } catch (e) {
            logError('AiEngine', 'AI Engine Stream Error', {
                conversation_id: conversationId,
                error: e.message,
            });
            throw new Error('Gagal ambil stream data dari AI Engine');
        }
    }
}

const aiEngine = new AiEngine();
export default aiEngine;
