import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import FormData from 'form-data';
import axios from 'axios';
import chatRoutes from '../src/routes/chatRoutes.js';
import chatHandler from '../src/socket/chatHandler.js';
import { ChatController } from '../src/controllers/chatController.js';
import { ChatServices } from '../src/services/chatServices.js';
import { ConversationStore } from '../src/services/conversationStore.js';
import {
    TicketUploadService,
    createTicketUploadMiddleware,
    MAX_UPLOAD_FILE_SIZE_BYTES,
    isAllowedExtension,
    isValidFileId,
} from '../src/services/ticketUploadService.js';
import {
    TicketSubmissionService,
    validateAndBuildDigioUrl,
    extractDigioTicketId,
} from '../src/services/ticketSubmissionService.js';
import {
    createAuthHttp,
    isGuestSession,
    requireNonGuest,
    resolveForwardCookie,
} from '../src/middlewares/auth.js';
import { buildAskPayload, buildStreamPayload } from '../src/api/aiClient.js';
import { createConversationEmitters } from '../src/socket/emit/conversation.emit.js';

function createTempDir(prefix = 'ulfa-ticket-test-') {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockRedis(sessions = {}) {
    return {
        isOpen: false,
        async type(key) {
            return Object.prototype.hasOwnProperty.call(sessions, key) ? 'string' : 'none';
        },
        async get(key) {
            const val = sessions[key];
            if (val === undefined) return null;
            return typeof val === 'string' ? val : JSON.stringify(val);
        },
        async hGetAll() {
            return {};
        },
    };
}

function startHttpServer(app) {
    return new Promise((resolve) => {
        const server = http.createServer(app);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                baseUrl: `http://127.0.0.1:${addr.port}`,
                close: () => new Promise((res) => server.close(res)),
            });
        });
    });
}

function sendMultipartForm(url, form, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                method: 'POST',
                hostname: parsed.hostname,
                port: parsed.port,
                path: `${parsed.pathname}${parsed.search}`,
                headers: {
                    ...form.getHeaders(),
                    ...extraHeaders,
                },
            },
            (res) => {
                const chunks = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json = null;
                    try {
                        json = JSON.parse(text);
                    } catch {
                        // non-json body
                    }
                    resolve({
                        status: res.statusCode,
                        headers: res.headers,
                        text,
                        json,
                    });
                });
            }
        );
        req.on('error', reject);
        form.pipe(req);
    });
}

