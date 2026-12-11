/**
 * Unit tests for the internal relay dispatch route.
 *
 * Covers the trust boundary (shared-secret auth, constant-time), input
 * validation, and the mapping of relayManager.dispatch() shapes onto HTTP:
 * offline → 404, success → 200 {status, body}.
 */
const express = require('express');
const request = require('supertest');

const config = require('../../../src/config/config');
const relayManager = require('../../../src/websocket/relayManager');

const SECRET = 'internal-test-secret';

function buildApp() {
	// internal-routes reads config.relay.internalSecret at request time.
	config.relay.internalSecret = SECRET;
	// Re-require fresh so the singleton route closure is bound to current config.
	const router = require('../../../src/routes/internal-routes');
	const app = express();
	app.use(express.json());
	app.use('/internal', router);
	return app;
}

describe('POST /internal/relay/dispatch', () => {
	let app;
	let origDispatch;
	beforeEach(() => {
		app = buildApp();
		origDispatch = relayManager.dispatch;
	});
	afterEach(() => {
		relayManager.dispatch = origDispatch;
	});

	test('401 without the shared secret', async () => {
		const res = await request(app).post('/internal/relay/dispatch').send({ server_id: 'rly-1', path: '/api/states' });
		expect(res.status).toBe(401);
	});

	test('401 with a wrong secret', async () => {
		const res = await request(app)
			.post('/internal/relay/dispatch')
			.set('Authorization', 'Bearer wrong')
			.send({ server_id: 'rly-1', path: '/api/states' });
		expect(res.status).toBe(401);
	});

	test('400 when server_id or path is missing', async () => {
		const res = await request(app)
			.post('/internal/relay/dispatch')
			.set('Authorization', `Bearer ${SECRET}`)
			.send({ server_id: 'rly-1' });
		expect(res.status).toBe(400);
	});

	test('200 maps a successful dispatch to {status, body}', async () => {
		relayManager.dispatch = async (serverId, payload) => {
			expect(serverId).toBe('rly-1');
			expect(payload.path).toBe('/api/states');
			return { status: 200, body: '{"ok":true}' };
		};
		const res = await request(app)
			.post('/internal/relay/dispatch')
			.set('Authorization', `Bearer ${SECRET}`)
			.send({ server_id: 'rly-1', method: 'GET', path: '/api/states' });
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ status: 200, body: '{"ok":true}' });
	});

	test('forwards the esphome target through to dispatch', async () => {
		let seen;
		relayManager.dispatch = async (serverId, payload) => {
			seen = payload;
			return { status: 200, body: '[]' };
		};
		const res = await request(app)
			.post('/internal/relay/dispatch')
			.set('Authorization', `Bearer ${SECRET}`)
			.send({ server_id: 'rly-1', method: 'GET', path: '/devices', target: 'esphome' });
		expect(res.status).toBe(200);
		expect(seen.target).toBe('esphome');
		expect(seen.path).toBe('/devices');
	});

	describe('dispatch policy (server-side allowlist)', () => {
		let dispatched;
		beforeEach(() => {
			dispatched = false;
			relayManager.dispatch = async () => {
				dispatched = true;
				return { status: 200, body: '{}' };
			};
		});

		async function send(payload) {
			return request(app)
				.post('/internal/relay/dispatch')
				.set('Authorization', `Bearer ${SECRET}`)
				.send({ server_id: 'rly-1', ...payload });
		}

		test('400 for a core path outside /api/', async () => {
			const res = await send({ method: 'GET', path: '/auth/token' });
			expect(res.status).toBe(400);
			expect(dispatched).toBe(false);
		});

		test('400 for dot-segment escapes, literal and percent-encoded', async () => {
			for (const path of ['/api/../auth/token', '/api/%2e%2e/auth/token', '/api/./states']) {
				const res = await send({ method: 'GET', path });
				expect(res.status).toBe(400);
			}
			expect(dispatched).toBe(false);
		});

		test('400 for a disallowed method', async () => {
			const res = await send({ method: 'PATCH', path: '/api/states' });
			expect(res.status).toBe(400);
			expect(dispatched).toBe(false);
		});

		test('400 for an unknown target', async () => {
			const res = await send({ method: 'GET', path: '/api/states', target: 'supervisor' });
			expect(res.status).toBe(400);
			expect(dispatched).toBe(false);
		});

		test('400 for esphome prefix lookalikes and traversal', async () => {
			for (const path of [
				'/devices-x', '/editanything', '/edit/../delete?configuration=x',
				'/vome-remote-build-x',
			]) {
				const res = await send({ method: 'GET', path, target: 'esphome' });
				expect(res.status).toBe(400);
			}
			expect(dispatched).toBe(false);
		});

		test('400 for a DELETE against esphome (read/write only)', async () => {
			const res = await send({ method: 'DELETE', path: '/devices', target: 'esphome' });
			expect(res.status).toBe(400);
			expect(dispatched).toBe(false);
		});

		test('200 for the allowlisted esphome remote-build pair path', async () => {
			const res = await send({
				method: 'POST', path: '/vome-remote-build', target: 'esphome'
			});
			expect(res.status).toBe(200);
			expect(dispatched).toBe(true);
		});

		test('200 for the allowlisted esphome edit path with a query string', async () => {
			const res = await send({
				method: 'POST', path: '/edit?configuration=lr.yaml', target: 'esphome'
			});
			expect(res.status).toBe(200);
			expect(dispatched).toBe(true);
		});

		test('200 for a core /api/ path with a query string', async () => {
			const res = await send({
				method: 'GET', path: '/api/history/period?filter_entity_id=light.k'
			});
			expect(res.status).toBe(200);
			expect(dispatched).toBe(true);
		});

		test('200 for every files op the component serves, with its method', async () => {
			// /delete was missing here for months: the component and the portal
			// both had it, and every ha_delete_config_file died at this hop.
			for (const [method, path] of [
				['GET', '/list?path='],
				['GET', '/read?path=configuration.yaml'],
				['POST', '/write?path=packages/a.yaml'],
				['POST', '/delete?path=packages/a.yaml'],
				['POST', '/move?path=a.yaml&to=packages/b.yaml&overwrite=0'],
				['GET', '/media_list?path=snapshots'],
				['GET', '/media_read?path=snapshots/door.jpg&encoding=base64'],
			]) {
				dispatched = false;
				const res = await send({ method, path, target: 'files' });
				expect([path, res.status]).toEqual([path, 200]);
				expect(dispatched).toBe(true);
			}
		});

		test('400 for a files op with the wrong method', async () => {
			for (const [method, path] of [
				['GET', '/delete?path=a.yaml'],
				['GET', '/move?path=a.yaml&to=b.yaml'],
				['POST', '/media_list?path='],
				['POST', '/media_read?path=a.jpg'],
				['DELETE', '/read?path=a.yaml'],
			]) {
				const res = await send({ method, path, target: 'files' });
				expect([path, res.status]).toEqual([path, 400]);
			}
			expect(dispatched).toBe(false);
		});

		test('400 for files lookalikes and traversal', async () => {
			for (const path of [
				'/chmod?path=a', '/media', '/move-x?path=a', '/media_read/../read?path=a',
				'/media_write?path=a',
			]) {
				const res = await send({ method: 'POST', path, target: 'files' });
				expect([path, res.status]).toEqual([path, 400]);
			}
			expect(dispatched).toBe(false);
		});

		test('200 for websocket target without a REST path', async () => {
			const res = await send({
				target: 'websocket',
				body: { type: 'lovelace/dashboards/list' },
			});
			expect(res.status).toBe(200);
			expect(dispatched).toBe(true);
		});
	});

	test('404 when the component is offline', async () => {
		relayManager.dispatch = async () => ({ offline: true });
		const res = await request(app)
			.post('/internal/relay/dispatch')
			.set('Authorization', `Bearer ${SECRET}`)
			.send({ server_id: 'rly-1', path: '/api/states' });
		expect(res.status).toBe(404);
	});
});

