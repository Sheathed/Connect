import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import * as oidc from 'openid-client';
import { WebSocketServer } from 'ws';
import {
  CONNECT_MIN_CLIENT_PROTOCOL_VERSION,
  CONNECT_PROTOCOL_VERSION,
  CONNECT_SERVER_VERSION,
  type AdminConfig,
  type AdminUserSummary,
  type DevicePlatform,
  type HistoryEntry,
  type SearchHistoryEntry,
  type ServerCapabilities,
  type ServerPublicConfig,
  type SyncPlaylist,
} from '@saturn-connect/shared';
import {
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  createDevice,
  createSession,
  hashPassword,
  randomPairingCode,
  randomToken,
  resolveAuth,
  resolveAuthFromToken,
  sha256Hex,
  upsertExternalUser,
  verifyPassword,
} from './auth.js';
import { ConnectDatabase, type DbUserRow, toConnectUser } from './db.js';
import { ClubHub } from './clubs.js';
import { ConnectHub } from './hub.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? process.env.CONNECT_PORT ?? 8090);
const HOST = process.env.HOST ?? '0.0.0.0';
const DATA_DIR = process.env.CONNECT_DATA_DIR ?? path.resolve(__dirname, '../../data');
const WEB_DIST_DIR = process.env.CONNECT_WEB_DIR ?? path.resolve(__dirname, '../../web/dist');

const database = new ConnectDatabase(DATA_DIR);
const hub = new ConnectHub(database);
const clubHub = new ClubHub();

// Keys that MUST NEVER be stored or synced in user settings (defense-in-depth).
const FORBIDDEN_SETTING_KEYS = new Set([
  'platformConfigs',
  'arl',
  'lastFMPassword',
  'lastFMAPIKey',
  'lastFMAPISecret',
  'proxyUsername',
  'proxyPassword',
  'downloadPath',
  'audioOutputDevice',
]);

function stripForbiddenSettings(raw: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const sensitiveName = /secret|password|token|apikey/i.test(k);
    if (!FORBIDDEN_SETTING_KEYS.has(k) && !sensitiveName) {
      clean[k] = v;
    }
  }
  return clean;
}

// Transient OIDC PKCE state store (state -> { codeVerifier, createdAtMs, redirectUri })
const oidcPendingStates = new Map<
  string,
  { codeVerifier: string; redirectUri: string; createdAtMs: number }
>();

function pruneOidcStates() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of oidcPendingStates) {
    if (v.createdAtMs < cutoff) oidcPendingStates.delete(k);
  }
}

function getPublicOrigin(c: Context): string {
  const configured = process.env.CONNECT_PUBLIC_URL?.replace(/\/+$/, '');
  if (configured) return configured;
  const proto = c.req.header('x-forwarded-proto') ?? new URL(c.req.url).protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host') ?? `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function setSessionCookie(c: Context, token: string) {
  const isSecure = getPublicOrigin(c).startsWith('https://');
  setCookie(c, SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecure,
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

function requireAuth(c: Context) {
  const auth = resolveAuth(database, c);
  if (!auth) return null;
  return auth;
}

const app = new Hono();

app.use(
  '/api/*',
  cors({
    origin: (origin) => origin || '*',
    credentials: true,
    allowHeaders: ['Content-Type', 'Authorization'],
    exposeHeaders: ['X-Saturn-Connect'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  }),
);

app.use('/api/*', async (c, next) => {
  await next();
  c.header('X-Saturn-Connect', 'saturn-connect');
});

// ============================================================================
// Health & NTP-style Server Clock
// ============================================================================

app.get('/api/health', (c) => c.json({ ok: true, serverNowMs: Date.now() }));

app.get('/api/time', (c) => {
  c.header('cache-control', 'no-store');
  return c.json({ serverNowMs: Date.now() });
});

app.get('/api/config', (c) => {
  const cfg = database.getConfig();
  const oidcActive =
    cfg.oidcEnabled && cfg.oidcIssuerUrl.length > 0 && cfg.oidcClientId.length > 0;
  const capabilities: ServerCapabilities = {
    settingsSync: true,
    historySync: true,
    playlistsSync: true,
    accountSync: true,
    clubs: cfg.clubsEnabled,
    oidc: oidcActive,
  };
  const payload: ServerPublicConfig = {
    service: 'saturn-connect',
    serverVersion: CONNECT_SERVER_VERSION,
    protocolVersion: CONNECT_PROTOCOL_VERSION,
    minClientProtocolVersion: CONNECT_MIN_CLIENT_PROTOCOL_VERSION,
    capabilities,
    setupRequired: database.getUserCount() === 0,
    localAuthEnabled: true,
    oidcEnabled: oidcActive,
    oidcDisplayName: cfg.oidcDisplayName || 'Authentik',
    trustedHeaderEnabled: cfg.trustedHeaderEnabled,
    pauseGraceWindowSec: cfg.pauseGraceWindowSec,
    clubsEnabled: cfg.clubsEnabled,
  };
  return c.json(payload);
});

// ============================================================================
// Local Auth & First-Run Setup
// ============================================================================

app.post('/api/auth/setup', async (c) => {
  if (database.getUserCount() > 0) {
    return c.json({ error: 'Initial setup already completed' }, 409);
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    username?: string;
    displayName?: string;
    password?: string;
  };
  const username = body.username?.trim() ?? '';
  const displayName = body.displayName?.trim() || username;
  const password = body.password ?? '';
  if (username.length < 2 || password.length < 6) {
    return c.json({ error: 'Username (>=2 chars) and password (>=6 chars) required' }, 400);
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  const passwordHash = await hashPassword(password);
  database.db
    .prepare(
      `INSERT INTO users (id, username, display_name, email, password_hash, role, auth_source, external_sub, created_at_ms)
       VALUES (?, ?, ?, NULL, ?, 'admin', 'local', NULL, ?)`,
    )
    .run(id, username, displayName, passwordHash, now);

  const token = createSession(database, id);
  setSessionCookie(c, token);
  const row = database.db
    .prepare('SELECT * FROM users WHERE id = ?')
    .get(id) as unknown as DbUserRow;
  return c.json({ user: toConnectUser(row) }, 201);
});

app.post('/api/auth/login', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    username?: string;
    password?: string;
    deviceName?: string;
    platform?: DevicePlatform;
  };
  const username = body.username?.trim() ?? '';
  const password = body.password ?? '';
  const row = database.db
    .prepare('SELECT * FROM users WHERE username = ?')
    .get(username) as DbUserRow | undefined;

  if (!row || !row.password_hash || !(await verifyPassword(password, row.password_hash))) {
    return c.json(
      { error: 'Saturn Connect could not sign in: username or password is incorrect.' },
      401,
    );
  }
  if (row.disabled) {
    return c.json(
      { error: 'This Saturn Connect account has been suspended by an administrator.' },
      403,
    );
  }

  // If a native Saturn client passes deviceName + platform, issue a revocable device token directly
  if (body.deviceName && body.platform) {
    const { deviceId, token } = createDevice(
      database,
      row.id,
      body.deviceName.trim().slice(0, 64),
      body.platform,
      body.platform !== 'controller',
    );
    return c.json({ user: toConnectUser(row), deviceId, token });
  }

  const token = createSession(database, row.id);
  setSessionCookie(c, token);
  return c.json({ user: toConnectUser(row) });
});

app.post('/api/auth/register', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    inviteCode?: string;
    username?: string;
    displayName?: string;
    password?: string;
  };
  const code = body.inviteCode?.trim().toUpperCase() ?? '';
  const username = body.username?.trim() ?? '';
  const displayName = body.displayName?.trim() || username;
  const password = body.password ?? '';

  if (username.length < 2 || password.length < 6) {
    return c.json({ error: 'Username (>=2 chars) and password (>=6 chars) required' }, 400);
  }

  const invite = database.db
    .prepare('SELECT * FROM invites WHERE code = ?')
    .get(code) as
    | { code: string; role: string; max_uses: number; uses: number; expires_at_ms: number }
    | undefined;
  if (!invite || invite.expires_at_ms < Date.now() || invite.uses >= invite.max_uses) {
    return c.json({ error: 'Invalid or expired invite code' }, 400);
  }

  const exists = database.db
    .prepare('SELECT id FROM users WHERE username = ?')
    .get(username);
  if (exists) {
    return c.json({ error: 'Username is already taken' }, 409);
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  const passwordHash = await hashPassword(password);
  database.db
    .prepare(
      `INSERT INTO users (id, username, display_name, email, password_hash, role, auth_source, external_sub, created_at_ms)
       VALUES (?, ?, ?, NULL, ?, ?, 'local', NULL, ?)`,
    )
    .run(id, username, displayName, passwordHash, invite.role, now);
  database.db.prepare('UPDATE invites SET uses = uses + 1 WHERE code = ?').run(code);

  const token = createSession(database, id);
  setSessionCookie(c, token);
  const row = database.db
    .prepare('SELECT * FROM users WHERE id = ?')
    .get(id) as unknown as DbUserRow;
  return c.json({ user: toConnectUser(row) }, 201);
});

app.post('/api/auth/logout', (c) => {
  const cookieToken = getCookie(c, SESSION_COOKIE_NAME);
  if (cookieToken) {
    database.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(cookieToken));
  }
  deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
  return c.json({ ok: true });
});

