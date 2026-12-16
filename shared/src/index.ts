// Shared Saturn Connect protocol, auth, device, queue, and sync types.

export type UserRole = 'admin' | 'member';
export type DevicePlatform = 'linux' | 'windows' | 'macos' | 'android' | 'ios' | 'web' | 'controller';
export type RepeatMode = 'none' | 'one' | 'all';
export type ThemeScheme = 'dark' | 'light';

export interface UserPreferences {
  seedColor: string;
  themeScheme: ThemeScheme;
}

export interface ConnectUser {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  role: UserRole;
  authSource: 'local' | 'oidc' | 'header';
  disabled?: boolean;
  createdAtMs: number;
}

export interface AdminUserSummary extends ConnectUser {
  disabled: boolean;
  deviceCount: number;
  sessionCount: number;
  lastSeenAtMs: number | null;
}

export interface ConnectDevice {
  id: string;
  userId: string;
  name: string;
  platform: DevicePlatform;
  online: boolean;
  isActive: boolean;
  canPlayAudio: boolean;
  lastSeenAtMs: number;
  createdAtMs: number;
}

export interface QueueTrackItem {
  id: string;
  platformId: string;
  title: string;
  artist: string;
  album?: string;
  artUrl?: string;
  artCaption?: string;
  durationMs?: number;
  qualityFormat?: string;
  qualityBitrate?: number;
  /** Fallback availability value for clients without platform-scoped support. */
  unavailable?: boolean;
  /** Platforms on which playback is unavailable; `*` means all platforms. */
  unavailableOnPlatforms?: string[];
  unavailableReason?: string;
  /** Resolve availability, but do not play a Go+ preview stream. */
  skipPlaybackAttempt?: boolean;
  /** Optional platform-specific opaque metadata for reconstructing MediaItem */
  extras?: Record<string, unknown>;
}

export interface PlaybackSnapshot {
  activeDeviceId: string | null;
  playing: boolean;
  buffering?: boolean;
  /** Position at `serverTimestampMs` in milliseconds */
  positionMs: number;
  /** Server epoch ms when `positionMs` was measured (computed via NTP offset) */
  serverTimestampMs: number;
  /** When playback was last paused (server epoch ms), used for brief-pause heuristic */
  pausedAtServerMs: number | null;
  speed: number;
  volume: number;
  shuffle: boolean;
  repeatMode: RepeatMode;
  currentIndex: number;
  queueRev: number;
  currentTrack: QueueTrackItem | null;
}

export interface QueueSnapshot {
  queueRev: number;
  currentIndex: number;
  items: QueueTrackItem[];
}

export interface ServerPublicConfig {
  service: 'saturn-connect';
  setupRequired: boolean;
  localAuthEnabled: boolean;
  oidcEnabled: boolean;
  oidcDisplayName: string;
  trustedHeaderEnabled: boolean;
  pauseGraceWindowSec: number;
}

export interface AdminConfig {
  oidcEnabled: boolean;
  oidcDisplayName: string;
  oidcIssuerUrl: string;
  oidcClientId: string;
  oidcClientSecretSet: boolean;
  oidcScopes: string;
  oidcAdminGroup: string;
  trustedHeaderEnabled: boolean;
  trustedHeaderUser: string;
  trustedHeaderEmail: string;
  trustedHeaderName: string;
  trustedHeaderGroups: string;
  trustedHeaderAdminGroup: string;
  pauseGraceWindowSec: number;
}

// ============================================================================
// Sync Payloads (Per-user isolated; NEVER includes platform credentials)
// ============================================================================

export interface SyncSettingsPayload {
  rev: number;
  updatedAtMs: number;
  /** Portable settings JSON (platformConfigs, arl, LastFM/proxy secrets, local paths stripped) */
  data: Record<string, unknown>;
}

export interface HistoryEntry {
  platformId: string;
  trackId: string;
  playedAtMs: number;
  title: string;
  artist: string;
  album?: string;
  artUrl?: string;
  artCaption?: string;
  durationMs?: number;
}

export interface SearchHistoryEntry {
  type: 'track' | 'album' | 'artist' | 'playlist' | 'radio';
  platformId: string;
  itemId: string;
  data: Record<string, unknown>;
  updatedAtMs?: number;
}

export interface SyncPlaylist {
  id: string;
  title: string;
  description?: string;
  coverUrl?: string;
  keepOffline: boolean;
  updatedAtMs: number;
  deleted: boolean;
  tracks: QueueTrackItem[];
}

// ============================================================================
// WebSocket Protocol Messages (/api/connect/ws)
// ============================================================================

export type RemoteCommand =
  | { kind: 'play' }
  | { kind: 'pause' }
  | { kind: 'toggle_play_pause' }
  | { kind: 'next' }
  | { kind: 'previous' }
  | { kind: 'seek'; positionMs: number }
  | { kind: 'set_volume'; volume: number }
  | { kind: 'set_shuffle'; enabled: boolean }
  | { kind: 'set_repeat'; mode: RepeatMode }
  | { kind: 'jump_to_index'; index: number }
  | { kind: 'queue_add'; track: QueueTrackItem; playNext?: boolean }
  | { kind: 'queue_remove'; index: number }
  | { kind: 'queue_move'; oldIndex: number; newIndex: number }
  | { kind: 'transfer_here'; targetDeviceId: string; startPlaying?: boolean };

export type ClientWsMessage =
  | { type: 'clock_sync'; clientSendMs: number }
  | { type: 'playback_update'; snapshot: Omit<PlaybackSnapshot, 'activeDeviceId'> }
  | { type: 'queue_update'; queue: QueueSnapshot }
  | { type: 'command'; targetDeviceId?: string; command: RemoteCommand }
  | { type: 'transfer'; targetDeviceId: string; startPlaying?: boolean }
  | { type: 'claim_active'; startPlaying?: boolean };

export type ServerWsMessage =
  | {
      type: 'clock_sync_ack';
      clientSendMs: number;
      serverRecvMs: number;
      serverSendMs: number;
    }
  | {
      type: 'hello';
      serverNowMs: number;
      user: ConnectUser;
      deviceId: string;
      pauseGraceWindowSec: number;
      devices: ConnectDevice[];
      playback: PlaybackSnapshot;
      queue: QueueSnapshot;
    }
  | { type: 'devices_update'; devices: ConnectDevice[] }
  | { type: 'playback_state'; playback: PlaybackSnapshot }
  | { type: 'queue_state'; queue: QueueSnapshot }
  | {
      type: 'execute_command';
      fromDeviceId: string;
      command: RemoteCommand;
      serverNowMs: number;
    }
  | {
      type: 'transfer_receive';
      fromDeviceId: string;
      playback: PlaybackSnapshot;
      queue: QueueSnapshot;
      startPlaying: boolean;
      serverNowMs: number;
    }
  | { type: 'transfer_yield'; toDeviceId: string }
  | { type: 'sync_changed'; scope: 'settings' | 'history' | 'playlists'; updatedAtMs: number };
