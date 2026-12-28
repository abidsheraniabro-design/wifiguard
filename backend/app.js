import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import { DEFAULT_CONFIG } from './config.js';
import {
  AppError,
  NotFoundError,
  UnauthorizedError,
} from './errors.js';
import { PolicyStore } from './store.js';
import { WiFiGuardService } from './service.js';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' https://speed.cloudflare.com ws: wss:",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

function securityHeaders(req, res, next) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  next();
}

function bearerToken(req) {
  const header = req.get('authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match ? match[1] : null;
}

/**
 * Express application exposing the Local Agent HTTP API and the installable PWA.
 * The API lives at the root paths documented in the README (POST /login, GET /status, ...).
 */
export function createApp({ service, config = DEFAULT_CONFIG, staticDir = config.staticDir } = {}) {
  if (!service) throw new Error('createApp requires a WiFiGuardService instance.');
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders);

  const api = express.Router();
  api.use(express.json({ limit: '32kb', strict: true }));
  api.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const requireAuth = (req, res, next) => {
    const token = bearerToken(req);
    if (!token || !service.authenticate(token)) {
      return next(new UnauthorizedError('Your session has expired. Sign in again.'));
    }
    return next();
  };

  api.get('/healthz', (req, res) => {
    res.json({ ok: true, name: 'wifiguard', version: '2.0.0', uptime_s: Math.round(process.uptime()) });
  });

  api.post('/login', async (req, res) => {
    res.json(await service.login(req.body));
  });

  api.get('/status', requireAuth, (req, res) => {
    res.json(service.getStatus());
  });

  // Public, lightweight capability report. When not signed in it reports the
  // default/local capabilities so the dashboard can render without a router.
  api.get('/capabilities', (req, res) => {
    try {
      const token = bearerToken(req);
      if (token) {
        try {
          service.authenticate(token);
          return res.json(service.getCapabilities());
        } catch {
          /* anonymous fallback below */
        }
      }
      return res.json({
        adapter: 'none',
        router_connected: false,
        router_model: null,
        monitor: true,
        wifi_update: false,
        device_control: false,
        hotspot_block: 'limited',
        enforcement: { driver: 'simulated', live: false, applied: false },
        notes: ['Connect to a router to enable router management and live enforcement.'],
      });
    } catch (error) {
      return res.json({ adapter: 'none', router_connected: false, hotspot_block: 'unsupported', error: error?.message ?? 'unknown' });
    }
  });

  // Server-side speed probe (the PWA also runs a client-side Cloudflare test).
  api.get('/speed-test', async (req, res) => {
    res.json(await service.runSpeedTest());
  });

  api.get('/pills', requireAuth, async (req, res) => {
    res.json(await service.getPills());
  });

  api.post('/pills/refresh', requireAuth, async (req, res) => {
    res.json(await service.refreshPills({ emit: false }));
  });

  api.post('/settings/plan', requireAuth, async (req, res) => {
    res.json(await service.setPlanSettings(req.body));
  });

  api.get('/settings/hotspot', requireAuth, async (req, res) => {
    res.json(await service.getHotspotSettings());
  });

  api.post('/settings/hotspot', requireAuth, async (req, res) => {
    res.json(await service.setHotspotSettings(req.body));
  });

  api.post('/hotspot/:mac/allow-sharing', requireAuth, async (req, res) => {
    res.json(await service.allowHotspotSharing(req.params.mac, req.body));
  });

  api.post('/hotspot/:mac/deny-sharing', requireAuth, async (req, res) => {
    res.json(await service.denyHotspotSharing(req.params.mac, req.body));
  });

  api.get('/hotspot/logs', requireAuth, async (req, res) => {
    res.json(await service.getHotspotLogs({ limit: req.query.limit }));
  });

  // Pre-login helper endpoints. Scanning is restricted to private IPv4 LAN space
  // inside the scanner. The saved WiFi key is returned only to an authenticated
  // caller and only for the network the Local Agent host is currently joined to.
  api.get('/scan/wifi', async (req, res) => {
    const token = bearerToken(req);
    const canSeeSavedPassword = Boolean(token && service.authenticate(token));
    res.json(await service.scanWifi({ includeSavedPassword: canSeeSavedPassword }));
  });

  api.get('/scan/router', async (req, res) => {
    res.json(await service.scanRouters({ base: req.query.base, port: req.query.port }));
  });

  api.get('/network/gateway', async (req, res) => {
    res.json(await service.getGateway());
  });

  api.get('/devices', requireAuth, (req, res) => {
    res.json(service.getDevices());
  });

  api.post('/devices/refresh', requireAuth, async (req, res) => {
    res.json(await service.refresh());
  });

  api.post('/devices/:mac/allow', requireAuth, async (req, res) => {
    res.json(await service.allowDevice(req.params.mac));
  });

  api.post('/devices/:mac/block', requireAuth, async (req, res) => {
    res.json(await service.blockDevice(req.params.mac));
  });

  api.post('/wifi/update', requireAuth, async (req, res) => {
    res.json(await service.updateWifi(req.body));
  });

  api.post('/telemetry', requireAuth, async (req, res) => {
    res.json(await service.recordTelemetry(req.body));
  });

  api.post('/logout', requireAuth, async (req, res) => {
    res.json(await service.logout());
  });

  // Note: the API lives at the root paths (POST /login, GET /status, ...), so unknown
  // requests fall through to the static PWA and the final 404 handler below.
  app.use(api);

  // Static PWA files. index.html, the manifest and the service worker always revalidate.
  app.get('/', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(staticDir, 'index.html'));
  });
  app.get('/sw.js', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Service-Worker-Allowed', '/');
    res.type('application/javascript');
    res.sendFile(path.join(staticDir, 'sw.js'));
  });
  app.get('/manifest.webmanifest', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.type('application/manifest+json');
    res.sendFile(path.join(staticDir, 'manifest.webmanifest'));
  });
  app.use(
    express.static(staticDir, {
      index: false,
      etag: true,
      maxAge: '10m',
      setHeaders(res, filePath) {
        if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );

  app.use((req, res, next) => {
    next(new NotFoundError('Page not found.'));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    if (res.headersSent) return res.end();
    if (error?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'invalid_json', message: 'Request body must be valid JSON.' } });
    }
    if (error?.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'payload_too_large', message: 'Request body is too large.' } });
    }
    if (error instanceof AppError) {
      const body = { error: { code: error.code, message: error.message } };
      if (error.details !== undefined) body.error.details = error.details;
      return res.status(error.status).json(body);
    }
    console.error('[wifiguard] unhandled error:', error?.message ?? error);
    return res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong in the Local Agent.' } });
  });

  return app;
}