app.get('/api/auth/me', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  return c.json({
    user: auth.user,
    via: auth.via,
    preferences: database.getUserPreferences(auth.user.id),
  });
});

app.get('/api/auth/preferences', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  return c.json(database.getUserPreferences(auth.user.id));
});

app.put('/api/auth/preferences', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const body = (await c.req.json().catch(() => ({}))) as {
    seedColor?: string;
    themeScheme?: 'dark' | 'light';
  };
  const saved = database.saveUserPreferences(auth.user.id, body);
  return c.json(saved);
});

// ============================================================================
// Authentik Native OIDC (PKCE)
// ============================================================================

app.get('/api/auth/oidc/login', async (c) => {
  const cfg = database.getConfig();
  if (!cfg.oidcEnabled || !cfg.oidcIssuerUrl || !cfg.oidcClientId) {
    return c.json({ error: 'OIDC is not configured' }, 400);
  }
  try {
    pruneOidcStates();
    const oidcConfig = await oidc.discovery(
      new URL(cfg.oidcIssuerUrl),
      cfg.oidcClientId,
      cfg.oidcClientSecret || undefined,
    );
    const redirectUri = `${getPublicOrigin(c)}/api/auth/oidc/callback`;
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
    const state = oidc.randomState();
    oidcPendingStates.set(state, { codeVerifier, redirectUri, createdAtMs: Date.now() });

    const authUrl = oidc.buildAuthorizationUrl(oidcConfig, {
      redirect_uri: redirectUri,
      scope: cfg.oidcScopes || 'openid profile email groups',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
    });
    return c.redirect(authUrl.href);
  } catch (err) {
    console.error('[OIDC login error]', err);
    return c.json({ error: `OIDC discovery failed: ${String(err)}` }, 502);
  }
});

app.get('/api/auth/oidc/callback', async (c) => {
  const cfg = database.getConfig();
  const state = c.req.query('state') ?? '';
  const pending = oidcPendingStates.get(state);
  oidcPendingStates.delete(state);
  if (!pending) {
    return c.redirect('/?error=oidc_invalid_state');
  }
  try {
    const oidcConfig = await oidc.discovery(
      new URL(cfg.oidcIssuerUrl),
      cfg.oidcClientId,
      cfg.oidcClientSecret || undefined,
    );
    const currentUrl = new URL(c.req.url);
    const publicCallback = new URL(pending.redirectUri);
    publicCallback.search = currentUrl.search;

    const tokens = await oidc.authorizationCodeGrant(oidcConfig, publicCallback, {
      pkceCodeVerifier: pending.codeVerifier,
      expectedState: state,
    });
    const claims = tokens.claims() as Record<string, unknown> | undefined;
    const sub = String(claims?.sub ?? '');
    if (!sub) {
      return c.redirect('/?error=oidc_missing_sub');
    }
    const username = String(
      claims?.preferred_username ?? claims?.nickname ?? claims?.email ?? `oidc_${sub.slice(0, 8)}`,
    );
    const displayName = String(claims?.name ?? username);
    const email = typeof claims?.email === 'string' ? claims.email : null;
    const rawGroups = claims?.groups;
    const groups = Array.isArray(rawGroups)
      ? rawGroups.map(String)
      : typeof rawGroups === 'string'
        ? rawGroups.split(/[|,]/).map((s) => s.trim())
        : [];

    const user = upsertExternalUser(database, {
      authSource: 'oidc',
      externalSub: `oidc:${sub}`,
      username,
      displayName,
      email,
      groups,
      adminGroup: cfg.oidcAdminGroup,
    });
    const sessionToken = createSession(database, user.id);
    setSessionCookie(c, sessionToken);
    return c.redirect('/');
  } catch (err) {
    console.error('[OIDC callback error]', err);
    return c.redirect('/?error=oidc_callback_failed');
  }
});

