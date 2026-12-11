const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const helmet = require('helmet');
const config = require('./config/config');
const logger = require('./utils/logger');
const redisClient = require('./utils/redis');
const media = require('./utils/media');
const webSocketManager = require('./websocket/manager');
const relayManager = require('./websocket/relayManager');
const tcpTunnelManager = require('./websocket/tcpTunnelManager');
const { attachUpgradeRouter } = require('./websocket/upgradeRouter');
const { createSniRouter } = require('./e2e/sniRouter');
const { fetchE2eRoute } = require('./utils/relayPortal');
const { createUiProxy } = require('./proxy/uiProxy');
const haShield = require('./proxy/haShield');
const { createProbeScheduler } = require('./proxy/haProbe');
const apiRoutes = require('./routes/api');
const internalRoutes = require('./routes/internal-routes');

class VomeSyncServer {
	constructor() {
		this.app = express();
		this.server = null;
		this.wsServer = null;
		this.isShuttingDown = false;
	}

	async initialize() {
		try {
			// Connect to Redis first
			await redisClient.connect();

			// Backfill global switch index if empty (one-off migration)
			try {
				const totalCount = await redisClient.getTotalSwitchCount();
				if (totalCount === 0) {
					logger.info('Global switch index empty – running backfill…');
					await redisClient.backfillGlobalSwitchIndex();
				}
			} catch (backfillError) {
				logger.warn('Global switch index backfill failed (non-fatal):', backfillError.message || backfillError);
			}

			// Configure Express middleware
			this.setupMiddleware();

			// Setup routes
			this.setupRoutes();

			// Create HTTP/HTTPS server
			await this.createServer();

			// Initialize WebSocket manager
			await webSocketManager.initialize();

			// Initialize the relay control channel (outbound tunnel for users'
			// own Home Assistant).  Shares the WS server but on its own path.
			relayManager.initialize();

			// One upgrade router dispatches `/ws`, `/ws/relay` and `/ws/tcp` —
			// multiple path-attached WS servers 400 each other's handshakes (ws 8.x).
			// `/ws/tcp` is the bearer-token raw-TCP LAN tunnel entry point (e.g.
			// RDP) for the `home-assistant-mcp tunnel` CLI — see tcpTunnelManager.js.
			attachUpgradeRouter(this.wsServer || this.server, {
				'/ws': webSocketManager,
				'/ws/relay': relayManager,
				'/ws/tcp': tcpTunnelManager
			});

			// Browser-facing reverse proxy for full-UI forwarding (paid friendly
			// domains).  Listens on a loopback port; the portal points the shared
			// `*.home.vome.io` wildcard at it per-slug via nginx map.d entries.
			this.createForwardProxy();
			this.createE2eRouter();
			this.startVersionShield();

			// Start listening (only after WS is initialised, so readiness checks don't race)
			await this.startListening();

			// Start heartbeat for WebSocket connections
			webSocketManager.startHeartbeat();
			relayManager.startHeartbeat();
			// Puts public/paid changes back after the owner's hold time.
			require('./utils/switchActions').startRevertLoop();

			// Setup graceful shutdown
			this.setupGracefulShutdown();

			logger.info('VomeSync server initialized successfully');

		} catch (error) {
			logger.error('Failed to initialize server:', error);
			process.exit(1);
		}
	}

	setupMiddleware() {
		// Security middleware
		this.app.use(helmet({
			contentSecurityPolicy: {
				directives: {
					defaultSrc: ['\'self\''],
					connectSrc: ['\'self\'', 'wss:', 'ws:']
				}
			}
		}));

		// CORS configuration
		this.app.use(cors({
			origin: config.server.corsOrigins,
			credentials: true,
			methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
			allowedHeaders: ['Content-Type', 'Authorization', 'X-Personal-Key', 'X-Api-Key', 'Stripe-Signature']
		}));

		const { mountStripeWebhook } = require('./routes/stripe-routes');
		mountStripeWebhook(this.app);

		// Body parsing
		this.app.use(express.json({ limit: '10mb' }));
		this.app.use(express.urlencoded({ extended: true, limit: '10mb' }));

		// Request logging
		this.app.use((req, res, next) => {
			const start = Date.now();

			res.on('finish', () => {
				const duration = Date.now() - start;
				logger.info(`${req.method} ${req.path} - ${res.statusCode} - ${duration}ms`);
			});

			next();
		});

		// Trust proxy headers if behind reverse proxy
		if (config.server.env === 'production') {
			this.app.set('trust proxy', 1);
		}
	}

