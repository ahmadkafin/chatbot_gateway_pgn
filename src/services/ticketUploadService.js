import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import multer from 'multer';
import redisClient from '../config/redis.js';
import { getHttpIdentity } from '../utils/identity.js';
import { GatewayError, normalizeGatewayError } from '../utils/gatewayError.js';
import { logInfo, logWarn, logError } from '../utils/logger.js';

export const MAX_UPLOAD_FILES = 25;
export const MAX_UPLOAD_FILE_SIZE_BYTES = 52_428_800; // 50 MB
export const DEFAULT_UPLOAD_TTL_MS = 60 * 60 * 1000; // 60 menit
export const DEFAULT_CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 menit

export const ALLOWED_UPLOAD_EXTENSIONS = new Set([
    'pdf',
    'pptx',
    'docx',
    'xlsx',
    'xls',
    'csv',
    'shp',
    'kml',
    'kmz',
    'zip',
    'dwg',
]);

export const FILE_ID_REGEX = /^tmp_[a-f0-9]{8,32}$/;

const ALLOWED_UPLOAD_FIELDS = new Set(['files', 'attachments', 'file', 'attachment']);

const ALLOWED_EXT_LIST_LABEL = Array.from(ALLOWED_UPLOAD_EXTENSIONS).join(', ');

export function isValidFileId(fileId) {
    return typeof fileId === 'string' && FILE_ID_REGEX.test(fileId);
}

export function sanitizeOriginalFilename(originalname) {
    const base = path.basename(String(originalname || ''));
    const cleaned = base
        .replace(/[\0/\\]/g, '')
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1f\x7f]/g, '')
        .trim();
    return cleaned || 'attachment';
}

export function extractNormalizedExtension(filename) {
    const clean = sanitizeOriginalFilename(filename);
    return path.extname(clean).toLowerCase().replace(/^\./, '');
}

export function isAllowedExtension(filename) {
    const ext = extractNormalizedExtension(filename);
    return ext.length > 0 && ALLOWED_UPLOAD_EXTENSIONS.has(ext);
}

async function unlinkIfExists(targetPath) {
    if (!targetPath) return;
    try {
        await fs.promises.unlink(targetPath);
    } catch (err) {
        if (err?.code !== 'ENOENT') {
            logWarn('TicketUploadService', 'Gagal menghapus file sementara', {
                filepath: targetPath,
                error: err.message,
            });
        }
    }
}

export class TicketUploadService {
    constructor({
        tempDir,
        ttlMs,
        cleanupIntervalMs,
        redis,
        redisPrefix = 'chatbot:ticket_upload',
        maxFileSizeBytes = MAX_UPLOAD_FILE_SIZE_BYTES,
        maxFiles = MAX_UPLOAD_FILES,
        autoStartCleanup = true,
    } = {}) {
        this.tempDir = path.resolve(
            tempDir || process.env.TICKET_UPLOAD_TEMP_DIR || path.join(os.tmpdir(), 'ulfa-ticket-uploads')
        );
        this.ttlMs = Number(ttlMs || process.env.TICKET_UPLOAD_TTL_MS) || DEFAULT_UPLOAD_TTL_MS;
        this.cleanupIntervalMs = Number(cleanupIntervalMs) || DEFAULT_CLEANUP_INTERVAL_MS;
        this.redis = redis !== undefined ? redis : redisClient;
        this.redisPrefix = redisPrefix;
        this.maxFileSizeBytes = Number(maxFileSizeBytes) || MAX_UPLOAD_FILE_SIZE_BYTES;
        this.maxFiles = Number(maxFiles) || MAX_UPLOAD_FILES;
        this.memoryMap = new Map();
        this.cleanupTimer = null;

        fs.mkdirSync(this.tempDir, { recursive: true });

        if (autoStartCleanup) {
            this.startCleanupTimer();
        }
    }