function createMockIO() {
    const connectionListeners = [];
    const roomsMap = new Map();
    let seqId = 1;

    function addSocketToRoom(room, socket) {
        if (!roomsMap.has(room)) {
            roomsMap.set(room, new Set());
        }
        roomsMap.get(room).add(socket);
        socket.rooms.add(room);
    }

    function removeSocketFromRoom(room, socket) {
        socket.rooms.delete(room);
        const members = roomsMap.get(room);
        if (members) {
            members.delete(socket);
            if (members.size === 0) {
                roomsMap.delete(room);
            }
        }
    }

    return {
        on(event, fn) {
            if (event === 'connection') {
                connectionListeners.push(fn);
            }
        },
        to(room) {
            return {
                emit(eventName, payload) {
                    const members = roomsMap.get(room);
                    if (!members) return;
                    for (const member of Array.from(members)) {
                        if (!member.disconnected) {
                            member.emit(eventName, payload);
                        }
                    }
                },
            };
        },
        connectSocket({
            userId,
            username = 'Tester',
            role = 'users',
            sessionId = `sess-${userId}`,
            cookie = '',
        } = {}) {
            const socketId = `sock-${seqId++}`;
            const handlers = new Map();
            const receivedEvents = [];
            const waiters = [];

            function notifyWaiters() {
                for (let i = waiters.length - 1; i >= 0; i--) {
                    const w = waiters[i];
                    const matchIdx = receivedEvents.findIndex(
                        (ev, idx) => idx >= w.fromIndex && w.predicate(ev)
                    );
                    if (matchIdx !== -1) {
                        waiters.splice(i, 1);
                        w.resolve(receivedEvents[matchIdx]);
                    }
                }
            }

            const socket = {
                id: socketId,
                disconnected: false,
                data: {},
                rooms: new Set([socketId]),
                request: {
                    headers: cookie ? { cookie } : {},
                },
                handshake: {
                    auth: {},
                    query: {},
                    headers: cookie ? { cookie } : {},
                    address: '127.0.0.1',
                },
                sessionId,
                session: {
                    usrgpUsrId: userId,
                    usersNames: username,
                    groupNames: role,
                },
                on(eventName, fn) {
                    if (!handlers.has(eventName)) {
                        handlers.set(eventName, []);
                    }
                    handlers.get(eventName).push(fn);
                },
                async join(room) {
                    if (!socket.disconnected) {
                        addSocketToRoom(room, socket);
                    }
                },
                async leave(room) {
                    removeSocketFromRoom(room, socket);
                },
                emit(eventName, data) {
                    receivedEvents.push({ event: eventName, data });
                    notifyWaiters();
                },
            };

            addSocketToRoom(socketId, socket);
            for (const listener of connectionListeners) {
                listener(socket);
            }

            return {
                socket,
                receivedEvents,
                send(eventName, payload) {
                    return new Promise((resolve) => {
                        const fns = handlers.get(eventName) || [];
                        if (fns.length === 0) return resolve(undefined);
                        for (const fn of fns) {
                            fn(payload, resolve);
                        }
                    });
                },
                waitForEvent(eventName, predicate = () => true, timeoutMs = 2000) {
                    const existing = receivedEvents.find(
                        (ev) => ev.event === eventName && predicate(ev.data)
                    );
                    if (existing) return Promise.resolve(existing);

                    return new Promise((resolve, reject) => {
                        const timer = setTimeout(() => {
                            reject(new Error(`Timeout menunggu event "${eventName}"`));
                        }, timeoutMs);
                        waiters.push({
                            fromIndex: 0,
                            predicate: (ev) => ev.event === eventName && predicate(ev.data),
                            resolve: (ev) => {
                                clearTimeout(timer);
                                resolve(ev);
                            },
                        });
                    });
                },
                async disconnect() {
                    socket.disconnected = true;
                    for (const room of Array.from(socket.rooms)) {
                        removeSocketFromRoom(room, socket);
                    }
                },
            };
        },
    };
}

function parseMultipartBody(req) {
    return new Promise((resolve, reject) => {
        const contentType = req.headers['content-type'] || '';
        const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
        if (!match) {
            return reject(new Error('Missing multipart boundary'));
        }
        const boundary = `--${match[1] || match[2]}`;
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const raw = Buffer.concat(chunks);
            const parts = raw.toString('latin1').split(boundary);
            const fields = {};
            const files = [];

            for (const part of parts) {
                if (!part || part === '--\r\n' || part === '--' || part.trim() === '') continue;
                const sepIdx = part.indexOf('\r\n\r\n');
                if (sepIdx === -1) continue;
                const headerStr = part.slice(0, sepIdx);
                let bodyStr = part.slice(sepIdx + 4);
                if (bodyStr.endsWith('\r\n')) {
                    bodyStr = bodyStr.slice(0, -2);
                }

                const nameMatch = headerStr.match(/name="([^"]+)"/i);
                const filenameMatch = headerStr.match(/filename="([^"]+)"/i);
                const typeMatch = headerStr.match(/Content-Type:\s*([^\r\n]+)/i);
                if (!nameMatch) continue;

                const fieldName = nameMatch[1];
                if (filenameMatch) {
                    files.push({
                        fieldName,
                        filename: filenameMatch[1],
                        contentType: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
                        content: Buffer.from(bodyStr, 'latin1'),
                    });
                } else {
                    fields[fieldName] = Buffer.from(bodyStr, 'latin1').toString('utf8');
                }
            }

            resolve({ fields, files });
        });
        req.on('error', reject);
    });
}

