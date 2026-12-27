import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AdminConfig, ConnectUser, ThemeScheme, UserPreferences, UserRole } from '@saturn-connect/shared';

export interface DbUserRow {
  id: string;
  username: string;
  display_name: string;
  email: string | null;
  password_hash: string | null;
  role: UserRole;
  auth_source: 'local' | 'oidc' | 'header';
  external_sub: string | null;
  disabled?: number;
  created_at_ms: number;
}

export interface DbDeviceRow {
  id: string;
  user_id: string;
  name: string;
  platform: string;
  can_play_audio: number;
  token_hash: string;
  last_seen_at_ms: number;
  created_at_ms: number;
}

export interface InternalServerConfig extends AdminConfig {
  oidcClientSecret: string;
}

export const DEFAULT_CONFIG: InternalServerConfig = {
  oidcEnabled: false,
  oidcDisplayName: 'Authentik',
  oidcIssuerUrl: '',
  oidcClientId: '',
  oidcClientSecret: '',
  oidcClientSecretSet: false,
  oidcScopes: 'openid profile email groups',
  oidcAdminGroup: 'saturn-admins',
  trustedHeaderEnabled: false,
  trustedHeaderUser: 'x-authentik-username',
  trustedHeaderEmail: 'x-authentik-email',
  trustedHeaderName: 'x-authentik-name',
  trustedHeaderGroups: 'x-authentik-groups',
  trustedHeaderAdminGroup: 'saturn-admins',
  pauseGraceWindowSec: 120,
  clubsEnabled: true,
};

export function toConnectUser(row: DbUserRow): ConnectUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    email: row.email,
    role: row.role,
    authSource: row.auth_source,
    disabled: Boolean(row.disabled),
    createdAtMs: row.created_at_ms,
  };
}

