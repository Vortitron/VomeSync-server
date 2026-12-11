/**
 * The Home Assistant version shield: version ordering, the state it keeps,
 * every rule of the cookie-less table in uiProxy, refresh-token vouching,
 * the passive capture of Core's greeting, and the probe that sends nothing.
 */
process.env.RELAY_FORWARD_SECRET = 'unit-test-forward-secret';

const { EventEmitter } = require('events');
const http = require('http');
const zlib = require('zlib');
const WebSocket = require('ws');
const config = require('../../../src/config/config');
const {
	createHaShield, createVersionReporter, compareHaVersions, isPatchedVersion, parseHaVersion
} = require('../../../src/proxy/haShield');
const {
	versionFromGreeting, parseServerFrame, watchRawGreeting, probeRelay, probeDirect,
	createProbeScheduler
} = require('../../../src/proxy/haProbe');
const { createUiProxy, isRefreshTokenForm } = require('../../../src/proxy/uiProxy');

const HOST = 'nyvyn.home.vome.io';
const IP = '203.0.113.7';
const OTHER_IP = '198.51.100.4';

function tick() {
	return new Promise((resolve) => setImmediate(resolve));
}

function quietReporter() {
	return { post: jest.fn(async () => 'ok'), enabled: () => true };
}

function makeShield(overrides = {}) {
	return createHaShield({ enabled: true, minVersion: '2026.12.2', reporter: quietReporter(), ...overrides });
}

