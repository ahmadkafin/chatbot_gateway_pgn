import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { initSocket } from '../src/socket/initSocket.js';
import auth, {
    USER_NAME_COOKIE_NAME,
    buildUserNameCookie,
    createAuthHttp,
} from '../src/middlewares/auth.js';

function createMockRedis(sessions = {}) {
    return {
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

function normalizeSetCookies(headerVal) {
    if (!headerVal) return [];
    return Array.isArray(headerVal) ? headerVal : [String(headerVal)];
}

function dispatchSocketRequest(httpServer, { url, headers = {}, method = 'GET' }) {
    return new Promise((resolve, reject) => {
        const normalizedHeaders = {};
        for (const [k, v] of Object.entries(headers)) {
            normalizedHeaders[k.toLowerCase()] = v;
        }

        const req = new EventEmitter();
        req.method = method;
        req.url = url;
        req.headers = normalizedHeaders;
        req.connection = {};
        req.socket = { remoteAddress: '127.0.0.1' };
        req.destroy = () => {};
        req.resume = () => {};

        const resHeaders = {};
        const chunks = [];
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headersSent = false;
        res.setHeader = (name, value) => {
            resHeaders[name.toLowerCase()] = value;
        };
        res.getHeader = (name) => resHeaders[name.toLowerCase()];
        res.removeHeader = (name) => {
            delete resHeaders[name.toLowerCase()];
        };
        res.writeHead = (statusCode, headersObj) => {
            if (typeof statusCode === 'number') {
                res.statusCode = statusCode;
            }
            if (headersObj && typeof headersObj === 'object') {
                for (const [k, v] of Object.entries(headersObj)) {
                    res.setHeader(k, v);
                }
            }
            res.headersSent = true;
            return res;
        };
        res.write = (chunk) => {
            if (chunk) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            return true;
        };
        res.end = (chunk) => {
            if (chunk) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            res.headersSent = true;
            res.emit('finish');
            resolve({
                statusCode: res.statusCode,
                headers: resHeaders,
                body: Buffer.concat(chunks).toString('utf8'),
            });
            return res;
        };

        try {
            httpServer.emit('request', req, res);
        } catch (err) {
            reject(err);
        }
    });
}

test('buildUserNameCookie membentuk cookie non-HttpOnly dengan encoding yang benar', () => {
    const cookie = buildUserNameCookie('Local Dev User');
    assert.ok(cookie.startsWith(`${USER_NAME_COOKIE_NAME}=Local%20Dev%20User`));
    assert.ok(cookie.includes('Path=/'));
    assert.ok(cookie.includes('SameSite=Lax'));
    assert.equal(/HttpOnly/i.test(cookie), false);
    assert.equal(/;\s*Secure/i.test(cookie), false);

    const prodCookie = buildUserNameCookie('Ahmad Kafin', {
        sameSite: 'None',
        secure: true,
        domain: '.example.com',
    });
    assert.ok(prodCookie.startsWith(`${USER_NAME_COOKIE_NAME}=Ahmad%20Kafin`));
    assert.ok(prodCookie.includes('SameSite=None'));
    assert.ok(prodCookie.includes('Domain=.example.com'));
    assert.ok(prodCookie.includes('Secure'));
    assert.equal(/HttpOnly/i.test(prodCookie), false);

    const fallbackCookie = buildUserNameCookie('   ');
    assert.ok(fallbackCookie.startsWith(`${USER_NAME_COOKIE_NAME}=User`));
});

test('Socket.IO handshake menyetel cookie ULFA_USER_NAME dan CORS credentials', async () => {
    const mockRedis = createMockRedis({
        'digio:sessions:sess-123': {
            usrgpUsrId: 'u-123',
            usersNames: 'Ahmad Kafin',
            groupNames: 'admin',
        },
    });

    const httpServer = http.createServer();
    const io = initSocket(httpServer);
    auth(io, { redis: mockRedis });

    const socketPath = (io.path() || '/socket.io').replace(/\/$/, '');
    const handshakeUrl = `${socketPath}/?EIO=4&transport=polling`;

    try {
        // Case A: Localhost bypass
        const resLocal = await dispatchSocketRequest(httpServer, {
            url: handshakeUrl,
            headers: { origin: 'http://localhost:5173' },
        });
        assert.equal(resLocal.statusCode, 200);
        assert.equal(resLocal.headers['access-control-allow-origin'], 'http://localhost:5173');
        assert.equal(resLocal.headers['access-control-allow-credentials'], 'true');
        const localCookies = normalizeSetCookies(resLocal.headers['set-cookie']);
        const userCookieLocal = localCookies.find((c) =>
            c.startsWith(`${USER_NAME_COOKIE_NAME}=`)
        );
        assert.ok(userCookieLocal, 'Cookie ULFA_USER_NAME harus ada pada handshake localhost');
        assert.ok(userCookieLocal.includes(`${USER_NAME_COOKIE_NAME}=Local%20Dev%20User`));
        assert.equal(/HttpOnly/i.test(userCookieLocal), false);

        // Case B: Redis session
        const resRedis = await dispatchSocketRequest(httpServer, {
            url: handshakeUrl,
            headers: {
                origin: 'https://app.internal.test',
                cookie: 'digio_sessionID=sess-123',
            },
        });
        assert.equal(resRedis.statusCode, 200);
        const redisCookies = normalizeSetCookies(resRedis.headers['set-cookie']);
        const userCookieRedis = redisCookies.find((c) =>
            c.startsWith(`${USER_NAME_COOKIE_NAME}=`)
        );
        assert.ok(userCookieRedis, 'Cookie ULFA_USER_NAME harus ada pada handshake session Redis');
        assert.ok(userCookieRedis.includes(`${USER_NAME_COOKIE_NAME}=Ahmad%20Kafin`));

        // Case C: Unauthenticated (tanpa cookie dan bukan localhost)
        const resUnauth = await dispatchSocketRequest(httpServer, {
            url: handshakeUrl,
            headers: {
                origin: 'https://app.internal.test',
            },
        });
        const unauthCookies = normalizeSetCookies(resUnauth.headers['set-cookie']);
        const userCookieUnauth = unauthCookies.find((c) =>
            c.startsWith(`${USER_NAME_COOKIE_NAME}=`)
        );
        assert.equal(userCookieUnauth, undefined);
    } finally {
        io.close();
    }
});

test('createAuthHttp menyetel cookie ULFA_USER_NAME saat terautentikasi dan menolak 401 saat tidak ada sesi', async () => {
    const mockRedis = createMockRedis({
        'digio:sessions:sess-http': {
            usrgpUsrId: 'u-http',
            usersNames: 'Siti Rahma',
            groupNames: 'users',
        },
    });
    const middleware = createAuthHttp(mockRedis);

    function createRes() {
        const headers = {};
        return {
            statusCode: 200,
            body: null,
            headers,
            getHeader(name) {
                return headers[name];
            },
            setHeader(name, value) {
                headers[name] = value;
            },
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

    // Authenticated via Redis session
    const reqOk = {
        headers: {
            origin: 'https://app.internal.test',
            cookie: 'digio_sessionID=sess-http',
        },
    };
    const resOk = createRes();
    let nextCalled = false;
    await middleware(reqOk, resOk, () => {
        nextCalled = true;
    });
    assert.equal(nextCalled, true);
    assert.equal(reqOk.sessionId, 'sess-http');
    assert.ok(String(resOk.headers['Set-Cookie']).includes(`${USER_NAME_COOKIE_NAME}=Siti%20Rahma`));

    // Unauthenticated
    const reqFail = {
        headers: {
            origin: 'https://app.internal.test',
        },
    };
    const resFail = createRes();
    let nextFailCalled = false;
    await middleware(reqFail, resFail, () => {
        nextFailCalled = true;
    });
    assert.equal(nextFailCalled, false);
    assert.equal(resFail.statusCode, 401);
    assert.equal(resFail.headers['Set-Cookie'], undefined);
});
