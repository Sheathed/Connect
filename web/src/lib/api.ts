import type {
  AdminConfig,
  AdminUserSummary,
  ClientWsMessage,
  ConnectDevice,
  ConnectUser,
  HistoryEntry,
  PlaybackSnapshot,
  QueueSnapshot,
  RemoteCommand,
  SearchHistoryEntry,
  ServerPublicConfig,
  ServerWsMessage,
  SyncPlaylist,
  SyncSettingsPayload,
  UserPreferences,
} from '@saturn-connect/shared';

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error((err as { error?: string }).error || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const api = {
  getConfig: () => apiJson<ServerPublicConfig>('/api/config'),
  getTime: () => apiJson<{ serverNowMs: number }>('/api/time'),
  getMe: () => apiJson<{ user: ConnectUser; via: string; preferences?: UserPreferences }>('/api/auth/me'),
  getPreferences: () => apiJson<UserPreferences>('/api/auth/preferences'),
  savePreferences: (prefs: Partial<UserPreferences>) =>
    apiJson<UserPreferences>('/api/auth/preferences', {
      method: 'PUT',
      body: JSON.stringify(prefs),
    }),
  setup: (username: string, displayName: string, password: string) =>
    apiJson<{ user: ConnectUser }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username, displayName, password }),
    }),
  login: (username: string, password: string) =>
    apiJson<{ user: ConnectUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  register: (inviteCode: string, username: string, displayName: string, password: string) =>
    apiJson<{ user: ConnectUser }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ inviteCode, username, displayName, password }),
    }),
  logout: () => apiJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  // Devices & Pairing
  listDevices: () => apiJson<{ devices: ConnectDevice[] }>('/api/devices'),
  revokeDevice: (id: string) =>
    apiJson<{ ok: boolean }>(`/api/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  confirmPairing: (code: string) =>
    apiJson<{ ok: boolean; deviceId: string; deviceName: string; platform: string }>(
      '/api/devices/pair/confirm',
      { method: 'POST', body: JSON.stringify({ code }) },
    ),

  // Sync views
  getSyncSettings: () => apiJson<SyncSettingsPayload>('/api/connect/sync/settings'),
  getSyncHistory: (limit = 100) =>
    apiJson<{ entries: HistoryEntry[] }>(`/api/connect/sync/history?limit=${limit}`),
  getSyncSearchHistory: (limit = 50) =>
    apiJson<{ entries: SearchHistoryEntry[] }>(
      `/api/connect/sync/search-history?limit=${limit}`,
    ),
  getSyncPlaylists: () => apiJson<{ playlists: SyncPlaylist[] }>('/api/connect/sync/playlists'),
  deleteSyncPlaylist: (id: string) =>
    apiJson<{ ok: boolean }>(`/api/connect/sync/playlists/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  // Admin
  getAdminConfig: () => apiJson<AdminConfig>('/api/admin/config'),
  saveAdminConfig: (patch: Partial<AdminConfig> & { oidcClientSecret?: string }) =>
    apiJson<AdminConfig>('/api/admin/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  listUsers: () => apiJson<{ users: AdminUserSummary[] }>('/api/admin/users'),
  updateUser: (
    id: string,
    patch: { role?: 'admin' | 'member'; disabled?: boolean; displayName?: string; newPassword?: string },
  ) =>
    apiJson<{ user: ConnectUser }>(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  revokeUserSessions: (id: string, revokeDevices = false) =>
    apiJson<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ revokeDevices }),
    }),
  deleteUser: (id: string) =>
    apiJson<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listInvites: () =>
    apiJson<{
      invites: Array<{
        code: string;
        role: string;
        max_uses: number;
        uses: number;
        expires_at_ms: number;
      }>;
    }>('/api/admin/invites'),
  createInvite: (maxUses = 1, expiresInHours = 48, role: 'member' | 'admin' = 'member') =>
    apiJson<{ code: string; role: string; maxUses: number; expiresAtMs: number }>(
      '/api/admin/invites',
      { method: 'POST', body: JSON.stringify({ maxUses, expiresInHours, role }) },
    ),
  deleteInvite: (code: string) =>
    apiJson<{ ok: boolean }>(`/api/admin/invites/${encodeURIComponent(code)}`, { method: 'DELETE' }),
};

export interface ConnectSocketCallbacks {
  onStatus: (connected: boolean) => void;
  onClockSync: (offsetMs: number, rttMs: number) => void;
  onHello: (
    devices: ConnectDevice[],
    playback: PlaybackSnapshot,
    queue: QueueSnapshot,
    pauseGraceWindowSec: number,
  ) => void;
  onDevices: (devices: ConnectDevice[]) => void;
  onPlayback: (playback: PlaybackSnapshot) => void;
  onQueue: (queue: QueueSnapshot) => void;
  onSyncChanged: (scope: 'settings' | 'history' | 'playlists') => void;
}

export class ConnectWebSocket {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private syncTimer: number | null = null;
  private closed = false;

  constructor(private readonly cb: ConnectSocketCallbacks) {}

  connect(): void {
    this.closed = false;
    this.open();
  }

  private open(): void {
    if (this.closed) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/api/connect/ws?platform=controller&deviceName=${encodeURIComponent('Web Controller')}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.cb.onStatus(true);
      this.sendClockSync();
      // Periodic NTP clock sync every 30s to keep latency compensation sharp
      this.syncTimer = window.setInterval(() => this.sendClockSync(), 30_000);
    };

    ws.onmessage = (ev) => {
      let msg: ServerWsMessage;
      try {
        msg = JSON.parse(String(ev.data)) as ServerWsMessage;
      } catch {
        return;
      }
      const t3 = Date.now();
      switch (msg.type) {
        case 'clock_sync_ack': {
          const rtt = Math.max(0, t3 - msg.clientSendMs - (msg.serverSendMs - msg.serverRecvMs));
          const offset = Math.round(
            (msg.serverRecvMs - msg.clientSendMs + (msg.serverSendMs - t3)) / 2,
          );
          this.cb.onClockSync(offset, rtt);
          break;
        }
        case 'hello':
          this.cb.onHello(msg.devices, msg.playback, msg.queue, msg.pauseGraceWindowSec);
          break;
        case 'devices_update':
          this.cb.onDevices(msg.devices);
          break;
        case 'playback_state':
          this.cb.onPlayback(msg.playback);
          break;
        case 'queue_state':
          this.cb.onQueue(msg.queue);
          break;
        case 'sync_changed':
          this.cb.onSyncChanged(msg.scope);
          break;
      }
    };

    ws.onclose = () => {
      this.cb.onStatus(false);
      if (this.syncTimer != null) {
        window.clearInterval(this.syncTimer);
        this.syncTimer = null;
      }
      if (!this.closed) {
        this.reconnectTimer = window.setTimeout(() => this.open(), 2500);
      }
    };
  }

  private send(msg: ClientWsMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  sendClockSync(): void {
    this.send({ type: 'clock_sync', clientSendMs: Date.now() });
  }

  sendCommand(command: RemoteCommand, targetDeviceId?: string): void {
    this.send({ type: 'command', command, targetDeviceId });
  }

  transfer(targetDeviceId: string, startPlaying?: boolean): void {
    this.send({ type: 'transfer', targetDeviceId, startPlaying });
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer != null) window.clearTimeout(this.reconnectTimer);
    if (this.syncTimer != null) window.clearInterval(this.syncTimer);
    try {
      this.ws?.close();
    } catch {}
    this.ws = null;
  }
}
