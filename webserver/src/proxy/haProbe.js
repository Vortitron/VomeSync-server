/**
 * Learning a home's Home Assistant version without signing in.
 *
 * Core greets every websocket with `{"type":"auth_required","ha_version":"X"}`
 * before any authentication, so the version is free for anyone who opens
 * the socket.  Two ways of reading it (see ./haShield for why we want it):
 *
 *   - **passive**: whenever the proxy bridges a browser's `/api/websocket`,
 *     the first frame Core sends is read on its way past.
 *   - **probe**: open Core's `/api/websocket` ourselves — down a relay link's
 *     tunnel, or straight at a hosted home's upstream — read the greeting,
 *     close.  The probe sends **nothing**: no auth message, no frame of any
 *     kind, so Core's JSON parser never sees a byte from us.  Run when a
 *     relay link connects, every ~6 h, and on demand when an unknown version
 *     would otherwise refuse a visitor.
 *
 * Only Node's own JSON.parse ever reads the greeting, and only a bounded one.
 */
const zlib = require('zlib');
const WebSocket = require('ws');
const { v4: uuidv4 } = require('uuid');
const logger = require('../utils/logger');
const config = require('../config/config');

const MAX_GREETING_BYTES = 4096;
const PROBE_TIMEOUT_MS = 15000;
// One home is probed at most this often on demand (refused requests asking
// for a probe), so a scanner hitting an unknown home costs one probe.
const ON_DEMAND_MIN_GAP_MS = 60 * 1000;

/** The `ha_version` from Core's greeting text, or null. */
function versionFromGreeting(text) {
	if (typeof text !== 'string' || text.length > MAX_GREETING_BYTES) {
		return null;
	}
	let data;
	try {
		data = JSON.parse(text);
	} catch (_err) {
		return null;
	}
	if (!data || data.type !== 'auth_required' || typeof data.ha_version !== 'string') {
		return null;
	}
	return data.ha_version;
}

/**
 * Read the first frame a WebSocket *server* sent from raw bytes (the direct
 * path pipes bytes, it never parses frames).
 *
 * Returns `{status:'incomplete'}`, `{status:'invalid'}` or
 * `{status:'ok', text}`.  Server frames are unmasked; a frame with RSV1 set
 * is permessage-deflate (Core compresses when the browser offers it).
 */
function parseServerFrame(buf) {
	if (buf.length < 2) {
		return { status: 'incomplete' };
	}
	const b0 = buf[0];
	const b1 = buf[1];
	const fin = (b0 & 0x80) !== 0;
	const rsv1 = (b0 & 0x40) !== 0;
	const opcode = b0 & 0x0f;
	const masked = (b1 & 0x80) !== 0;
	let len = b1 & 0x7f;
	let offset = 2;
	if (!fin || opcode !== 0x1 || masked) {
		// Core's greeting is one unfragmented text frame; anything else is
		// not worth understanding here.
		return { status: 'invalid' };
	}
	if (len === 126) {
		if (buf.length < 4) {
			return { status: 'incomplete' };
		}
		len = buf.readUInt16BE(2);
		offset = 4;
	} else if (len === 127) {
		return { status: 'invalid' };
	}
	if (len > MAX_GREETING_BYTES) {
		return { status: 'invalid' };
	}
	if (buf.length < offset + len) {
		return { status: 'incomplete' };
	}
	let payload = buf.subarray(offset, offset + len);
	if (rsv1) {
		try {
			payload = zlib.inflateRawSync(Buffer.concat([payload, Buffer.from([0x00, 0x00, 0xff, 0xff])]),
				{ maxOutputLength: MAX_GREETING_BYTES, finishFlush: zlib.constants.Z_SYNC_FLUSH });
		} catch (_err) {
			return { status: 'invalid' };
		}
	}
	return { status: 'ok', text: payload.toString('utf8') };
}

/**
 * Watch the first bytes Core sends down a raw (direct-path) socket for the
 * greeting.  `head` is what already arrived with the 101.  Calls
 * `onVersion(version)` at most once; stops listening either way.
 */
function watchRawGreeting(socket, head, onVersion) {
	let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
	let done = false;
	const finish = (version) => {
		if (done) {
			return;
		}
		done = true;
		socket.removeListener('data', onData);
		if (version) {
			try {
				onVersion(version);
			} catch (_err) { /* the observer must never break the pipe */ }
		}
	};
	const tryParse = () => {
		const frame = parseServerFrame(buf);
		if (frame.status === 'incomplete' && buf.length <= MAX_GREETING_BYTES + 16) {
			return;
		}
		finish(frame.status === 'ok' ? versionFromGreeting(frame.text) : null);
	};
	function onData(chunk) {
		buf = Buffer.concat([buf, chunk]);
		tryParse();
	}
	if (buf.length) {
		tryParse();
	}
	if (!done) {
		socket.on('data', onData);
		socket.once('close', () => finish(null));
	}
}

/**
 * Probe a relay-linked home: open Core's frontend socket down the tunnel,
 * read the greeting, close.  Resolves the version or null.  Never sends a
 * frame (no relayManager.sendWs call exists on this path).
 */
