import test from 'node:test';
import assert from 'node:assert/strict';
import chatHandler from '../src/socket/chatHandler.js';
import { ChatServices, extractStreamEventInfo } from '../src/services/chatServices.js';
import { ConversationStore } from '../src/services/conversationStore.js';
import { ChatController } from '../src/controllers/chatController.js';
import { buildAskPayload, buildStreamPayload } from '../src/api/aiClient.js';
import { createConversationEmitters } from '../src/socket/emit/conversation.emit.js';
import { createCorsMiddleware } from '../src/middlewares/cors.js';
import {
    DEFAULT_CLIENT_TYPE,
    normalizeClientType,
    resolveClientTypeFromSources,
    sanitizeLocation,
    extractNearbyAssets,
} from '../src/utils/clientContext.js';

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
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
            handshakeAuth = {},
            handshakeQuery = {},
            handshakeHeaders = {},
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
                handshake: {
                    auth: handshakeAuth,
                    query: handshakeQuery,
                    headers: handshakeHeaders,
                    address: '127.0.0.1',
                },
                sessionId: `sess-${userId}`,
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
                get id() {
                    return socketId;
                },
                socket,
                events: receivedEvents,
                async send(eventName, data) {
                    const fns = handlers.get(eventName) || [];
                    let ackResult;
                    for (const fn of fns) {
                        await fn(data, (ackPayload) => {
                            ackResult = ackPayload;
                        });
                    }
                    return ackResult;
                },
                waitForEvent(eventName, predicate = () => true, { timeoutMs = 2000, fromIndex = 0 } = {}) {
                    const existing = receivedEvents
                        .slice(fromIndex)
                        .find((ev) => ev.event === eventName && predicate(ev.data));
                    if (existing) {
                        return Promise.resolve(existing);
                    }

                    return new Promise((resolve, reject) => {
                        const timer = setTimeout(() => {
                            const idx = waiters.findIndex((w) => w.resolve === resolve);
                            if (idx !== -1) waiters.splice(idx, 1);
                            reject(new Error(`Timeout menunggu event '${eventName}'`));
                        }, timeoutMs);

                        waiters.push({
                            fromIndex,
                            predicate: (ev) => ev.event === eventName && predicate(ev.data),
                            resolve: (ev) => {
                                clearTimeout(timer);
                                resolve(ev);
                            },
                        });
                    });
                },
                async disconnect(reason = 'transport close') {
                    socket.disconnected = true;
                    for (const room of Array.from(socket.rooms)) {
                        removeSocketFromRoom(room, socket);
                    }
                    const fns = handlers.get('disconnect') || [];
                    for (const fn of fns) {
                        await fn(reason);
                    }
                },
            };
        },
    };
}