// ============================================================================
// Device Pairing (for Desktop / Android / iOS apps, works with Authentik SSO!)
// ============================================================================

app.post('/api/devices/pair/start', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    deviceName?: string;
    platform?: DevicePlatform;
    canPlayAudio?: boolean;
  };
  const deviceName = body.deviceName?.trim().slice(0, 64) || 'Saturn Device';
  const platform = body.platform || 'linux';
  const canPlayAudio = body.canPlayAudio !== false;
  const code = randomPairingCode();
  const now = Date.now();
  const expiresAtMs = now + 10 * 60 * 1000;

  database.db
    .prepare(
      `INSERT INTO pairing_codes (code, device_name, platform, can_play_audio, expires_at_ms, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(code, deviceName, platform, canPlayAudio ? 1 : 0, expiresAtMs, now);

  return c.json({ code, expiresAtMs });
});

app.post('/api/devices/pair/confirm', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const body = (await c.req.json().catch(() => ({}))) as { code?: string };
  const code = body.code?.trim().toUpperCase() ?? '';

  const row = database.db
    .prepare('SELECT * FROM pairing_codes WHERE code = ?')
    .get(code) as
    | {
        code: string;
        device_name: string;
        platform: string;
        can_play_audio: number;
        approved_user_id: string | null;
        expires_at_ms: number;
      }
    | undefined;

  if (!row || row.expires_at_ms < Date.now() || row.approved_user_id) {
    return c.json({ error: 'Invalid or expired pairing code' }, 400);
  }

  const { deviceId, token } = createDevice(
    database,
    auth.user.id,
    row.device_name,
    row.platform,
    row.can_play_audio !== 0,
  );

  database.db
    .prepare(
      `UPDATE pairing_codes SET approved_user_id = ?, issued_device_id = ?, issued_token = ? WHERE code = ?`,
    )
    .run(auth.user.id, deviceId, token, code);

  return c.json({ ok: true, deviceId, deviceName: row.device_name, platform: row.platform });
});

app.get('/api/devices/pair/poll', (c) => {
  const code = c.req.query('code')?.trim().toUpperCase() ?? '';
  const row = database.db
    .prepare('SELECT * FROM pairing_codes WHERE code = ?')
    .get(code) as
    | {
        approved_user_id: string | null;
        issued_device_id: string | null;
        issued_token: string | null;
        expires_at_ms: number;
      }
    | undefined;
  if (!row || row.expires_at_ms < Date.now()) {
    return c.json({ status: 'expired' }, 410);
  }
  if (!row.approved_user_id || !row.issued_token || !row.issued_device_id) {
    return c.json({ status: 'pending' });
  }
  // One-time retrieval: wipe plaintext token after delivery
  database.db.prepare('DELETE FROM pairing_codes WHERE code = ?').run(code);
  const userRow = database.db
    .prepare('SELECT * FROM users WHERE id = ?')
    .get(row.approved_user_id) as unknown as DbUserRow;
  return c.json({
    status: 'approved',
    deviceId: row.issued_device_id,
    token: row.issued_token,
    user: toConnectUser(userRow),
  });
});

// ============================================================================
// Devices Management
// ============================================================================

app.get('/api/devices', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  return c.json({ devices: hub.listUserDevices(auth.user.id) });
});

app.delete('/api/devices/:id', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const deviceId = c.req.param('id');
  const res = database.db
    .prepare('DELETE FROM devices WHERE id = ? AND user_id = ?')
    .run(deviceId, auth.user.id);
  if (res.changes > 0) {
    hub.disconnectDevice(auth.user.id, deviceId);
  }
  return c.json({ ok: true });
});

// ============================================================================
// Cross-Device State Sync (/api/connect/sync/*)
// ============================================================================

app.get('/api/connect/sync/settings', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const row = database.db
    .prepare('SELECT rev, data_json, updated_at_ms FROM sync_settings WHERE user_id = ?')
    .get(auth.user.id) as { rev: number; data_json: string; updated_at_ms: number } | undefined;
  if (!row) {
    return c.json({ rev: 0, updatedAtMs: 0, data: {} });
  }
  const data = stripForbiddenSettings(
    JSON.parse(row.data_json) as Record<string, unknown>,
  );
  return c.json({
    rev: row.rev,
    updatedAtMs: row.updated_at_ms,
    data,
  });
});

app.put('/api/connect/sync/settings', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const body = (await c.req.json().catch(() => ({}))) as { data?: Record<string, unknown> };
  const clean = stripForbiddenSettings(body.data ?? {});
  const now = Date.now();
  const existing = database.db
    .prepare('SELECT rev FROM sync_settings WHERE user_id = ?')
    .get(auth.user.id) as { rev: number } | undefined;
  const nextRev = (existing?.rev ?? 0) + 1;

  database.db
    .prepare(
      `INSERT INTO sync_settings (user_id, rev, data_json, updated_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET rev = excluded.rev, data_json = excluded.data_json, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(auth.user.id, nextRev, JSON.stringify(clean), now);

  hub.notifySyncChanged(auth.user.id, 'settings', { rev: nextRev, data: clean });
  return c.json({ rev: nextRev, updatedAtMs: now, data: clean });
});