describe('GET /internal/relay/ha-versions', () => {
	const haShield = require('../../../src/proxy/haShield');

	test('401 without the shared secret', async () => {
		const res = await request(buildApp()).get('/internal/relay/ha-versions');
		expect(res.status).toBe(401);
	});

	test('lists each home\'s version and shield state, or one home', async () => {
		const shield = haShield.getShield();
		shield.observe('rly-old', '2026.12.1', 'probe');
		shield.observe('rly-new', '2026.12.2', 'passive');
		const app = buildApp();
		const all = await request(app).get('/internal/relay/ha-versions').set('Authorization', `Bearer ${SECRET}`);
		expect(all.status).toBe(200);
		expect(all.body.min_version).toBe(config.shield.minHaVersion);
		const byId = Object.fromEntries(all.body.servers.map((s) => [s.server_id, s]));
		expect(byId['rly-old']).toMatchObject({ ha_version: '2026.12.1', source: 'probe', shielded: shield.enabled });
		expect(byId['rly-new']).toMatchObject({ ha_version: '2026.12.2', shielded: false });
		const one = await request(app).get('/internal/relay/ha-versions?server_id=rly-unknown')
			.set('Authorization', `Bearer ${SECRET}`);
		expect(one.body.servers).toEqual([expect.objectContaining({ server_id: 'rly-unknown', ha_version: null })]);
	});
});