	setupRoutes() {
		// Locally hosted media (icons/banners) served via the API origin.
		const mediaRoot = media.getMediaRootDir();
		try {
			fs.mkdirSync(mediaRoot, { recursive: true });
		} catch (_err) {
			// Non-fatal; endpoints will fail when attempting to store media.
		}
		this.app.use('/api/media', express.static(mediaRoot, {
			fallthrough: true,
			setHeaders: (res, filePath) => {
				if (String(filePath).endsWith('.webp')) {
					res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
				}
				// Best-effort: serve correct content type for common extensions
				const ext = path.extname(filePath).toLowerCase();
				if (ext === '.webp') {
					res.setHeader('Content-Type', 'image/webp');
				}
			}
		}));

		// API routes
		// Before /api: readers of a live state watch, token-authenticated (routes/watch-routes.js).
		this.app.use('/api/watch', require('./routes/watch-routes'));
		this.app.use('/api', apiRoutes);

		// Internal relay dispatch (portal → backend → component).  Not under
		// /api and not meant to be proxied publicly; shared-secret authed.
		this.app.use('/internal', internalRoutes);

		// Root endpoint
		this.app.get('/', (req, res) => {
			res.json({
				name: 'VomeSync WebServer',
				version: '1.0.0',
				description: 'Public Remote Switch API and WebSocket Server',
				endpoints: {
					api: '/api',
					websocket: '/ws?uid={switch_uid}',
					health: '/api/health',
					docs: 'https://github.com/Vortitron/VomeSync'
				},
				status: 'operational'
			});
		});

		// Handle 404s
		this.app.use('*', (req, res) => {
			res.status(404).json({
				success: false,
				error: 'Endpoint not found',
				path: req.originalUrl
			});
		});

		// Global error handler
		this.app.use((error, req, res, _next) => {
			logger.error('Unhandled server error:', error);

			res.status(500).json({
				success: false,
				error: 'Internal server error',
				...(config.server.env === 'development' && { details: error.message })
			});
		});
	}

	async createServer() {
		if (config.ssl.enabled) {
			// HTTPS server
			const sslOptions = {
				cert: fs.readFileSync(config.ssl.certPath),
				key: fs.readFileSync(config.ssl.keyPath)
			};

			this.server = https.createServer(sslOptions, this.app);
			logger.info('Created HTTPS server');
		} else {
			// HTTP server
			this.server = http.createServer(this.app);
			logger.info('Created HTTP server');
		}

		// WebSocket server: split onto WS_PORT (used by nginx proxy upstream), unless it matches API port.
		if (config.server.wsPort && config.server.wsPort !== config.server.port) {
			this.wsServer = http.createServer();
			logger.info('Created WebSocket HTTP server');
		} else {
			this.wsServer = this.server;
		}
	}

	/**
	 * Learn each home's Home Assistant version (proxy/haProbe.js) for the
	 * version shield and the portal.  Only where something serves homes: the
	 * forwarding proxy, or the end-to-end router (whose door the portal
	 * closes for a vulnerable home, using the versions reported from here).
	 */
	startVersionShield() {
		if (!this.forwardServer && !this.e2eServer) {
			return;
		}
		const shield = haShield.getShield();
		this.versionProbes = createProbeScheduler({ shield, relayManager });
		this.versionProbes.start();
		logger.info(`HA version shield ${shield.enabled ? 'on' : 'off'} (minimum ${shield.minVersion})`);
	}

	/**
	 * End-to-end remote access: raw TLS routed by name to a home, which holds
	 * the only key (e2e/sniRouter.js). Off unless E2E_LISTEN is set.
	 */
	createE2eRouter() {
		if (!config.relay.e2eListen) {
			return;
		}
		const { server } = createSniRouter({
			relayManager,
			resolveHost: fetchE2eRoute,
			suffix: config.relay.e2eSuffix,
			forwards: config.relay.e2eForwards,
			acceptProxyFrom: config.relay.e2eAcceptProxyFrom
		});
		this.e2eServer = server;
	}

	/**
	 * Stand up the browser-facing full-UI forwarding proxy on its own port.
	 *
	 * Disabled (no server created) unless both a port and the shared HS256
	 * secret are configured, so the feature fails closed by default.  TLS is
	 * terminated by nginx (wildcard cert), which proxies cleartext to this port.
	 */
	createForwardProxy() {
		if (!config.relay.forwardPort || !config.relay.forwardSecret) {
			return;
		}
		const proxy = createUiProxy({ relayManager, shield: haShield.getShield() });
		// Handlers are async (policy lookups); a rejection must kill the one
		// request, never the process.
		this.forwardServer = http.createServer((req, res) => {
			Promise.resolve(proxy.httpHandler(req, res)).catch((err) => {
				logger.error('Forward proxy request failed:', err.message || err);
				if (!res.headersSent) {
					res.writeHead(500);
				}
				res.end();
			});
		});
		this.forwardServer.on('upgrade', (req, socket, head) => {
			Promise.resolve(proxy.handleUpgrade(req, socket, head)).catch((err) => {
				logger.error('Forward proxy upgrade failed:', err.message || err);
				socket.destroy();
			});
		});
		logger.info('Created full-UI forwarding proxy server');
	}