app.patch('/api/connect/sync/settings', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const body = (await c.req.json().catch(() => ({}))) as { data?: Record<string, unknown> };
  const delta = stripForbiddenSettings(body.data ?? {});
  const now = Date.now();
  const row = database.db
    .prepare('SELECT rev, data_json FROM sync_settings WHERE user_id = ?')
    .get(auth.user.id) as { rev: number; data_json: string } | undefined;

  let currentData: Record<string, unknown> = {};
  if (row?.data_json) {
    try {
      currentData = stripForbiddenSettings(JSON.parse(row.data_json));
    } catch {
      currentData = {};
    }
  }

  for (const [key, value] of Object.entries(delta)) {
    if (value === null) {
      delete currentData[key];
    } else if (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      const existing =
        typeof currentData[key] === 'object' &&
        currentData[key] !== null &&
        !Array.isArray(currentData[key])
          ? (currentData[key] as Record<string, unknown>)
          : {};
      const targetMap = { ...existing };
      for (const [subKey, subVal] of Object.entries(value as Record<string, unknown>)) {
        if (subVal === null) {
          delete targetMap[subKey];
        } else {
          targetMap[subKey] = subVal;
        }
      }
      currentData[key] = targetMap;
    } else {
      currentData[key] = value;
    }
  }

  const nextRev = (row?.rev ?? 0) + 1;

  database.db
    .prepare(
      `INSERT INTO sync_settings (user_id, rev, data_json, updated_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET rev = excluded.rev, data_json = excluded.data_json, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(auth.user.id, nextRev, JSON.stringify(currentData), now);

  hub.notifySyncChanged(auth.user.id, 'settings', {
    rev: nextRev,
    data: currentData,
  });
  return c.json({ rev: nextRev, updatedAtMs: now, data: currentData });
});

app.get('/api/connect/sync/history', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const limit = Math.min(1000, Math.max(1, Number(c.req.query('limit') ?? 500)));
  const rows = database.db
    .prepare(
      `SELECT platform_id, track_id, played_at_ms, title, artist, album, art_url, art_caption, duration_ms
       FROM sync_history WHERE user_id = ? ORDER BY played_at_ms DESC LIMIT ?`,
    )
    .all(auth.user.id, limit) as Array<{
    platform_id: string;
    track_id: string;
    played_at_ms: number;
    title: string;
    artist: string;
    album: string | null;
    art_url: string | null;
    art_caption: string | null;
    duration_ms: number | null;
  }>;
  const entries: HistoryEntry[] = rows.map((r) => ({
    platformId: r.platform_id,
    trackId: r.track_id,
    playedAtMs: r.played_at_ms,
    title: r.title,
    artist: r.artist,
    album: r.album ?? undefined,
    artUrl: r.art_url ?? undefined,
    artCaption: r.art_caption ?? undefined,
    durationMs: r.duration_ms ?? undefined,
  }));
  return c.json({ entries });
});

app.post('/api/connect/sync/history', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const body = (await c.req.json().catch(() => ({}))) as { entries?: HistoryEntry[] };
  const incoming = Array.isArray(body.entries) ? body.entries.slice(0, 500) : [];

  const insert = database.db.prepare(
    `INSERT OR IGNORE INTO sync_history
     (user_id, platform_id, track_id, played_at_ms, title, artist, album, art_url, art_caption, duration_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const prune = database.db.prepare(
    `DELETE FROM sync_history WHERE user_id = ? AND rowid NOT IN (
      SELECT rowid FROM sync_history WHERE user_id = ? ORDER BY played_at_ms DESC LIMIT 1000
    )`,
  );
  database.transaction(() => {
    for (const e of incoming) {
      if (!e.platformId || !e.trackId || !e.playedAtMs) continue;
      insert.run(
        auth.user.id,
        e.platformId,
        e.trackId,
        Math.round(e.playedAtMs),
        e.title ?? '',
        e.artist ?? '',
        e.album ?? null,
        e.artUrl ?? null,
        e.artCaption ?? null,
        e.durationMs ?? null,
      );
    }
    // Cap per-user history at latest 1,000 plays
    prune.run(auth.user.id, auth.user.id);
  });

  hub.notifySyncChanged(auth.user.id, 'history');
  return c.json({ ok: true, merged: incoming.length });
});

function stripSensitiveSearchHistoryData(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripSensitiveSearchHistoryData);
  }
  if (!value || typeof value !== 'object') return value;
  const clean: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (/token|secret|password|playbackdetails|credential|authorization|license|cookie/i.test(key)) {
      continue;
    }
    if (/^(lyrics|fallback|contributors|tracks|albums|topTracks|similarArtists|playlists|highlight)$/i.test(key)) {
      continue;
    }
    clean[key] = stripSensitiveSearchHistoryData(child);
  }
  return clean;
}

app.get('/api/connect/sync/search-history', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const limit = Math.min(50, Math.max(1, Number(c.req.query('limit') ?? 50)));
  const rows = database.db
    .prepare(
      `SELECT item_type, platform_id, item_id, data_json, updated_at_ms
       FROM sync_search_history WHERE user_id = ?
       ORDER BY updated_at_ms DESC LIMIT ?`,
    )
    .all(auth.user.id, limit) as Array<{
      item_type: SearchHistoryEntry['type'];
      platform_id: string;
      item_id: string;
      data_json: string;
      updated_at_ms: number;
    }>;
  const entries: SearchHistoryEntry[] = rows.map((row) => ({
    type: row.item_type,
    platformId: row.platform_id,
    itemId: row.item_id,
    data: JSON.parse(row.data_json) as Record<string, unknown>,
    updatedAtMs: row.updated_at_ms,
  }));
  return c.json({ entries });
});

