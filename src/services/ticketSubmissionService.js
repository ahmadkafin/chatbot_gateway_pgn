import fs from 'node:fs';
import axios from 'axios';
import FormData from 'form-data';
import defaultTicketUploadService from './ticketUploadService.js';
import { GatewayError } from '../utils/gatewayError.js';
import { logInfo, logWarn, logError } from '../utils/logger.js';

export const ALLOWED_DIGIO_TICKET_PREFIX = '/diigioapi/p/ticketmgmt/tickets/create/';
export const DEFAULT_DIGIO_SUBMIT_TIMEOUT_MS = 120_000;

const REQUEST_TYPE_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

const TICKET_ID_KEYS = [
    'ticketNumber',
    'ticket_number',
    'ticketNo',
    'ticket_no',
    'noTicket',
    'no_ticket',
    'ticketId',
    'ticket_id',
    'code',
    'id',
];

export function validateAndBuildDigioUrl(endpoint, rawBaseUrl) {
    if (typeof endpoint !== 'string') {
        throw new GatewayError('INVALID_SUBMISSION_ENDPOINT', 400, 'Endpoint tiket DIGIO tidak valid.');
    }

    const cleanEndpoint = endpoint.trim();
    if (
        !cleanEndpoint ||
        cleanEndpoint.includes('..') ||
        cleanEndpoint.includes('\\') ||
        cleanEndpoint.includes('//') ||
        cleanEndpoint.includes('?') ||
        cleanEndpoint.includes('#') ||
        /\s/.test(cleanEndpoint) ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanEndpoint)
    ) {
        throw new GatewayError('INVALID_SUBMISSION_ENDPOINT', 400, 'Endpoint tiket DIGIO tidak diizinkan.');
    }

    if (!cleanEndpoint.startsWith(ALLOWED_DIGIO_TICKET_PREFIX)) {
        throw new GatewayError(
            'INVALID_SUBMISSION_ENDPOINT',
            400,
            `Endpoint tiket harus diawali dengan ${ALLOWED_DIGIO_TICKET_PREFIX}.`
        );
    }

    const requestType = cleanEndpoint.slice(ALLOWED_DIGIO_TICKET_PREFIX.length);
    if (!REQUEST_TYPE_REGEX.test(requestType)) {
        throw new GatewayError(
            'INVALID_SUBMISSION_ENDPOINT',
            400,
            'requestType pada endpoint tiket DIGIO tidak valid.'
        );
    }

    const configuredBase = String(
        rawBaseUrl ?? process.env.DIGIO_API_BASE_URL ?? process.env.DIGIO_BASE_URL ?? ''
    ).trim();

    if (!configuredBase) {
        throw new GatewayError(
            'DIGIO_CONFIG_MISSING',
            500,
            'Konfigurasi DIGIO_API_BASE_URL belum diatur pada gateway.'
        );
    }

    let parsedBase;
    try {
        parsedBase = new URL(configuredBase);
    } catch {
        throw new GatewayError(
            'DIGIO_CONFIG_MISSING',
            500,
            'Format DIGIO_API_BASE_URL tidak valid.'
        );
    }

    if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
        throw new GatewayError(
            'DIGIO_CONFIG_MISSING',
            500,
            'Protokol DIGIO_API_BASE_URL harus http atau https.'
        );
    }

    let basePath = parsedBase.pathname.replace(/\/+$/, '');
    if (basePath.endsWith('/diigioapi')) {
        basePath = basePath.slice(0, -'/diigioapi'.length);
    }

    return `${parsedBase.origin}${basePath}${ALLOWED_DIGIO_TICKET_PREFIX}${requestType}`;
}