	async startListening() {
		// Start listening (API + WS)
		await Promise.all([
			new Promise((resolve, reject) => {
				this.server.listen(config.server.port, (error) => {
					if (error) {
						reject(error);
					} else {
						resolve();
					}
				});
			}),
			new Promise((resolve, reject) => {
				if (!this.wsServer || this.wsServer === this.server) {
					resolve();
					return;
				}
				this.wsServer.listen(config.server.wsPort, (error) => {
					if (error) {
						reject(error);
					} else {
						resolve();
					}
				});
			}),
			new Promise((resolve, reject) => {
				if (!this.forwardServer) {
					resolve();
					return;
				}
				this.forwardServer.listen(config.relay.forwardPort, (error) => {
					if (error) {
						reject(error);
					} else {
						resolve();
					}
				});
			}),
			new Promise((resolve, reject) => {
				if (!this.e2eServer) {
					resolve();
					return;
				}
				const listen = config.relay.e2eListen;
				const cut = listen.lastIndexOf(':');
				const host = cut > 0 ? listen.slice(0, cut) : '0.0.0.0';
				const port = Number(cut >= 0 ? listen.slice(cut + 1) : listen);
				this.e2eServer.once('error', reject);
				this.e2eServer.listen(port, host, () => {
					logger.info(`End-to-end router listening on ${host}:${port} for *.${config.relay.e2eSuffix}`);
					resolve();
				});
			})
		]);

		const protocol = config.ssl.enabled ? 'https' : 'http';
		logger.info(`API listening on ${protocol}://localhost:${config.server.port}`);
		if (this.wsServer && this.wsServer !== this.server) {
			logger.info(`WebSocket listening on ws://localhost:${config.server.wsPort}`);
		}
		if (this.forwardServer) {
			logger.info(`Full-UI forwarding proxy listening on http://localhost:${config.relay.forwardPort}`);
		}
	}

	setupGracefulShutdown() {
		const shutdown = async (signal) => {
			if (this.isShuttingDown) {
				logger.warn('Shutdown already in progress, forcing exit');
				process.exit(1);
				return;
			}

			this.isShuttingDown = true;
			logger.info(`Received ${signal}, starting graceful shutdown...`);

			const shutdownTimeout = setTimeout(() => {
				logger.error('Graceful shutdown timeout, forcing exit');
				process.exit(1);
			}, 30000); // 30 second timeout

			try {
				// Close WebSocket connections
				if (webSocketManager.wss) {
					webSocketManager.wss.close();
					logger.info('WebSocket server closed');
				}
				if (relayManager.wss) {
					relayManager.wss.close();
					logger.info('Relay WebSocket server closed');
				}

				const closeServer = (srv, label) => new Promise((resolve) => {
					if (!srv) {
						resolve();
						return;
					}
					srv.close(() => {
						logger.info('%s server closed', label);
						resolve();
					});
				});

				await closeServer(this.server, 'HTTP');
				if (this.wsServer && this.wsServer !== this.server) {
					await closeServer(this.wsServer, 'WebSocket HTTP');
				}
				if (this.forwardServer) {
					await closeServer(this.forwardServer, 'Forwarding proxy');
				}
				if (this.e2eServer) {
					await closeServer(this.e2eServer, 'End-to-end router');
				}

				// Disconnect from Redis
				await redisClient.disconnect();
				logger.info('Redis disconnected');

				clearTimeout(shutdownTimeout);
				logger.info('Graceful shutdown completed');
				process.exit(0);
			} catch (error) {
				logger.error('Error during shutdown:', error);
				clearTimeout(shutdownTimeout);
				process.exit(1);
			}
		};

		// Handle shutdown signals
		process.on('SIGTERM', () => shutdown('SIGTERM'));
		process.on('SIGINT', () => shutdown('SIGINT'));

		// Handle uncaught exceptions
		process.on('uncaughtException', (error) => {
			logger.error('Uncaught exception:', error);
			shutdown('uncaughtException');
		});

		process.on('unhandledRejection', (reason, promise) => {
			logger.error('Unhandled rejection at:', promise, 'reason:', reason);
			shutdown('unhandledRejection');
		});
	}

	async start() {
		logger.info('Starting VomeSync WebServer...');
		await this.initialize();
	}
}

// Start server if this file is run directly
if (require.main === module) {
	const server = new VomeSyncServer();
	server.start().catch((error) => {
		logger.error('Failed to start server:', error);
		process.exit(1);
	});
}

module.exports = VomeSyncServer;
