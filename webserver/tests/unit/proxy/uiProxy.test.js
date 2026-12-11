/**
 * Unit tests for the browser-facing full-UI forwarding proxy.
 *
 * The proxy is built as a factory taking { relayManager, verifyAccessToken } so
 * we can drive it with fakes — no real relay socket, portal, or TLS needed.
 */
process.env.RELAY_FORWARD_SECRET = 'unit-test-forward-secret';
// These tests describe the door without the version shield; haShield.test.js
// covers it switched on.
process.env.SHIELD_ENABLED = 'false';

const { EventEmitter } = require('events');
const WebSocket = require('ws');
const config = require('../../../src/config/config');
const {
	createUiProxy,
	originalHost,
	collectRequestHeaders,
	filterResponseHeaders,
	applyResponseHeaders,
	stripOwnCookie,
	isWebhookPath,
	isStaticFrontendPath,
	clientIp
} = require('../../../src/proxy/uiProxy');

/** Let pending microtasks/immediates run (async authorise path in handlers). */
function tick() {
	return new Promise((resolve) => setImmediate(resolve));
}

function fakeReq({ method = 'GET', url = '/', headers = {}, rawHeaders = [] } = {}) {
	const req = new EventEmitter();
	req.method = method;
	req.url = url;
	req.headers = headers;
	req.rawHeaders = rawHeaders;
	return req;
}

function fakeRes() {
	let resolveDone;
	const done = new Promise((r) => { resolveDone = r; });
	return {
		statusCode: 0,
		headers: {},
		body: null,
		done,
		writeHead(status, hdrs) { this.statusCode = status; if (hdrs) { Object.assign(this.headers, hdrs); } },
		setHeader(k, v) { this.headers[k] = v; },
		end(b) { this.body = b; resolveDone(); }
	};
}

function fakeBrowserWs() {
	const ws = new EventEmitter();
	ws.readyState = WebSocket.OPEN;
	ws.sent = [];
	ws.closed = null;
	ws.send = (d) => ws.sent.push(d);
	ws.close = (code, reason) => { ws.closed = { code, reason }; };
	return ws;
}

describe('uiProxy.originalHost', () => {
	test('prefers X-HA-Original-Host (the shared wildcard rewrites Host)', () => {
		const req = fakeReq({ headers: { host: '127.0.0.1:8099', 'x-ha-original-host': 'nyvyn.home.vome.io' } });
		expect(originalHost(req)).toBe('nyvyn.home.vome.io');
	});

	test('falls back to Host when no original-host header is present', () => {
		expect(originalHost(fakeReq({ headers: { host: 'nyvyn.home.vome.io' } }))).toBe('nyvyn.home.vome.io');
		expect(originalHost(fakeReq({ headers: {} }))).toBe('');
	});
});

describe('uiProxy header helpers', () => {
	test('collectRequestHeaders strips hop-by-hop and our own cookie', () => {
		const req = fakeReq({ rawHeaders: [
			'Host', 'nyvyn.vome.io',
			'Connection', 'keep-alive',
			'Cookie', 'vome_fwd=secret; ha_theme=dark',
			'Accept', 'text/html'
		] });
		const out = collectRequestHeaders(req, config.relay.forwardCookieName);
		const map = Object.fromEntries(out);
		expect(map.Host).toBeUndefined();
		expect(map.Connection).toBeUndefined();
		expect(map.Accept).toBe('text/html');
		expect(map.Cookie).toBe('ha_theme=dark'); // our cookie removed, HA's kept
	});

	// Regression: nginx adds these so the rate limit can tell visitors apart.
	// If they cross the tunnel, HA's forwarded middleware 400s *every* request
	// on a stock install (no http.use_x_forwarded_for) — a total outage of the
	// friendly domain, not a degraded feature.
	test('collectRequestHeaders strips the proxy hop headers nginx adds', () => {
		const req = fakeReq({ rawHeaders: [
			'X-Forwarded-For', '203.0.113.9, 10.0.0.1',
			'X-Real-IP', '203.0.113.9',
			'X-Forwarded-Proto', 'https',
			'X-Forwarded-Host', 'gamlabio.home.vome.io',
			'X-Forwarded-Port', '443',
			'Forwarded', 'for=203.0.113.9;proto=https',
			'Accept', 'text/html'
		] });
		const map = Object.fromEntries(collectRequestHeaders(req, config.relay.forwardCookieName));
		for (const name of ['X-Forwarded-For', 'X-Real-IP', 'X-Forwarded-Proto',
			'X-Forwarded-Host', 'X-Forwarded-Port', 'Forwarded']) {
			expect(map[name]).toBeUndefined();
		}
		expect(map.Accept).toBe('text/html'); // ordinary headers still cross
	});

	test('collectRequestHeaders strips hop headers whatever their casing', () => {
		const req = fakeReq({ rawHeaders: ['x-forwarded-for', '203.0.113.9'] });
		expect(collectRequestHeaders(req, 'vome_fwd')).toEqual([]);
	});

	test('collectRequestHeaders drops a Cookie header that held only our cookie', () => {
		const req = fakeReq({ rawHeaders: ['Cookie', 'vome_fwd=secret'] });
		expect(collectRequestHeaders(req, 'vome_fwd')).toEqual([]);
	});

	test('stripOwnCookie keeps other cookies', () => {
		expect(stripOwnCookie('a=1; vome_fwd=x; b=2', 'vome_fwd')).toBe('a=1; b=2');
		expect(stripOwnCookie('vome_fwd=x', 'vome_fwd')).toBe('');
	});

	test('filterResponseHeaders drops hop-by-hop, keeps duplicates', () => {
		const out = filterResponseHeaders([
			['Content-Type', 'text/html'],
			['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2'],
			['Transfer-Encoding', 'chunked']
		]);
		expect(out).toEqual([
			['Content-Type', 'text/html'], ['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2']
		]);
	});

	test('applyResponseHeaders coalesces duplicate Set-Cookie into an array', () => {
		const res = fakeRes();
		applyResponseHeaders(res, [['Set-Cookie', 'a=1'], ['Set-Cookie', 'b=2'], ['X', 'y']]);
		expect(res.headers['Set-Cookie']).toEqual(['a=1', 'b=2']);
		expect(res.headers.X).toBe('y');
	});
});

