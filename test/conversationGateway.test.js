import test from 'node:test';
import assert from 'node:assert/strict';
import chatHandler from '../src/socket/chatHandler.js';
import { ChatServices } from '../src/services/chatServices.js';
import { ConversationStore } from '../src/services/conversationStore.js';
import { ChatController } from '../src/controllers/chatController.js';
import { parseSseChunkBuffer } from '../src/api/aiClient.js';
import { createConversationEmitters } from '../src/socket/emit/conversation.emit.js';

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

    const mockIo = {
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
        connectSocket({ userId, username = 'Tester', role = 'users', handshakeAuth = {}, handshakeQuery = {} } = {}) {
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
                    headers: {},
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
                    // Perilaku Socket.IO v4: socket.rooms sudah kosong saat event 'disconnect' berjalan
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

    return mockIo;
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

test('SSE parser mem-parsing event JSON yang terbelah di tengah chunk TCP', () => {
    const received = [];
    const chunk1 = 'data: {"type":"token","con';
    const chunk2 = 'tent":"Halo "}\n\ndata: {"type":"token","content":"dunia"}\n\n';
    const chunk3 = 'data: {"type":"done","export_id":"exp-123"}\n\n';

    let buffer = '';
    buffer = parseSseChunkBuffer(buffer + chunk1, (ev) => received.push(ev), false);
    assert.equal(received.length, 0);

    buffer = parseSseChunkBuffer(buffer + chunk2, (ev) => received.push(ev), false);
    assert.equal(received.length, 2);
    assert.deepEqual(received[0], { type: 'token', content: 'Halo ' });
    assert.deepEqual(received[1], { type: 'token', content: 'dunia' });

    buffer = parseSseChunkBuffer(buffer + chunk3, (ev) => received.push(ev), true);
    assert.equal(buffer, '');
    assert.equal(received.length, 3);
    assert.deepEqual(received[2], { type: 'done', export_id: 'exp-123' });
});

test('Gateway Socket.IO: disconnect/reconnect, ownership, busy/idempotency, stale recovery, dan HTTP sync', async (t) => {
    const store = new ConversationStore({
        redis: { isOpen: false },
        flushIntervalMs: 10,
    });

    const mockAiEngine = {
        askHandler: async () => ({ data: { answer: 'Jawaban ask default' } }),
        askStreamHandler: async () => {},
        async ask(q) {
            return this.askHandler(q);
        },
        async askStream(q, name, conversationId, role, onData) {
            return this.askStreamHandler(q, name, conversationId, role, onData);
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

    await t.test('1. Disconnect mid-stream lalu reconnect menerima partial_text & melanjutkan sisa stream', async () => {
        store.clearMemoryForTests();
        const firstTokensSent = createDeferred();
        const continueStream = createDeferred();
        let capturedSessionIdPassedToPython = null;

        mockAiEngine.askStreamHandler = async (q, name, conversationId, role, onData) => {
            capturedSessionIdPassedToPython = conversationId;
            onData({ type: 'tool_start', tool: 'sql_query', message: 'Mengambil data...' });
            onData({ type: 'token', content: 'Halo ' });
            onData({ type: 'token', content: 'Ulfa' });
            firstTokensSent.resolve();

            await continueStream.promise;
            onData({ type: 'token', content: ', proses selesai.' });
            onData({ type: 'done', export_id: 'exp-001' });
        };

        const clientA = mockIo.connectSocket({ userId: 'user-1', username: 'Budi' });
        const ack = await clientA.send('user_ask', {
            question: 'Cek pemakaian gas',
            client_message_id: 'cmsg-stream-1',
        });

        assert.equal(ack.ok, true);
        assert.ok(ack.conversation_id);
        assert.equal(ack.status, 'processing');
        const convId = ack.conversation_id;

        await firstTokensSent.promise;
        const firstTokenEv = await clientA.waitForEvent(
            'ai_stream',
            (d) => d.type === 'token' && d.content === 'Ulfa'
        );
        assert.equal(firstTokenEv.data.conversation_id, convId);
        assert.equal(capturedSessionIdPassedToPython, convId);

        const socketAId = clientA.id;
        await clientA.disconnect('transport close');

        // Reconnect dengan socket ID baru (simulasi kembali dari background)
        const clientB = mockIo.connectSocket({ userId: 'user-1', username: 'Budi' });
        assert.notEqual(clientB.id, socketAId);

        const joinAck = await clientB.send('join_conversation', {
            conversation_id: convId,
        });
        assert.equal(joinAck.ok, true);
        assert.equal(joinAck.status, 'streaming');
        assert.equal(joinAck.active_run.partial_text, 'Halo Ulfa');
        assert.ok(joinAck.active_run.last_seq >= 3);
        const seqBeforeResume = joinAck.active_run.last_seq;

        const syncEv = await clientB.waitForEvent('conversation_sync');
        assert.equal(syncEv.data.conversation_id, convId);
        assert.equal(syncEv.data.active_run.partial_text, 'Halo Ulfa');

        continueStream.resolve();

        const tailTokenEv = await clientB.waitForEvent(
            'ai_stream',
            (d) => d.type === 'token' && d.content === ', proses selesai.'
        );
        assert.ok(tailTokenEv.data.seq > seqBeforeResume);

        const doneEv = await clientB.waitForEvent('ai_stream', (d) => d.type === 'done');
        assert.equal(doneEv.data.conversation_id, convId);
        assert.equal(doneEv.data.answer, 'Halo Ulfa, proses selesai.');
        assert.equal(doneEv.data.export_id, 'exp-001');

        // Socket A yang sudah disconnect tidak menerima tail token maupun done
        assert.equal(
            clientA.events.some((ev) => ev.event === 'ai_stream' && ev.data.type === 'done'),
            false
        );

        await clientB.disconnect();
    });

    await t.test('2. Disconnect sebelum selesai lalu reconnect setelah completed menerima jawaban & metadata', async () => {
        store.clearMemoryForTests();
        const streamStarted = createDeferred();
        const finishNow = createDeferred();

        mockAiEngine.askStreamHandler = async (q, name, conversationId, role, onData) => {
            streamStarted.resolve();
            await finishNow.promise;
            onData({ type: 'token', content: 'Laporan siap.' });
            onData({ type: 'done', export_id: 'exp-999', download_url: '/api/chat/export/exp-999' });
        };

        const clientA = mockIo.connectSocket({ userId: 'user-2' });
        const ack = await clientA.send('user_ask', { question: 'Buat laporan' });
        const convId = ack.conversation_id;
        const userMessageId = ack.user_message_id;

        await streamStarted.promise;
        await clientA.disconnect('client_background');

        // Selesaikan proses AI saat tidak ada socket terhubung
        finishNow.resolve();
        await new Promise((r) => setTimeout(r, 30));

        // Uji juga auto-resume saat handshake auth
        const clientB = mockIo.connectSocket({
            userId: 'user-2',
            handshakeAuth: {
                conversation_id: convId,
                after_message_id: userMessageId,
            },
        });

        const syncEv = await clientB.waitForEvent('conversation_sync');
        assert.equal(syncEv.data.conversation_id, convId);
        assert.equal(syncEv.data.status, 'completed');
        assert.equal(syncEv.data.active_run, null);
        assert.equal(syncEv.data.messages.length, 1);
        assert.equal(syncEv.data.messages[0].role, 'assistant');
        assert.equal(syncEv.data.messages[0].content, 'Laporan siap.');
        assert.equal(syncEv.data.messages[0].meta.export_id, 'exp-999');

        await clientB.disconnect();
    });

    await t.test('3. Validasi ownership: user lain ditolak dengan FORBIDDEN', async () => {
        store.clearMemoryForTests();
        mockAiEngine.askStreamHandler = async (q, name, conversationId, role, onData) => {
            onData({ type: 'token', content: 'Rahasia user 1' });
            onData({ type: 'done' });
        };

        const owner = mockIo.connectSocket({ userId: 'owner-1' });
        const ack = await owner.send('user_ask', { question: 'Halo' });
        await owner.waitForEvent('ai_stream', (d) => d.type === 'done');
        const convId = ack.conversation_id;

        const intruder = mockIo.connectSocket({ userId: 'intruder-2' });
        const joinAck = await intruder.send('join_conversation', { conversation_id: convId });
        assert.equal(joinAck.ok, false);
        assert.equal(joinAck.error.code, 'FORBIDDEN');

        const errEv = await intruder.waitForEvent('conversation_error');
        assert.equal(errEv.data.code, 'FORBIDDEN');

        const askAck = await intruder.send('user_ask', {
            conversation_id: convId,
            question: 'Coba menyusup',
        });
        assert.equal(askAck.ok, false);
        assert.equal(askAck.error.code, 'FORBIDDEN');

        await owner.disconnect();
        await intruder.disconnect();
    });

    await t.test('4. Idempotency client_message_id & CONVERSATION_BUSY guard', async () => {
        store.clearMemoryForTests();
        let streamCallCount = 0;
        const releaseStream = createDeferred();

        mockAiEngine.askStreamHandler = async (q, name, conversationId, role, onData) => {
            streamCallCount += 1;
            await releaseStream.promise;
            onData({ type: 'token', content: 'OK' });
            onData({ type: 'done' });
        };

        const client = mockIo.connectSocket({ userId: 'user-busy' });
        const firstAck = await client.send('user_ask', {
            question: 'Pertanyaan pertama',
            client_message_id: 'dup-001',
        });
        assert.equal(firstAck.ok, true);
        assert.equal(firstAck.deduplicated, false);

        // Retry pesan yang sama -> deduplicated, tidak memicu call kedua
        const retryAck = await client.send('user_ask', {
            conversation_id: firstAck.conversation_id,
            question: 'Pertanyaan pertama',
            client_message_id: 'dup-001',
        });
        assert.equal(retryAck.ok, true);
        assert.equal(retryAck.deduplicated, true);
        assert.equal(retryAck.run_id, firstAck.run_id);
        assert.equal(streamCallCount, 1);

        // Pesan baru berbeda saat masih aktif -> CONVERSATION_BUSY
        const busyAck = await client.send('user_ask', {
            conversation_id: firstAck.conversation_id,
            question: 'Pertanyaan kedua',
            client_message_id: 'new-002',
        });
        assert.equal(busyAck.ok, false);
        assert.equal(busyAck.error.code, 'CONVERSATION_BUSY');

        releaseStream.resolve();
        await client.waitForEvent('ai_stream', (d) => d.type === 'done');
        await client.disconnect();
    });

    await t.test('5. Stale run recovery memulihkan percakapan jika server restart di tengah stream', async () => {
        store.clearMemoryForTests();
        const convId = 'conv-stale-1';
        const staleRecord = {
            conversation_id: convId,
            owner_user_id: 'user-stale',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            status: 'streaming',
            current_status_message: 'Sedang menyiapkan jawaban',
            messages: [
                {
                    id: 'u-1',
                    role: 'user',
                    content: 'Halo',
                    created_at: new Date().toISOString(),
                    run_id: 'run-old',
                },
            ],
            active_run: {
                run_id: 'run-old',
                mode: 'stream',
                client_message_id: null,
                user_message_id: 'u-1',
                status: 'streaming',
                current_status_message: 'Sedang menyiapkan jawaban',
                partial_text: 'Sebagian jawaban sebelum crash',
                last_seq: 4,
                last_tool: null,
                started_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                owner_instance_id: 'dead-instance-uuid',
            },
            last_run: null,
            client_message_map: {},
        };

        store.memoryStore.set(convId, JSON.stringify(staleRecord));

        const client = mockIo.connectSocket({ userId: 'user-stale' });
        const joinAck = await client.send('join_conversation', { conversation_id: convId });
        assert.equal(joinAck.ok, true);
        assert.equal(joinAck.status, 'error');
        assert.equal(joinAck.active_run, null);
        assert.equal(joinAck.last_run.status, 'interrupted');
        assert.equal(joinAck.messages.length, 2);
        assert.equal(joinAck.messages[1].status, 'interrupted');
        assert.equal(joinAck.messages[1].content, 'Sebagian jawaban sebelum crash');

        // Percakapan bisa menerima pertanyaan baru setelah dipulihkan
        mockAiEngine.askStreamHandler = async (q, name, cId, role, onData) => {
            onData({ type: 'token', content: 'Berhasil lanjut!' });
            onData({ type: 'done' });
        };

        const askAck = await client.send('user_ask', {
            conversation_id: convId,
            question: 'Coba lagi',
        });
        assert.equal(askAck.ok, true);
        await client.waitForEvent('ai_stream', (d) => d.type === 'done');
        await client.disconnect();
    });

    await t.test('6. Jalur send_message (non-stream) & multi-socket pada percakapan sama', async () => {
        store.clearMemoryForTests();
        const readyToReply = createDeferred();

        mockAiEngine.askHandler = async () => {
            await readyToReply.promise;
            return { data: { answer: 'Jawaban non-stream bersama' } };
        };

        const tab1 = mockIo.connectSocket({ userId: 'user-multi' });
        const tab2 = mockIo.connectSocket({ userId: 'user-multi' });

        const sendAck = await tab1.send('send_message', {
            message: 'Tanya lewat send_message',
        });
        assert.equal(sendAck.ok, true);
        const convId = sendAck.conversation_id;

        const tab2Join = await tab2.send('join_conversation', {
            conversation_id: convId,
        });
        assert.equal(tab2Join.ok, true);

        readyToReply.resolve();

        const [ev1, ev2] = await Promise.all([
            tab1.waitForEvent('receive_message', (d) => d.error === false),
            tab2.waitForEvent('receive_message', (d) => d.error === false),
        ]);

        assert.equal(ev1.data.conversation_id, convId);
        assert.deepEqual(ev1.data.answer, { answer: 'Jawaban non-stream bersama' });
        assert.equal(ev2.data.conversation_id, convId);
        assert.deepEqual(ev2.data.answer, { answer: 'Jawaban non-stream bersama' });

        await tab1.disconnect();
        await tab2.disconnect();
    });

    await t.test('7. HTTP fallback GET /api/conversations/:conversationId/sync', async () => {
        store.clearMemoryForTests();
        await store.createConversation({ conversationId: 'conv-http-1', ownerUserId: 'user-http' });
        const controller = new ChatController({ chatServices });

        const resOwner = createMockRes();
        await controller.syncConversation(
            {
                params: { conversationId: 'conv-http-1' },
                query: {},
                sessionId: 'sess-http',
                session: { usrgpUsrId: 'user-http' },
            },
            resOwner
        );
        assert.equal(resOwner.statusCode, 200);
        assert.equal(resOwner.body.success, true);
        assert.equal(resOwner.body.data.conversation_id, 'conv-http-1');

        const resOther = createMockRes();
        await controller.syncConversation(
            {
                params: { conversationId: 'conv-http-1' },
                query: {},
                sessionId: 'sess-other',
                session: { usrgpUsrId: 'user-lain' },
            },
            resOther
        );
        assert.equal(resOther.statusCode, 403);
        assert.equal(resOther.body.code, 'FORBIDDEN');

        const resMissing = createMockRes();
        await controller.syncConversation(
            {
                params: { conversationId: 'conv-tidak-ada' },
                query: {},
                sessionId: 'sess-http',
                session: { usrgpUsrId: 'user-http' },
            },
            resMissing
        );
        assert.equal(resMissing.statusCode, 404);
        assert.equal(resMissing.body.code, 'CONVERSATION_NOT_FOUND');
    });
});