app.post('/api/connect/sync/search-history', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const body = (await c.req.json().catch(() => ({}))) as {
    entries?: SearchHistoryEntry[];
  };
  const incoming = Array.isArray(body.entries) ? body.entries.slice(0, 50) : [];
  const allowedTypes = new Set(['track', 'album', 'artist', 'playlist', 'radio']);
  const upsert = database.db.prepare(
    `INSERT INTO sync_search_history
     (user_id, item_type, platform_id, item_id, data_json, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, item_type, platform_id, item_id) DO UPDATE SET
       data_json = excluded.data_json, updated_at_ms = excluded.updated_at_ms`,
  );
  const prune = database.db.prepare(
    `DELETE FROM sync_search_history WHERE user_id = ? AND rowid NOT IN (
      SELECT rowid FROM sync_search_history WHERE user_id = ?
      ORDER BY updated_at_ms DESC LIMIT 50
    )`,
  );
  const now = Date.now();
  let merged = 0;
  database.transaction(() => {
    for (let index = 0; index < incoming.length; index++) {
      const entry = incoming[index];
      if (
        !entry ||
        !allowedTypes.has(entry.type) ||
        typeof entry.platformId !== 'string' ||
        !entry.platformId ||
        entry.platformId.length > 64 ||
        typeof entry.itemId !== 'string' ||
        !entry.itemId ||
        entry.itemId.length > 512 ||
        !entry.data ||
        typeof entry.data !== 'object' ||
        Array.isArray(entry.data)
      ) {
        continue;
      }
      const data = stripSensitiveSearchHistoryData(entry.data) as Record<string, unknown>;
      data.id = entry.itemId;
      data.platformId = entry.platformId;
      const encoded = JSON.stringify(data);
      if (encoded.length > 32_000) continue;
      upsert.run(
        auth.user.id,
        entry.type,
        entry.platformId,
        entry.itemId,
        encoded,
        now + index,
      );
      merged++;
    }
    prune.run(auth.user.id, auth.user.id);
  });
  if (merged > 0) hub.notifySyncChanged(auth.user.id, 'history');
  return c.json({ ok: true, merged });
});

app.get('/api/connect/sync/playlists', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const rows = database.db
    .prepare(
      `SELECT id, title, description, cover_url, keep_offline, deleted, tracks_json, updated_at_ms
       FROM sync_playlists WHERE user_id = ? ORDER BY updated_at_ms DESC`,
    )
    .all(auth.user.id) as Array<{
    id: string;
    title: string;
    description: string | null;
    cover_url: string | null;
    keep_offline: number;
    deleted: number;
    tracks_json: string;
    updated_at_ms: number;
  }>;
  const playlists: SyncPlaylist[] = rows.map((r) => ({
    id: r.id,
    title: r.title,
    description: r.description ?? undefined,
    coverUrl: r.cover_url ?? undefined,
    keepOffline: r.keep_offline !== 0,
    deleted: r.deleted !== 0,
    updatedAtMs: r.updated_at_ms,
    tracks: JSON.parse(r.tracks_json),
  }));
  return c.json({ playlists });
});

app.put('/api/connect/sync/playlists', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const body = (await c.req.json().catch(() => ({}))) as { playlists?: SyncPlaylist[] };
  const incoming = Array.isArray(body.playlists) ? body.playlists : [];

  const upsert = database.db.prepare(
    `INSERT INTO sync_playlists (user_id, id, title, description, cover_url, keep_offline, deleted, tracks_json, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, id) DO UPDATE SET
       title = CASE WHEN excluded.updated_at_ms >= sync_playlists.updated_at_ms THEN excluded.title ELSE sync_playlists.title END,
       description = CASE WHEN excluded.updated_at_ms >= sync_playlists.updated_at_ms THEN excluded.description ELSE sync_playlists.description END,
       cover_url = CASE WHEN excluded.updated_at_ms >= sync_playlists.updated_at_ms THEN excluded.cover_url ELSE sync_playlists.cover_url END,
       keep_offline = CASE WHEN excluded.updated_at_ms >= sync_playlists.updated_at_ms THEN excluded.keep_offline ELSE sync_playlists.keep_offline END,
       deleted = CASE WHEN excluded.updated_at_ms >= sync_playlists.updated_at_ms THEN excluded.deleted ELSE sync_playlists.deleted END,
       tracks_json = CASE WHEN excluded.updated_at_ms >= sync_playlists.updated_at_ms THEN excluded.tracks_json ELSE sync_playlists.tracks_json END,
       updated_at_ms = MAX(sync_playlists.updated_at_ms, excluded.updated_at_ms)`,
  );

  database.transaction(() => {
    for (const p of incoming) {
      if (!p.id || !p.title) continue;
      upsert.run(
        auth.user.id,
        p.id,
        p.title,
        p.description ?? null,
        p.coverUrl ?? null,
        p.keepOffline ? 1 : 0,
        p.deleted ? 1 : 0,
        JSON.stringify(p.tracks ?? []),
        Math.round(p.updatedAtMs || Date.now()),
      );
    }
  });

  hub.notifySyncChanged(auth.user.id, 'playlists');
  return c.json({ ok: true });
});

app.patch('/api/connect/sync/playlists/:id', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const id = c.req.param('id');
  const body = (await c.req.json().catch(() => ({}))) as {
    op?: string;
    tracks?: Array<{ id: string; platformId?: string; title?: string; artist?: string }>;
    trackId?: string;
    platformId?: string;
    title?: string;
    description?: string | null;
    keepOffline?: boolean;
    updatedAtMs?: number;
  };

  const row = database.db
    .prepare(
      `SELECT title, description, cover_url, keep_offline, deleted, tracks_json, updated_at_ms
       FROM sync_playlists WHERE user_id = ? AND id = ?`,
    )
    .get(auth.user.id, id) as
    | {
        title: string;
        description: string | null;
        cover_url: string | null;
        keep_offline: number;
        deleted: number;
        tracks_json: string;
        updated_at_ms: number;
      }
    | undefined;

  if (!row) {
    return c.json({ error: 'Playlist not found' }, 404);
  }

  const now = Math.round(body.updatedAtMs || Date.now());
  let title = row.title;
  let description = row.description;
  let keepOffline = row.keep_offline;
  let tracks: Array<{ id: string; platformId?: string; title?: string; artist?: string }> = [];
  try {
    tracks = JSON.parse(row.tracks_json);
    if (!Array.isArray(tracks)) tracks = [];
  } catch {
    tracks = [];
  }

  switch (body.op) {
    case 'add_tracks': {
      const toAdd = Array.isArray(body.tracks) ? body.tracks : [];
      const existingKeys = new Set(tracks.map((t) => `${t.platformId ?? 'deezer'}:${t.id}`));
      for (const t of toAdd) {
        if (!t?.id) continue;
        const key = `${t.platformId ?? 'deezer'}:${t.id}`;
        if (existingKeys.add(key)) {
          tracks.push({
            id: t.id,
            platformId: t.platformId ?? 'deezer',
            title: t.title ?? t.id,
            artist: t.artist ?? '',
          });
        }
      }
      break;
    }
    case 'remove_track': {
      if (body.trackId) {
        const targetPlatform = body.platformId ?? 'deezer';
        tracks = tracks.filter(
          (t) => !(t.id === body.trackId && (t.platformId ?? 'deezer') === targetPlatform),
        );
      }
      break;
    }
    case 'meta': {
      if (typeof body.title === 'string' && body.title.trim()) {
        title = body.title.trim();
      }
      if (body.description !== undefined) {
        description = body.description;
      }
      if (typeof body.keepOffline === 'boolean') {
        keepOffline = body.keepOffline ? 1 : 0;
      }
      break;
    }
    default:
      return c.json({ error: 'Unsupported playlist patch op' }, 400);
  }

  database.db
    .prepare(
      `UPDATE sync_playlists
       SET title = ?, description = ?, keep_offline = ?, deleted = 0, tracks_json = ?, updated_at_ms = MAX(updated_at_ms, ?)
       WHERE user_id = ? AND id = ?`,
    )
    .run(title, description, keepOffline, JSON.stringify(tracks), now, auth.user.id, id);

  hub.notifySyncChanged(auth.user.id, 'playlists');
  return c.json({ ok: true });
});