describe('uiProxy.httpHandler', () => {
	const authorised = () => ({ serverId: 'rly-1', userId: 'u1' });

	test('redirects an unauthenticated browser to the portal authorise page', async () => {
		const proxy = createUiProxy({ relayManager: {}, verifyAccessToken: () => null });
		const req = fakeReq({ headers: { host: 'nyvyn.vome.io' } });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await res.done;
		expect(res.statusCode).toBe(302);
		expect(res.headers.Location).toContain(config.relay.forwardAuthoriseUrl);
		expect(res.headers.Location).toContain('nyvyn.vome.io');
	});

	test('verifies + redirects using the real host from X-HA-Original-Host', async () => {
		let seenHost;
		const proxy = createUiProxy({
			relayManager: {},
			verifyAccessToken: (_t, host) => { seenHost = host; return null; }
		});
		// Via the shared wildcard, Host is the loopback upstream; the friendly
		// host arrives in X-HA-Original-Host.
		const req = fakeReq({ headers: { host: '127.0.0.1:8099', 'x-ha-original-host': 'nyvyn.home.vome.io' } });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await res.done;
		expect(seenHost).toBe('nyvyn.home.vome.io');
		expect(res.headers.Location).toContain('nyvyn.home.vome.io');
		expect(res.headers.Location).not.toContain('127.0.0.1');
	});

	test('returns 502 when the home is offline', async () => {
		const relay = { forwardHttp: async () => ({ offline: true }) };
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: authorised });
		const req = fakeReq({ headers: { host: 'nyvyn.vome.io' } });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		req.emit('end');
		await res.done;
		expect(res.statusCode).toBe(502);
	});

	test('mirrors the component response (status, headers, body)', async () => {
		const relay = {
			forwardHttp: async (serverId, opts) => {
				expect(serverId).toBe('rly-1');
				expect(opts.path).toBe('/lovelace/0');
				return {
					status: 200,
					headers: [['Content-Type', 'text/html'], ['Set-Cookie', 's=1'], ['Set-Cookie', 't=2']],
					bodyB64: Buffer.from('<html>hi</html>').toString('base64')
				};
			}
		};
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: authorised });
		const req = fakeReq({ method: 'GET', url: '/lovelace/0', headers: { host: 'nyvyn.vome.io' } });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		req.emit('end');
		await res.done;
		expect(res.statusCode).toBe(200);
		expect(res.headers['Content-Type']).toBe('text/html');
		expect(res.headers['Set-Cookie']).toEqual(['s=1', 't=2']);
		expect(res.headers['Content-Length']).toBe(Buffer.byteLength('<html>hi</html>'));
		expect(res.body.toString()).toBe('<html>hi</html>');
	});

	test('forwards the request body as base64', async () => {
		let seen;
		const relay = { forwardHttp: async (_s, opts) => { seen = opts; return { status: 204, headers: [] }; } };
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: authorised });
		const req = fakeReq({ method: 'POST', url: '/api/x', headers: { host: 'h.vome.io' } });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		req.emit('data', Buffer.from('hello'));
		req.emit('end');
		await res.done;
		expect(Buffer.from(seen.bodyB64, 'base64').toString()).toBe('hello');
	});

	test('rejects an over-sized request body with 413', async () => {
		const relay = { forwardHttp: jest.fn() };
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: authorised });
		const req = fakeReq({ method: 'POST', url: '/api/x', headers: { host: 'h.vome.io' } });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		req.emit('data', Buffer.alloc(config.relay.forwardMaxBodyBytes + 1));
		req.emit('end');
		await res.done;
		expect(res.statusCode).toBe(413);
		expect(relay.forwardHttp).not.toHaveBeenCalled();
	});
});

describe('uiProxy.isWebhookPath', () => {
	test('accepts a single opaque webhook id (query ignored)', () => {
		expect(isWebhookPath('/api/webhook/abc123DEF')).toBe(true);
		expect(isWebhookPath('/api/webhook/my-hook_1.2~x')).toBe(true);
		expect(isWebhookPath('/api/webhook/abc?x=1')).toBe(true);
	});

	test('rejects everything else', () => {
		expect(isWebhookPath('/api/webhook/')).toBe(false);
		expect(isWebhookPath('/api/webhook/a/b')).toBe(false);
		expect(isWebhookPath('/api/webhook/..')).toBe(false);
		expect(isWebhookPath('/api/webhook/%2e%2e')).toBe(false); // '%' not in the id alphabet
		expect(isWebhookPath('/api/states')).toBe(false);
		expect(isWebhookPath('/lovelace/0')).toBe(false);
		expect(isWebhookPath('')).toBe(false);
	});
});

describe('uiProxy.isStaticFrontendPath', () => {
	test('matches HA frontend chunks, source maps, static and HACS files', () => {
		expect(isStaticFrontendPath('/frontend_latest/app.1acec4fe4ac86dee.js.map')).toBe(true);
		expect(isStaticFrontendPath('/frontend_es5/core.js')).toBe(true);
		expect(isStaticFrontendPath('/static/fonts/roboto/Roboto-Bold.woff2')).toBe(true);
		expect(isStaticFrontendPath('/hacsfiles/device-card/device-card.js.map')).toBe(true);
		expect(isStaticFrontendPath('/sw-modern.js')).toBe(true);
		expect(isStaticFrontendPath('/manifest.json')).toBe(true);
		expect(isStaticFrontendPath('/local/floorplan.png')).toBe(true);
	});

	test('does not swallow SPA routes, REST or the login surface', () => {
		expect(isStaticFrontendPath('/config/integrations/integration/tuya_local')).toBe(false);
		expect(isStaticFrontendPath('/lovelace/0')).toBe(false);
		expect(isStaticFrontendPath('/api/config/config_entries/flow/abc')).toBe(false);
		expect(isStaticFrontendPath('/auth/login_flow')).toBe(false);
		expect(isStaticFrontendPath('/api/websocket')).toBe(false);
		expect(isStaticFrontendPath('')).toBe(false);
	});
});