/**
 * Realtime hub for `WS /events?token=<agent-token>`.
 * Clients get an initial `hello` with full status, then every service event as JSON.
 * When a session ends (logout, shutdown or a new login), sockets close with code 4001.
 */
export function attachRealtime(server, service, { heartbeatMs = 30_000 } = {}) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4096 });
  const openClients = () => [...wss.clients].filter((client) => client.readyState === WebSocket.OPEN);

  const onUpgrade = (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://wifiguard.local');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/events') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const token = url.searchParams.get('token') ?? '';
    if (!service.authenticate(token)) {
      const body = JSON.stringify({ error: { code: 'unauthorized', message: 'Sign in to receive live events.' } });
      socket.write(
        'HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nConnection: close\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };
  server.on('upgrade', onUpgrade);

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('error', () => {
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
    });
    ws.on('message', (data) => {
      try {
        const message = JSON.parse(String(data));
        if (message?.type === 'ping') ws.send(JSON.stringify({ type: 'pong', at: new Date().toISOString() }));
      } catch {
        /* ignore malformed client frames */
      }
    });
    try {
      ws.send(JSON.stringify({ type: 'hello', status: service.getStatus(), at: new Date().toISOString() }));
    } catch {
      try {
        ws.close(4001, 'Session ended');
      } catch {
        /* ignore */
      }
    }
  });

  const broadcast = (payload) => {
    const text = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(text);
        } catch {
          /* per-client failure must not stop the broadcast */
        }
      }
    }
  };

  const onEvent = (event) => {
    broadcast(event);
    if (event?.type === 'session_ended') {
      for (const client of wss.clients) {
        try {
          client.close(4001, 'Session ended');
        } catch {
          /* ignore */
        }
      }
      // Make sure broken or slow clients cannot hold the socket open.
      const timer = setTimeout(() => {
        for (const client of wss.clients) {
          if (client.readyState !== WebSocket.CLOSED) {
            try {
              client.terminate();
            } catch {
              /* ignore */
            }
          }
        }
      }, 250);
      if (typeof timer.unref === 'function') timer.unref();
    }
  };
  service.on('event', onEvent);

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        /* ignore */
      }
    }
  }, heartbeatMs);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  const close = () => {
    clearInterval(heartbeat);
    service.off('event', onEvent);
    server.off('upgrade', onUpgrade);
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        /* ignore */
      }
    }
    try {
      wss.close();
    } catch {
      /* ignore */
    }
  };

  return { wss, close, broadcast, clientCount: () => openClients().length };
}

/**
 * Compose app + HTTP server + WebSocket hub. Used by server.js and the API tests.
 */
export function createWiFiGuardServer({
  config = {},
  service = null,
  store = null,
  adapterFactory = null,
  firewall = null,
  ttlSampler,
  pollIntervalMs,
  staticDir = null,
  heartbeatMs = 30_000,
} = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (staticDir) cfg.staticDir = staticDir;
  const ownsService = !service;
  const svc =
    service ??
    new WiFiGuardService({
      config: cfg,
      store: store ?? new PolicyStore(cfg.stateFile),
      adapterFactory,
      firewall,
      ttlSampler,
      pollIntervalMs,
    });
  const app = createApp({ service: svc, config: cfg, staticDir: cfg.staticDir });
  const server = http.createServer(app);
  const realtime = attachRealtime(server, svc, { heartbeatMs });

  return {
    config: cfg,
    service: svc,
    app,
    server,
    realtime,
    async listen(port = cfg.port, host = cfg.host) {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      return server.address();
    },
    async close() {
      realtime.close();
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
      if (ownsService) await svc.shutdown();
    },
  };
}