    startCleanupTimer() {
        if (this.cleanupTimer) return;
        this.cleanupTimer = setInterval(() => {
            void this.cleanupExpired().catch((err) => {
                logError('TicketUploadService', 'Auto-cleanup temp upload gagal', {
                    error: err.message,
                });
            });
        }, this.cleanupIntervalMs);
        if (typeof this.cleanupTimer.unref === 'function') {
            this.cleanupTimer.unref();
        }
    }

    stopCleanupTimer() {
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer);
            this.cleanupTimer = null;
        }
    }

    _getRedisKey(fileId) {
        return `${this.redisPrefix}:${fileId}`;
    }

    _isRedisReady() {
        return Boolean(this.redis && this.redis.isOpen);
    }

    generateFileId() {
        return `tmp_${crypto.randomBytes(8).toString('hex')}`;
    }

    _isInsideTempDir(candidatePath) {
        if (typeof candidatePath !== 'string' || !candidatePath) return false;
        const resolved = path.resolve(candidatePath);
        const prefix = this.tempDir.endsWith(path.sep)
            ? this.tempDir
            : `${this.tempDir}${path.sep}`;
        return resolved.startsWith(prefix);
    }

    _resolveSafeFilePath(storedFilename) {
        const cleanName = path.basename(String(storedFilename || ''));
        if (!cleanName || cleanName === '.' || cleanName === '..') {
            throw new GatewayError('INVALID_FILE_ID', 400, 'Nama file sementara tidak valid.');
        }
        const resolved = path.resolve(this.tempDir, cleanName);
        if (!this._isInsideTempDir(resolved)) {
            throw new GatewayError('INVALID_FILE_ID', 400, 'Path file sementara tidak valid.');
        }
        return resolved;
    }

    _metaFilePath(fileId) {
        if (!isValidFileId(fileId)) {
            throw new GatewayError('INVALID_FILE_ID', 400, 'Format file_id tidak valid.');
        }
        return this._resolveSafeFilePath(`${fileId}.meta.json`);
    }

    async registerUploadedFile({
        fileId,
        userId,
        sessionId = null,
        filepath,
        originalFilename,
        size,
        mimeType,
    }) {
        if (!userId) {
            throw new GatewayError('UNAUTHORIZED', 401, 'Identitas pengguna tidak ditemukan.');
        }
        if (!isValidFileId(fileId)) {
            throw new GatewayError('INVALID_FILE_ID', 400, 'Format file_id tidak valid.');
        }

        const cleanFilename = sanitizeOriginalFilename(originalFilename);
        if (!isAllowedExtension(cleanFilename)) {
            throw new GatewayError(
                'INVALID_FILE_TYPE',
                400,
                `Ekstensi file tidak diizinkan. Gunakan: ${ALLOWED_EXT_LIST_LABEL}.`
            );
        }

        const numericSize = Number(size);
        if (!Number.isFinite(numericSize) || numericSize < 0) {
            throw new GatewayError('INVALID_PAYLOAD', 400, 'Ukuran file tidak valid.');
        }
        if (numericSize > this.maxFileSizeBytes) {
            throw new GatewayError(
                'FILE_TOO_LARGE',
                413,
                `Ukuran file melebihi batas maksimal ${Math.round(this.maxFileSizeBytes / (1024 * 1024))} MB.`
            );
        }

        const resolvedPath = path.resolve(filepath);
        if (!this._isInsideTempDir(resolvedPath)) {
            throw new GatewayError('INVALID_FILE_ID', 400, 'Lokasi penyimpanan file tidak valid.');
        }

        const record = {
            file_id: fileId,
            user_id: String(userId),
            session_id: sessionId ? String(sessionId) : null,
            filepath: resolvedPath,
            filename: cleanFilename,
            size: numericSize,
            mime_type: String(mimeType || 'application/octet-stream'),
            created_at: Date.now(),
        };

        this.memoryMap.set(fileId, record);

        const metaPath = this._metaFilePath(fileId);
        await fs.promises.writeFile(metaPath, JSON.stringify(record), 'utf8');

        if (this._isRedisReady()) {
            try {
                const ttlSec = Math.max(1, Math.ceil(this.ttlMs / 1000));
                await this.redis.set(this._getRedisKey(fileId), JSON.stringify(record), {
                    EX: ttlSec,
                });
            } catch (err) {
                logWarn('TicketUploadService', 'Gagal menyimpan metadata upload ke Redis', {
                    file_id: fileId,
                    error: err.message,
                });
            }
        }

        return {
            file_id: record.file_id,
            filename: record.filename,
            size: record.size,
            mime_type: record.mime_type,
        };
    }

    async _loadMetadata(fileId) {
        if (!isValidFileId(fileId)) {
            return null;
        }

        const cached = this.memoryMap.get(fileId);
        if (cached) {
            return cached;
        }

        if (this._isRedisReady()) {
            try {
                const raw = await this.redis.get(this._getRedisKey(fileId));
                if (raw) {
                    return JSON.parse(raw);
                }
            } catch (err) {
                logWarn('TicketUploadService', 'Gagal membaca metadata upload dari Redis', {
                    file_id: fileId,
                    error: err.message,
                });
            }
        }

        const metaPath = this._metaFilePath(fileId);
        try {
            const raw = await fs.promises.readFile(metaPath, 'utf8');
            return JSON.parse(raw);
        } catch (err) {
            if (err?.code !== 'ENOENT') {
                logWarn('TicketUploadService', 'Gagal membaca metadata sidecar upload', {
                    file_id: fileId,
                    error: err.message,
                });
            }
            return null;
        }
    }

    async getFileRecord(fileId) {
        if (!isValidFileId(fileId)) {
            return null;
        }

        const record = await this._loadMetadata(fileId);
        if (!record) {
            return null;
        }

        const createdAt = Number(record.created_at);
        if (!Number.isFinite(createdAt) || Date.now() - createdAt > this.ttlMs) {
            await this.deleteFile(fileId, record.filepath);
            return null;
        }

        if (!this._isInsideTempDir(record.filepath)) {
            await this.deleteFile(fileId);
            return null;
        }

        try {
            const stat = await fs.promises.stat(record.filepath);
            if (!stat.isFile()) {
                await this.deleteFile(fileId, record.filepath);
                return null;
            }
        } catch (err) {
            if (err?.code === 'ENOENT') {
                await this.deleteFile(fileId);
                return null;
            }
            throw err;
        }

        this.memoryMap.set(fileId, record);
        return record;
    }

    async getOwnedFile(fileId, userId) {
        if (!isValidFileId(fileId)) {
            throw new GatewayError('INVALID_FILE_ID', 400, 'Format file_id tidak valid.');
        }

        const record = await this.getFileRecord(fileId);
        if (!record) {
            throw new GatewayError(
                'TEMP_FILE_NOT_FOUND',
                404,
                `File sementara (${fileId}) tidak ditemukan atau sudah kedaluwarsa.`
            );
        }

        if (!userId || String(record.user_id) !== String(userId)) {
            throw new GatewayError(
                'FORBIDDEN',
                403,
                'Anda tidak memiliki akses ke file lampiran tersebut.'
            );
        }

        return record;
    }

    async deleteFile(fileId, knownFilepath = null) {
        const cached = this.memoryMap.get(fileId);
        this.memoryMap.delete(fileId);

        let targetFilepath = knownFilepath || cached?.filepath || null;
        let metaPath = null;

        if (isValidFileId(fileId)) {
            metaPath = this._metaFilePath(fileId);
            if (!targetFilepath) {
                try {
                    const raw = await fs.promises.readFile(metaPath, 'utf8');
                    const parsed = JSON.parse(raw);
                    if (parsed?.filepath) {
                        targetFilepath = parsed.filepath;
                    }
                } catch {
                    // ignore missing sidecar
                }
            }
        }

        if (targetFilepath && this._isInsideTempDir(targetFilepath)) {
            await unlinkIfExists(targetFilepath);
        }
        if (metaPath) {
            await unlinkIfExists(metaPath);
        }

        if (isValidFileId(fileId) && this._isRedisReady()) {
            try {
                await this.redis.del(this._getRedisKey(fileId));
            } catch (err) {
                logWarn('TicketUploadService', 'Gagal menghapus metadata upload dari Redis', {
                    file_id: fileId,
                    error: err.message,
                });
            }
        }
    }

    async deleteFiles(fileIds = []) {
        if (!Array.isArray(fileIds)) return;
        const unique = Array.from(new Set(fileIds.filter(Boolean)));
        await Promise.all(unique.map((fileId) => this.deleteFile(fileId)));
    }

    async cleanupExpired(nowMs = Date.now()) {
        let removedCount = 0;

        for (const [fileId, record] of Array.from(this.memoryMap.entries())) {
            const createdAt = Number(record?.created_at);
            if (!Number.isFinite(createdAt) || nowMs - createdAt > this.ttlMs) {
                await this.deleteFile(fileId, record?.filepath);
                removedCount += 1;
            }
        }

        let entries = [];
        try {
            entries = await fs.promises.readdir(this.tempDir);
        } catch (err) {
            if (err?.code === 'ENOENT') {
                return removedCount;
            }
            throw err;
        }

        const referencedFiles = new Set();

        for (const entry of entries) {
            if (!entry.endsWith('.meta.json')) continue;
            const fileId = entry.slice(0, -'.meta.json'.length);
            if (!isValidFileId(fileId)) continue;

            const metaPath = this._metaFilePath(fileId);
            try {
                const raw = await fs.promises.readFile(metaPath, 'utf8');
                const record = JSON.parse(raw);
                const createdAt = Number(record?.created_at);
                if (!Number.isFinite(createdAt) || nowMs - createdAt > this.ttlMs) {
                    await this.deleteFile(fileId, record?.filepath);
                    removedCount += 1;
                } else if (record?.filepath) {
                    referencedFiles.add(path.basename(record.filepath));
                    referencedFiles.add(entry);
                }
            } catch {
                await this.deleteFile(fileId);
                removedCount += 1;
            }
        }

        // Bersihkan orphan binary file tanpa metadata yang sudah melewati TTL
        for (const entry of entries) {
            if (entry.endsWith('.meta.json') || referencedFiles.has(entry)) continue;
            const fullPath = path.resolve(this.tempDir, entry);
            if (!this._isInsideTempDir(fullPath)) continue;
            try {
                const stat = await fs.promises.stat(fullPath);
                if (stat.isFile() && nowMs - stat.mtimeMs > this.ttlMs) {
                    await unlinkIfExists(fullPath);
                    removedCount += 1;
                }
            } catch {
                // ignore races
            }
        }

        if (removedCount > 0) {
            logInfo('TicketUploadService', 'Auto-cleanup menghapus file sementara kedaluwarsa', {
                removed_count: removedCount,
            });
        }

        return removedCount;
    }
}