describe('uiProxy cookie-less forwarding policy', () => {
	const host = { host: 'nyvyn.home.vome.io' };

	function policyProxy(policy, relayOverrides = {}) {
		const forwarded = [];
		const fetchForwardPolicy = jest.fn(async () => policy);
		const relay = {
			isConnected: () => true,
			forwardHttp: async (serverId, opts) => {
				forwarded.push({ serverId, opts });
				return { status: 200, headers: [], bodyB64: undefined };
			},
			...relayOverrides
		};
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: () => null, fetchForwardPolicy });
		return { proxy, forwarded, fetchForwardPolicy };
	}

	test('webhook policy admits a cookie-less webhook POST', async () => {
		const { proxy, forwarded } = policyProxy({ serverId: 'rly-1', webhooks: true, open: false });
		const req = fakeReq({ method: 'POST', url: '/api/webhook/abc123', headers: host });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await tick();
		req.emit('end');
		await res.done;
		expect(res.statusCode).toBe(200);
		expect(forwarded[0].serverId).toBe('rly-1');
		expect(forwarded[0].opts.path).toBe('/api/webhook/abc123');
	});

	test('webhook policy does NOT admit non-webhook paths or odd methods', async () => {
		const { proxy, forwarded } = policyProxy({ serverId: 'rly-1', webhooks: true, open: false });
		for (const [method, url] of [
			['POST', '/api/states'],
			['DELETE', '/api/webhook/abc123'],
			['POST', '/api/webhook/abc/extra'],
			['GET', '/lovelace/0']
		]) {
			const req = fakeReq({ method, url, headers: host });
			const res = fakeRes();
			proxy.httpHandler(req, res);
			await res.done;
			expect(res.statusCode).toBe(302);
		}
		expect(forwarded).toHaveLength(0);
	});

	test('open policy admits any cookie-less request', async () => {
		const { proxy, forwarded } = policyProxy({ serverId: 'rly-1', webhooks: false, open: true });
		const req = fakeReq({ method: 'GET', url: '/lovelace/0', headers: host });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await tick();
		req.emit('end');
		await res.done;
		expect(res.statusCode).toBe(200);
		expect(forwarded[0].opts.path).toBe('/lovelace/0');
	});

	test('policy miss keeps the cookie gate (302 to authorise)', async () => {
		const { proxy } = policyProxy(null);
		const req = fakeReq({ method: 'POST', url: '/api/webhook/abc123', headers: host });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await res.done;
		expect(res.statusCode).toBe(302);
		expect(res.headers.Location).toContain(config.relay.forwardAuthoriseUrl);
	});

	test('policy lookups are cached per host', async () => {
		const { proxy, fetchForwardPolicy } = policyProxy({ serverId: 'rly-1', webhooks: true, open: false });
		for (let i = 0; i < 3; i++) {
			const req = fakeReq({ method: 'POST', url: '/api/webhook/abc123', headers: host });
			const res = fakeRes();
			proxy.httpHandler(req, res);
			await tick();
			req.emit('end');
			await res.done;
		}
		expect(fetchForwardPolicy).toHaveBeenCalledTimes(1);
	});

	test('a failing policy lookup fails closed, not crashed', async () => {
		const fetchForwardPolicy = jest.fn(async () => { throw new Error('portal down'); });
		const proxy = createUiProxy({
			relayManager: {},
			verifyAccessToken: () => null,
			fetchForwardPolicy
		});
		const req = fakeReq({ method: 'POST', url: '/api/webhook/abc123', headers: host });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await res.done;
		expect(res.statusCode).toBe(302);
	});

	test('open policy admits a cookie-less WebSocket; webhook-only does not', async () => {
		function fakeSocket() {
			return { writable: true, written: '', destroyed: false,
				write(s) { this.written += s; }, destroy() { this.destroyed = true; } };
		}
		const open = policyProxy({ serverId: 'rly-1', webhooks: false, open: true },
			{ isConnected: () => false }); // offline → 502 proves auth passed
		let socket = fakeSocket();
		await open.proxy.handleUpgrade(
			fakeReq({ url: '/api/websocket', headers: host }), socket, Buffer.alloc(0));
		expect(socket.written).toContain('502');

		const hooksOnly = policyProxy({ serverId: 'rly-1', webhooks: true, open: false });
		socket = fakeSocket();
		await hooksOnly.proxy.handleUpgrade(
			fakeReq({ url: '/api/websocket', headers: host }), socket, Buffer.alloc(0));
		expect(socket.written).toContain('401');
	});
});

describe('uiProxy.handleUpgrade', () => {
	function fakeSocket() {
		return { writable: true, written: '', destroyed: false,
			write(s) { this.written += s; }, destroy() { this.destroyed = true; } };
	}

	test('aborts an unauthenticated upgrade with 401', async () => {
		const proxy = createUiProxy({
			relayManager: { isConnected: () => true },
			verifyAccessToken: () => null,
			fetchForwardPolicy: async () => null
		});
		const socket = fakeSocket();
		await proxy.handleUpgrade(fakeReq({ url: '/api/websocket', headers: { host: 'h.vome.io' } }), socket, Buffer.alloc(0));
		expect(socket.written).toContain('401');
		expect(socket.destroyed).toBe(true);
	});

	test('aborts a non-/api/websocket upgrade with 404', () => {
		const proxy = createUiProxy({ relayManager: { isConnected: () => true }, verifyAccessToken: () => ({ serverId: 'rly-1' }) });
		const socket = fakeSocket();
		proxy.handleUpgrade(fakeReq({ url: '/other', headers: { host: 'h.vome.io' } }), socket, Buffer.alloc(0));
		expect(socket.written).toContain('404');
	});

	test('admits a LAN-tunnel WebSocket path past the path gate (auth still applies)', async () => {
		const proxy = createUiProxy({
			relayManager: { isConnected: () => false },
			verifyAccessToken: () => ({ serverId: 'rly-1' }),
			fetchForwardPolicy: async () => null
		});
		const socket = fakeSocket();
		await proxy.handleUpgrade(
			fakeReq({ url: '/t/nas/ws', headers: { host: 'h.vome.io' } }), socket, Buffer.alloc(0));
		// Path allowed; home offline → 502 (not 404).
		expect(socket.written).toContain('502');
	});

	test('admits a hassio_ingress WebSocket path past the path gate (auth still applies)', async () => {
		const proxy = createUiProxy({
			relayManager: { isConnected: () => false },
			verifyAccessToken: () => ({ serverId: 'rly-1' }),
			fetchForwardPolicy: async () => null
		});
		const socket = fakeSocket();
		await proxy.handleUpgrade(
			fakeReq({ url: '/api/hassio_ingress/GSGu9YdR_f9Nnr1Fl5VUjae319uBrmWy9Oq9qsLahlU/ws', headers: { host: 'h.vome.io' } }),
			socket, Buffer.alloc(0));
		// Path allowed; home offline → 502 (not 404).
		expect(socket.written).toContain('502');
	});

	test('aborts with 502 when the home is offline', async () => {
		// Awaited: resolving where a home lives (relay tunnel or a hosted
		// instance's own port) is a lookup, so the handler is asynchronous
		// even for a request that carries a valid cookie.
		const proxy = createUiProxy({
			relayManager: { isConnected: () => false },
			verifyAccessToken: () => ({ serverId: 'rly-1' }),
			fetchForwardPolicy: async () => null
		});
		const socket = fakeSocket();
		await proxy.handleUpgrade(
			fakeReq({ url: '/api/websocket', headers: { host: 'h.vome.io' } }), socket, Buffer.alloc(0));
		expect(socket.written).toContain('502');
	});
});

