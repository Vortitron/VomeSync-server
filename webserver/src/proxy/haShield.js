/**
 * The Home Assistant version shield.
 *
 * Home Assistant 2026.12.1 and older parse JSON with orjson, which has
 * critical unpatched flaws (Trail of Bits, 10 Dec 2026): parsing attacker
 * JSON can forge JWT claims, and serialising untrusted data can run code.
 * Core reaches orjson *before* it has checked who is asking: an access token
 * is decoded without verification first, to find the key that verifies it
 * (homeassistant/auth/__init__.py, async_validate_access_token →
 * jwt_wrapper.unverified_hs256_token_decode).  HA 2026.12.2 replaces orjson.
 *
 * Nabu Casa answered by switching remote access off for every older Core.
 * This answers with a narrower door instead: for a home still on a flawed
 * Core, requests Vome has NOT vouched for (open mode, free addresses,
 * webhooks) only get through when they cannot reach Core's JSON parsing,
 * or come from an address that has recently proved it already holds a
 * sign-in to that home.  The table lives in uiProxy (shieldVerdict); this
 * module keeps the state it needs:
 *
 *   - **versions**: what each home's Core says it is.  Learnt without ever
 *     logging in: Core's first websocket frame is
 *     `{"type":"auth_required","ha_version":"X"}`, sent before any auth.
 *     See ./haProbe for the passive capture and the active probe.
 *   - **vouches**: client addresses per home that renewed a Home Assistant
 *     sign-in with a refresh token (which an attacker does not have: they
 *     are random strings, not JWTs) or arrived with a Vome cookie.  12 h,
 *     sliding.
 *
 * Both live in memory.  A restart forgets them; relay links reconnect and
 * are probed straight away, hosted homes are probed on first use, and the
 * phone app re-vouches the next time it renews its token.  Fail closed: an
 * unknown version is shielded.
 *
 * Every version change is reported to the portal so the owner can see it
 * (POST relay.haVersionUrl).  Reporting is fire-and-forget and can never
 * slow or fail a request.
 */
const logger = require('../utils/logger');
const config = require('../config/config');

const VERSION_RE = /^(\d{1,4})\.(\d{1,3})\.(\d{1,3})(?:(b|\.dev|dev)(\d{1,14}))?$/;
// Release > beta > dev, for the same year.month.patch.
const PRE_RANK = { dev: 0, '.dev': 0, b: 1 };
const RELEASE_RANK = 2;

/**
 * Parse a Home Assistant version (`2026.12.2`, `2026.12.0b3`,
 * `2027.1.0.dev20261201`).  Returns null for anything else: an unparseable
 * version is an unknown one, and unknown is shielded.
 */
function parseHaVersion(text) {
	const m = VERSION_RE.exec(String(text == null ? '' : text).trim());
	if (!m) {
		return null;
	}
	return {
		parts: [Number(m[1]), Number(m[2]), Number(m[3])],
		rank: m[4] ? PRE_RANK[m[4]] : RELEASE_RANK,
		pre: m[5] ? Number(m[5]) : 0
	};
}

/** -1/0/1 like a sort comparator, or null when either side is unparseable. */
function compareHaVersions(a, b) {
	const x = parseHaVersion(a);
	const y = parseHaVersion(b);
	if (!x || !y) {
		return null;
	}
	const keyX = [...x.parts, x.rank, x.pre];
	const keyY = [...y.parts, y.rank, y.pre];
	for (let i = 0; i < keyX.length; i += 1) {
		if (keyX[i] !== keyY[i]) {
			return keyX[i] < keyY[i] ? -1 : 1;
		}
	}
	return 0;
}

/**
 * True when `version` is at or past `minimum`.
 *
 * A pre-release sorts below its own release, so with a minimum of 2026.12.2
 * the beta 2026.12.2b1 is still flawed while 2026.12.3b0 (a beta of a later,
 * fixed release) is not.
 */
function isPatchedVersion(version, minimum) {
	const cmp = compareHaVersions(version, minimum);
	return cmp !== null && cmp >= 0;
}

/** The line a refused visitor reads. */
function shieldMessage(minimum) {
	return `This home is behind Vome's security shield until it runs Home Assistant ${minimum} `
		+ 'or later. Sign in with Vome to continue.';
}