function fakeReq({ method = 'GET', url = '/', headers = {} } = {}) {
	const req = new EventEmitter();
	req.method = method;
	req.url = url;
	req.headers = { host: HOST, 'x-real-ip': IP, ...headers };
	req.rawHeaders = [];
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

function fakeSocket() {
	return { writable: true, written: '', destroyed: false,
		write(s) { this.written += s; }, destroy() { this.destroyed = true; } };
}

const tokenOk = Buffer.from(JSON.stringify({ access_token: 'at', token_type: 'Bearer', expires_in: 1800 })).toString('base64');

/**
 * A proxy over a fake relay home.  `answer(opts)` is what the home replies;
 * by default 200 with an access token for /auth/token and an empty 200
 * otherwise.
 */
function harness({ policy = { serverId: 'rly-1', open: true, webhooks: false }, cookie = null,
	version = '2026.12.1', shield = makeShield(), answer = null } = {}) {
	if (version) {
		shield.observe('rly-1', version, 'probe');
	}
	const forwarded = [];
	const events = [];
	const relay = {
		isConnected: () => true,
		forwardHttp: async (serverId, opts) => {
			forwarded.push({ serverId, ...opts });
			if (answer) {
				return answer(opts);
			}
			if (opts.path === '/auth/token') {
				return { status: 200, headers: [['Content-Type', 'application/json']], bodyB64: tokenOk };
			}
			return { status: 200, headers: [], bodyB64: undefined };
		}
	};
	const proxy = createUiProxy({
		relayManager: relay,
		verifyAccessToken: () => cookie,
		fetchForwardPolicy: async () => policy,
		checkRateLimit: async () => ({ allowed: true }),
		loginGuard: { isBlocked: async () => null, observe: async () => null },
		accessEvents: { record: (e) => events.push(e) },
		shield
	});
	async function send({ method = 'GET', url = '/', headers = {}, body = null } = {}) {
		const req = fakeReq({ method, url, headers });
		const res = fakeRes();
		const handled = proxy.httpHandler(req, res);
		if (body) {
			req.emit('data', Buffer.from(body));
		}
		req.emit('end');
		await handled;
		await res.done;
		return res;
	}
	return { proxy, shield, forwarded, events, send };
}

const FORM = { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '64' };
const REFRESH = 'grant_type=refresh_token&refresh_token=abcdef0123456789&client_id=https%3A%2F%2Fhome-assistant.io%2FiOS';

describe('Home Assistant version ordering', () => {
	test.each([
		['2026.12.2', '2026.12.2', 0],
		['2026.12.10', '2026.12.2', 1],
		['2026.12.1', '2026.12.2', -1],
		['2026.12.0b3', '2026.12.0', -1],
		['2026.12.0b3', '2026.12.0b10', -1],
		['2026.12.0.dev20261201', '2026.12.0b0', -1],
		['2027.1.0', '2026.12.10', 1],
		['2027.1.0b0', '2026.12.2', 1],
		['2026.11.3', '2026.12.0', -1],
		['0.118.5', '2026.1.0', -1]
	])('%s vs %s → %i', (a, b, expected) => {
		expect(compareHaVersions(a, b)).toBe(expected);
	});

	test('a beta of a fixed release counts as fixed; the fix\'s own betas do not', () => {
		expect(isPatchedVersion('2026.12.3b0', '2026.12.2')).toBe(true);
		expect(isPatchedVersion('2026.12.2', '2026.12.2')).toBe(true);
		expect(isPatchedVersion('2026.12.2b1', '2026.12.2')).toBe(false);
		expect(isPatchedVersion('2026.12.1', '2026.12.2')).toBe(false);
		expect(isPatchedVersion('2026.12.0b3', '2026.12.2')).toBe(false);
		expect(isPatchedVersion('2027.1.0', '2026.12.2')).toBe(true);
	});

	test('anything unparseable is not a version (and so is shielded)', () => {
		for (const bad of ['', null, 'latest', '2026.12', '2026.12.2-rc1', '2026.12.2 ', '9'.repeat(50)]) {
			expect(isPatchedVersion(bad, '2026.12.2')).toBe(bad === '2026.12.2 ');
		}
		expect(parseHaVersion('landingpage')).toBeNull();
	});
});

describe('shield state', () => {
	test('unknown and old versions are shielded; fixed ones are not; off means off', () => {
		const shield = makeShield();
		expect(shield.isShielded('a')).toBe(true);
		shield.observe('a', '2026.12.1', 'probe');
		expect(shield.isShielded('a')).toBe(true);
		shield.observe('a', '2026.12.2', 'passive');
		expect(shield.isShielded('a')).toBe(false);
		expect(shield.versionOf('a')).toMatchObject({ version: '2026.12.2', source: 'passive' });
		expect(makeShield({ enabled: false }).isShielded('a')).toBe(false);
	});

	test('a junk version is ignored rather than stored', () => {
		const shield = makeShield();
		expect(shield.observe('a', '<script>', 'passive')).toBe(false);
		expect(shield.versionOf('a')).toBeNull();
	});

	test('vouches slide: use renews them, silence lets them lapse', () => {
		let t = 1000;
		const shield = makeShield({ now: () => t, vouchTtlMs: 100 });
		expect(shield.vouch('a', IP)).toBe(true);
		expect(shield.vouch('a', IP)).toBe(false); // not news
		t += 90;
		expect(shield.isVouched('a', IP)).toBe(true); // renewed to t+100
		t += 90;
		expect(shield.isVouched('a', IP)).toBe(true);
		expect(shield.isVouched('b', IP)).toBe(false); // per home
		expect(shield.isVouched('a', OTHER_IP)).toBe(false); // per address
		t += 101;
		expect(shield.isVouched('a', IP)).toBe(false);
	});

	test('reports each change once, retries a failure later, never on every sighting', async () => {
		let t = 0;
		const reporter = { post: jest.fn(async () => 'ok') };
		const shield = makeShield({ reporter, now: () => t });
		shield.observe('a', '2026.12.1', 'probe');
		shield.observe('a', '2026.12.1', 'passive');
		await tick();
		expect(reporter.post).toHaveBeenCalledTimes(1);
		expect(reporter.post.mock.calls[0][0]).toMatchObject({ serverId: 'a', version: '2026.12.1', source: 'probe' });
		shield.observe('a', '2026.12.2', 'passive');
		await tick();
		expect(reporter.post).toHaveBeenCalledTimes(2);

		reporter.post.mockImplementation(async () => 'missing');
		shield.observe('b', '2026.12.0', 'probe');
		await tick();
		shield.observe('b', '2026.12.0', 'probe');
		await tick();
		expect(reporter.post).toHaveBeenCalledTimes(3); // no retry within the gap
		t += 11 * 60 * 1000;
		shield.observe('b', '2026.12.0', 'probe');
		await tick();
		expect(reporter.post).toHaveBeenCalledTimes(4);
	});

	test('repeats a successful report each probe cycle, not on every sighting', async () => {
		let t = 0;
		const reporter = { post: jest.fn(async () => 'ok') };
		const shield = makeShield({ reporter, now: () => t });
		shield.observe('a', '2026.12.2', 'probe');
		await tick();
		t += 60 * 60 * 1000;
		shield.observe('a', '2026.12.2', 'passive');
		await tick();
		expect(reporter.post).toHaveBeenCalledTimes(1); // an hour later: nothing new
		t += 5 * 60 * 60 * 1000;
		shield.observe('a', '2026.12.2', 'probe');
		await tick();
		expect(reporter.post).toHaveBeenCalledTimes(2); // next probe cycle: refreshed
	});

	test('snapshot lists versions and shield state', () => {
		const shield = makeShield();
		shield.observe('a', '2026.12.1', 'probe');
		shield.observe('b', '2026.12.2', 'passive');
		const snap = shield.snapshot();
		expect(snap).toMatchObject({ enabled: true, min_version: '2026.12.2' });
		expect(snap.servers).toEqual(expect.arrayContaining([
			expect.objectContaining({ server_id: 'a', ha_version: '2026.12.1', shielded: true }),
			expect.objectContaining({ server_id: 'b', ha_version: '2026.12.2', shielded: false, source: 'passive' })
		]));
		expect(shield.snapshot('zz').servers[0]).toMatchObject({ server_id: 'zz', ha_version: null, shielded: true });
	});
});

describe('version reporter (the portal contract)', () => {
	test('POSTs {server_id, ha_version, source, observed_at} with the internal bearer', async () => {
		const fetch = jest.fn(async () => ({ ok: true, status: 200 }));
		const reporter = createVersionReporter({ url: 'https://portal.test/api/internal/relay/ha-version', secret: 's3cret', fetch });
		const at = Date.UTC(2026, 11, 11, 9, 30, 0);
		expect(await reporter.post({ serverId: 'rly-1', version: '2026.12.1', source: 'probe', observedAt: at })).toBe('ok');
		const [url, init] = fetch.mock.calls[0];
		expect(url).toBe('https://portal.test/api/internal/relay/ha-version');
		expect(init.method).toBe('POST');
		expect(init.headers.Authorization).toBe('Bearer s3cret');
		expect(JSON.parse(init.body)).toEqual({
			server_id: 'rly-1', ha_version: '2026.12.1', source: 'probe', observed_at: '2026-12-11T09:30:00+00:00'
		});
	});

	test('404 means the portal is not updated yet; errors never escape', async () => {
		const r404 = createVersionReporter({ url: 'u', secret: 's', fetch: async () => ({ ok: false, status: 404 }) });
		expect(await r404.post({ serverId: 'a', version: '2026.12.1', source: 'probe', observedAt: 0 })).toBe('missing');
		const rErr = createVersionReporter({ url: 'u', secret: 's', fetch: async () => { throw new Error('down'); } });
		expect(await rErr.post({ serverId: 'a', version: '2026.12.1', source: 'probe', observedAt: 0 })).toBe('failed');
		const rOff = createVersionReporter({ url: 'u', secret: '', fetch: jest.fn() });
		expect(await rOff.post({ serverId: 'a', version: '2026.12.1', source: 'probe', observedAt: 0 })).toBe('disabled');
	});
});

describe('isRefreshTokenForm', () => {
	const type = 'application/x-www-form-urlencoded';
	test('a plain renewal passes', () => {
		expect(isRefreshTokenForm(type, REFRESH)).toBe(true);
		expect(isRefreshTokenForm(`${type}; charset=UTF-8`, 'grant_type=refresh_token&refresh_token=x')).toBe(true);
	});
	test.each([
		['JSON', 'application/json', '{"grant_type":"refresh_token","refresh_token":"x"}'],
		['auth code', type, 'grant_type=authorization_code&code=x&client_id=y'],
		['revoke (Core answers 200 whatever the token)', type, 'grant_type=refresh_token&refresh_token=x&action=revoke'],
		['duplicate key', type, 'grant_type=refresh_token&refresh_token=x&refresh_token=y'],
		['no token', type, 'grant_type=refresh_token&refresh_token='],
		['other charset', `${type}; charset=latin1`, 'grant_type=refresh_token&refresh_token=x'],
		['extra key', type, 'grant_type=refresh_token&refresh_token=x&token=y']
	])('refuses %s', (_name, contentType, body) => {
		expect(isRefreshTokenForm(contentType, body)).toBe(false);
	});
});

describe('the shield table (cookie-less requests to a shielded home)', () => {
	test('a fixed home behaves exactly as before: login POSTs go through', async () => {
		const h = harness({ version: '2026.12.2' });
		const res = await h.send({ method: 'POST', url: '/auth/login_flow', headers: { 'content-type': 'application/json', 'content-length': '2' }, body: '{}' });
		expect(res.statusCode).toBe(200);
		expect(h.forwarded).toHaveLength(1);
	});

	test('cookie-bearing requests are untouched, and vouch their address', async () => {
		const h = harness({ cookie: { serverId: 'rly-1', userId: 'u1' } });
		const res = await h.send({ method: 'POST', url: '/api/services/light/turn_on', headers: { authorization: 'Bearer x', 'content-length': '2' }, body: '{}' });
		expect(res.statusCode).toBe(200);
		expect(h.shield.isVouched('rly-1', IP)).toBe(true);
	});

	test('device-key hostnames are untouched', async () => {
		const h = harness({ policy: { serverId: 'rly-1', open: true, keyId: 'key-7' } });
		const res = await h.send({ method: 'POST', url: '/auth/login_flow', headers: { 'content-length': '2' }, body: '{}' });
		expect(res.statusCode).toBe(200);
	});

	test('frontend GETs (HTML, JS, manifest) are admitted', async () => {
		const h = harness();
		for (const url of ['/', '/lovelace/0', '/frontend_latest/app.js', '/manifest.json', '/static/icons/favicon.ico']) {
			const res = await h.send({ url, headers: { accept: 'text/html' } });
			expect(res.statusCode).toBe(200);
		}
		const head = await h.send({ method: 'HEAD', url: '/' });
		expect(head.statusCode).toBe(200);
		expect(h.forwarded).toHaveLength(6);
	});

	test('unknown version is shielded too (fail closed)', async () => {
		const h = harness({ version: null });
		const res = await h.send({ method: 'POST', url: '/auth/login_flow', headers: { 'content-length': '2' }, body: '{}' });
		expect(res.statusCode).toBe(401);
	});

	test.each([
		['a login-flow POST', { method: 'POST', url: '/auth/login_flow', headers: { 'content-type': 'application/json', 'content-length': '2' }, body: '{}' }],
		['a login-flow step', { method: 'POST', url: '/auth/login_flow/abc123', headers: { 'content-length': '2' }, body: '{}' }],
		['a GET carrying a token', { url: '/api/states', headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJ4In0.sig' } }],
		['a signed-path GET', { url: '/api/camera_proxy/camera.x?authSig=eyJ.eyJ.sig' }],
		['a GET with a body', { url: '/api/states', headers: { 'content-length': '5' }, body: '{"a":' }],
		['an auth-code token request', { method: 'POST', url: '/auth/token', headers: FORM, body: 'grant_type=authorization_code&code=x&client_id=y' }],
		['a revoke dressed as a renewal', { method: 'POST', url: '/auth/token', headers: FORM, body: `${REFRESH}&action=revoke` }],
		['a JSON token request', { method: 'POST', url: '/auth/token', headers: { 'content-type': 'application/json', 'content-length': '2' }, body: '{}' }],
		['a REST POST', { method: 'POST', url: '/api/services/light/turn_on', headers: { 'content-length': '2' }, body: '{}' }],
		['an OPTIONS', { method: 'OPTIONS', url: '/api/' }]
	])('refuses %s with 401 JSON and reports it', async (_name, request) => {
		const h = harness();
		const res = await h.send(request);
		expect(res.statusCode).toBe(401);
		expect(res.headers['Content-Type']).toBe('application/json');
		expect(JSON.parse(res.body).message).toMatch(/security shield.*2026\.12\.2/);
		expect(h.forwarded).toHaveLength(0);
		expect(h.events).toEqual([expect.objectContaining({ event: 'shield_refused', outcome: 'denied', serverId: 'rly-1', clientIp: IP })]);
		// Never a token or a form body in the log.
		expect(JSON.stringify(h.events)).not.toMatch(/eyJ|refresh_token|authorization_code/);
	});

	test('a fresh browser at the sign-in page is sent to the gate with reason=shield', async () => {
		const h = harness();
		const res = await h.send({ url: '/auth/authorize?response_type=code&client_id=x', headers: { accept: 'text/html' } });
		expect(res.statusCode).toBe(302);
		expect(res.headers.Location).toBe(`${config.relay.forwardAuthoriseUrl}?host=${encodeURIComponent(HOST)}&reason=shield`);
		expect(res.body).toMatch(/security shield/);
		expect(h.events[0]).toMatchObject({ event: 'shield_refused' });
	});

	test('a refused HTML navigation gets the gate, not JSON', async () => {
		const h = harness();
		const res = await h.send({ url: '/lovelace/0', headers: { accept: 'text/html', authorization: 'Bearer x' } });
		expect(res.statusCode).toBe(302);
		expect(res.headers.Location).toContain('reason=shield');
	});

	test('the ordinary cookie gate carries no shield reason', async () => {
		const h = harness({ policy: null });
		const res = await h.send({ url: '/', headers: { accept: 'text/html' } });
		expect(res.statusCode).toBe(302);
		expect(res.headers.Location).not.toContain('reason=');
	});

	test('webhooks stay open: by the webhooks policy, and in open mode as today', async () => {
		for (const policy of [
			{ serverId: 'rly-1', open: false, webhooks: true },
			{ serverId: 'rly-1', open: true, webhooks: false }
		]) {
			const h = harness({ policy });
			const res = await h.send({ method: 'POST', url: '/api/webhook/0123abcdef', headers: { 'content-length': '2' }, body: '{}' });
			expect(res.statusCode).toBe(200);
			expect(h.forwarded[0].path).toBe('/api/webhook/0123abcdef');
		}
	});

	test('refresh-token renewal is admitted, and a token issued vouches the address', async () => {
		const h = harness();
		const res = await h.send({ method: 'POST', url: '/auth/token', headers: FORM, body: REFRESH });
		expect(res.statusCode).toBe(200);
		expect(h.shield.isVouched('rly-1', IP)).toBe(true);
		expect(h.events).toEqual([expect.objectContaining({ event: 'shield_vouched', outcome: 'allowed', clientIp: IP })]);
		expect(JSON.stringify(h.events)).not.toMatch(/abcdef0123456789/);

		// That address now gets everything, login guard and limits aside.
		const login = await h.send({ method: 'POST', url: '/auth/login_flow', headers: { 'content-length': '2' }, body: '{}' });
		expect(login.statusCode).toBe(200);
		// Another address does not.
		const other = await h.send({ method: 'POST', url: '/auth/login_flow', headers: { 'x-real-ip': OTHER_IP, 'content-length': '2' }, body: '{}' });
		expect(other.statusCode).toBe(401);
	});

	test('a renewal Core refuses vouches nothing', async () => {
		const h = harness({ answer: () => ({ status: 400, headers: [], bodyB64: Buffer.from('{"error":"invalid_grant"}').toString('base64') }) });
		const res = await h.send({ method: 'POST', url: '/auth/token', headers: FORM, body: REFRESH });
		expect(res.statusCode).toBe(400);
		expect(h.shield.isVouched('rly-1', IP)).toBe(false);
	});

	test('a 200 without an access token vouches nothing', async () => {
		const h = harness({ answer: () => ({ status: 200, headers: [], bodyB64: undefined }) });
		await h.send({ method: 'POST', url: '/auth/token', headers: FORM, body: REFRESH });
		expect(h.shield.isVouched('rly-1', IP)).toBe(false);
	});

	test('an address a Vome cookie vouched for gets in without the cookie', async () => {
		const shield = makeShield();
		const withCookie = harness({ shield, cookie: { serverId: 'rly-1', userId: 'u1' } });
		await withCookie.send({ url: '/' });
		const without = harness({ shield, version: null });
		const res = await without.send({ method: 'POST', url: '/auth/login_flow', headers: { 'content-length': '2' }, body: '{}' });
		expect(res.statusCode).toBe(200);
	});

	test('an unknown version is probed before a request is refused over it', async () => {
		const shield = makeShield();
		shield.attachProber({
			probeNow: async (id) => { shield.observe(id, '2026.12.2', 'probe'); return '2026.12.2'; },
			noteDirect: () => {}
		});
		const h = harness({ shield, version: null });
		const res = await h.send({ method: 'POST', url: '/auth/login_flow', headers: { 'content-length': '2' }, body: '{}' });
		expect(res.statusCode).toBe(200);
	});

	test('versions are kept by the link that answers (a CHAP route)', async () => {
		const shield = makeShield();
		shield.observe('chap-local', '2026.12.2', 'probe');
		const h = harness({ shield, version: '2026.12.0',
			policy: { serverId: 'rly-1', open: true, upstream: { kind: 'relay', routeId: 'chap-local' } } });
		const res = await h.send({ method: 'POST', url: '/auth/login_flow', headers: { 'content-length': '2' }, body: '{}' });
		expect(res.statusCode).toBe(200);
		expect(h.forwarded[0].serverId).toBe('chap-local');
	});
});

describe('the shield and the frontend socket', () => {
	function upgradeHarness(opts = {}) {
		const shield = opts.shield || makeShield();
		if (opts.version !== null) {
			shield.observe('rly-1', opts.version || '2026.12.1', 'probe');
		}
		const events = [];
		const proxy = createUiProxy({
			// Offline, so an admitted upgrade answers 502: proof it got past the door.
			relayManager: { isConnected: () => false },
			verifyAccessToken: () => opts.cookie || null,
			fetchForwardPolicy: async () => opts.policy || { serverId: 'rly-1', open: true },
			checkRateLimit: async () => ({ allowed: true }),
			accessEvents: { record: (e) => events.push(e) },
			shield
		});
		async function upgrade(ip = IP) {
			const socket = fakeSocket();
			await proxy.handleUpgrade(fakeReq({ url: '/api/websocket', headers: { 'x-real-ip': ip } }), socket, Buffer.alloc(0));
			return socket.written;
		}
		return { shield, events, upgrade };
	}

	test('refused for an unvouched address, and reported', async () => {
		const h = upgradeHarness();
		expect(await h.upgrade()).toContain('401');
		expect(h.events[0]).toMatchObject({ event: 'shield_refused' });
	});

	test('admitted for a vouched address, a fixed home, a cookie or a device key', async () => {
		const vouched = upgradeHarness();
		vouched.shield.vouch('rly-1', IP);
		expect(await vouched.upgrade()).toContain('502');
		expect(await upgradeHarness({ version: '2026.12.3b0' }).upgrade()).toContain('502');
		expect(await upgradeHarness({ cookie: { serverId: 'rly-1' } }).upgrade()).toContain('502');
		expect(await upgradeHarness({ policy: { serverId: 'rly-1', open: true, keyId: 'k' } }).upgrade()).toContain('502');
	});
});

describe('passive capture of Core\'s greeting', () => {
	const greeting = JSON.stringify({ type: 'auth_required', ha_version: '2026.12.1' });

	test('versionFromGreeting reads only an auth_required frame', () => {
		expect(versionFromGreeting(greeting)).toBe('2026.12.1');
		expect(versionFromGreeting('{"type":"auth_ok","ha_version":"1"}')).toBeNull();
		expect(versionFromGreeting('not json')).toBeNull();
		expect(versionFromGreeting('x'.repeat(5000))).toBeNull();
	});

	test('a bridged relay socket records the version and still delivers the frame', () => {
		const shield = makeShield();
		const tunnels = new Map();
		const relay = {
			isConnected: () => true,
			registerTunnel: (id, serverId, cb) => tunnels.set(id, cb),
			unregisterTunnel: () => {},
			openWs: () => true,
			sendWs: () => true,
			closeWs: () => true
		};
		const proxy = createUiProxy({ relayManager: relay, verifyAccessToken: () => null, shield });
		const browser = new EventEmitter();
		browser.readyState = WebSocket.OPEN;
		browser.sent = [];
		browser.send = (d) => browser.sent.push(d);
		proxy.bridge(browser, fakeReq({ url: '/api/websocket' }), 'rly-1');
		const [cb] = tunnels.values();
		cb.onAck();
		cb.onData({ text: greeting });
		cb.onData({ text: JSON.stringify({ type: 'auth_required', ha_version: '1999.1.1' }) });
		expect(browser.sent).toHaveLength(2);
		expect(shield.versionOf('rly-1')).toMatchObject({ version: '2026.12.1', source: 'passive' });
	});

	test('the direct path reads the greeting from raw frames, compressed or not', () => {
		const frame = (payload, rsv1 = false) => {
			const head = Buffer.from([0x81 | (rsv1 ? 0x40 : 0), payload.length]);
			return Buffer.concat([head, payload]);
		};
		expect(parseServerFrame(frame(Buffer.from(greeting)))).toEqual({ status: 'ok', text: greeting });
		const deflated = zlib.deflateRawSync(Buffer.from(greeting), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
		const compressed = frame(deflated.subarray(0, deflated.length - 4), true);
		expect(parseServerFrame(compressed)).toEqual({ status: 'ok', text: greeting });

		// Split across the 101's head and a later chunk.
		const sock = new EventEmitter();
		const seen = [];
		const whole = frame(Buffer.from(greeting));
		watchRawGreeting(sock, whole.subarray(0, 5), (v) => seen.push(v));
		sock.emit('data', whole.subarray(5));
		sock.emit('data', whole); // later frames are not read
		expect(seen).toEqual(['2026.12.1']);
		expect(sock.listenerCount('data')).toBe(0);
	});
});

describe('the probe sends nothing', () => {
	test('over a relay link: opens /api/websocket, reads the greeting, closes, never sends', async () => {
		const tunnels = new Map();
		const calls = { open: [], send: [], close: [] };
		const relay = {
			isConnected: () => true,
			registerTunnel: (id, serverId, cb) => tunnels.set(id, cb),
			unregisterTunnel: (id) => tunnels.delete(id),
			openWs: (serverId, payload) => {
				calls.open.push({ serverId, ...payload });
				setImmediate(() => {
					const cb = tunnels.get(payload.socketId);
					cb.onAck();
					cb.onData({ text: JSON.stringify({ type: 'auth_required', ha_version: '2026.12.0' }) });
				});
				return true;
			},
			sendWs: (...args) => calls.send.push(args),
			closeWs: (...args) => calls.close.push(args)
		};
		expect(await probeRelay(relay, 'rly-1')).toBe('2026.12.0');
		expect(calls.open).toEqual([expect.objectContaining({ serverId: 'rly-1', path: '/api/websocket', headers: [] })]);
		expect(calls.send).toHaveLength(0);
		expect(calls.close).toHaveLength(1);
		expect(tunnels.size).toBe(0);
	});

	test('a relay probe gives up cleanly when the home refuses or never answers', async () => {
		const tunnels = new Map();
		const relay = {
			isConnected: () => true,
			registerTunnel: (id, s, cb) => tunnels.set(id, cb),
			unregisterTunnel: (id) => tunnels.delete(id),
			openWs: (s, p) => { setImmediate(() => tunnels.get(p.socketId).onClose({ code: 1008 })); return true; },
			sendWs: () => { throw new Error('must not send'); },
			closeWs: () => true
		};
		expect(await probeRelay(relay, 'rly-1')).toBeNull();
		const silent = { ...relay, openWs: () => true };
		expect(await probeRelay(silent, 'rly-1', { timeoutMs: 20 })).toBeNull();
		expect(tunnels.size).toBe(0);
	});

	test('a hosted home: dials Core directly, receives nothing from us', async () => {
		const server = http.createServer();
		const wss = new WebSocket.Server({ server });
		const received = [];
		wss.on('connection', (ws) => {
			ws.on('message', (m) => received.push(m.toString()));
			ws.send(JSON.stringify({ type: 'auth_required', ha_version: '2026.12.2' }));
		});
		await new Promise((r) => server.listen(0, '127.0.0.1', r));
		const { port } = server.address();
		try {
			expect(await probeDirect(`127.0.0.1:${port}`)).toBe('2026.12.2');
			await new Promise((r) => setTimeout(r, 50));
			expect(received).toEqual([]);
		} finally {
			wss.close();
			server.close();
		}
		expect(await probeDirect('not a target')).toBeNull();
	});

	test('the scheduler probes a link when it connects and rate-limits on-demand probes', async () => {
		const shield = makeShield();
		let onConnect = null;
		const relay = { isConnected: () => true, connections: new Map([['rly-1', {}]]), onConnect: (fn) => { onConnect = fn; } };
		const probeRelayFn = jest.fn(async () => '2026.12.1');
		const scheduler = createProbeScheduler({ shield, relayManager: relay, probeRelayFn, connectDelayMs: 0 });
		scheduler.start();
		onConnect('rly-1');
		await new Promise((r) => setTimeout(r, 10));
		expect(probeRelayFn).toHaveBeenCalledTimes(1);
		expect(shield.versionOf('rly-1')).toMatchObject({ version: '2026.12.1', source: 'probe' });
		await scheduler.probeNow('rly-1'); // too soon after the last one
		expect(probeRelayFn).toHaveBeenCalledTimes(1);
		await scheduler.sweep(); // the 6-hourly sweep always runs
		expect(probeRelayFn).toHaveBeenCalledTimes(2);
		scheduler.stop();
	});

	test('the scheduler probes a hosted upstream the first time it is seen', async () => {
		const shield = makeShield();
		const probeDirectFn = jest.fn(async () => '2026.12.2');
		const scheduler = createProbeScheduler({ shield, relayManager: { isConnected: () => false }, probeDirectFn });
		scheduler.noteDirect('vm-1', '10.0.0.5:8123');
		await tick();
		expect(probeDirectFn).toHaveBeenCalledWith('10.0.0.5:8123');
		expect(shield.isShielded('vm-1')).toBe(false);
		scheduler.noteDirect('vm-1', '10.0.0.5:8123');
		expect(probeDirectFn).toHaveBeenCalledTimes(1);
	});
});

describe('the shield on a hosted (direct) home', () => {
	test('a renewal through the direct path vouches; a login POST before it is refused', async () => {
		const server = http.createServer((req, res) => {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(req.url === '/auth/token' ? JSON.stringify({ access_token: 'at' }) : '{}');
		});
		await new Promise((r) => server.listen(0, '127.0.0.1', r));
		const target = `127.0.0.1:${server.address().port}`;
		const shield = makeShield();
		const noted = [];
		shield.attachProber({ probeNow: async () => null, noteDirect: (id, t) => noted.push([id, t]) });
		shield.observe('vm-1', '2026.11.3', 'probe');
		const proxy = createUiProxy({
			relayManager: {},
			verifyAccessToken: () => null,
			fetchForwardPolicy: async () => ({ serverId: 'vm-1', open: true, upstream: { kind: 'direct', target } }),
			checkRateLimit: async () => ({ allowed: true }),
			loginGuard: { isBlocked: async () => null, observe: async () => null },
			accessEvents: { record: () => {} },
			shield
		});
		// A real response object: the direct path streams into it.
		const send = (method, url, headers, body) => new Promise((resolve) => {
			const front = http.createServer((req, res) => {
				req.headers['x-real-ip'] = IP;
				proxy.httpHandler(req, res);
			});
			front.listen(0, '127.0.0.1', () => {
				const out = http.request({ host: '127.0.0.1', port: front.address().port, method, path: url,
					headers: { ...headers, 'x-real-ip': IP } }, (res) => {
					res.resume();
					res.on('end', () => { front.close(); resolve(res.statusCode); });
				});
				out.end(body);
			});
		});
		try {
			expect(await send('POST', '/auth/login_flow', { 'content-type': 'application/json' }, '{}')).toBe(401);
			expect(await send('POST', '/auth/token', { 'content-type': 'application/x-www-form-urlencoded' }, REFRESH)).toBe(200);
			expect(shield.isVouched('vm-1', IP)).toBe(true);
			expect(await send('POST', '/auth/login_flow', { 'content-type': 'application/json' }, '{}')).toBe(200);
			expect(noted[0]).toEqual(['vm-1', target]);
		} finally {
			server.close();
		}
	});
});