describe('uiProxy.bridge', () => {
	function mockRelay() {
		const calls = [];
		let handlers = null;
		return {
			calls,
			get handlers() { return handlers; },
			isConnected: () => true,
			registerTunnel: (id, sid, h) => { handlers = h; calls.push(['register', id, sid]); },
			unregisterTunnel: (id) => calls.push(['unregister', id]),
			openWs: (sid, f) => { calls.push(['open', f]); return true; },
			sendWs: (sid, f) => calls.push(['data', f]),
			closeWs: (sid, f) => calls.push(['close', f])
		};
	}

	test('opens the component socket, queues browser frames until ack, then flushes', () => {
		const relay = mockRelay();
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: () => ({ serverId: 'rly-1' }) });
		const browser = fakeBrowserWs();
		proxy.bridge(browser, fakeReq({ url: '/api/websocket', rawHeaders: [] }), 'rly-1');

		expect(relay.calls.find((c) => c[0] === 'open')).toBeTruthy();
		// A frame arriving before ack is queued, not sent.
		browser.emit('message', Buffer.from('{"type":"auth"}'), false);
		expect(relay.calls.filter((c) => c[0] === 'data')).toHaveLength(0);
		// Ack flushes the queue in order.
		relay.handlers.onAck();
		const dataFrames = relay.calls.filter((c) => c[0] === 'data');
		expect(dataFrames).toHaveLength(1);
		expect(dataFrames[0][1].text).toBe('{"type":"auth"}');
	});

	test('relays component frames to the browser (text + binary)', () => {
		const relay = mockRelay();
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: () => ({ serverId: 'rly-1' }) });
		const browser = fakeBrowserWs();
		proxy.bridge(browser, fakeReq({ url: '/api/websocket', rawHeaders: [] }), 'rly-1');
		relay.handlers.onData({ text: 'hello' });
		relay.handlers.onData({ dataB64: Buffer.from([1, 2, 3]).toString('base64') });
		expect(browser.sent[0]).toBe('hello');
		expect(Buffer.isBuffer(browser.sent[1]) && Array.from(browser.sent[1])).toEqual([1, 2, 3]);
	});

	test('component close closes the browser socket', () => {
		const relay = mockRelay();
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: () => ({ serverId: 'rly-1' }) });
		const browser = fakeBrowserWs();
		proxy.bridge(browser, fakeReq({ url: '/api/websocket', rawHeaders: [] }), 'rly-1');
		relay.handlers.onClose({ code: 1011, reason: 'gone' });
		expect(browser.closed).toMatchObject({ code: 1011 });
	});

	test('browser close tears down the tunnel and tells the component', () => {
		const relay = mockRelay();
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: () => ({ serverId: 'rly-1' }) });
		const browser = fakeBrowserWs();
		proxy.bridge(browser, fakeReq({ url: '/api/websocket', rawHeaders: [] }), 'rly-1');
		relay.handlers.onAck();
		browser.emit('close', 1000, Buffer.from('bye'));
		expect(relay.calls.find((c) => c[0] === 'unregister')).toBeTruthy();
		expect(relay.calls.find((c) => c[0] === 'close')).toBeTruthy();
	});

	test('closes the browser when the component refuses to open', () => {
		const relay = mockRelay();
		relay.openWs = () => false;
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: () => ({ serverId: 'rly-1' }) });
		const browser = fakeBrowserWs();
		proxy.bridge(browser, fakeReq({ url: '/api/websocket', rawHeaders: [] }), 'rly-1');
		expect(browser.closed).toMatchObject({ code: 1011 });
	});
});

describe('uiProxy.clientIp', () => {
	const original = config.relay.forwardTrustedProxies;

	afterEach(() => { config.relay.forwardTrustedProxies = original; });

	function req({ peer = '10.0.0.1', realIp = null } = {}) {
		const r = fakeReq({ headers: realIp ? { 'x-real-ip': realIp } : {} });
		r.socket = { remoteAddress: peer };
		return r;
	}

	test('trusts X-Real-IP when no trusted-proxy list is configured', () => {
		config.relay.forwardTrustedProxies = [];
		expect(clientIp(req({ peer: '10.0.0.1', realIp: '203.0.113.7' }))).toBe('203.0.113.7');
	});

	test('falls back to the socket peer when the header is absent', () => {
		config.relay.forwardTrustedProxies = [];
		expect(clientIp(req({ peer: '10.0.0.1' }))).toBe('10.0.0.1');
	});

	test('honours X-Real-IP from a listed proxy', () => {
		config.relay.forwardTrustedProxies = ['10.0.0.1'];
		expect(clientIp(req({ peer: '10.0.0.1', realIp: '203.0.113.7' }))).toBe('203.0.113.7');
	});

	test('an unlisted peer cannot mint itself a fresh bucket', () => {
		// The security property: once a trusted list exists, someone who reaches
		// the proxy port directly is keyed on where they actually came from, so
		// rotating X-Real-IP does not reset their budget.
		config.relay.forwardTrustedProxies = ['10.0.0.1'];
		expect(clientIp(req({ peer: '198.51.100.4', realIp: '203.0.113.7' }))).toBe('198.51.100.4');
	});

	test('degrades to a single shared bucket rather than throwing', () => {
		config.relay.forwardTrustedProxies = [];
		expect(clientIp(fakeReq({ headers: {} }))).toBe('unknown');
	});
});