app.delete('/api/connect/sync/playlists/:id', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const id = c.req.param('id');
  const now = Date.now();
  database.db
    .prepare(
      `UPDATE sync_playlists
       SET deleted = 1, tracks_json = '[]', updated_at_ms = ?
       WHERE user_id = ? AND id = ?`,
    )
    .run(now, auth.user.id, id);
  hub.notifySyncChanged(auth.user.id, 'playlists');
  return c.json({ ok: true });
});

// ============================================================================
// Opt-in Account Credentials Sync (strictly separate from portable settings)
// ============================================================================

function sanitizeAccountsPayload(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (raw.platformConfigs && typeof raw.platformConfigs === 'object' && !Array.isArray(raw.platformConfigs)) {
    const cleanPlatforms: Record<string, Record<string, unknown>> = {};
    for (const [pid, cfg] of Object.entries(raw.platformConfigs as Record<string, unknown>)) {
      if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
        cleanPlatforms[pid] = { ...(cfg as Record<string, unknown>) };
      }
    }
    out.platformConfigs = cleanPlatforms;
  }
  for (const key of ['lastFMUsername', 'lastFMPassword', 'lastFMAPIKey', 'lastFMAPISecret']) {
    if (typeof raw[key] === 'string') {
      out[key] = raw[key];
    }
  }
  return out;
}

app.get('/api/connect/sync/accounts', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const row = database.db
    .prepare('SELECT rev, data_json, updated_at_ms FROM sync_accounts WHERE user_id = ?')
    .get(auth.user.id) as { rev: number; data_json: string; updated_at_ms: number } | undefined;
  if (!row) {
    return c.json({ rev: 0, updatedAtMs: 0, data: {} });
  }
  let data: Record<string, unknown> = {};
  try {
    data = sanitizeAccountsPayload(JSON.parse(row.data_json) as Record<string, unknown>);
  } catch {
    data = {};
  }
  return c.json({
    rev: row.rev,
    updatedAtMs: row.updated_at_ms,
    data,
  });
});