export function extractDigioTicketId(responseData) {
    if (!responseData || typeof responseData !== 'object') {
        return null;
    }

    const containers = [
        responseData,
        responseData.data,
        responseData.result,
        responseData.ticket,
        responseData.payload,
    ].filter((obj) => obj && typeof obj === 'object' && !Array.isArray(obj));

    for (const container of containers) {
        for (const key of TICKET_ID_KEYS) {
            const val = container[key];
            if (typeof val === 'string' && val.trim().length > 0) {
                return val.trim();
            }
            if (typeof val === 'number' && Number.isFinite(val)) {
                return String(val);
            }
        }
    }

    return null;
}

function normalizeSubmissionAttachments(submission = {}) {
    if (Array.isArray(submission?.attachments) && submission.attachments.length > 0) {
        return submission.attachments;
    }
    if (submission?.attachment && typeof submission.attachment === 'object') {
        return [submission.attachment];
    }
    if (Array.isArray(submission?.file_ids) && submission.file_ids.length > 0) {
        return submission.file_ids.map((fileId) => ({ file_id: fileId }));
    }
    if (typeof submission?.file_id === 'string' && submission.file_id.trim().length > 0) {
        return [{ file_id: submission.file_id.trim() }];
    }
    return [];
}

function extractResponseErrorMessage(data, statusCode) {
    if (typeof data === 'string' && data.trim().length > 0) {
        return data.trim().slice(0, 300);
    }
    if (data && typeof data === 'object') {
        for (const key of ['message', 'error', 'detail', 'msg']) {
            const val = data[key];
            if (typeof val === 'string' && val.trim().length > 0) {
                return val.trim();
            }
            if (val && typeof val === 'object' && typeof val.message === 'string' && val.message.trim()) {
                return val.message.trim();
            }
        }
    }
    return `Server MONA mengembalikan status HTTP ${statusCode}.`;
}

function buildFailureResult({ statusCode = null, errorMessage }) {
    const statusLabel = statusCode ? ` (HTTP ${statusCode})` : '';
    return {
        ok: false,
        submissionResult: {
            success: false,
            status_code: statusCode,
            error: errorMessage,
        },
        appendMessage: `\n\n❌ **Pengiriman tiket ke MONA gagal${statusLabel}:** ${errorMessage}\n\nData draft dan file lampiran Anda masih tersimpan. Silakan ketik **"kirim ulang"** untuk mencoba lagi atau **"ubah"** untuk memperbaiki data tanpa mengisi ulang dari awal.`,
    };
}

export class TicketSubmissionService {
    constructor({
        uploadService = defaultTicketUploadService,
        httpClient = axios,
        baseUrl,
        timeoutMs,
    } = {}) {
        this.uploadService = uploadService;
        this.httpClient = httpClient;
        this.baseUrl = baseUrl;
        this.timeoutMs =
            Number(timeoutMs || process.env.DIGIO_SUBMIT_TIMEOUT_MS) ||
            DEFAULT_DIGIO_SUBMIT_TIMEOUT_MS;
    }