export function createTicketUploadMiddleware({ uploadService = ticketUploadService } = {}) {
    const storage = multer.diskStorage({
        destination: (_req, _file, cb) => {
            fs.mkdir(uploadService.tempDir, { recursive: true }, (err) => {
                cb(err || null, uploadService.tempDir);
            });
        },
        filename: (_req, file, cb) => {
            try {
                const fileId = uploadService.generateFileId();
                const ext = extractNormalizedExtension(file.originalname);
                file._generatedFileId = fileId;
                cb(null, ext ? `${fileId}.${ext}` : fileId);
            } catch (err) {
                cb(err);
            }
        },
    });

    const upload = multer({
        storage,
        limits: {
            files: uploadService.maxFiles,
            fileSize: uploadService.maxFileSizeBytes,
        },
        fileFilter: (_req, file, cb) => {
            if (!ALLOWED_UPLOAD_FIELDS.has(file.fieldname)) {
                return cb(
                    new GatewayError(
                        'INVALID_UPLOAD_FIELD',
                        400,
                        `Field upload "${file.fieldname}" tidak didukung. Gunakan field "files" atau "attachments".`
                    )
                );
            }

            if (!isAllowedExtension(file.originalname)) {
                return cb(
                    new GatewayError(
                        'INVALID_FILE_TYPE',
                        400,
                        `Ekstensi file tidak diizinkan. Gunakan: ${ALLOWED_EXT_LIST_LABEL}.`
                    )
                );
            }

            return cb(null, true);
        },
    }).any();

    return async (req, res, next) => {
        upload(req, res, async (err) => {
            const uploadedFiles = Array.isArray(req.files) ? req.files : [];

            const cleanupBatch = async () => {
                await Promise.all(
                    uploadedFiles.map(async (f) => {
                        if (f?.path && uploadService._isInsideTempDir(f.path)) {
                            await unlinkIfExists(f.path);
                        }
                    })
                );
            };

            if (err) {
                await cleanupBatch();

                if (err instanceof multer.MulterError) {
                    if (err.code === 'LIMIT_FILE_SIZE') {
                        const maxMb = Math.round(uploadService.maxFileSizeBytes / (1024 * 1024));
                        return res.status(413).json({
                            success: false,
                            code: 'FILE_TOO_LARGE',
                            message: `Ukuran file melebihi batas maksimal ${maxMb} MB.`,
                        });
                    }
                    if (err.code === 'LIMIT_FILE_COUNT') {
                        return res.status(400).json({
                            success: false,
                            code: 'TOO_MANY_FILES',
                            message: `Maksimal ${uploadService.maxFiles} file dalam satu unggahan.`,
                        });
                    }
                    return res.status(400).json({
                        success: false,
                        code: 'UPLOAD_ERROR',
                        message: err.message || 'Gagal memproses unggahan file.',
                    });
                }

                const gwErr = normalizeGatewayError(err);
                return res.status(gwErr.statusCode).json({
                    success: false,
                    code: gwErr.code,
                    message: gwErr.message,
                });
            }

            if (uploadedFiles.length === 0) {
                return res.status(400).json({
                    success: false,
                    code: 'NO_FILES_UPLOADED',
                    message: 'Tidak ada file yang diunggah.',
                });
            }

            const registeredIds = [];
            try {
                const identity = getHttpIdentity(req);
                const sessionId =
                    req.body?.conversation_id ||
                    req.body?.session_id ||
                    req.query?.conversation_id ||
                    req.query?.session_id ||
                    req.sessionId ||
                    null;

                const attachments = [];
                for (const file of uploadedFiles) {
                    const fileId = file._generatedFileId || uploadService.generateFileId();
                    const attachment = await uploadService.registerUploadedFile({
                        fileId,
                        userId: identity.userId,
                        sessionId,
                        filepath: file.path,
                        originalFilename: file.originalname,
                        size: file.size,
                        mimeType: file.mimetype,
                    });
                    registeredIds.push(fileId);
                    attachments.push(attachment);
                }

                req.uploadedAttachments = attachments;
                return next();
            } catch (regErr) {
                await cleanupBatch();
                if (registeredIds.length > 0) {
                    await uploadService.deleteFiles(registeredIds);
                }
                const gwErr = normalizeGatewayError(regErr);
                return res.status(gwErr.statusCode).json({
                    success: false,
                    code: gwErr.code,
                    message: gwErr.message,
                });
            }
        });
    };
}

const ticketUploadService = new TicketUploadService();
export default ticketUploadService;