app.put('/api/connect/sync/accounts', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  const body = (await c.req.json().catch(() => ({}))) as { data?: Record<string, unknown> };
  const clean = sanitizeAccountsPayload(body.data ?? {});
  const now = Date.now();
  const existing = database.db
    .prepare('SELECT rev FROM sync_accounts WHERE user_id = ?')
    .get(auth.user.id) as { rev: number } | undefined;
  const nextRev = (existing?.rev ?? 0) + 1;

  database.db
    .prepare(
      `INSERT INTO sync_accounts (user_id, rev, data_json, updated_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET rev = excluded.rev, data_json = excluded.data_json, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(auth.user.id, nextRev, JSON.stringify(clean), now);

  // Notify other opted-in devices to pull over HTTPS (never broadcast credentials over WS).
  hub.notifySyncChanged(auth.user.id, 'accounts');
  return c.json({ rev: nextRev, updatedAtMs: now });
});

app.delete('/api/connect/sync/accounts', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  database.db.prepare('DELETE FROM sync_accounts WHERE user_id = ?').run(auth.user.id);
  return c.json({ ok: true });
});

// ============================================================================
// Admin Endpoints (Family Accounts, Invites, Authentik SSO & Server Config)
// ============================================================================

app.get('/api/admin/config', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  if (auth.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const { oidcClientSecret: _secret, ...safe } = database.getConfig();
  return c.json(safe satisfies AdminConfig);
});

app.put('/api/admin/config', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  if (auth.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const body = (await c.req.json().catch(() => ({}))) as Partial<AdminConfig> & {
    oidcClientSecret?: string;
  };
  const updated = database.saveConfig(body);
  const { oidcClientSecret: _secret, ...safe } = updated;
  return c.json(safe satisfies AdminConfig);
});

app.get('/api/admin/users', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  if (auth.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const now = Date.now();
  const rows = database.db
    .prepare(
      `SELECT u.*,
         (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id) AS device_count,
         (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at_ms > ?) AS session_count,
         (SELECT MAX(d.last_seen_at_ms) FROM devices d WHERE d.user_id = u.id) AS last_seen_at_ms
       FROM users u
       ORDER BY u.created_at_ms ASC`,
    )
    .all(now) as unknown as Array<
    DbUserRow & {
      device_count: number;
      session_count: number;
      last_seen_at_ms: number | null;
    }
  >;
  const users: AdminUserSummary[] = rows.map((row) => ({
    ...toConnectUser(row),
    disabled: Boolean(row.disabled),
    deviceCount: Number(row.device_count ?? 0),
    sessionCount: Number(row.session_count ?? 0),
    lastSeenAtMs: row.last_seen_at_ms ? Number(row.last_seen_at_ms) : null,
  }));
  return c.json({ users });
});

app.patch('/api/admin/users/:id', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  if (auth.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const targetId = c.req.param('id');
  const existing = database.db
    .prepare('SELECT * FROM users WHERE id = ?')
    .get(targetId) as DbUserRow | undefined;
  if (!existing) return c.json({ error: 'User not found' }, 404);

  const body = (await c.req.json().catch(() => ({}))) as {
    role?: 'admin' | 'member';
    disabled?: boolean;
    displayName?: string;
    newPassword?: string;
  };

  if (targetId === auth.user.id) {
    if (body.role === 'member') {
      return c.json({ error: 'Cannot demote your own admin account' }, 400);
    }
    if (body.disabled === true) {
      return c.json({ error: 'Cannot suspend your own admin account' }, 400);
    }
  }

  const nextRole = body.role === 'admin' || body.role === 'member' ? body.role : existing.role;
  const nextDisabled =
    typeof body.disabled === 'boolean' ? (body.disabled ? 1 : 0) : existing.disabled ?? 0;
  const nextDisplayName = body.displayName?.trim() || existing.display_name;

  if (body.newPassword !== undefined) {
    if (body.newPassword.length < 6) {
      return c.json({ error: 'New password must be at least 6 characters' }, 400);
    }
    const hash = await hashPassword(body.newPassword);
    database.db
      .prepare(
        'UPDATE users SET role = ?, disabled = ?, display_name = ?, password_hash = ? WHERE id = ?',
      )
      .run(nextRole, nextDisabled, nextDisplayName, hash, targetId);
  } else {
    database.db
      .prepare('UPDATE users SET role = ?, disabled = ?, display_name = ? WHERE id = ?')
      .run(nextRole, nextDisabled, nextDisplayName, targetId);
  }

  if (nextDisabled === 1) {
    database.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
    hub.disconnectUser(targetId, 'Account suspended');
  }

  const updated = database.db
    .prepare('SELECT * FROM users WHERE id = ?')
    .get(targetId) as unknown as DbUserRow;
  return c.json({ user: toConnectUser(updated) });
});

app.post('/api/admin/users/:id/revoke', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  if (auth.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const targetId = c.req.param('id');
  const body = (await c.req.json().catch(() => ({}))) as { revokeDevices?: boolean };

  database.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
  if (body.revokeDevices) {
    database.db.prepare('DELETE FROM devices WHERE user_id = ?').run(targetId);
  }
  hub.disconnectUser(targetId, 'Session revoked by admin');
  return c.json({ ok: true });
});

app.delete('/api/admin/users/:id', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  if (auth.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const targetId = c.req.param('id');
  if (targetId === auth.user.id) {
    return c.json({ error: 'Cannot delete your own admin account' }, 400);
  }
  hub.disconnectUser(targetId, 'Account deleted');
  database.db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
  return c.json({ ok: true });
});

app.delete('/api/admin/invites/:code', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  if (auth.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const code = c.req.param('code');
  database.db.prepare('DELETE FROM invites WHERE code = ?').run(code);
  return c.json({ ok: true });
});

app.get('/api/admin/invites', (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  if (auth.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const rows = database.db
    .prepare('SELECT * FROM invites WHERE expires_at_ms > ? ORDER BY created_at_ms DESC')
    .all(Date.now());
  return c.json({ invites: rows });
});

app.post('/api/admin/invites', async (c) => {
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);
  if (auth.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const body = (await c.req.json().catch(() => ({}))) as {
    maxUses?: number;
    expiresInHours?: number;
    role?: 'admin' | 'member';
  };
  const code = randomToken('', 6).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  const maxUses = Math.max(1, Math.min(50, Number(body.maxUses ?? 1)));
  const hours = Math.max(1, Math.min(720, Number(body.expiresInHours ?? 48)));
  const role = body.role === 'admin' ? 'admin' : 'member';
  const now = Date.now();
  const expiresAtMs = now + hours * 3600 * 1000;

  database.db
    .prepare(
      `INSERT INTO invites (code, created_by, role, max_uses, uses, expires_at_ms, created_at_ms)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(code, auth.user.id, role, maxUses, expiresAtMs, now);

  return c.json({ code, role, maxUses, expiresAtMs }, 201);
});

// ============================================================================
// Listen Together / Clubs REST API & Invite Landing Page
// ============================================================================

app.get('/api/clubs', (c) => {
  if (!database.getConfig().clubsEnabled) {
    return c.json({ error: 'Clubs are disabled on this server' }, 403);
  }
  return c.json({ clubs: clubHub.listPublicClubs() });
});

app.get('/api/clubs/:code', (c) => {
  if (!database.getConfig().clubsEnabled) {
    return c.json({ error: 'Clubs are disabled on this server' }, 403);
  }
  const summary = clubHub.getClubSummary(c.req.param('code'));
  if (!summary) {
    return c.json({ error: 'Club not found or has ended' }, 404);
  }
  return c.json({ club: summary });
});

app.post('/api/clubs', async (c) => {
  if (!database.getConfig().clubsEnabled) {
    return c.json({ error: 'Clubs are disabled on this server' }, 403);
  }
  const auth = requireAuth(c);
  if (!auth) return c.json({ error: 'Unauthorized' }, 401);

  const body = (await c.req.json().catch(() => ({}))) as {
    name?: string;
    allowedPlatforms?: string[];
    allowGuests?: boolean;
    allowSongRequests?: boolean;
    sharedPlayback?: boolean;
    invitePermission?: 'everyone' | 'djs' | 'host';
    isPublic?: boolean;
    password?: string | null;
    includePasswordInDiscordInvite?: boolean;
    maxMembers?: number;
    displayName?: string;
    avatarUrl?: string | null;
  };

  const allowedPlatforms = Array.isArray(body.allowedPlatforms)
    ? body.allowedPlatforms.map(String).filter((s) => s.trim().length > 0)
    : [];
  if (allowedPlatforms.length === 0) {
    return c.json({ error: 'Select at least one allowed platform' }, 400);
  }

  const created = clubHub.createClub({
    name: body.name ?? '',
    allowedPlatforms,
    allowGuests: body.allowGuests !== false,
    allowSongRequests: body.allowSongRequests !== false,
    sharedPlayback: body.sharedPlayback === true,
    invitePermission:
      body.invitePermission === 'host' || body.invitePermission === 'djs'
        ? body.invitePermission
        : 'everyone',
    isPublic: body.isPublic !== false,
    password: body.password ?? null,
    includePasswordInDiscordInvite: body.includePasswordInDiscordInvite === true,
    maxMembers: typeof body.maxMembers === 'number' ? body.maxMembers : 0,
    hostDisplayName: body.displayName?.trim() || auth.user.displayName,
    hostAvatarUrl: body.avatarUrl ?? null,
    hostUser: auth.user,
  });

  const origin = getPublicOrigin(c);
  const inviteUrl = `${origin}/club/${created.code}`;
  const deepLink = `saturn://club/${created.code}?server=${encodeURIComponent(origin)}`;

  return c.json(
    {
      code: created.code,
      club: created.summary,
      inviteUrl,
      deepLink,
    },
    201,
  );
});

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