    async executeSubmission({ submission, userId, cookieHeader = '' }) {
        const openedStreams = [];

        try {
            const method = String(submission?.method || 'POST').trim().toUpperCase();
            if (method !== 'POST') {
                throw new GatewayError(
                    'INVALID_SUBMISSION_METHOD',
                    400,
                    `Metode HTTP "${method}" tidak diizinkan untuk pengiriman tiket.`
                );
            }

            const targetUrl = validateAndBuildDigioUrl(submission?.endpoint, this.baseUrl);
            const attachmentInputs = normalizeSubmissionAttachments(submission);

            // Verifikasi seluruh file ada dan dimiliki user sebelum membuat stream / mengirim request
            const verifiedFiles = [];
            for (const att of attachmentInputs) {
                const record = await this.uploadService.getOwnedFile(att?.file_id, userId);
                verifiedFiles.push({ att, record });
            }

            const form = new FormData();
            const formFields =
                submission?.form_fields && typeof submission.form_fields === 'object'
                    ? submission.form_fields
                    : {};

            for (const [key, value] of Object.entries(formFields)) {
                if (value === undefined || value === null) continue;
                if (typeof value === 'object') {
                    form.append(key, JSON.stringify(value));
                } else {
                    form.append(key, String(value));
                }
            }

            const fileField =
                (typeof submission?.file_field === 'string' && submission.file_field.trim()) ||
                'attachments';

            for (const { att, record } of verifiedFiles) {
                const stream = fs.createReadStream(record.filepath);
                openedStreams.push(stream);
                form.append(fileField, stream, {
                    filename: att?.filename || record.filename,
                    contentType: att?.mime_type || record.mime_type || 'application/octet-stream',
                    knownLength: record.size,
                });
            }

            const headers = {
                ...form.getHeaders(),
                ...(typeof cookieHeader === 'string' && cookieHeader.trim().length > 0
                    ? { Cookie: cookieHeader.trim() }
                    : {}),
            };

            logInfo('TicketSubmissionService', 'Mengirim tiket MONA ke DIGIO', {
                url: targetUrl,
                user_id: userId,
                request_type: submission?.request_type || null,
                file_count: verifiedFiles.length,
                has_cookie: Boolean(headers.Cookie),
            });

            const res = await this.httpClient.request({
                method: 'POST',
                url: targetUrl,
                data: form,
                headers,
                maxBodyLength: Infinity,
                maxContentLength: Infinity,
                timeout: this.timeoutMs,
                validateStatus: () => true,
            });

            if (res.status >= 200 && res.status < 300) {
                const submittedFileIds = verifiedFiles.map((item) => item.record.file_id);
                await this.uploadService.deleteFiles(submittedFileIds);

                const ticketId = extractDigioTicketId(res.data);
                logInfo('TicketSubmissionService', 'Tiket MONA berhasil dikirim ke DIGIO', {
                    url: targetUrl,
                    user_id: userId,
                    status_code: res.status,
                    ticket_id: ticketId,
                    deleted_files: submittedFileIds.length,
                });

                return {
                    ok: true,
                    submissionResult: {
                        success: true,
                        status_code: res.status,
                        ...(ticketId ? { ticket_id: ticketId } : {}),
                        data: res.data,
                    },
                    appendMessage: `\n\n✅ **Tiket berhasil dikirim ke MONA**${ticketId ? ` (Nomor Tiket: **${ticketId}**)` : ''}.`,
                };
            }

            const errorMessage = extractResponseErrorMessage(res.data, res.status);
            logWarn('TicketSubmissionService', 'Pengiriman tiket MONA ditolak oleh DIGIO', {
                url: targetUrl,
                user_id: userId,
                status_code: res.status,
                error: errorMessage,
            });

            return buildFailureResult({
                statusCode: res.status,
                errorMessage,
            });
        } catch (err) {
            for (const stream of openedStreams) {
                if (!stream.destroyed) {
                    stream.destroy();
                }
            }

            if (err instanceof GatewayError) {
                logWarn('TicketSubmissionService', 'Validasi pengiriman tiket MONA gagal', {
                    user_id: userId,
                    code: err.code,
                    status_code: err.statusCode,
                    error: err.message,
                });
                return buildFailureResult({
                    statusCode: err.statusCode,
                    errorMessage: err.message,
                });
            }

            const isTimeout = err?.code === 'ECONNABORTED' || /timeout/i.test(err?.message || '');
            const errorMessage = isTimeout
                ? 'Waktu koneksi ke server MONA habis (timeout).'
                : err?.message || 'Terjadi kesalahan saat menghubungi server MONA.';
            const statusCode = err?.response?.status ?? null;

            logError('TicketSubmissionService', 'Error saat mengirim tiket MONA ke DIGIO', {
                user_id: userId,
                status_code: statusCode,
                timeout: isTimeout,
                error: errorMessage,
            });

            return buildFailureResult({
                statusCode,
                errorMessage,
            });
        }
    }
}

const ticketSubmissionService = new TicketSubmissionService();
export default ticketSubmissionService;