describe('uiProxy rate limits on unauthenticated traffic', () => {
	const host = { host: 'nyvyn.home.vome.io' };

	/**
	 * A proxy whose limiter refuses everything (`allow: false`) or nothing,
	 * recording the calls so we can assert which bucket was charged.
	 */
	function limitedProxy({ allow = true, policy = null, cookieOk = false } = {}) {
		const calls = [];
		const checkRateLimit = jest.fn(async (identifier, action, limit, windowMs) => {
			calls.push({ identifier, action, limit, windowMs });
			return { allowed: allow, current: allow ? 1 : limit + 1, limit, resetTime: Date.now() + 60000 };
		});
		const fetchForwardPolicy = jest.fn(async () => policy);
		const relay = {
			isConnected: () => true,
			forwardHttp: async () => ({ status: 200, headers: [], bodyB64: undefined })
		};
		const proxy = createUiProxy({
			relayManager: relay,
			verifyAccessToken: () => (cookieOk ? { serverId: 'rly-1', userId: 'u1' } : null),
			fetchForwardPolicy,
			checkRateLimit
		});
		return { proxy, calls, checkRateLimit, fetchForwardPolicy };
	}

	async function runHttp(proxy, reqOpts) {
		const req = fakeReq(reqOpts);
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await tick();
		req.emit('end');
		await res.done;
		return res;
	}

	test('refuses an over-budget request with 429 and Retry-After', async () => {
		const { proxy } = limitedProxy({ allow: false });
		const res = await runHttp(proxy, { url: '/lovelace', headers: host });
		expect(res.statusCode).toBe(429);
		expect(Number(res.headers['Retry-After'])).toBeGreaterThan(0);
	});

	test('never charges a request that carries a valid forwarding cookie', async () => {
		// Vome already checked ownership and subscription to mint it, so paid
		// remote access must not be throttled by a noisy neighbour on its NAT.
		const { proxy, checkRateLimit } = limitedProxy({ allow: false, cookieOk: true });
		const res = await runHttp(proxy, { url: '/lovelace', headers: host });
		expect(res.statusCode).toBe(200);
		expect(checkRateLimit).not.toHaveBeenCalled();
	});

	test('open mode is rate limited — that is the whole point', async () => {
		// `open` skips the cookie gate, so without this an attacker who learns
		// the hostname gets an unmetered channel to Home Assistant's login form.
		const { proxy, calls } = limitedProxy({ allow: false, policy: { serverId: 'rly-1', open: true } });
		const res = await runHttp(proxy, { url: '/lovelace', headers: host });
		expect(res.statusCode).toBe(429);
		expect(calls[0].action).toBe('fwd_unauth');
	});

	test('charges the tight bucket for HA login and token endpoints', async () => {
		const { proxy, calls } = limitedProxy({ policy: { serverId: 'rly-1', open: true } });
		await runHttp(proxy, { method: 'POST', url: '/auth/login_flow', headers: host });
		expect(calls[0].action).toBe('fwd_unauth_auth');
		expect(calls[0].limit).toBe(config.relay.forwardAuthRateMax);
		expect(calls[0].limit).toBeLessThan(config.relay.forwardRateMax);
	});

	test('frontend chunks and source maps use the larger static bucket', async () => {
		// Regression: a Settings → Integrations browse with DevTools open
		// fetched 600+ `/frontend_latest/*.js.map` files and 429'd a logged-in
		// open-mode session.  Those are not a password-guessing surface.
		const { proxy, calls } = limitedProxy({ policy: { serverId: 'rly-1', open: true } });
		await runHttp(proxy, { url: '/frontend_latest/app.1acec4fe4ac86dee.js.map', headers: host });
		expect(calls[0].action).toBe('fwd_unauth_static');
		expect(calls[0].limit).toBe(config.relay.forwardStaticRateMax);
		expect(calls[0].limit).toBeGreaterThan(config.relay.forwardRateMax);
	});

	test('an SPA route still charges the general bucket', async () => {
		const { proxy, calls } = limitedProxy({ policy: { serverId: 'rly-1', open: true } });
		await runHttp(proxy, { url: '/config/integrations/integration/tuya_local', headers: host });
		expect(calls[0].action).toBe('fwd_unauth');
		expect(calls[0].limit).toBe(config.relay.forwardRateMax);
	});

	test('a query string cannot smuggle a login attempt into the loose bucket', async () => {
		const { proxy, calls } = limitedProxy({ policy: { serverId: 'rly-1', open: true } });
		await runHttp(proxy, { url: '/auth/token?redirect=/lovelace', headers: host });
		expect(calls[0].action).toBe('fwd_unauth_auth');
	});

	test('spends the budget before touching the portal', async () => {
		// Otherwise a flood becomes portal load instead of a cheap 429.
		const { proxy, fetchForwardPolicy } = limitedProxy({ allow: false, policy: { serverId: 'rly-1', open: true } });
		await runHttp(proxy, { url: '/lovelace', headers: host });
		expect(fetchForwardPolicy).not.toHaveBeenCalled();
	});

	test('fails open when the limiter itself is broken', async () => {
		// Redis being unreachable must not take remote access down with it.
		const proxy = createUiProxy({
			relayManager: { isConnected: () => true, forwardHttp: async () => ({ status: 200, headers: [] }) },
			verifyAccessToken: () => null,
			fetchForwardPolicy: async () => ({ serverId: 'rly-1', open: true }),
			checkRateLimit: async () => { throw new Error('redis down'); }
		});
		const res = await runHttp(proxy, { url: '/lovelace', headers: host });
		expect(res.statusCode).toBe(200);
	});

	test('aborts an over-budget WebSocket upgrade with 429', async () => {
		const { proxy, calls } = limitedProxy({ allow: false, policy: { serverId: 'rly-1', open: true } });
		const socket = { writable: true, written: '', destroyed: false,
			write(s) { this.written += s; }, destroy() { this.destroyed = true; } };
		await proxy.handleUpgrade(fakeReq({ url: '/api/websocket', headers: host }), socket, Buffer.alloc(0));
		expect(socket.written).toContain('429');
		expect(socket.destroyed).toBe(true);
		expect(calls[0].action).toBe('fwd_unauth_ws');
		expect(calls[0].limit).toBe(config.relay.forwardWsRateMax);
	});

	test('a bucket set to 0 is disabled', async () => {
		const originalMax = config.relay.forwardRateMax;
		config.relay.forwardRateMax = 0;
		try {
			const { proxy, checkRateLimit } = limitedProxy({ allow: false, policy: { serverId: 'rly-1', open: true } });
			const res = await runHttp(proxy, { url: '/lovelace', headers: host });
			expect(checkRateLimit).not.toHaveBeenCalled();
			expect(res.statusCode).toBe(200);
		} finally {
			config.relay.forwardRateMax = originalMax;
		}
	});
});

describe('uiProxy blocks brute-forced logins', () => {
	const host = { host: 'nyvyn.home.vome.io' };
	const LOGIN = '/auth/login_flow/abc123';

	/** A proxy whose login guard is a spy, with a scripted block verdict. */
	function guardedProxy({ blocked = null, cookieOk = false, body } = {}) {
		const observed = [];
		const loginGuard = {
			isBlocked: jest.fn(async () => blocked),
			observe: jest.fn(async (serverId, ip, verdict) => {
				observed.push({ serverId, ip, verdict });
				return null;
			}),
			recordFailure: jest.fn(),
			recordSuccess: jest.fn()
		};
		const relay = {
			isConnected: () => true,
			forwardHttp: async () => ({ status: 200, headers: [], bodyB64: body })
		};
		const proxy = createUiProxy({
			relayManager: relay,
			verifyAccessToken: () => (cookieOk ? { serverId: 'rly-1', userId: 'u1' } : null),
			fetchForwardPolicy: async () => ({ serverId: 'rly-1', open: true }),
			checkRateLimit: async (_i, _a, limit) => ({ allowed: true, current: 1, limit, resetTime: 0 }),
			loginGuard
		});
		return { proxy, loginGuard, observed };
	}

	async function runHttp(proxy, reqOpts) {
		const req = fakeReq(reqOpts);
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await tick();
		req.emit('end');
		await res.done;
		return res;
	}

	const failureBody = Buffer.from(JSON.stringify({
		type: 'form', errors: { base: 'invalid_auth' }
	})).toString('base64');

	test('refuses a blocked client with 429 and Retry-After', async () => {
		const { proxy } = guardedProxy({ blocked: { retryAfter: 900 } });
		const res = await runHttp(proxy, { method: 'POST', url: LOGIN, headers: host });
		expect(res.statusCode).toBe(429);
		expect(res.headers['Retry-After']).toBe('900');
	});

	test('a failed login is counted', async () => {
		const { proxy, observed } = guardedProxy({ body: failureBody });
		await runHttp(proxy, { method: 'POST', url: LOGIN, headers: host });
		expect(observed).toEqual([{ serverId: 'rly-1', ip: expect.any(String), verdict: 'failure' }]);
	});

	test('a successful login clears the record', async () => {
		const body = Buffer.from(JSON.stringify({ type: 'create_entry', result: 'x' })).toString('base64');
		const { proxy, observed } = guardedProxy({ body });
		await runHttp(proxy, { method: 'POST', url: LOGIN, headers: host });
		expect(observed[0].verdict).toBe('success');
	});

	// Vome already vouched for a cookie-bearing visitor; the guard is for the
	// open door, not for the owner who mistypes their own password.
	test('never charges or blocks a cookie-bearing request', async () => {
		const { proxy, loginGuard, observed } = guardedProxy({
			blocked: { retryAfter: 900 }, cookieOk: true, body: failureBody
		});
		const res = await runHttp(proxy, { method: 'POST', url: LOGIN, headers: host });
		expect(res.statusCode).toBe(200);
		expect(loginGuard.isBlocked).not.toHaveBeenCalled();
		expect(observed).toEqual([]);
	});

	// Only the login endpoints are barred, so a shared NAT address that got
	// blocked does not lose access to the rest of the home.
	test('a block does not touch ordinary traffic', async () => {
		const { proxy, loginGuard } = guardedProxy({ blocked: { retryAfter: 900 } });
		const res = await runHttp(proxy, { url: '/lovelace', headers: host });
		expect(res.statusCode).toBe(200);
		expect(loginGuard.isBlocked).not.toHaveBeenCalled();
	});
});