export class ConnectDatabase {
  readonly db: DatabaseSync;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'connect.db');
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  /** Runs [fn] inside a single SQLite transaction so batch writes don't fsync per row. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {}
      throw err;
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL,
        email TEXT,
        password_hash TEXT,
        role TEXT NOT NULL DEFAULT 'member',
        auth_source TEXT NOT NULL DEFAULT 'local',
        external_sub TEXT UNIQUE,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        platform TEXT NOT NULL,
        can_play_audio INTEGER NOT NULL DEFAULT 1,
        token_hash TEXT NOT NULL UNIQUE,
        last_seen_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invites (
        code TEXT PRIMARY KEY,
        created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'member',
        max_uses INTEGER NOT NULL DEFAULT 1,
        uses INTEGER NOT NULL DEFAULT 0,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        platform TEXT NOT NULL,
        can_play_audio INTEGER NOT NULL DEFAULT 1,
        approved_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        issued_device_id TEXT,
        issued_token TEXT,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS server_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_settings (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        rev INTEGER NOT NULL DEFAULT 1,
        data_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_accounts (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        rev INTEGER NOT NULL DEFAULT 1,
        data_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_history (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        platform_id TEXT NOT NULL,
        track_id TEXT NOT NULL,
        played_at_ms INTEGER NOT NULL,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        album TEXT,
        art_url TEXT,
        art_caption TEXT,
        duration_ms INTEGER,
        PRIMARY KEY (user_id, platform_id, track_id, played_at_ms)
      );
      CREATE INDEX IF NOT EXISTS idx_sync_history_user_time
        ON sync_history (user_id, played_at_ms DESC);

      CREATE TABLE IF NOT EXISTS sync_search_history (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        item_type TEXT NOT NULL,
        platform_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        data_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (user_id, item_type, platform_id, item_id)
      );
      CREATE INDEX IF NOT EXISTS idx_sync_search_history_user_time
        ON sync_search_history (user_id, updated_at_ms DESC);

      CREATE TABLE IF NOT EXISTS sync_playlists (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        cover_url TEXT,
        keep_offline INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0,
        tracks_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (user_id, id)
      );

      CREATE TABLE IF NOT EXISTS user_preferences (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        seed_color TEXT NOT NULL DEFAULT '#9b6bff',
        theme_scheme TEXT NOT NULL DEFAULT 'dark',
        updated_at_ms INTEGER NOT NULL
      );
    `);

    // Add disabled column for existing databases created before moderation support
    const cols = this.db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'disabled')) {
      this.db.exec('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;');
    }

    // Add art_caption column for existing databases created before artwork credit sync
    const historyCols = this.db
      .prepare('PRAGMA table_info(sync_history)')
      .all() as Array<{ name: string }>;
    if (!historyCols.some((c) => c.name === 'art_caption')) {
      this.db.exec('ALTER TABLE sync_history ADD COLUMN art_caption TEXT;');
    }
  }

  getUserPreferences(userId: string): UserPreferences {
    const row = this.db
      .prepare('SELECT seed_color, theme_scheme FROM user_preferences WHERE user_id = ?')
      .get(userId) as { seed_color: string; theme_scheme: string } | undefined;
    if (!row) {
      return { seedColor: '#9b6bff', themeScheme: 'dark' };
    }
    const scheme: ThemeScheme = row.theme_scheme === 'light' ? 'light' : 'dark';
    return {
      seedColor: /^#[0-9a-fA-F]{6}$/.test(row.seed_color) ? row.seed_color : '#9b6bff',
      themeScheme: scheme,
    };
  }

  saveUserPreferences(userId: string, prefs: Partial<UserPreferences>): UserPreferences {
    const current = this.getUserPreferences(userId);
    const seedColor =
      prefs.seedColor && /^#[0-9a-fA-F]{6}$/.test(prefs.seedColor)
        ? prefs.seedColor
        : current.seedColor;
    const themeScheme: ThemeScheme =
      prefs.themeScheme === 'light' || prefs.themeScheme === 'dark'
        ? prefs.themeScheme
        : current.themeScheme;
    this.db
      .prepare(
        `INSERT INTO user_preferences (user_id, seed_color, theme_scheme, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           seed_color = excluded.seed_color,
           theme_scheme = excluded.theme_scheme,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(userId, seedColor, themeScheme, Date.now());
    return { seedColor, themeScheme };
  }

  getUserCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) as cnt FROM users').get() as { cnt: number };
    return row.cnt;
  }

  getConfig(): InternalServerConfig {
    const rows = this.db.prepare('SELECT key, value FROM server_config').all() as Array<{
      key: string;
      value: string;
    }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const envOrDb = (envKey: string, dbKey: string, fallback: string) =>
      process.env[envKey] ?? map.get(dbKey) ?? fallback;

    const oidcClientSecret = envOrDb('CONNECT_OIDC_CLIENT_SECRET', 'oidcClientSecret', '');
    return {
      oidcEnabled:
        envOrDb('CONNECT_OIDC_ENABLED', 'oidcEnabled', String(DEFAULT_CONFIG.oidcEnabled)) ===
        'true',
      oidcDisplayName: envOrDb(
        'CONNECT_OIDC_DISPLAY_NAME',
        'oidcDisplayName',
        DEFAULT_CONFIG.oidcDisplayName,
      ),
      oidcIssuerUrl: envOrDb('CONNECT_OIDC_ISSUER_URL', 'oidcIssuerUrl', ''),
      oidcClientId: envOrDb('CONNECT_OIDC_CLIENT_ID', 'oidcClientId', ''),
      oidcClientSecret,
      oidcClientSecretSet: oidcClientSecret.length > 0,
      oidcScopes: envOrDb('CONNECT_OIDC_SCOPES', 'oidcScopes', DEFAULT_CONFIG.oidcScopes),
      oidcAdminGroup: envOrDb(
        'CONNECT_OIDC_ADMIN_GROUP',
        'oidcAdminGroup',
        DEFAULT_CONFIG.oidcAdminGroup,
      ),
      trustedHeaderEnabled:
        envOrDb(
          'CONNECT_TRUSTED_HEADER_ENABLED',
          'trustedHeaderEnabled',
          String(DEFAULT_CONFIG.trustedHeaderEnabled),
        ) === 'true',
      trustedHeaderUser: envOrDb(
        'CONNECT_TRUSTED_HEADER_USER',
        'trustedHeaderUser',
        DEFAULT_CONFIG.trustedHeaderUser,
      ),
      trustedHeaderEmail: envOrDb(
        'CONNECT_TRUSTED_HEADER_EMAIL',
        'trustedHeaderEmail',
        DEFAULT_CONFIG.trustedHeaderEmail,
      ),
      trustedHeaderName: envOrDb(
        'CONNECT_TRUSTED_HEADER_NAME',
        'trustedHeaderName',
        DEFAULT_CONFIG.trustedHeaderName,
      ),
      trustedHeaderGroups: envOrDb(
        'CONNECT_TRUSTED_HEADER_GROUPS',
        'trustedHeaderGroups',
        DEFAULT_CONFIG.trustedHeaderGroups,
      ),
      trustedHeaderAdminGroup: envOrDb(
        'CONNECT_TRUSTED_HEADER_ADMIN_GROUP',
        'trustedHeaderAdminGroup',
        DEFAULT_CONFIG.trustedHeaderAdminGroup,
      ),
      pauseGraceWindowSec: Math.max(
        5,
        Math.min(
          3600,
          Number(
            envOrDb(
              'CONNECT_PAUSE_GRACE_SEC',
              'pauseGraceWindowSec',
              String(DEFAULT_CONFIG.pauseGraceWindowSec),
            ),
          ) || DEFAULT_CONFIG.pauseGraceWindowSec,
        ),
      ),
      clubsEnabled:
        envOrDb('CONNECT_CLUBS_ENABLED', 'clubsEnabled', String(DEFAULT_CONFIG.clubsEnabled)) ===
        'true',
    };
  }

  saveConfig(patch: Partial<InternalServerConfig>): InternalServerConfig {
    const upsert = this.db.prepare(
      'INSERT INTO server_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    const allowedKeys: Array<keyof InternalServerConfig> = [
      'oidcEnabled',
      'oidcDisplayName',
      'oidcIssuerUrl',
      'oidcClientId',
      'oidcClientSecret',
      'oidcScopes',
      'oidcAdminGroup',
      'trustedHeaderEnabled',
      'trustedHeaderUser',
      'trustedHeaderEmail',
      'trustedHeaderName',
      'trustedHeaderGroups',
      'trustedHeaderAdminGroup',
      'pauseGraceWindowSec',
      'clubsEnabled',
    ];
    for (const k of allowedKeys) {
      if (patch[k] !== undefined) {
        // Keep existing secret if client passed empty string without clearing
        if (k === 'oidcClientSecret' && patch[k] === '') continue;
        upsert.run(k, String(patch[k]));
      }
    }
    return this.getConfig();
  }
}