test('Auth helpers: isGuestSession, requireNonGuest, dan resolveForwardCookie', async () => {
    assert.equal(isGuestSession(null), true);
    assert.equal(isGuestSession({}), true);
    assert.equal(isGuestSession({ usrgpUsrId: 'u1', groupNames: 'guest' }), true);
    assert.equal(isGuestSession({ usrgpUsrId: 'u1', groupNames: 'users, GUEST' }), true);
    assert.equal(isGuestSession({ usrgpUsrId: 'guest', groupNames: 'users' }), true);
    assert.equal(isGuestSession({ usrgpUsrId: 'u1', groupNames: '' }), true);
    assert.equal(isGuestSession({ usrgpUsrId: 'u1', groupNames: 'users' }), false);
    assert.equal(isGuestSession({ usrgpUsrId: 'u1', groupNames: 'sales, omm' }), false);

    assert.equal(
        resolveForwardCookie({ cookieHeader: 'digio_sessionID=abc; other=1', sessionId: 'fallback' }),
        'digio_sessionID=abc; other=1'
    );
    assert.equal(
        resolveForwardCookie({ cookieHeader: '', sessionId: 'sess-xyz' }),
        'digio_sessionID=sess-xyz'
    );
    assert.equal(resolveForwardCookie({}), '');

    // Middleware check
    const resGuest = {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
    let nextCalled = false;
    requireNonGuest(
        { session: { usrgpUsrId: 'g-1', groupNames: 'guest' } },
        resGuest,
        () => {
            nextCalled = true;
        }
    );
    assert.equal(nextCalled, false);
    assert.equal(resGuest.statusCode, 403);
    assert.equal(resGuest.body.code, 'FORBIDDEN');
});

test('Anti-SSRF validateAndBuildDigioUrl & extractDigioTicketId', () => {
    assert.equal(
        validateAndBuildDigioUrl(
            '/diigioapi/p/ticketmgmt/tickets/create/ExportData',
            'https://digio.internal:8443'
        ),
        'https://digio.internal:8443/diigioapi/p/ticketmgmt/tickets/create/ExportData'
    );
    assert.equal(
        validateAndBuildDigioUrl(
            '/diigioapi/p/ticketmgmt/tickets/create/SpatialAnalysis_v2',
            'https://digio.internal/diigioapi/'
        ),
        'https://digio.internal/diigioapi/p/ticketmgmt/tickets/create/SpatialAnalysis_v2'
    );
    assert.equal(
        validateAndBuildDigioUrl(
            '/diigioapi/p/ticketmgmt/tickets/create/ImportData',
            'https://gateway.internal/proxy/diigioapi'
        ),
        'https://gateway.internal/proxy/diigioapi/p/ticketmgmt/tickets/create/ImportData'
    );

    for (const badEndpoint of [
        '',
        'https://evil.com/diigioapi/p/ticketmgmt/tickets/create/ExportData',
        'http://169.254.169.254/latest/meta-data',
        '/diigioapi/p/ticketmgmt/tickets/create/../admin',
        '/diigioapi/p/ticketmgmt/tickets/create/ExportData?foo=bar',
        '/diigioapi/p/ticketmgmt/tickets/create/ExportData#frag',
        '/diigioapi/p/ticketmgmt/tickets/create/',
        '/diigioapi/p/other/tickets/create/ExportData',
        '/diigioapi/p/ticketmgmt/tickets/create/a\\b',
    ]) {
        assert.throws(() =>
            validateAndBuildDigioUrl(badEndpoint, 'https://digio.internal')
        );
    }

    assert.equal(extractDigioTicketId({ data: { ticketNumber: 'TCK-2027-001' } }), 'TCK-2027-001');
    assert.equal(extractDigioTicketId({ ticketId: 9981 }), '9981');
    assert.equal(extractDigioTicketId({ result: { no_ticket: 'MNA-42' } }), 'MNA-42');
    assert.equal(extractDigioTicketId({ status: 'ok' }), null);
});

test('POST /api/chat/upload: multi-file, auth/guest, ekstensi, ukuran >50MB, ownership, dan cleanup TTL', async (t) => {
    const tempDir = createTempDir();
    const uploadService = new TicketUploadService({
        tempDir,
        ttlMs: 60 * 60 * 1000,
        redis: { isOpen: false },
        autoStartCleanup: false,
    });

    const mockRedis = createMockRedis({
        'digio:sessions:sess-user-a': {
            usrgpUsrId: 'user-a',
            usersNames: 'Alice',
            groupNames: 'users',
        },
        'digio:sessions:sess-user-b': {
            usrgpUsrId: 'user-b',
            usersNames: 'Bob',
            groupNames: 'users',
        },
        'digio:sessions:sess-guest': {
            usrgpUsrId: 'guest-1',
            usersNames: 'Guest User',
            groupNames: 'guest',
        },
    });

    const app = express();
    app.use(express.json());
    chatRoutes(app, {
        authHttp: createAuthHttp(mockRedis),
        requireNonGuest,
        uploadMiddleware: createTicketUploadMiddleware({ uploadService }),
        chatController: new ChatController(),
    });

    const { baseUrl, close } = await startHttpServer(app);
    t.after(async () => {
        uploadService.stopCleanupTimer();
        await close();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    // 1. Unauthenticated -> 401
    {
        const form = new FormData();
        form.append('files', Buffer.from('hello'), {
            filename: 'doc.pdf',
            contentType: 'application/pdf',
        });
        const res = await sendMultipartForm(`${baseUrl}/api/chat/upload`, form, {
            Origin: 'https://app.internal.test',
        });
        assert.equal(res.status, 401);
    }

    // 2. Guest role -> 403
    {
        const form = new FormData();
        form.append('files', Buffer.from('hello'), {
            filename: 'doc.pdf',
            contentType: 'application/pdf',
        });
        const res = await sendMultipartForm(`${baseUrl}/api/chat/upload`, form, {
            Origin: 'https://app.internal.test',
            Cookie: 'digio_sessionID=sess-guest',
        });
        assert.equal(res.status, 403);
        assert.equal(res.json.code, 'FORBIDDEN');
    }

    // 3. Multi-file upload valid (field "files" dan "attachments", ekstensi case-insensitive)
    let uploadedAttachmentIds = [];
    {
        const form = new FormData();
        form.append('conversation_id', 'conv-upload-1');
        form.append('files', Buffer.from('PK-zip-content'), {
            filename: 'data_pipa_medan.zip',
            contentType: 'application/zip',
        });
        form.append('attachments', Buffer.from('DWG-binary'), {
            filename: 'SITE_PLAN.DWG',
            contentType: 'application/octet-stream',
        });
        const res = await sendMultipartForm(`${baseUrl}/api/chat/upload`, form, {
            Origin: 'https://app.internal.test',
            Cookie: 'digio_sessionID=sess-user-a',
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.success, true);
        assert.equal(res.json.attachments.length, 2);
        for (const att of res.json.attachments) {
            assert.ok(isValidFileId(att.file_id));
            assert.equal(typeof att.filename, 'string');
            assert.ok(att.size > 0);
            assert.equal(typeof att.mime_type, 'string');
        }
        uploadedAttachmentIds = res.json.attachments.map((a) => a.file_id);
        assert.equal(res.json.attachments[0].filename, 'data_pipa_medan.zip');
        assert.equal(res.json.attachments[1].filename, 'SITE_PLAN.DWG');
    }

    // 4. Disallowed extension membersihkan batch file valid yang sempat ditulis
    {
        const filesBefore = fs.readdirSync(tempDir);
        const form = new FormData();
        form.append('files', Buffer.from('valid-pdf'), {
            filename: 'ok.pdf',
            contentType: 'application/pdf',
        });
        form.append('files', Buffer.from('bad-exec'), {
            filename: 'malware.exe',
            contentType: 'application/octet-stream',
        });
        const res = await sendMultipartForm(`${baseUrl}/api/chat/upload`, form, {
            Origin: 'https://app.internal.test',
            Cookie: 'digio_sessionID=sess-user-a',
        });
        assert.equal(res.status, 400);
        assert.equal(res.json.code, 'INVALID_FILE_TYPE');
        const filesAfter = fs.readdirSync(tempDir);
        assert.deepEqual(filesAfter.sort(), filesBefore.sort());
    }

    // 5. Reject file > 50 MB (52_428_800 bytes)
    {
        assert.equal(MAX_UPLOAD_FILE_SIZE_BYTES, 52_428_800);
        const filesBefore = fs.readdirSync(tempDir);
        const oversizeBuffer = Buffer.alloc(MAX_UPLOAD_FILE_SIZE_BYTES + 1024, 65);
        const form = new FormData();
        form.append('files', oversizeBuffer, {
            filename: 'terlalu_besar.zip',
            contentType: 'application/zip',
        });
        const res = await sendMultipartForm(`${baseUrl}/api/chat/upload`, form, {
            Origin: 'https://app.internal.test',
            Cookie: 'digio_sessionID=sess-user-a',
        });
        assert.equal(res.status, 413);
        assert.equal(res.json.code, 'FILE_TOO_LARGE');
        const filesAfter = fs.readdirSync(tempDir);
        assert.deepEqual(filesAfter.sort(), filesBefore.sort());
    }

    // 6. Ownership check & path traversal check
    {
        const ownedByA = await uploadService.getOwnedFile(uploadedAttachmentIds[0], 'user-a');
        assert.equal(ownedByA.user_id, 'user-a');

        await assert.rejects(
            () => uploadService.getOwnedFile(uploadedAttachmentIds[0], 'user-b'),
            (err) => err.code === 'FORBIDDEN' && err.statusCode === 403
        );

        await assert.rejects(
            () => uploadService.getOwnedFile('../etc/passwd', 'user-a'),
            (err) => err.code === 'INVALID_FILE_ID' && err.statusCode === 400
        );
    }

    // 7. TTL cleanup menghapus file kedaluwarsa (>60 menit) tetapi mempertahankan yang masih segar
    {
        const futureMs = Date.now() + 61 * 60 * 1000;
        const removed = await uploadService.cleanupExpired(futureMs);
        assert.ok(removed >= 2);
        const remaining = await uploadService.getFileRecord(uploadedAttachmentIds[0]);
        assert.equal(remaining, null);
    }

    // 8. Whitelist ekstensi lengkap
    for (const ext of ['pdf', 'pptx', 'docx', 'xlsx', 'xls', 'csv', 'shp', 'kml', 'kmz', 'zip', 'dwg']) {
        assert.equal(isAllowedExtension(`file.${ext}`), true);
        assert.equal(isAllowedExtension(`FILE.${ext.toUpperCase()}`), true);
    }
    for (const bad of ['script.sh', 'app.exe', 'page.html', 'noext']) {
        assert.equal(isAllowedExtension(bad), false);
    }
});

test('Forwarding question kosong + attachments, propagasi metadata ticket & fitur eksisting, serta eksekutor DIGIO (sukses, gagal, kirim ulang, anti-hijack)', async (t) => {
    const tempDir = createTempDir();
    const uploadService = new TicketUploadService({
        tempDir,
        ttlMs: 60 * 60 * 1000,
        redis: { isOpen: false },
        autoStartCleanup: false,
    });

    const digioRequests = [];
    let digioMode = 'success'; // 'success' | 'fail_500'

    const digioApp = express();
    digioApp.post('/diigioapi/p/ticketmgmt/tickets/create/:requestType', async (req, res) => {
        const parsed = await parseMultipartBody(req);
        digioRequests.push({
            requestType: req.params.requestType,
            cookie: req.headers.cookie || '',
            fields: parsed.fields,
            files: parsed.files,
        });

        if (digioMode === 'fail_500') {
            return res.status(500).json({
                success: false,
                message: 'DIGIO internal timeout',
            });
        }

        return res.status(201).json({
            success: true,
            data: {
                ticketNumber: 'TCK-2027-001',
                status: 'OPEN',
            },
        });
    });

    const digioServer = await startHttpServer(digioApp);

    const savedHistoryMessages = [];
    const mockHistoryRepo = {
        isAvailable: () => true,
        async getConversationWithRecentMessages() {
            return null;
        },
        async upsertConversation() {},
        async saveTurnUserMessage({ userMessage }) {
            savedHistoryMessages.push(userMessage);
        },
        async saveRunFinalization({ assistantMessage }) {
            if (assistantMessage) savedHistoryMessages.push(assistantMessage);
        },
    };

    const store = new ConversationStore({
        redis: { isOpen: false },
        historyRepo: mockHistoryRepo,
        flushIntervalMs: 10,
    });

    const submissionService = new TicketSubmissionService({
        uploadService,
        httpClient: axios,
        baseUrl: digioServer.baseUrl,
        timeoutMs: 10_000,
    });

    const recordedStreamCalls = [];
    const recordedAskCalls = [];
    const mockAiEngine = {
        streamHandler: async () => {},
        askHandler: async () => ({ data: { answer: 'ok' } }),
        async ask(q, options = {}) {
            const payload = buildAskPayload(q, options);
            recordedAskCalls.push({ q, options, payload });
            return this.askHandler(q, options, payload);
        },
        async askStream(q, name, conversationId, role, onData, options = {}) {
            const payload = buildStreamPayload({
                question: q,
                name,
                userId: options.userId,
                conversationId,
                role,
                clientType: options.clientType,
                location: options.location,
                attachments: options.attachments,
            });
            recordedStreamCalls.push({ q, name, conversationId, role, options, payload });
            return this.streamHandler(q, name, conversationId, role, onData, options, payload);
        },
    };

    const mockIo = createMockIO();
    const emitters = createConversationEmitters(() => mockIo);
    const chatServices = new ChatServices({
        aiEngine: mockAiEngine,
        store,
        emitters,
        historyRepo: mockHistoryRepo,
        ticketSubmissionService: submissionService,
    });

    chatHandler(mockIo, {
        chatServices,
        logController: { async logFromSocket() { return { logged: true }; } },
    });

    t.after(async () => {
        store.clearMemoryForTests();
        uploadService.stopCleanupTimer();
        await digioServer.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    async function seedTempFile({ userId, filename, content, mimeType }) {
        const fileId = uploadService.generateFileId();
        const ext = filename.split('.').pop().toLowerCase();
        const filepath = path.join(tempDir, `${fileId}.${ext}`);
        const buf = Buffer.from(content);
        fs.writeFileSync(filepath, buf);
        return uploadService.registerUploadedFile({
            fileId,
            userId,
            filepath,
            originalFilename: filename,
            size: buf.length,
            mimeType,
        });
    }

    // 1. question kosong + attachments kosong -> ditolak INVALID_PAYLOAD
    {
        const client = mockIo.connectSocket({ userId: 'u-empty' });
        const ack = await client.send('user_ask', { question: '   ', attachments: [] });
        assert.equal(ack.ok, false);
        assert.equal(ack.error.code, 'INVALID_PAYLOAD');
        await client.disconnect();
    }

    // 2. question: "" + attachments -> diterima, dikirim ke Python sebagai "", disimpan di history sebagai "[Mengunggah file: ...]"
    //    Sekaligus uji propagasi ticket (non-submit) + fitur eksisting (export, chart, nearby_assets, sources, table)
    {
        const att1 = await seedTempFile({
            userId: 'u-form',
            filename: 'data_pipa_medan.zip',
            content: 'ZIPDATA-123',
            mimeType: 'application/zip',
        });
        const att2 = await seedTempFile({
            userId: 'u-form',
            filename: 'ringkasan_spasial.pdf',
            content: 'PDFDATA-456',
            mimeType: 'application/pdf',
        });

        const ticketMeta = {
            ui_action: 'request_file_upload',
            upload_constraints: {
                multiple: true,
                min_files: 1,
                max_files: null,
                max_size_mb: 50,
                max_size_bytes: 52_428_800,
                allowed_extensions: ['pdf', 'zip'],
            },
        };
        const existingExtras = {
            export: { export_id: 'exp-1', available: true },
            chart: { type: 'bar', labels: ['A'] },
            nearby_assets: [{ asset_id: 'AST-1' }],
            sources: [{ title: 'SOP DIGIO' }],
            table: { columns: ['id'], rows: [[1]] },
        };

        mockAiEngine.streamHandler = async (_q, _n, _c, _r, onData) => {
            onData({ type: 'token', content: 'File diterima, silakan pilih tanggal.' });
            onData({
                type: 'done',
                answer: 'File diterima, silakan pilih tanggal.',
                ticket: ticketMeta,
                ...existingExtras,
            });
        };

        const client = mockIo.connectSocket({
            userId: 'u-form',
            username: 'Rina',
            role: 'sales',
            cookie: 'digio_sessionID=sess-rina',
        });
        const ack = await client.send('user_ask', {
            question: '',
            attachments: [att1, att2],
        });
        assert.equal(ack.ok, true);

        const doneEv = await client.waitForEvent('ai_stream', (d) => d.type === 'done');
        assert.deepEqual(doneEv.data.ticket, ticketMeta);
        assert.deepEqual(doneEv.data.export, existingExtras.export);
        assert.deepEqual(doneEv.data.chart, existingExtras.chart);
        assert.deepEqual(doneEv.data.nearby_assets, existingExtras.nearby_assets);
        assert.deepEqual(doneEv.data.sources, existingExtras.sources);
        assert.deepEqual(doneEv.data.table, existingExtras.table);

        // Cek payload ke Python
        const lastCall = recordedStreamCalls[recordedStreamCalls.length - 1];
        assert.equal(lastCall.payload.question, '');
        assert.equal(lastCall.payload.user_id, 'u-form');
        assert.deepEqual(lastCall.payload.attachments, [att1, att2]);

        // Cek pesan user di history PG / store
        const conv = await store.getConversation(ack.conversation_id);
        assert.equal(
            conv.messages[0].content,
            '[Mengunggah file: data_pipa_medan.zip, ringkasan_spasial.pdf]'
        );
        assert.deepEqual(conv.messages[0].meta.attachments, [att1, att2]);
        assert.deepEqual(conv.messages[1].meta.ticket, ticketMeta);

        await uploadService.deleteFiles([att1.file_id, att2.file_id]);
        await client.disconnect();
    }

    // 3. ready_to_submit: gagal HTTP 500 -> temp file DIPERTAHANKAN -> "kirim ulang" sukses -> temp file DIHAPUS
    {
        const att1 = await seedTempFile({
            userId: 'u-submit',
            filename: 'data_pipa_medan.zip',
            content: 'BINARY-ZIP-PAYLOAD',
            mimeType: 'application/zip',
        });
        const att2 = await seedTempFile({
            userId: 'u-submit',
            filename: 'ringkasan_spasial.pdf',
            content: 'BINARY-PDF-PAYLOAD',
            mimeType: 'application/pdf',
        });

        const submissionPayload = {
            method: 'POST',
            endpoint: '/diigioapi/p/ticketmgmt/tickets/create/ExportData',
            content_type: 'multipart/form-data',
            request_type: 'ExportData',
            file_field: 'attachments',
            file_id: att1.file_id,
            file_ids: [att1.file_id, att2.file_id],
            attachment: att1,
            attachments: [att1, att2],
            form_fields: {
                data: '{"assetType":"SpatialData"}',
                startDate: '2027-01-19',
                endDate: '2027-01-26',
                description: 'Permintaan export data spasial pipa area Medan',
            },
            json_fields: {
                data: { assetType: 'SpatialData' },
            },
        };

        mockAiEngine.streamHandler = async (_q, _n, _c, _r, onData) => {
            onData({ type: 'token', content: 'Data tiket siap dikirim.' });
            onData({
                type: 'done',
                answer: 'Data tiket siap dikirim.',
                ticket: {
                    ui_action: 'ready_to_submit',
                    submission: submissionPayload,
                },
            });
        };

        const client = mockIo.connectSocket({
            userId: 'u-submit',
            username: 'Budi',
            role: 'users',
            cookie: 'digio_sessionID=sess-budi-real; theme=dark',
        });

        // Percobaan 1: DIGIO mengembalikan HTTP 500
        digioMode = 'fail_500';
        const failAck = await client.send('user_ask', { question: 'kirim' });
        assert.equal(failAck.ok, true);

        const failDone = await client.waitForEvent('ai_stream', (d) => d.type === 'done');
        assert.equal(failDone.data.ticket.ui_action, 'ready_to_submit');
        assert.equal(failDone.data.ticket.submission_result.success, false);
        assert.equal(failDone.data.ticket.submission_result.status_code, 500);
        assert.match(failDone.data.answer, /kirim ulang/i);
        assert.match(failDone.data.answer, /ubah/i);

        // Temp file HARUS tetap ada!
        assert.ok(await uploadService.getFileRecord(att1.file_id));
        assert.ok(await uploadService.getFileRecord(att2.file_id));

        // Pastikan Cookie dan form_fields terkirim dengan benar ke DIGIO
        assert.equal(digioRequests.length, 1);
        assert.equal(digioRequests[0].requestType, 'ExportData');
        assert.equal(digioRequests[0].cookie, 'digio_sessionID=sess-budi-real; theme=dark');
        assert.equal(digioRequests[0].fields.data, '{"assetType":"SpatialData"}');
        assert.equal(digioRequests[0].fields.startDate, '2027-01-19');
        assert.equal(digioRequests[0].fields.endDate, '2027-01-26');
        assert.equal(digioRequests[0].files.length, 2);
        assert.equal(digioRequests[0].files[0].fieldName, 'attachments');
        assert.equal(digioRequests[0].files[0].content.toString(), 'BINARY-ZIP-PAYLOAD');
        assert.equal(digioRequests[0].files[1].content.toString(), 'BINARY-PDF-PAYLOAD');

        // Percobaan 2: user mengetik "kirim ulang" -> DIGIO sukses HTTP 201 -> temp file DIHAPUS
        client.receivedEvents.length = 0;
        digioMode = 'success';
        const retryAck = await client.send('user_ask', {
            conversation_id: failAck.conversation_id,
            question: 'kirim ulang',
        });
        assert.equal(retryAck.ok, true);

        const okDone = await client.waitForEvent('ai_stream', (d) => d.type === 'done');
        assert.equal(okDone.data.ticket.ui_action, 'ready_to_submit');
        assert.equal(okDone.data.ticket.submission_result.success, true);
        assert.equal(okDone.data.ticket.submission_result.status_code, 201);
        assert.equal(okDone.data.ticket.submission_result.ticket_id, 'TCK-2027-001');
        assert.match(okDone.data.answer, /TCK-2027-001/);

        // Temp file HARUS sudah terhapus setelah sukses
        assert.equal(await uploadService.getFileRecord(att1.file_id), null);
        assert.equal(await uploadService.getFileRecord(att2.file_id), null);

        // Pastikan status "Mengirim tiket ke MONA..." terkirim
        assert.ok(
            client.receivedEvents.some(
                (ev) => ev.event === 'status' && /Mengirim tiket ke MONA/i.test(ev.data.message)
            )
        );

        await client.disconnect();
    }

    // 4. Cross-user file_id hijack pada submit ditolak & tidak menghapus file korban
    {
        const victimFile = await seedTempFile({
            userId: 'u-victim',
            filename: 'rahasia.pdf',
            content: 'SECRET',
            mimeType: 'application/pdf',
        });

        const digioCountBefore = digioRequests.length;
        const result = await submissionService.executeSubmission({
            submission: {
                method: 'POST',
                endpoint: '/diigioapi/p/ticketmgmt/tickets/create/ExportData',
                file_field: 'attachments',
                attachments: [victimFile],
                form_fields: { description: 'hijack' },
            },
            userId: 'u-attacker',
            cookieHeader: 'digio_sessionID=sess-attacker',
        });

        assert.equal(result.ok, false);
        assert.equal(result.submissionResult.success, false);
        assert.equal(result.submissionResult.status_code, 403);
        assert.equal(digioRequests.length, digioCountBefore);
        // File korban tetap utuh
        assert.ok(await uploadService.getFileRecord(victimFile.file_id));

        await uploadService.deleteFile(victimFile.file_id);
    }

    // 5. Jalur non-stream (send_message -> /api/chat/ask) meneruskan question:"" + attachments & ticket
    {
        const att = await seedTempFile({
            userId: 'u-ask',
            filename: 'lampiran.kml',
            content: '<kml></kml>',
            mimeType: 'application/vnd.google-earth.kml+xml',
        });

        mockAiEngine.askHandler = async () => ({
            data: {
                answer: 'Form diterima via ask.',
                ticket: {
                    ui_action: 'confirm_draft',
                    options: [{ value: 'submit', label: 'Kirim' }],
                },
            },
        });

        const client = mockIo.connectSocket({
            userId: 'u-ask',
            username: 'Dewi',
            role: 'omm',
        });
        const ack = await client.send('send_message', {
            question: '',
            attachments: [att],
        });
        assert.equal(ack.ok, true);

        const recvEv = await client.waitForEvent('receive_message', (d) => d.error === false);
        assert.equal(recvEv.data.ticket.ui_action, 'confirm_draft');
        const lastAsk = recordedAskCalls[recordedAskCalls.length - 1];
        assert.equal(lastAsk.payload.question, '');
        assert.equal(lastAsk.payload.user_id, 'u-ask');
        assert.deepEqual(lastAsk.payload.attachments, [att]);

        await uploadService.deleteFile(att.file_id);
        await client.disconnect();
    }
});
