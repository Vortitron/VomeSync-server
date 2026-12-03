/**
 * The Things Network (LoRaWAN) sensors as catalogue switches.
 *
 * A listing opts in with `schedule.source: 'ttn'` and a `schedule.ttn`
 * block. The observer reads the newest uplink from the application's
 * Storage Integration and maps one decoded field to ON/OFF.
 *
 *   "ttn": {
 *     "cluster": "eu1",
 *     "app": "vome-showcase",
 *     "device": "mailbox-1",
 *     "keyEnv": "TTN_VOME_SHOWCASE_API_KEY",
 *     "field": "door_open",
 *     "rule": "truthy",
 *     "readings": ["battery"]
 *   }
 *
 * The API key itself lives in the host env (docker/.env, which the observe
 * unit loads), never in switches.json, and never in an error message,
 * because a stale listing publishes its last error in params.
 *
 * Only the Sandbox clusters are allowed. The Sandbox is non-commercial and
 * small-scale, so it is for Vome's own showcase sensors. Anything run for
 * paying customers belongs on The Things Stack Cloud, which needs its own
 * tenant host here first.
 *
 * Only `schedule.ttn` stays local: apply/refresh publish `params`, which
 * carry the value, the reading time and the chosen readings, never the
 * app, device, key name or any gateway or location data.
 */
const { fetchText } = require('./http');

const TTN_CLUSTERS = Object.freeze({
	eu1: 'https://eu1.cloud.thethings.network',
	nam1: 'https://nam1.cloud.thethings.network',
	au1: 'https://au1.cloud.thethings.network'
});
const TTN_RULES = Object.freeze(['truthy', 'falsy', 'equals', 'above', 'below']);
// The Sandbox keeps stored uplinks for 24 hours. Asking for more is pointless.
const SANDBOX_RETENTION_HOURS = 24;
const MAX_READINGS = 4;
// TTN application and device ids: lowercase letters, digits and single
// dashes, 3 to 36 characters, starting and ending with a letter or digit.
const TTN_ID = /^[a-z0-9](?:-?[a-z0-9]){2,35}$/;
const KEY_ENV = /^TTN_[A-Z0-9_]{1,60}_API_KEY$/;
const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]{0,63}(?:\.[A-Za-z_][A-Za-z0-9_]{0,63}){0,3}$/;
const TTN_ALLOWED_KEYS = Object.freeze(['cluster', 'app', 'device', 'keyEnv', 'field', 'rule', 'value', 'readings']);
const RESERVED_PARAMS = Object.freeze(['source', 'field', 'value', 'receivedAt', 'stale', 'lastError']);

function validateTtnSpec(spec, id) {
	if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
		throw new Error(`${id}: a ttn source needs a schedule.ttn block`);
	}
	for (const key of Object.keys(spec)) {
		if (!TTN_ALLOWED_KEYS.includes(key)) {
			// Most likely an API key pasted into the wrong place.
			throw new Error(`${id}: schedule.ttn.${key} is not a known setting (the API key goes in the host env)`);
		}
	}
	if (!Object.prototype.hasOwnProperty.call(TTN_CLUSTERS, spec.cluster)) {
		throw new Error(`${id}: schedule.ttn.cluster must be one of ${Object.keys(TTN_CLUSTERS).join(', ')}`);
	}
	if (typeof spec.app !== 'string' || !TTN_ID.test(spec.app)) {
		throw new Error(`${id}: schedule.ttn.app must be a TTN application id`);
	}
	if (typeof spec.device !== 'string' || !TTN_ID.test(spec.device)) {
		throw new Error(`${id}: schedule.ttn.device must be a TTN device id`);
	}
	if (typeof spec.keyEnv !== 'string' || !KEY_ENV.test(spec.keyEnv)) {
		throw new Error(`${id}: schedule.ttn.keyEnv must name an env var like TTN_<NAME>_API_KEY`);
	}
	if (typeof spec.field !== 'string' || !FIELD_PATH.test(spec.field)) {
		throw new Error(`${id}: schedule.ttn.field must be a decoded_payload field (dots for nesting)`);
	}
	if (!TTN_RULES.includes(spec.rule)) {
		throw new Error(`${id}: schedule.ttn.rule must be one of ${TTN_RULES.join(', ')}`);
	}
	if (spec.rule === 'equals') {
		const type = typeof spec.value;
		if (!['string', 'number', 'boolean'].includes(type)) {
			throw new Error(`${id}: schedule.ttn.value must be a string, number or boolean for equals`);
		}
	} else if (spec.rule === 'above' || spec.rule === 'below') {
		if (typeof spec.value !== 'number' || !Number.isFinite(spec.value)) {
			throw new Error(`${id}: schedule.ttn.value must be a number for ${spec.rule}`);
		}
	} else if (Object.prototype.hasOwnProperty.call(spec, 'value')) {
		throw new Error(`${id}: schedule.ttn.value is only for equals, above and below`);
	}
	if (Object.prototype.hasOwnProperty.call(spec, 'readings')) {
		if (!Array.isArray(spec.readings) || spec.readings.length > MAX_READINGS) {
			throw new Error(`${id}: schedule.ttn.readings must be a list of at most ${MAX_READINGS} fields`);
		}
		for (const reading of spec.readings) {
			if (typeof reading !== 'string' || !FIELD_PATH.test(reading)) {
				throw new Error(`${id}: schedule.ttn.readings must be decoded_payload fields`);
			}
			if (RESERVED_PARAMS.includes(reading)) {
				throw new Error(`${id}: schedule.ttn.readings cannot use the reserved name ${reading}`);
			}
		}
	}
	return spec;
}