/**
 * The access log and the two ways a request can be admitted without a Vome
 * sign-in.  These are the parts a customer actually experiences: a memorable
 * address that asks who you are, a device address that does not, and a record
 * of both that the owner can read afterwards.
 */
describe('uiProxy access reporting', () => {
	const host = { host: '127.0.0.1:8099', 'x-ha-original-host': 'gamlabio.home.vome.io' };
	const browsing = { ...host, accept: 'text/html,application/xhtml+xml' };

	function reportingProxy({ policy = null, cookieOk = false, relayOverrides = {} } = {}) {
		const recorded = [];
		const accessEvents = { record: (event) => { recorded.push(event); return true; } };
		const relay = {
			isConnected: () => true,
			forwardHttp: async () => ({ status: 200, headers: [], bodyB64: undefined }),
			...relayOverrides
		};
		const proxy = createUiProxy({
			relayManager: relay,
			verifyAccessToken: () => (cookieOk ? { serverId: 'rly-1', userId: 'u1' } : null),
			fetchForwardPolicy: async () => policy,
			checkRateLimit: async () => ({ allowed: true }),
			accessEvents
		});
		return { proxy, recorded };
	}

	async function run(proxy, reqOpts) {
		const req = fakeReq(reqOpts);
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await tick();
		req.emit('end');
		await res.done;
		return res;
	}

	test('an unauthenticated arrival is sent to the gate and recorded', async () => {
		const { proxy, recorded } = reportingProxy({ policy: { serverId: 'rly-1', upstream: { kind: 'relay' } } });
		const res = await run(proxy, { url: '/lovelace/0', headers: browsing });
		expect(res.statusCode).toBe(302);
		// The gate, not /remote/authorise: it can offer the door password to
		// somebody with no Vome account.
		expect(res.headers.Location).toContain('/remote/gate');
		expect(recorded.map((e) => e.event)).toEqual(['gate_shown']);
		expect(recorded[0].serverId).toBe('rly-1');
	});

	test('assets and polls are not recorded, only arrivals', async () => {
		// A live session is hundreds of requests. A log that faithfully
		// records all of them is one nobody can read.
		const { proxy, recorded } = reportingProxy({ policy: { serverId: 'rly-1' } });
		await run(proxy, { url: '/frontend_latest/app.js', headers: host });
		await run(proxy, { url: '/api/states', headers: host });
		expect(recorded).toEqual([]);
	});

	test('a device key is recorded as itself, not as open access', async () => {
		const { proxy, recorded } = reportingProxy({
			policy: {
				serverId: 'rly-1', open: true, keyId: 'key-7',
				upstream: { kind: 'relay' }
			}
		});
		await run(proxy, { url: '/', headers: browsing });
		expect(recorded[0].event).toBe('key_used');
		expect(recorded[0].keyId).toBe('key-7');
	});

	test('open mode without a key reads as open mode', async () => {
		const { proxy, recorded } = reportingProxy({
			policy: { serverId: 'rly-1', open: true, upstream: { kind: 'relay' } }
		});
		await run(proxy, { url: '/', headers: browsing });
		expect(recorded[0].event).toBe('open_admitted');
		expect(recorded[0].keyId).toBeNull();
	});

	test('a failed Home Assistant login is reported with the real address', async () => {
		// The whole point: Core sees our last hop, we see the visitor.
		const { proxy, recorded } = reportingProxy({
			policy: { serverId: 'rly-1', open: true, upstream: { kind: 'relay' } },
			relayOverrides: {
				forwardHttp: async () => ({
					status: 200,
					headers: [],
					bodyB64: Buffer.from(JSON.stringify({
						type: 'form', errors: { base: 'invalid_auth' }
					})).toString('base64')
				})
			}
		});
		await run(proxy, {
			method: 'POST',
			url: '/auth/login_flow/abc',
			headers: { ...host, 'x-real-ip': '203.0.113.9', 'user-agent': 'curl/8' }
		});
		const failure = recorded.find((e) => e.event === 'login_failed');
		expect(failure).toBeTruthy();
		expect(failure.clientIp).toBe('203.0.113.9');
		expect(failure.userAgent).toBe('curl/8');
		expect(failure.host).toBe('gamlabio.home.vome.io');
	});

	test('a successful login is recorded too', async () => {
		const { proxy, recorded } = reportingProxy({
			policy: { serverId: 'rly-1', open: true, upstream: { kind: 'relay' } },
			relayOverrides: {
				forwardHttp: async () => ({
					status: 200,
					headers: [],
					bodyB64: Buffer.from(JSON.stringify({ type: 'create_entry' })).toString('base64')
				})
			}
		});
		await run(proxy, { method: 'POST', url: '/auth/login_flow/abc', headers: host });
		expect(recorded.some((e) => e.event === 'login_ok')).toBe(true);
	});
});

