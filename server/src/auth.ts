import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { ConnectUser, UserRole } from '@saturn-connect/shared';
import { ConnectDatabase, type DbDeviceRow, type DbUserRow, toConnectUser } from './db.js';

const scryptAsync = promisify(crypto.scrypt);

export const SESSION_COOKIE_NAME = 'saturn_connect_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function randomToken(prefix = '', bytes = 32): string {
  return `${prefix}${crypto.randomBytes(bytes).toString('base64url')}`;
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function randomPairingCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += alphabet[buf[i] % alphabet.length];
  }
  return out;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `scrypt:${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  const expected = Buffer.from(hex, 'hex');
  const actual = (await scryptAsync(password, salt, expected.length)) as Buffer;
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

export interface AuthContext {
  user: ConnectUser;
  device?: DbDeviceRow;
  via: 'session' | 'device' | 'header';
}

export function createSession(database: ConnectDatabase, userId: string): string {
  const token = randomToken('sc_sess_', 32);
  const now = Date.now();
  database.db
    .prepare(
      'INSERT INTO sessions (id, user_id, token_hash, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?, ?)',
    )
    .run(crypto.randomUUID(), userId, sha256Hex(token), now + SESSION_TTL_MS, now);
  return token;
}

export function createDevice(
  database: ConnectDatabase,
  userId: string,
  name: string,
  platform: string,
  canPlayAudio = true,
): { deviceId: string; token: string } {
  const deviceId = crypto.randomUUID();
  const token = randomToken('saturn_conn_', 32);
  const now = Date.now();
  database.db
    .prepare(
      `INSERT INTO devices (id, user_id, name, platform, can_play_audio, token_hash, last_seen_at_ms, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(deviceId, userId, name, platform, canPlayAudio ? 1 : 0, sha256Hex(token), now, now);
  return { deviceId, token };
}

export function upsertExternalUser(
  database: ConnectDatabase,
  params: {
    authSource: 'oidc' | 'header';
    externalSub: string;
    username: string;
    displayName: string;
    email: string | null;
    groups: string[];
    adminGroup: string;
  },
): ConnectUser {
  const existing = database.db
    .prepare('SELECT * FROM users WHERE external_sub = ? OR username = ?')
    .get(params.externalSub, params.username) as DbUserRow | undefined;

  const isFirstUser = database.getUserCount() === 0;
  const inAdminGroup =
    params.adminGroup.length > 0 &&
    params.groups.some((g) => g.toLowerCase() === params.adminGroup.toLowerCase());
  const role: UserRole = isFirstUser || inAdminGroup ? 'admin' : existing?.role ?? 'member';

  if (existing) {
    database.db
      .prepare(
        `UPDATE users SET display_name = ?, email = COALESCE(?, email), role = ?, external_sub = COALESCE(external_sub, ?)
         WHERE id = ?`,
      )
      .run(params.displayName, params.email, role, params.externalSub, existing.id);
    const updated = database.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(existing.id) as unknown as DbUserRow;
    return toConnectUser(updated);
  }

  const id = crypto.randomUUID();
  const now = Date.now();
  database.db
    .prepare(
      `INSERT INTO users (id, username, display_name, email, password_hash, role, auth_source, external_sub, created_at_ms)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    )
    .run(
      id,
      params.username,
      params.displayName,
      params.email,
      role,
      params.authSource,
      params.externalSub,
      now,
    );
  const created = database.db
    .prepare('SELECT * FROM users WHERE id = ?')
    .get(id) as unknown as DbUserRow;
  return toConnectUser(created);
}

export function resolveAuthFromToken(
  database: ConnectDatabase,
  bearerToken: string,
): AuthContext | null {
  const hash = sha256Hex(bearerToken);
  const now = Date.now();

  const device = database.db
    .prepare('SELECT * FROM devices WHERE token_hash = ?')
    .get(hash) as DbDeviceRow | undefined;
  if (device) {
    const user = database.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(device.user_id) as DbUserRow | undefined;
    if (!user || user.disabled) return null;
    database.db.prepare('UPDATE devices SET last_seen_at_ms = ? WHERE id = ?').run(now, device.id);
    return { user: toConnectUser(user), device, via: 'device' };
  }

  const session = database.db
    .prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at_ms > ?')
    .get(hash, now) as { user_id: string } | undefined;
  if (session) {
    const user = database.db
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(session.user_id) as DbUserRow | undefined;
    if (!user || user.disabled) return null;
    return { user: toConnectUser(user), via: 'session' };
  }

  return null;
}

export function resolveAuth(database: ConnectDatabase, c: Context): AuthContext | null {
  // 1. Authorization: Bearer <token> (device or session token)
  const authHeader = c.req.header('authorization');
  if (authHeader?.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) {
      const resolved = resolveAuthFromToken(database, token);
      if (resolved) return resolved;
    }
  }

  // 2. Session cookie
  const cookieToken = getCookie(c, SESSION_COOKIE_NAME);
  if (cookieToken) {
    const resolved = resolveAuthFromToken(database, cookieToken);
    if (resolved) return resolved;
  }

  // 3. Authentik / reverse-proxy trusted headers (when explicitly enabled)
  const cfg = database.getConfig();
  if (cfg.trustedHeaderEnabled) {
    const rawUser = c.req.header(cfg.trustedHeaderUser)?.trim();
    if (rawUser) {
      const email = c.req.header(cfg.trustedHeaderEmail)?.trim() || null;
      const displayName = c.req.header(cfg.trustedHeaderName)?.trim() || rawUser;
      const rawGroups = c.req.header(cfg.trustedHeaderGroups) ?? '';
      const groups = rawGroups
        .split(/[|,]/)
        .map((g) => g.trim())
        .filter(Boolean);
      const user = upsertExternalUser(database, {
        authSource: 'header',
        externalSub: `header:${rawUser.toLowerCase()}`,
        username: rawUser,
        displayName,
        email,
        groups,
        adminGroup: cfg.trustedHeaderAdminGroup,
      });
      if (user.disabled) return null;
      return { user, via: 'header' };
    }
  }

  return null;
}