function lookbackHours(schedule) {
	const stale = Number(schedule && schedule.staleAfterHours);
	const hours = Number.isFinite(stale) && stale > 0 ? Math.ceil(stale) : SANDBOX_RETENTION_HOURS;
	return Math.min(hours, SANDBOX_RETENTION_HOURS);
}

function storageUrl(spec, hours) {
	const base = TTN_CLUSTERS[spec.cluster];
	const query = new URLSearchParams({
		last: `${hours}h`,
		order: '-received_at',
		limit: '1'
	});
	return `${base}/api/v3/as/applications/${encodeURIComponent(spec.app)}`
		+ `/devices/${encodeURIComponent(spec.device)}/packages/storage/uplink_message?${query}`;
}

/**
 * The Storage API streams one JSON object per line, each `{ result: … }`.
 * Some proxies hand back a single object or a JSON array instead, so take
 * all three shapes.
 */
function parseStorageBody(text) {
	const body = String(text || '').trim();
	if (!body) {
		return [];
	}
	let rows;
	if (body.startsWith('[')) {
		rows = JSON.parse(body);
	} else {
		rows = body.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
	}
	return rows
		.map((row) => (row && row.result) || row)
		.filter((row) => row && typeof row === 'object' && row.uplink_message);
}

function uplinkTime(row) {
	const raw = row.received_at || (row.uplink_message && row.uplink_message.received_at);
	const ms = Date.parse(raw || '');
	return Number.isFinite(ms) ? ms : NaN;
}

function newestUplink(rows) {
	let best = null;
	let bestMs = -Infinity;
	for (const row of rows) {
		const ms = uplinkTime(row);
		if (Number.isFinite(ms) && ms > bestMs) {
			best = row;
			bestMs = ms;
		}
	}
	return best;
}

function fieldValue(decoded, fieldPath) {
	let value = decoded;
	for (const part of fieldPath.split('.')) {
		if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, part)) {
			return undefined;
		}
		value = value[part];
	}
	return value;
}

function ruleOn(spec, value) {
	switch (spec.rule) {
		case 'truthy':
		case 'falsy': {
			let truth;
			if (typeof value === 'boolean') {
				truth = value;
			} else if (typeof value === 'number' && Number.isFinite(value)) {
				truth = value !== 0;
			} else {
				throw new Error(`${spec.field} is not a boolean or number`);
			}
			return spec.rule === 'truthy' ? truth : !truth;
		}
		case 'equals':
			return value === spec.value;
		case 'above':
		case 'below':
			if (typeof value !== 'number' || !Number.isFinite(value)) {
				throw new Error(`${spec.field} is not a number`);
			}
			return spec.rule === 'above' ? value > spec.value : value < spec.value;
		default:
			throw new Error(`unknown ttn rule ${spec.rule}`);
	}
}

function plainReading(value) {
	if (typeof value === 'number' && Number.isFinite(value)) {
		return value;
	}
	if (typeof value === 'boolean') {
		return value;
	}
	if (typeof value === 'string') {
		return value.slice(0, 64);
	}
	return undefined;
}

function scrubSecret(message, secret) {
	const text = String(message || 'ttn fetch failed');
	if (!secret) {
		return text;
	}
	return text.split(secret).join('***');
}

async function observeTtn(entry, options = {}) {
	const schedule = (entry && entry.schedule) || {};
	const spec = validateTtnSpec(schedule.ttn, entry && entry.id);
	const env = options.env || process.env;
	const key = typeof env[spec.keyEnv] === 'string' ? env[spec.keyEnv].trim() : '';
	if (!key) {
		throw new Error(`${spec.keyEnv} is not set`);
	}
	const hours = lookbackHours(schedule);
	let text;
	try {
		text = await fetchText(storageUrl(spec, hours), {
			...options,
			accept: 'application/json',
			headers: { Authorization: `Bearer ${key}` }
		});
	} catch (error) {
		throw new Error(scrubSecret(error && error.message, key));
	}
	let rows;
	try {
		rows = parseStorageBody(text);
	} catch (error) {
		throw new Error('ttn storage answer is not JSON');
	}
	const newest = newestUplink(rows);
	if (!newest) {
		throw new Error(`no uplink from the device in the last ${hours}h`);
	}
	const decoded = newest.uplink_message.decoded_payload;
	if (!decoded || typeof decoded !== 'object') {
		throw new Error('newest uplink has no decoded_payload (check the payload formatter)');
	}
	const value = fieldValue(decoded, spec.field);
	if (value === undefined) {
		throw new Error(`newest uplink has no ${spec.field}`);
	}
	const params = {
		source: 'thethings.network',
		field: spec.field,
		value: plainReading(value),
		receivedAt: new Date(uplinkTime(newest)).toISOString()
	};
	for (const reading of spec.readings || []) {
		const seen = plainReading(fieldValue(decoded, reading));
		if (seen !== undefined) {
			params[reading] = seen;
		}
	}
	return { on: ruleOn(spec, value), params };
}

module.exports = {
	TTN_CLUSTERS,
	TTN_RULES,
	SANDBOX_RETENTION_HOURS,
	MAX_READINGS,
	validateTtnSpec,
	lookbackHours,
	storageUrl,
	parseStorageBody,
	newestUplink,
	fieldValue,
	ruleOn,
	scrubSecret,
	observeTtn
};