describe('uiProxy hosted (direct) upstreams', () => {
	const host = { host: '127.0.0.1:8099', 'x-ha-original-host': 'gamlabio.home.vome.io' };

	test('a hosted home is forwarded to its own port, not over the relay', async () => {
		// Until this existed, a hosted home's friendly domain was routed at
		// the container by nginx — which meant the gate, the rate limit and
		// the brute-force block applied to relay homes only.
		const forwardHttp = jest.fn(async () => ({ status: 200, headers: [], bodyB64: undefined }));
		const direct = require('../../../src/proxy/directUpstream');
		const spy = jest.spyOn(direct, 'forwardHttp').mockImplementation(async (target, req, res) => {
			res.writeHead(200);
			res.end('from the instance');
			return { status: 200 };
		});
		const proxy = createUiProxy({
			relayManager: { isConnected: () => true, forwardHttp },
			verifyAccessToken: () => ({ serverId: 'vm-1', userId: 'u1' }),
			fetchForwardPolicy: async () => ({
				serverId: 'vm-1', upstream: { kind: 'direct', target: '10.0.0.9:8130' }
			}),
			checkRateLimit: async () => ({ allowed: true })
		});
		const req = fakeReq({ url: '/lovelace', headers: host });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await tick();
		req.emit('end');
		await res.done;
		expect(spy).toHaveBeenCalled();
		expect(spy.mock.calls[0][0]).toBe('10.0.0.9:8130');
		expect(forwardHttp).not.toHaveBeenCalled();
		spy.mockRestore();
	});

	test('falls back to the relay when the upstream cannot be resolved', async () => {
		// A portal blip must not take a linked home's remote access down.
		const forwardHttp = jest.fn(async () => ({ status: 200, headers: [], bodyB64: undefined }));
		const proxy = createUiProxy({
			relayManager: { isConnected: () => true, forwardHttp },
			verifyAccessToken: () => ({ serverId: 'rly-1', userId: 'u1' }),
			fetchForwardPolicy: async () => null,
			checkRateLimit: async () => ({ allowed: true })
		});
		const req = fakeReq({ url: '/lovelace', headers: host });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await tick();
		req.emit('end');
		await res.done;
		expect(forwardHttp).toHaveBeenCalled();
	});
});

describe('uiProxy follows a home CHAP has moved to a local install', () => {
	// GamlaBio, 25 Sept 2026: the home ran on its house fallback, but its
	// address still went to the hosted install, whose Home Assistant was
	// stopped -- the phone app failed "when running local". The portal now
	// names the relay link that answers for the home (route_id).
	const host = { host: '127.0.0.1:8099', 'x-ha-original-host': 'gamlabio.home.vome.io' };

	test('a request goes over the relay link the policy names', async () => {
		const forwardHttp = jest.fn(async () => ({ status: 200, headers: [], bodyB64: undefined }));
		const proxy = createUiProxy({
			relayManager: { isConnected: () => true, forwardHttp },
			verifyAccessToken: () => ({ serverId: 'vm-1', userId: 'u1' }),
			fetchForwardPolicy: async () => ({
				serverId: 'vm-1', upstream: { kind: 'relay', target: null, routeId: 'rly-home' }
			}),
			checkRateLimit: async () => ({ allowed: true })
		});
		const req = fakeReq({ url: '/?external_auth=1', headers: host });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await tick();
		req.emit('end');
		await res.done;
		expect(forwardHttp).toHaveBeenCalled();
		expect(forwardHttp.mock.calls[0][0]).toBe('rly-home');
		expect(forwardHttp.mock.calls[0][1].path).toBe('/?external_auth=1');
	});

	test('its frontend socket goes over that relay link too', async () => {
		const asked = [];
		const proxy = createUiProxy({
			relayManager: { isConnected: (id) => { asked.push(id); return false; } },
			verifyAccessToken: () => ({ serverId: 'vm-1' }),
			fetchForwardPolicy: async () => ({
				serverId: 'vm-1', upstream: { kind: 'relay', target: null, routeId: 'rly-home' }
			})
		});
		const socket = { writable: true, written: '', destroyed: false,
			write(s) { this.written += s; }, destroy() { this.destroyed = true; } };
		await proxy.handleUpgrade(
			fakeReq({ url: '/api/websocket', headers: host }), socket, Buffer.alloc(0));
		expect(asked).toContain('rly-home');
		expect(asked).not.toContain('vm-1');
	});

	test('without a route it goes to the server the visitor was let in for', async () => {
		const forwardHttp = jest.fn(async () => ({ status: 200, headers: [], bodyB64: undefined }));
		const proxy = createUiProxy({
			relayManager: { isConnected: () => true, forwardHttp },
			verifyAccessToken: () => ({ serverId: 'rly-1', userId: 'u1' }),
			fetchForwardPolicy: async () => ({ serverId: 'rly-1', upstream: { kind: 'relay', target: null, routeId: null } }),
			checkRateLimit: async () => ({ allowed: true })
		});
		const req = fakeReq({ url: '/lovelace', headers: host });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await tick();
		req.emit('end');
		await res.done;
		expect(forwardHttp.mock.calls[0][0]).toBe('rly-1');
	});
});

describe('uiProxy hosted (direct) upgrades', () => {
	const host = { host: '127.0.0.1:8099', 'x-ha-original-host': 'gamlabio.home.vome.io' };

	function fakeSocket() {
		return { writable: true, written: '', destroyed: false,
			write(s) { this.written += s; }, destroy() { this.destroyed = true; } };
	}

	test('a hosted home\'s frontend socket is piped to its own port', async () => {
		const direct = require('../../../src/proxy/directUpstream');
		const spy = jest.spyOn(direct, 'forwardUpgrade').mockImplementation(() => {});
		const proxy = createUiProxy({
			relayManager: { isConnected: () => true },
			verifyAccessToken: () => ({ serverId: 'vm-1' }),
			fetchForwardPolicy: async () => ({
				serverId: 'vm-1', upstream: { kind: 'direct', target: '10.0.0.9:8130' }
			})
		});
		const socket = fakeSocket();
		await proxy.handleUpgrade(
			fakeReq({ url: '/api/websocket', headers: host }), socket, Buffer.alloc(0));
		expect(spy).toHaveBeenCalled();
		expect(spy.mock.calls[0][0]).toBe('10.0.0.9:8130');
		spy.mockRestore();
	});

	test('a LAN tunnel is refused on a hosted home rather than dialled', async () => {
		// /t/<slug>/ routes exist inside somebody's house, reached over the
		// tunnel; a hosted instance has none, and dialling its own port for one
		// would proxy the request to Home Assistant instead.
		const direct = require('../../../src/proxy/directUpstream');
		const spy = jest.spyOn(direct, 'forwardUpgrade').mockImplementation(() => {});
		const proxy = createUiProxy({
			relayManager: { isConnected: () => true },
			verifyAccessToken: () => ({ serverId: 'vm-1' }),
			fetchForwardPolicy: async () => ({
				serverId: 'vm-1', upstream: { kind: 'direct', target: '10.0.0.9:8130' }
			})
		});
		const socket = fakeSocket();
		await proxy.handleUpgrade(
			fakeReq({ url: '/t/nas/ws', headers: host }), socket, Buffer.alloc(0));
		expect(spy).not.toHaveBeenCalled();
		expect(socket.written).toContain('404');
		spy.mockRestore();
	});
});