function probeRelay(relayManager, serverId, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
	return new Promise((resolve) => {
		if (!relayManager || !relayManager.isConnected(serverId)) {
			resolve(null);
			return;
		}
		const socketId = uuidv4();
		let settled = false;
		let timer = null;
		const finish = (version, { tellHome = true } = {}) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			relayManager.unregisterTunnel(socketId);
			if (tellHome) {
				try {
					relayManager.closeWs(serverId, { socketId, code: 1000, reason: 'version probe' });
				} catch (_err) { /* the link may already be gone */ }
			}
			resolve(version || null);
		};
		relayManager.registerTunnel(socketId, serverId, {
			onAck: () => {},
			onData: (data) => {
				let text = null;
				if (data && typeof data.text === 'string') {
					text = data.text;
				} else if (data && data.dataB64 != null) {
					text = Buffer.from(String(data.dataB64), 'base64').toString('utf8');
				}
				finish(versionFromGreeting(text));
			},
			// The home closed it (forwarding off, Core down): nothing to close back.
			onClose: () => finish(null, { tellHome: false })
		});
		timer = setTimeout(() => finish(null), timeoutMs);
		if (timer.unref) {
			timer.unref();
		}
		const opened = relayManager.openWs(serverId, { socketId, path: '/api/websocket', headers: [] });
		if (!opened) {
			finish(null, { tellHome: false });
		}
	});
}

/**
 * Probe a hosted home at `host:port`: the same greeting, over a socket we
 * dial ourselves.  Sends nothing; closes on the first frame.
 */
function probeDirect(target, { timeoutMs = PROBE_TIMEOUT_MS, WebSocketImpl = WebSocket } = {}) {
	return new Promise((resolve) => {
		const text = String(target || '').trim();
		if (!/^[A-Za-z0-9.:[\]-]+:\d{1,5}$/.test(text)) {
			resolve(null);
			return;
		}
		let settled = false;
		let ws = null;
		let timer = null;
		const finish = (version) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			try {
				ws.terminate();
			} catch (_err) { /* already closed */ }
			resolve(version || null);
		};
		try {
			ws = new WebSocketImpl(`ws://${text}/api/websocket`, {
				perMessageDeflate: false,
				handshakeTimeout: timeoutMs,
				maxPayload: MAX_GREETING_BYTES
			});
		} catch (_err) {
			resolve(null);
			return;
		}
		timer = setTimeout(() => finish(null), timeoutMs);
		if (timer.unref) {
			timer.unref();
		}
		ws.on('message', (data, isBinary) => finish(isBinary ? null : versionFromGreeting(data.toString())));
		ws.on('error', () => finish(null));
		ws.on('close', () => finish(null));
	});
}

/**
 * Keeps the shield's versions fresh: probes each relay link when it
 * connects and every `intervalMs`, each hosted upstream the proxy has seen
 * likewise, and any home on demand.
 */
function createProbeScheduler({ shield, relayManager, intervalMs, concurrency = 4,
	probeRelayFn = probeRelay, probeDirectFn = probeDirect, connectDelayMs = 2000,
	now = () => Date.now() } = {}) {
	const every = intervalMs || (config.shield && config.shield.probeIntervalMs) || 6 * 3600 * 1000;
	const directTargets = new Map(); // serverId -> host:port
	const lastProbe = new Map(); // serverId -> ms of the last attempt
	const inFlight = new Map(); // serverId -> Promise
	let timer = null;

	/** Probe one home now (deduplicated while in flight). */
	function probe(serverId) {
		const id = String(serverId);
		if (inFlight.has(id)) {
			return inFlight.get(id);
		}
		lastProbe.set(id, now());
		let run;
		if (relayManager && relayManager.isConnected(id)) {
			run = probeRelayFn(relayManager, id);
		} else if (directTargets.has(id)) {
			run = probeDirectFn(directTargets.get(id));
		} else {
			return Promise.resolve(null);
		}
		const done = Promise.resolve(run)
			.then((version) => {
				if (version) {
					shield.observe(id, version, 'probe');
				}
				return version;
			})
			.catch((err) => {
				logger.warn(`HA version probe for ${id} failed:`, err.message || err);
				return null;
			})
			.finally(() => inFlight.delete(id));
		inFlight.set(id, done);
		return done;
	}

	/** On demand, but at most once a minute per home. */
	function probeNow(serverId) {
		const id = String(serverId);
		if (inFlight.has(id)) {
			return inFlight.get(id);
		}
		const last = lastProbe.get(id);
		if (last && now() - last < ON_DEMAND_MIN_GAP_MS) {
			return Promise.resolve(null);
		}
		return probe(id);
	}

	function noteDirect(serverId, target) {
		if (!serverId || !target) {
			return;
		}
		const id = String(serverId);
		const prev = directTargets.get(id);
		directTargets.set(id, String(target));
		if (prev !== String(target) && !shield.versionOf(id)) {
			probe(id);
		}
	}

	/** Every known home, a few at a time. */
	async function sweep() {
		const ids = new Set(directTargets.keys());
		if (relayManager && relayManager.connections) {
			for (const id of relayManager.connections.keys()) {
				ids.add(id);
			}
		}
		const queue = Array.from(ids);
		const workers = [];
		for (let i = 0; i < Math.max(1, concurrency); i += 1) {
			workers.push((async () => {
				while (queue.length) {
					await probe(queue.shift());
				}
			})());
		}
		await Promise.all(workers);
	}

	function onLinkConnected(serverId) {
		const t = setTimeout(() => probe(serverId), connectDelayMs);
		if (t.unref) {
			t.unref();
		}
	}

	function start() {
		if (relayManager && typeof relayManager.onConnect === 'function') {
			relayManager.onConnect(onLinkConnected);
		}
		if (!timer) {
			timer = setInterval(() => {
				sweep().catch(() => {});
			}, every);
			if (timer.unref) {
				timer.unref();
			}
		}
		shield.attachProber({ probeNow, noteDirect });
	}

	function stop() {
		clearInterval(timer);
		timer = null;
	}

	return { start, stop, probe, probeNow, noteDirect, sweep, onLinkConnected, _directTargets: directTargets };
}

module.exports = {
	versionFromGreeting,
	parseServerFrame,
	watchRawGreeting,
	probeRelay,
	probeDirect,
	createProbeScheduler,
	MAX_GREETING_BYTES
};