app.get('/club/:code', (c) => {
  const code = c.req.param('code').trim().toUpperCase();
  const origin = getPublicOrigin(c);
  const deepLink = `saturn://club/${encodeURIComponent(code)}?server=${encodeURIComponent(origin)}`;
  const summary = database.getConfig().clubsEnabled ? clubHub.getClubSummary(code) : null;
  const title = summary ? `${summary.name} — Saturn Listen Together` : 'Saturn Listen Together';
  const desc = summary
    ? `Join ${summary.hostName} (${summary.memberCount} listening) • Platforms: ${summary.allowedPlatforms.join(', ')}`
    : 'This Listen Together club has ended or could not be found.';

  return c.html(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(desc)}" />
  <meta name="theme-color" content="#d0bcff" />
  <style>
    body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
      background:#141218; color:#e6e0e9; font-family:system-ui,-apple-system,sans-serif; padding:24px; }
    .card { max-width:420px; width:100%; background:#211f26; border-radius:24px; padding:28px;
      text-align:center; box-shadow:0 8px 32px rgba(0,0,0,.45); }
    h1 { margin:0 0 8px; font-size:22px; }
    p { margin:0 0 20px; color:#cac4d0; font-size:14px; line-height:1.5; }
    .code { display:inline-block; font-family:monospace; font-size:20px; letter-spacing:3px;
      background:#2b2930; padding:8px 16px; border-radius:12px; margin-bottom:20px; }
    a.btn { display:inline-block; background:#d0bcff; color:#381e72; text-decoration:none;
      font-weight:700; padding:12px 24px; border-radius:999px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(summary ? summary.name : 'Club Not Found')}</h1>
    <p>${escapeHtml(desc)}</p>
    ${summary ? `<div class="code">${escapeHtml(code)}</div><br/><a class="btn" href="${escapeHtml(deepLink)}">Open in Saturn</a>` : ''}
  </div>
</body>
</html>`);
});

// ============================================================================
// Built-in Svelte 5 + @m3e/web Dashboard Static Assets (Production)
// ============================================================================

if (fs.existsSync(WEB_DIST_DIR)) {
  const relRoot = path.relative(process.cwd(), WEB_DIST_DIR) || '.';
  app.use('/assets/*', serveStatic({ root: relRoot }));
  app.use('/favicon.svg', serveStatic({ root: relRoot }));
  app.get('*', (c) => {
    const indexHtml = path.join(WEB_DIST_DIR, 'index.html');
    if (fs.existsSync(indexHtml)) {
      return c.html(fs.readFileSync(indexHtml, 'utf8'));
    }
    return c.text('Saturn Connect API is running. Build web/ to enable the dashboard.', 200);
  });
} else {
  app.get('/', (c) =>
    c.text('Saturn Connect API is running (dev mode). Start web/ via `pnpm dev:web`.', 200),
  );
}

// ============================================================================
// HTTP + WebSocket Server Startup
// ============================================================================

const server = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => {
  console.log(
    `[Saturn Connect] listening on http://${info.address}:${info.port} (data=${DATA_DIR})`,
  );
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  // Authenticate via ?token=..., Authorization: Bearer ..., or session cookie
  let token = url.searchParams.get('token')?.trim() ?? '';
  if (!token) {
    const authHeader = req.headers.authorization;
    if (authHeader?.toLowerCase().startsWith('bearer ')) {
      token = authHeader.slice(7).trim();
    }
  }
  if (!token && req.headers.cookie) {
    for (const part of req.headers.cookie.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === SESSION_COOKIE_NAME) {
        token = decodeURIComponent(v.join('='));
        break;
      }
    }
  }

  if (url.pathname === '/api/clubs/ws') {
    if (!database.getConfig().clubsEnabled) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const code = url.searchParams.get('code')?.trim() ?? '';
    if (!code) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const auth = token ? resolveAuthFromToken(database, token) : null;
    const displayName =
      url.searchParams.get('displayName')?.trim() || auth?.user.displayName || 'Guest';
    const avatarUrl = url.searchParams.get('avatarUrl')?.trim() || null;
    const password = url.searchParams.get('password') ?? null;
    const takeoverMemberId = url.searchParams.get('takeoverMemberId')?.trim() || null;

    wss.handleUpgrade(req, socket, head, (ws) => {
      clubHub.handleConnection(ws, {
        code,
        user: auth?.user ?? null,
        deviceId: auth?.device?.id ?? null,
        displayName,
        avatarUrl,
        password,
        takeoverMemberId,
      });
    });
    return;
  }

  if (url.pathname !== '/api/connect/ws') {
    socket.destroy();
    return;
  }

  const auth = token ? resolveAuthFromToken(database, token) : null;
  if (!auth) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const deviceId =
    auth.device?.id ?? url.searchParams.get('deviceId') ?? `ctrl_${crypto.randomUUID().slice(0, 8)}`;
  const deviceName =
    auth.device?.name ?? url.searchParams.get('deviceName') ?? 'Browser Controller';
  const platform =
    (auth.device?.platform as DevicePlatform | undefined) ??
    ((url.searchParams.get('platform') as DevicePlatform | null) ?? 'controller');
  const canPlayAudio = auth.device ? auth.device.can_play_audio !== 0 : platform !== 'controller';

  wss.handleUpgrade(req, socket, head, (ws) => {
    hub.handleConnection(ws, {
      user: auth.user,
      deviceId,
      deviceName,
      platform,
      canPlayAudio,
    });
  });
});
