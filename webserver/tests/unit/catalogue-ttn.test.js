const {
	SANDBOX_RETENTION_HOURS,
	validateTtnSpec,
	lookbackHours,
	storageUrl,
	parseStorageBody,
	newestUplink,
	ruleOn,
	observeTtn
} = require('../../../catalogue/lib/ttn');
const { SOURCE_IDS, observeEntry } = require('../../../catalogue/lib/sources');
const { validateCatalogue } = require('../../../catalogue/lib/validate');
const { observeCatalogue } = require('../../../catalogue/lib/observe');

const KEY = 'NNSXS.TESTKEYTESTKEYTESTKEY.SECRETPARTSECRETPARTSECRETPART';
const ENV = { TTN_VOME_SHOWCASE_API_KEY: KEY };

function ttnSpec(extra = {}) {
	return {
		cluster: 'eu1',
		app: 'vome-showcase',
		device: 'mailbox-1',
		keyEnv: 'TTN_VOME_SHOWCASE_API_KEY',
		field: 'door_open',
		rule: 'truthy',
		readings: ['battery'],
		...extra
	};
}

function ttnEntry(specExtra = {}, scheduleExtra = {}) {
	return {
		id: 'vome-mailbox',
		index: 9001,
		name: 'Vome mailbox has post',
		description: 'ON when the flap has opened since the last emptying.',
		location: 'Sweden',
		category: 'Community',
		art: 'uptime',
		schedule: {
			kind: 'observe',
			source: 'ttn',
			state: false,
			staleAfterHours: 6,
			ttn: ttnSpec(specExtra),
			...scheduleExtra
		}
	};
}

// The shape the Storage Integration streams: one `{ result }` object per
// line, trimmed to the fields the observer reads plus a few it must ignore.
function storageLine(receivedAt, decoded) {
	return JSON.stringify({
		result: {
			end_device_ids: {
				device_id: 'mailbox-1',
				application_ids: { application_id: 'vome-showcase' },
				dev_eui: '70B3D57ED0000001'
			},
			received_at: receivedAt,
			uplink_message: {
				f_port: 1,
				frm_payload: 'AQBk',
				decoded_payload: decoded,
				rx_metadata: [{
					gateway_ids: { gateway_id: 'gamlabio-ttig' },
					rssi: -97,
					location: { latitude: 59.1, longitude: 15.2 }
				}],
				received_at: receivedAt
			}
		}
	});
}

const RECORDED = [
	storageLine('2026-12-03T09:00:00.123Z', { door_open: false, battery: 3.6 }),
	storageLine('2026-12-03T09:55:10.456Z', { door_open: true, battery: 3.58, note: 'x'.repeat(200) })
].join('\n') + '\n';

function fakeFetch(body, status = 200) {
	const calls = [];
	const impl = async (url, init) => {
		calls.push({ url, init });
		return {
			ok: status >= 200 && status < 300,
			status,
			text: async () => body,
			json: async () => JSON.parse(body)
		};
	};
	return { impl, calls };
}