function createMockRes() {
    return {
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
}

test('Normalisasi alias client_type dan prioritas fallback', () => {
    for (const alias of ['web', 'WEB', ' browser ', 'Desktop', 'webapp']) {
        assert.equal(normalizeClientType(alias), 'web');
    }
    for (const alias of ['mobile', 'ANDROID', ' ios ', 'App', 'digio_mobile']) {
        assert.equal(normalizeClientType(alias), 'mobile');
    }
    for (const unknown of ['', '   ', 'postman', null, undefined, 123, {}]) {
        assert.equal(normalizeClientType(unknown), null);
    }

    assert.equal(DEFAULT_CLIENT_TYPE, 'web');

    // Prioritas: payload > handshake auth > handshake query > header > default "web"
    assert.equal(
        resolveClientTypeFromSources({
            payload: { client_type: 'mobile' },
            handshakeAuth: { client_type: 'web' },
            handshakeQuery: { client_type: 'web' },
            headers: { 'x-client-type': 'web' },
        }),
        'mobile'
    );

    assert.equal(
        resolveClientTypeFromSources({
            payload: { platform: 'android' },
            handshakeAuth: { client_type: 'web' },
        }),
        'mobile'
    );

    // Payload tidak dikenal -> fallback ke handshake auth
    assert.equal(
        resolveClientTypeFromSources({
            payload: { client_type: 'unknown-client' },
            handshakeAuth: { client_type: 'ios' },
            handshakeQuery: { client_type: 'web' },
            headers: { 'x-client-type': 'web' },
        }),
        'mobile'
    );

    // Fallback ke handshake query
    assert.equal(
        resolveClientTypeFromSources({
            payload: {},
            handshakeAuth: {},
            handshakeQuery: { platform: 'digio_mobile' },
            headers: { 'x-client-type': 'web' },
        }),
        'mobile'
    );

    // Fallback ke header custom (case-insensitive & array value)
    assert.equal(
        resolveClientTypeFromSources({
            payload: {},
            handshakeAuth: {},
            handshakeQuery: {},
            headers: { 'X-Platform': ['app'] },
        }),
        'mobile'
    );

    // Tidak ada / semua unknown -> default "web"
    assert.equal(
        resolveClientTypeFromSources({
            payload: { client_type: 'smartwatch' },
            headers: { 'x-client-type': 'other' },
        }),
        'web'
    );
});

test('Sanitasi defensif location: web strip, mobile valid/invalid, whitelist, koersi angka', () => {
    const validLoc = {
        latitude: -6.2088,
        longitude: 106.8456,
        accuracy: 18.5,
        timestamp: 1734229200000,
        extra_field: 'must-be-stripped',
    };

    // Web -> selalu undefined
    assert.equal(sanitizeLocation(validLoc, 'web'), undefined);
    assert.equal(sanitizeLocation(validLoc, 'browser'), undefined);

    // Mobile valid -> whitelist fields
    assert.deepEqual(sanitizeLocation(validLoc, 'mobile'), {
        latitude: -6.2088,
        longitude: 106.8456,
        accuracy: 18.5,
        timestamp: 1734229200000,
    });

    // String numerik valid & ISO timestamp, plus field opsional rusak tetap di-omit tanpa membuang location
    assert.deepEqual(
        sanitizeLocation(
            {
                latitude: ' -6.2088 ',
                longitude: '106.8456',
                accuracy: -5, // invalid, di-omit
                timestamp: '2026-12-15T00:00:00.000Z',
            },
            'android'
        ),
        {
            latitude: -6.2088,
            longitude: 106.8456,
            timestamp: Date.parse('2026-12-15T00:00:00.000Z'),
        }
    );

    // Boundary valid
    assert.deepEqual(sanitizeLocation({ latitude: -90, longitude: 180 }, 'mobile'), {
        latitude: -90,
        longitude: 180,
    });

    // Invalid coordinates / malformed payloads -> undefined
    for (const bad of [
        null,
        undefined,
        'jakarta',
        [],
        {},
        { latitude: -91, longitude: 106 },
        { latitude: 90.1, longitude: 106 },
        { latitude: -6.2, longitude: 180.1 },
        { latitude: -6.2, longitude: -180.1 },
        { latitude: Number.NaN, longitude: 106.8 },
        { latitude: Infinity, longitude: 106.8 },
        { latitude: null, longitude: 106.8 },
        { latitude: true, longitude: 106.8 },
        { latitude: '', longitude: 106.8 },
        { latitude: '-6.2', longitude: 'abc' },
    ]) {
        assert.equal(sanitizeLocation(bad, 'mobile'), undefined);
    }
});

test('buildStreamPayload dan buildAskPayload membentuk kontrak Python dengan benar', () => {
    const webStream = buildStreamPayload({
        question: 'Cari gardu terdekat',
        name: 'Budi',
        conversationId: 'conv-1',
        role: 'users',
        clientType: 'web',
        location: { latitude: -6.2, longitude: 106.8 },
    });
    assert.deepEqual(webStream, {
        question: 'Cari gardu terdekat',
        name: 'Budi',
        session_id: 'conv-1',
        user_role: 'users',
        client_type: 'web',
    });
    assert.equal('location' in webStream, false);

    const mobileStream = buildStreamPayload({
        question: 'Cari aset di sekitar saya',
        name: 'Siti',
        conversationId: 'conv-2',
        role: 'admin',
        clientType: 'ios',
        location: { latitude: -6.2088, longitude: 106.8456, accuracy: 12, rogue: 'x' },
    });
    assert.deepEqual(mobileStream, {
        question: 'Cari aset di sekitar saya',
        name: 'Siti',
        session_id: 'conv-2',
        user_role: 'admin',
        client_type: 'mobile',
        location: { latitude: -6.2088, longitude: 106.8456, accuracy: 12 },
    });

    const mobileInvalidAsk = buildAskPayload('Halo', {
        clientType: 'mobile',
        location: { latitude: 999, longitude: 106.8 },
    });
    assert.deepEqual(mobileInvalidAsk, {
        question: 'Halo',
        client_type: 'mobile',
    });
    assert.equal('location' in mobileInvalidAsk, false);
});

test('extractStreamEventInfo memisahkan event nearby_assets/metadata agar tidak dianggap token teks', () => {
    const assets = [{ id: 'A-1', name: 'Meter Station A', distance_m: 120 }];

    const directMeta = extractStreamEventInfo({
        type: 'nearby_assets',
        data: 'Ringkasan aset terdekat',
        nearby_assets: assets,
    });
    assert.equal(directMeta.kind, 'meta');
    assert.deepEqual(directMeta.nearbyAssets, assets);

    const assetsByAssetsKey = extractStreamEventInfo({
        type: 'nearby_assets',
        assets,
    });
    assert.equal(assetsByAssetsKey.kind, 'meta');
    assert.deepEqual(assetsByAssetsKey.nearbyAssets, assets);

    const wrappedMetadata = extractStreamEventInfo({
        type: 'metadata',
        content: 'should not become token',
        metadata: { nearby_assets: assets },
    });
    assert.equal(wrappedMetadata.kind, 'meta');
    assert.deepEqual(wrappedMetadata.nearbyAssets, assets);

    assert.deepEqual(extractNearbyAssets({ metadata: { nearby_assets: assets } }), assets);
});

test('Integrasi Socket.IO: client_type, sanitasi location, privasi store, nearby_assets stream/reconnect/non-stream', async (t) => {
    const store = new ConversationStore({
        redis: { isOpen: false },
        flushIntervalMs: 10,
    });

    const recordedStreamCalls = [];
    const recordedAskCalls = [];

    const mockAiEngine = {
        askHandler: async () => ({ data: { answer: 'Default' } }),
        askStreamHandler: async () => {},
        async ask(q, options = {}) {
            recordedAskCalls.push({ q, options });
            return this.askHandler(q, options);
        },
        async askStream(q, name, conversationId, role, onData, options = {}) {
            recordedStreamCalls.push({ q, name, conversationId, role, options });
            return this.askStreamHandler(q, name, conversationId, role, onData, options);
        },
    };

    const mockIo = createMockIO();
    const emitters = createConversationEmitters(() => mockIo);
    const chatServices = new ChatServices({ aiEngine: mockAiEngine, store, emitters });
    const mockLogController = {
        async logFromSocket() {
            return { logged: true };
        },
    };

    chatHandler(mockIo, { chatServices, logController: mockLogController });

    t.after(() => {
        store.clearMemoryForTests();
    });

    await t.test('1. user_ask mobile dengan location valid -> diteruskan ke AI, nearby_assets di SSE done & survive reconnect, GPS tidak disimpan ke store', async () => {
        store.clearMemoryForTests();
        recordedStreamCalls.length = 0;

        const nearbyAssets = [
            { asset_id: 'AST-001', name: 'Offtake Station Cikarang', distance_m: 340 },
        ];

        mockAiEngine.askStreamHandler = async (_q, _name, _convId, _role, onData) => {
            onData({ type: 'token', content: 'Ditemukan 1 aset terdekat.' });
            onData({ type: 'done', nearby_assets: nearbyAssets });
        };

        const mobileSocket = mockIo.connectSocket({
            userId: 'mob-user-1',
            handshakeHeaders: { 'x-client-type': 'digio_mobile' },
        });

        const ack = await mobileSocket.send('user_ask', {
            question: 'Aset terdekat di sekitar saya',
            location: {
                latitude: -6.2088,
                longitude: 106.8456,
                accuracy: 15,
                timestamp: 1734229200000,
                secret_token: 'ignore-me',
            },
        });
        assert.equal(ack.ok, true);

        const doneEv = await mobileSocket.waitForEvent('ai_stream', (d) => d.type === 'done');
        assert.deepEqual(doneEv.data.nearby_assets, nearbyAssets);

        assert.equal(recordedStreamCalls.length, 1);
        assert.equal(recordedStreamCalls[0].options.clientType, 'mobile');
        assert.deepEqual(recordedStreamCalls[0].options.location, {
            latitude: -6.2088,
            longitude: 106.8456,
            accuracy: 15,
            timestamp: 1734229200000,
        });

        // Cek store: userMessage.meta hanya client_type (tanpa koordinat), assistantMessage.meta punya nearby_assets
        const conv = await store.getConversation(ack.conversation_id);
        assert.deepEqual(conv.messages[0].meta, { client_type: 'mobile' });
        assert.equal(JSON.stringify(conv.messages[0]).includes('-6.2088'), false);
        assert.deepEqual(conv.messages[1].meta.nearby_assets, nearbyAssets);

        // Reconnect menerima nearby_assets dari riwayat sync
        const reconnectSocket = mockIo.connectSocket({ userId: 'mob-user-1' });
        const syncAck = await reconnectSocket.send('join_conversation', {
            conversation_id: ack.conversation_id,
        });
        assert.equal(syncAck.ok, true);
        assert.deepEqual(syncAck.messages[1].meta.nearby_assets, nearbyAssets);

        await mobileSocket.disconnect();
        await reconnectSocket.disconnect();
    });

    await t.test('2. user_ask mobile dengan location rusak -> pesan tetap diproses tanpa location; web dengan location -> location dibuang', async () => {
        store.clearMemoryForTests();
        recordedStreamCalls.length = 0;

        mockAiEngine.askStreamHandler = async (_q, _name, _convId, _role, onData) => {
            onData({ type: 'token', content: 'OK' });
            onData({ type: 'done' });
        };

        const mobileSocket = mockIo.connectSocket({
            userId: 'mob-user-2',
            handshakeAuth: { platform: 'android' },
        });
        const mobAck = await mobileSocket.send('user_ask', {
            question: 'Lokasi rusak tetap jalan',
            location: { latitude: 999, longitude: 'invalid' },
        });
        assert.equal(mobAck.ok, true);
        await mobileSocket.waitForEvent('ai_stream', (d) => d.type === 'done');

        assert.equal(recordedStreamCalls[0].options.clientType, 'mobile');
        assert.equal(recordedStreamCalls[0].options.location, undefined);

        const webSocket = mockIo.connectSocket({
            userId: 'web-user-1',
            handshakeQuery: { client_type: 'browser' },
        });
        const webAck = await webSocket.send('user_ask', {
            question: 'Web kirim koordinat tetap dibuang',
            location: { latitude: -6.2088, longitude: 106.8456 },
        });
        assert.equal(webAck.ok, true);
        await webSocket.waitForEvent('ai_stream', (d) => d.type === 'done');

        assert.equal(recordedStreamCalls[1].options.clientType, 'web');
        assert.equal(recordedStreamCalls[1].options.location, undefined);

        await mobileSocket.disconnect();
        await webSocket.disconnect();
    });

    await t.test('3. nearby_assets lewat event SSE terpisah (type: nearby_assets / metadata) -> tidak mengotori partial_text, tersedia di active_run sync, & ikut di synthetic_done', async () => {
        store.clearMemoryForTests();
        const midStreamReady = createDeferred();
        const finishStream = createDeferred();
        const nearbyAssets = [{ asset_id: 'AST-99', distance_m: 85 }];

        mockAiEngine.askStreamHandler = async (_q, _name, _convId, _role, onData) => {
            onData({ type: 'token', content: 'Berikut aset ' });
            onData({ type: 'nearby_assets', data: 'ignored-as-token', assets: nearbyAssets });
            midStreamReady.resolve();
            await finishStream.promise;
            onData({ type: 'token', content: 'terdekat.' });
            // Sengaja selesai tanpa event done eksplisit untuk menguji synthetic_done
        };

        const client1 = mockIo.connectSocket({ userId: 'mob-user-3' });
        const ack = await client1.send('user_ask', {
            client_type: 'ios',
            question: 'Cek aset terdekat',
            location: { latitude: -6.2, longitude: 106.8 },
        });
        assert.equal(ack.ok, true);

        await midStreamReady.promise;
        await client1.waitForEvent('ai_stream', (d) => d.type === 'nearby_assets');

        // Simulasi reconnect di tengah stream
        const client2 = mockIo.connectSocket({ userId: 'mob-user-3' });
        const joinAck = await client2.send('join_conversation', {
            conversation_id: ack.conversation_id,
        });
        assert.equal(joinAck.ok, true);
        assert.equal(joinAck.active_run.partial_text, 'Berikut aset ');
        assert.equal(joinAck.active_run.client_type, 'mobile');
        assert.deepEqual(joinAck.active_run.nearby_assets, nearbyAssets);

        finishStream.resolve();

        const syntheticDone = await client2.waitForEvent('ai_stream', (d) => d.type === 'done');
        assert.equal(syntheticDone.data.answer, 'Berikut aset terdekat.');
        assert.deepEqual(syntheticDone.data.nearby_assets, nearbyAssets);

        const conv = await store.getConversation(ack.conversation_id);
        assert.deepEqual(conv.messages[1].meta.nearby_assets, nearbyAssets);

        await client1.disconnect();
        await client2.disconnect();
    });

    await t.test('4. Jalur non-stream send_message & HTTP ChatController meneruskan client_type, location, dan nearby_assets', async () => {
        store.clearMemoryForTests();
        recordedAskCalls.length = 0;

        const nearbyAssets = [{ asset_id: 'AST-ASK-1', name: 'Valve Station' }];
        mockAiEngine.askHandler = async () => ({
            data: {
                answer: 'Aset ditemukan',
                nearby_assets: nearbyAssets,
            },
        });

        const mobileSocket = mockIo.connectSocket({ userId: 'mob-user-ask' });
        const ack = await mobileSocket.send('send_message', {
            platform: 'mobile',
            message: 'Cari valve terdekat',
            location: { latitude: -6.21, longitude: 106.85 },
        });
        assert.equal(ack.ok, true);

        const recvEv = await mobileSocket.waitForEvent('receive_message', (d) => d.error === false);
        assert.deepEqual(recvEv.data.nearby_assets, nearbyAssets);
        assert.equal(recordedAskCalls[0].options.clientType, 'mobile');
        assert.deepEqual(recordedAskCalls[0].options.location, {
            latitude: -6.21,
            longitude: 106.85,
        });

        const conv = await store.getConversation(ack.conversation_id);
        assert.deepEqual(conv.messages[0].meta, { client_type: 'mobile' });
        assert.deepEqual(conv.messages[1].meta.nearby_assets, nearbyAssets);

        // Uji HTTP ChatController.chatHandleClient
        const controller = new ChatController({ chatServices });
        const res = createMockRes();
        await controller.chatHandleClient(
            {
                headers: { 'x-client-type': 'ios' },
                body: {
                    question: 'Via HTTP mobile',
                    location: { latitude: -6.3, longitude: 106.9 },
                },
                sessionId: 'sess-http-mob',
                session: { usrgpUsrId: 'mob-http-1' },
            },
            res
        );
        assert.equal(res.statusCode, 202);
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(recordedAskCalls[1].options.clientType, 'mobile');
        assert.deepEqual(recordedAskCalls[1].options.location, {
            latitude: -6.3,
            longitude: 106.9,
        });

        await mobileSocket.disconnect();
    });
});

test('CORS middleware mengizinkan header X-Client-Type dan X-Platform', () => {
    const cors = createCorsMiddleware({ allowedOrigins: '' });
    const headers = {};
    const res = {
        statusCode: 200,
        setHeader(k, v) {
            headers[k] = v;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        end() {
            return this;
        },
    };

    cors({ method: 'OPTIONS', headers: { origin: 'http://localhost:5173' } }, res, () => {});
    assert.equal(res.statusCode, 204);
    assert.ok(headers['Access-Control-Allow-Headers'].includes('X-Client-Type'));
    assert.ok(headers['Access-Control-Allow-Headers'].includes('X-Platform'));
});