/**
 * Posts versions to the portal.  Never throws, never retries into a wall: a
 * failure is tried again no sooner than `retryMs`, and a success is repeated
 * no sooner than `refreshMs`, both only when the version is seen again.  The
 * refresh keeps the portal's "last seen" current and puts back anything it
 * missed: on 11 Dec 2026 the first readings went out minutes before the
 * portal had the endpoint, and nothing would have sent them again.
 */
function createVersionReporter(deps = {}) {
	const url = deps.url !== undefined ? deps.url : config.relay.haVersionUrl;
	const secret = deps.secret !== undefined ? deps.secret : config.relay.internalSecret;
	const doFetch = deps.fetch || ((...args) => fetch(...args));
	const timeoutMs = deps.timeoutMs || 5000;
	let saidMissing = false;

	function enabled() {
		return Boolean(url && secret);
	}

	/** Resolves 'ok' | 'missing' | 'failed' | 'disabled'. */
	async function post({ serverId, version, source, observedAt }) {
		if (!enabled()) {
			return 'disabled';
		}
		try {
			const resp = await doFetch(url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${secret}`
				},
				body: JSON.stringify({
					server_id: String(serverId),
					ha_version: String(version),
					source,
					// ISO 8601 with an explicit offset (no "Z"): Python 3.10's
					// datetime.fromisoformat reads it as is.
					observed_at: new Date(observedAt).toISOString().replace(/\.\d{3}Z$/, '+00:00')
				}),
				signal: AbortSignal.timeout(timeoutMs)
			});
			if (resp.status === 404) {
				// The portal endpoint is being built alongside this; until it
				// ships, say so once rather than once per home.
				if (!saidMissing) {
					saidMissing = true;
					logger.info('HA version report: the portal has no ha-version endpoint yet (404)');
				}
				return 'missing';
			}
			if (!resp.ok) {
				logger.warn(`HA version report rejected: ${resp.status}`);
				return 'failed';
			}
			return 'ok';
		} catch (err) {
			logger.warn('HA version report failed:', err.message || err);
			return 'failed';
		}
	}

	return { post, enabled };
}

function createHaShield(deps = {}) {
	const shieldConfig = config.shield || {};
	const enabled = deps.enabled !== undefined ? Boolean(deps.enabled) : shieldConfig.enabled !== false;
	const minVersion = deps.minVersion || shieldConfig.minHaVersion || '2026.12.2';
	const vouchTtlMs = deps.vouchTtlMs || shieldConfig.vouchTtlMs || 12 * 3600 * 1000;
	const reportRetryMs = deps.reportRetryMs || 10 * 60 * 1000;
	// Just under the 6 h probe interval, so every probe cycle refreshes.
	const reportRefreshMs = deps.reportRefreshMs || 5 * 3600 * 1000;
	const maxVouches = deps.maxVouches || 50000;
	const now = deps.now || (() => Date.now());
	const reporter = deps.reporter || createVersionReporter();

	if (!parseHaVersion(minVersion)) {
		// A typo here would shield every home for ever; say it loudly.
		logger.error(`SHIELD_MIN_HA_VERSION "${minVersion}" is not a Home Assistant version`);
	}

	const versions = new Map(); // serverId -> { version, source, observedAt }
	const reports = new Map(); // serverId -> { version, ok, attemptAt }
	const vouches = new Map(); // `${serverId}|${ip}` -> expiresAt (ms)
	let prober = null;

	/**
	 * Record what a home's Core says it is.  `source` is 'probe' or
	 * 'passive'.  Returns true when the version was accepted.
	 */
	function observe(serverId, version, source) {
		if (!serverId || typeof version !== 'string' || version.length > 40 || !parseHaVersion(version)) {
			return false;
		}
		const id = String(serverId);
		const at = now();
		const prev = versions.get(id);
		versions.set(id, { version, source, observedAt: at });
		if (prev && prev.version !== version) {
			logger.info(`HA version for ${id}: ${prev.version} -> ${version} (${source})`);
		}
		maybeReport(id, version, source, at);
		return true;
	}

	function maybeReport(id, version, source, at) {
		const last = reports.get(id);
		if (last && last.version === version
			&& at - last.attemptAt < (last.ok ? reportRefreshMs : reportRetryMs)) {
			return;
		}
		const entry = { version, ok: false, attemptAt: at };
		reports.set(id, entry);
		Promise.resolve()
			.then(() => reporter.post({ serverId: id, version, source, observedAt: at }))
			.then((outcome) => {
				entry.ok = outcome === 'ok' || outcome === 'disabled';
			})
			.catch(() => {});
	}

	function versionOf(serverId) {
		return versions.get(String(serverId)) || null;
	}

	/** True when cookie-less requests to this home must pass the shield. */
	function isShielded(serverId) {
		if (!enabled) {
			return false;
		}
		const known = versionOf(serverId);
		return !known || !isPatchedVersion(known.version, minVersion);
	}

	function vouchKey(serverId, ip) {
		return `${serverId}|${ip}`;
	}

	function prune(at) {
		for (const [key, expiresAt] of vouches) {
			if (expiresAt <= at) {
				vouches.delete(key);
			}
		}
	}

	/**
	 * Remember that `ip` has proved itself for `serverId`.  Returns true when
	 * this is news (it was not vouched a moment ago).
	 */
	function vouch(serverId, ip) {
		if (!serverId || !ip || ip === 'unknown') {
			return false;
		}
		const at = now();
		const key = vouchKey(serverId, ip);
		const fresh = !(vouches.get(key) > at);
		if (fresh && vouches.size >= maxVouches) {
			prune(at);
			if (vouches.size >= maxVouches) {
				// Full of live entries: the oldest insert goes.  An attacker
				// cannot fill this without valid sign-ins, so this is a
				// safety valve rather than a policy.
				vouches.delete(vouches.keys().next().value);
			}
		}
		vouches.delete(key); // re-insert at the end: keeps eviction oldest-first
		vouches.set(key, at + vouchTtlMs);
		return fresh;
	}

	/** True when `ip` is vouched for `serverId`; sliding, so use renews it. */
	function isVouched(serverId, ip) {
		if (!serverId || !ip) {
			return false;
		}
		const key = vouchKey(serverId, ip);
		const expiresAt = vouches.get(key);
		const at = now();
		if (!expiresAt) {
			return false;
		}
		if (expiresAt <= at) {
			vouches.delete(key);
			return false;
		}
		vouches.set(key, at + vouchTtlMs);
		return true;
	}

	/** The prober (./haProbe scheduler) that can learn a version on demand. */
	function attachProber(p) {
		prober = p || null;
	}

	/** A hosted home's upstream, so the prober can reach it. */
	function noteDirect(serverId, target) {
		if (prober && typeof prober.noteDirect === 'function') {
			prober.noteDirect(serverId, target);
		}
	}

	/**
	 * Try to learn an unknown version before refusing a request over it,
	 * waiting at most `waitMs`.  The prober rate-limits per home, so a burst
	 * of refused requests costs one probe.
	 */
	async function ensureKnown(serverId, waitMs = 3000) {
		if (versionOf(serverId) || !prober || typeof prober.probeNow !== 'function') {
			return versionOf(serverId);
		}
		let timer = null;
		try {
			await Promise.race([
				Promise.resolve(prober.probeNow(serverId)).catch(() => null),
				new Promise((resolve) => {
					timer = setTimeout(resolve, waitMs);
					if (timer.unref) {
						timer.unref();
					}
				})
			]);
		} finally {
			clearTimeout(timer);
		}
		return versionOf(serverId);
	}

	/** Read-only view for the internal status endpoint. */
	function snapshot(serverId = null) {
		const ids = serverId ? [String(serverId)] : Array.from(versions.keys());
		return {
			enabled,
			min_version: minVersion,
			servers: ids.map((id) => {
				const known = versions.get(id);
				return {
					server_id: id,
					ha_version: known ? known.version : null,
					source: known ? known.source : null,
					observed_at: known ? new Date(known.observedAt).toISOString() : null,
					shielded: isShielded(id)
				};
			})
		};
	}

	return {
		observe, versionOf, isShielded, vouch, isVouched, attachProber, noteDirect,
		ensureKnown, snapshot,
		message: () => shieldMessage(minVersion),
		enabled, minVersion,
		_versions: versions, _vouches: vouches, _reports: reports
	};
}

// One shield per process: the proxy, the end-to-end router and the internal
// status route must all see the same versions.
let singleton = null;

function getShield() {
	if (!singleton) {
		singleton = createHaShield();
	}
	return singleton;
}

module.exports = {
	createHaShield,
	createVersionReporter,
	getShield,
	parseHaVersion,
	compareHaVersions,
	isPatchedVersion,
	shieldMessage
};