describe('ttn catalogue source', () => {
	test('ttn is a known observe source', () => {
		expect(SOURCE_IDS).toContain('ttn');
	});

	test('a recorded storage answer maps the newest uplink to ON with its readings', async () => {
		const { impl, calls } = fakeFetch(RECORDED);
		const seen = await observeTtn(ttnEntry(), { fetchImpl: impl, env: ENV });
		expect(seen.on).toBe(true);
		expect(seen.params).toEqual({
			source: 'thethings.network',
			field: 'door_open',
			value: true,
			receivedAt: '2026-12-03T09:55:10.456Z',
			battery: 3.58
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(
			'https://eu1.cloud.thethings.network/api/v3/as/applications/vome-showcase/devices/mailbox-1'
			+ '/packages/storage/uplink_message?last=6h&order=-received_at&limit=1'
		);
		expect(calls[0].init.headers.Authorization).toBe(`Bearer ${KEY}`);
	});

	test('published params carry no ids, gateways or location', async () => {
		const { impl } = fakeFetch(RECORDED);
		const seen = await observeTtn(ttnEntry(), { fetchImpl: impl, env: ENV });
		const text = JSON.stringify(seen.params);
		for (const secret of ['vome-showcase', 'mailbox-1', '70B3D57ED0000001', 'gamlabio-ttig', '59.1', 'TTN_VOME', KEY]) {
			expect(text).not.toContain(secret);
		}
	});

	test('observeEntry hands the listing to the ttn observer', async () => {
		const { impl } = fakeFetch(RECORDED);
		const seen = await observeEntry(ttnEntry(), { fetchImpl: impl, env: ENV });
		expect(seen.on).toBe(true);
	});

	test('a missing key fails without a request', async () => {
		const { impl, calls } = fakeFetch(RECORDED);
		await expect(observeTtn(ttnEntry(), { fetchImpl: impl, env: {} }))
			.rejects.toThrow('TTN_VOME_SHOWCASE_API_KEY is not set');
		expect(calls).toHaveLength(0);
	});

	test('a failed fetch never puts the key in the error', async () => {
		const impl = async () => {
			throw new Error(`connect failed with Authorization: Bearer ${KEY}`);
		};
		let message = '';
		try {
			await observeTtn(ttnEntry(), { fetchImpl: impl, env: ENV });
		} catch (error) {
			message = error.message;
		}
		expect(message).toContain('***');
		expect(message).not.toContain(KEY);
	});

	test('an HTTP error names the status but not the key', async () => {
		const { impl } = fakeFetch('{"code":16,"message":"unauthenticated"}', 401);
		await expect(observeTtn(ttnEntry(), { fetchImpl: impl, env: ENV })).rejects.toThrow(/HTTP 401/);
	});

	test('no uplink in the window, no decoded payload, or no field all throw so the last state holds', async () => {
		await expect(observeTtn(ttnEntry(), { fetchImpl: fakeFetch('').impl, env: ENV }))
			.rejects.toThrow('no uplink from the device in the last 6h');
		const raw = JSON.stringify({ result: { received_at: '2026-12-03T10:00:00Z', uplink_message: { frm_payload: 'AQ==' } } });
		await expect(observeTtn(ttnEntry(), { fetchImpl: fakeFetch(raw).impl, env: ENV }))
			.rejects.toThrow(/payload formatter/);
		const other = storageLine('2026-12-03T10:00:00Z', { battery: 3.5 });
		await expect(observeTtn(ttnEntry(), { fetchImpl: fakeFetch(other).impl, env: ENV }))
			.rejects.toThrow('newest uplink has no door_open');
		await expect(observeTtn(ttnEntry(), { fetchImpl: fakeFetch('<html>').impl, env: ENV }))
			.rejects.toThrow('not JSON');
	});

	test('a failing ttn listing keeps its state, then goes OFF once stale, without leaking the key', async () => {
		const entry = ttnEntry({}, { state: true, observedAt: '2026-12-03T08:00:00Z' });
		const impl = async () => {
			throw new Error(`boom ${KEY}`);
		};
		process.env.TTN_VOME_SHOWCASE_API_KEY = KEY;
		try {
		const early = await observeCatalogue({
			entries: [entry],
			fetchImpl: impl,
			now: new Date('2026-12-03T09:00:00Z')
		});
		expect(early.entries[0].schedule.state).toBe(true);
		const late = await observeCatalogue({
			entries: [entry],
			fetchImpl: impl,
			now: new Date('2026-12-03T15:00:00Z')
		});
		expect(late.entries[0].schedule.state).toBe(false);
		expect(late.entries[0].schedule.params.stale).toBe(true);
		expect(JSON.stringify(late.entries[0])).not.toContain(KEY);
		expect(late.entries[0].schedule.params.lastError).toContain('***');
		} finally {
			delete process.env.TTN_VOME_SHOWCASE_API_KEY;
		}
	});

	test('rules', () => {
		expect(ruleOn(ttnSpec({ rule: 'truthy' }), 1)).toBe(true);
		expect(ruleOn(ttnSpec({ rule: 'falsy' }), false)).toBe(true);
		expect(ruleOn(ttnSpec({ rule: 'equals', value: 'open' }), 'open')).toBe(true);
		expect(ruleOn(ttnSpec({ rule: 'equals', value: 'open' }), 'shut')).toBe(false);
		expect(ruleOn(ttnSpec({ rule: 'above', value: 40 }), 41.5)).toBe(true);
		expect(ruleOn(ttnSpec({ rule: 'below', value: 40 }), 41.5)).toBe(false);
		expect(() => ruleOn(ttnSpec({ rule: 'truthy' }), 'yes')).toThrow();
		expect(() => ruleOn(ttnSpec({ rule: 'above', value: 1 }), '2')).toThrow();
	});

	test('the lookback follows staleAfterHours, capped at the Sandbox retention', () => {
		expect(lookbackHours({ staleAfterHours: 2 })).toBe(2);
		expect(lookbackHours({ staleAfterHours: 72 })).toBe(SANDBOX_RETENTION_HOURS);
		expect(lookbackHours({})).toBe(SANDBOX_RETENTION_HOURS);
		expect(storageUrl(ttnSpec({ cluster: 'nam1' }), 3)).toMatch(/^https:\/\/nam1\.cloud\.thethings\.network\//);
	});

	test('storage bodies parse as lines, an array or a single object', () => {
		expect(parseStorageBody(RECORDED)).toHaveLength(2);
		const array = JSON.stringify([JSON.parse(storageLine('2026-12-03T09:00:00Z', { door_open: true })).result]);
		expect(parseStorageBody(array)).toHaveLength(1);
		expect(newestUplink(parseStorageBody(RECORDED)).received_at).toBe('2026-12-03T09:55:10.456Z');
		expect(parseStorageBody('  ')).toEqual([]);
	});

	test('the spec is checked strictly', () => {
		expect(() => validateTtnSpec(ttnSpec(), 'x')).not.toThrow();
		expect(() => validateTtnSpec(undefined, 'x')).toThrow(/schedule.ttn block/);
		expect(() => validateTtnSpec(ttnSpec({ apiKey: KEY }), 'x')).toThrow(/host env/);
		expect(() => validateTtnSpec(ttnSpec({ cluster: 'example.com' }), 'x')).toThrow(/cluster/);
		expect(() => validateTtnSpec(ttnSpec({ app: '../admin' }), 'x')).toThrow(/application id/);
		expect(() => validateTtnSpec(ttnSpec({ device: 'Mailbox_1' }), 'x')).toThrow(/device id/);
		expect(() => validateTtnSpec(ttnSpec({ keyEnv: 'ADMIN_API_KEY' }), 'x')).toThrow(/keyEnv/);
		expect(() => validateTtnSpec(ttnSpec({ field: 'a b' }), 'x')).toThrow(/field/);
		expect(() => validateTtnSpec(ttnSpec({ rule: 'maybe' }), 'x')).toThrow(/rule/);
		expect(() => validateTtnSpec(ttnSpec({ rule: 'above' }), 'x')).toThrow(/number/);
		expect(() => validateTtnSpec(ttnSpec({ value: 3 }), 'x')).toThrow(/only for/);
		expect(() => validateTtnSpec(ttnSpec({ readings: ['a', 'b', 'c', 'd', 'e'] }), 'x')).toThrow(/at most/);
		expect(() => validateTtnSpec(ttnSpec({ readings: ['value'] }), 'x')).toThrow(/reserved/);
	});

	test('catalogue validation checks the ttn block and refuses it on other sources', () => {
		const entries = [ttnEntry()];
		expect(() => validateCatalogue(entries)).not.toThrow();
		const bad = ttnEntry({ cluster: 'nowhere' });
		expect(() => validateCatalogue([bad])).toThrow(/cluster/);
		const stray = {
			...ttnEntry(),
			schedule: { kind: 'observe', source: 'tower-bridge', state: false, ttn: ttnSpec() }
		};
		expect(() => validateCatalogue([stray])).toThrow(/only for the ttn source/);
	});
});