describe('uiProxy one-time pass exchange', () => {
	const { mintAccessToken } = require('../../../src/proxy/uiAccess');

	function passProxy() {
		return createUiProxy({
			relayManager: { isConnected: () => true, forwardHttp: async () => ({ status: 200, headers: [] }) },
			fetchForwardPolicy: async () => null,
			checkRateLimit: async () => ({ allowed: true })
		});
	}

	function run(proxy, url, headers) {
		const req = fakeReq({ url, headers });
		const res = fakeRes();
		proxy.httpHandler(req, res);
		return { req, res };
	}

	test('trades a valid pass for a host-only cookie and strips it from the URL', async () => {
		// The portal's cookie is scoped to .vome.io, which by the rules of
		// cookies cannot reach a customer's own ha.example.com — so gating a
		// custom domain would otherwise make it unopenable.
		const host = 'ha.example.com';
		const token = mintAccessToken({ serverId: 'vm-1', userId: 'u1', host });
		const { res } = run(passProxy(), `/lovelace?vome_pass=${encodeURIComponent(token)}`,
			{ host: '127.0.0.1:8099', 'x-ha-original-host': host });
		await res.done;
		expect(res.statusCode).toBe(302);
		expect(res.headers.Location).toBe('/lovelace');
		const cookie = res.headers['Set-Cookie'];
		expect(cookie).toContain('vome_fwd=');
		expect(cookie).toContain('Secure');
		expect(cookie).toContain('HttpOnly');
		// No Domain attribute: a pass minted for this address must not be
		// offered to any other.
		expect(cookie).not.toContain('Domain=');
		// And nothing in between keeps a copy of a response that hands out
		// a credential.
		expect(res.headers['Cache-Control']).toBe('no-store');
	});

	test('keeps the rest of the query', async () => {
		const host = 'gamlabio.home.vome.io';
		const token = mintAccessToken({ serverId: 'rly-1', host });
		const { res } = run(passProxy(), `/lovelace/0?edit=1&vome_pass=${encodeURIComponent(token)}`,
			{ host: '127.0.0.1:8099', 'x-ha-original-host': host });
		await res.done;
		expect(res.headers.Location).toBe('/lovelace/0?edit=1');
	});

	test('a pass minted for another host is refused, not honoured', async () => {
		const token = mintAccessToken({ serverId: 'rly-1', host: 'somewhere-else.home.vome.io' });
		const { res } = run(passProxy(), `/?vome_pass=${encodeURIComponent(token)}`,
			{ host: '127.0.0.1:8099', 'x-ha-original-host': 'gamlabio.home.vome.io' });
		await res.done;
		expect(res.statusCode).toBe(302);
		expect(res.headers['Set-Cookie']).toBeUndefined();
		expect(res.headers.Location).toBe('/');
	});

	test('rubbish in the parameter sets no cookie', async () => {
		const { res } = run(passProxy(), '/?vome_pass=not-a-token',
			{ host: '127.0.0.1:8099', 'x-ha-original-host': 'gamlabio.home.vome.io' });
		await res.done;
		expect(res.headers['Set-Cookie']).toBeUndefined();
	});

	test('an ordinary request is untouched', async () => {
		const { req, res } = run(passProxy(), '/lovelace',
			{ host: '127.0.0.1:8099', 'x-ha-original-host': 'gamlabio.home.vome.io' });
		req.emit('end');
		await res.done;
		// No cookie, no pass: it goes to the gate like any other visitor.
		expect(res.statusCode).toBe(302);
		expect(res.headers.Location).toContain('/remote/gate');
	});
});

describe('uiProxy records what Home Assistant refuses', () => {
	const host = { host: '127.0.0.1:8099', 'x-ha-original-host': 'gamlabio.home.vome.io' };

	function proxyReturning(status) {
		const recorded = [];
		const proxy = createUiProxy({
			relayManager: {
				isConnected: () => true,
				forwardHttp: async () => ({ status, headers: [], bodyB64: undefined })
			},
			verifyAccessToken: () => null,
			fetchForwardPolicy: async () => ({
				serverId: 'vm-1', open: true, upstream: { kind: 'relay' }
			}),
			checkRateLimit: async () => ({ allowed: true }),
			accessEvents: { record: (e) => { recorded.push(e); return true; } }
		});
		return { proxy, recorded };
	}

	async function run(proxy, opts) {
		const req = fakeReq(opts);
		const res = fakeRes();
		proxy.httpHandler(req, res);
		await tick();
		req.emit('end');
		await res.done;
		return res;
	}

	test('a curl to /api/ that HA refuses is recorded', async () => {
		// The case that produces most of Core's "invalid authentication"
		// notifications, and which the log used to miss entirely because it
		// only recorded arrivals — a GET asking for HTML.
		const { proxy, recorded } = proxyReturning(401);
		await run(proxy, { url: '/api/', headers: { ...host, 'user-agent': 'curl/8.5.0' } });
		const rejected = recorded.find((e) => e.event === 'auth_rejected');
		expect(rejected).toBeTruthy();
		expect(rejected.path).toBe('/api/');
		expect(rejected.userAgent).toBe('curl/8.5.0');
		expect(rejected.outcome).toBe('denied');
	});

	test('a 403 counts too', async () => {
		const { proxy, recorded } = proxyReturning(403);
		await run(proxy, { url: '/api/config', headers: host });
		expect(recorded.some((e) => e.event === 'auth_rejected')).toBe(true);
	});

	test('an ordinary 200 is not a refusal', async () => {
		const { proxy, recorded } = proxyReturning(200);
		await run(proxy, { url: '/api/', headers: host });
		expect(recorded.some((e) => e.event === 'auth_rejected')).toBe(false);
	});

	test("the owner's own expired session is not reported", async () => {
		// Cookie-borne traffic getting a 401 is a session ending, which Core
		// does not warn about either.
		const recorded = [];
		const proxy = createUiProxy({
			relayManager: {
				isConnected: () => true,
				forwardHttp: async () => ({ status: 401, headers: [], bodyB64: undefined })
			},
			verifyAccessToken: () => ({ serverId: 'vm-1', userId: 'u1' }),
			fetchForwardPolicy: async () => null,
			checkRateLimit: async () => ({ allowed: true }),
			accessEvents: { record: (e) => { recorded.push(e); return true; } }
		});
		await run(proxy, { url: '/api/', headers: host });
		expect(recorded.some((e) => e.event === 'auth_rejected')).toBe(false);
	});
});
