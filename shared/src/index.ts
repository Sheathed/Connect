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

export const CONNECT_SERVER_VERSION = '0.2.0';
export const CONNECT_PROTOCOL_VERSION = 2;
export const CONNECT_MIN_CLIENT_PROTOCOL_VERSION = 1;

export interface ServerCapabilities {
  settingsSync: boolean;
  historySync: boolean;
  playlistsSync: boolean;
  accountSync: boolean;
  clubs: boolean;
  oidc: boolean;
}

export interface ServerPublicConfig {
  service: 'saturn-connect';
  serverVersion?: string;
  protocolVersion?: number;
  minClientProtocolVersion?: number;
  capabilities?: ServerCapabilities;
  setupRequired: boolean;
  localAuthEnabled: boolean;
  oidcEnabled: boolean;
  oidcDisplayName: string;
  trustedHeaderEnabled: boolean;
  pauseGraceWindowSec: number;
  clubsEnabled: boolean;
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
  clubsEnabled: boolean;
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
  | { type: 'claim_active'; startPlaying?: boolean }
  | { type: 'club_presence'; club: ClubHandoffInfo | null }
  | { type: 'club_transfer_complete'; fromDeviceId: string; code: string };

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
      serverVersion?: string;
      protocolVersion?: number;
      minClientProtocolVersion?: number;
      capabilities?: ServerCapabilities;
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
  | {
      type: 'club_transfer_receive';
      fromDeviceId: string;
      club: ClubHandoffInfo;
      serverNowMs: number;
    }
  | { type: 'club_transfer_yield'; toDeviceId: string; code: string }
  | { type: 'sync_changed'; scope: 'settings' | 'history' | 'playlists' | 'accounts'; updatedAtMs: number };

// ============================================================================
// Listen Together / Clubs Protocol (/api/clubs/* & /api/clubs/ws)
// ============================================================================

export type ClubRole = 'host' | 'dj' | 'guest';
export type ClubInvitePermission = 'everyone' | 'djs' | 'host';

export interface ClubHandoffInfo {
  serverUrl: string;
  code: string;
  name: string;
  role: ClubRole;
  displayName: string;
  avatarUrl?: string | null;
  password?: string | null;
  allowedPlatforms: string[];
  fromMemberId?: string | null;
}

export interface ClubMember {
  id: string;
  userId?: string | null;
  displayName: string;
  avatarUrl?: string | null;
  role: ClubRole;
  isGuestAccount: boolean;
  joinedAtMs: number;
}

export interface ClubChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  senderAvatarUrl?: string | null;
  senderRole: ClubRole;
  text: string;
  system?: boolean;
  timestampMs: number;
}

export interface ClubSongRequest {
  id: string;
  track: QueueTrackItem;
  requestedById: string;
  requestedByName: string;
  requestedByAvatarUrl?: string | null;
  createdAtMs: number;
  batchId?: string;
  batchTitle?: string;
}

export interface ClubSummary {
  code: string;
  name: string;
  hostName: string;
  allowedPlatforms: string[];
  allowGuests: boolean;
  allowSongRequests: boolean;
  sharedPlayback: boolean;
  invitePermission: ClubInvitePermission;
  isPublic: boolean;
  hasPassword: boolean;
  memberCount: number;
  maxMembers: number;
  currentTrack: QueueTrackItem | null;
  playing: boolean;
}

export interface ClubState {
  code: string;
  name: string;
  hostMemberId: string;
  allowedPlatforms: string[];
  allowGuests: boolean;
  allowSongRequests: boolean;
  sharedPlayback: boolean;
  invitePermission: ClubInvitePermission;
  isPublic: boolean;
  hasPassword: boolean;
  includePasswordInDiscordInvite: boolean;
  password?: string | null;
  maxMembers: number;
  members: ClubMember[];
  playback: PlaybackSnapshot;
  queue: QueueSnapshot;
  requests: ClubSongRequest[];
  chat: ClubChatMessage[];
  createdAtMs: number;
}

export type ClubClientWsMessage =
  | { type: 'clock_sync'; clientSendMs: number }
  | { type: 'club_playback_update'; snapshot: Omit<PlaybackSnapshot, 'activeDeviceId'> }
  | { type: 'club_queue_update'; queue: QueueSnapshot; announcement?: string }
  | { type: 'club_chat_send'; text: string }
  | { type: 'club_request_song'; track: QueueTrackItem }
  | { type: 'club_request_batch'; tracks: QueueTrackItem[]; collectionTitle?: string }
  | {
      type: 'club_request_resolve';
      requestId: string;
      action: 'approve_append' | 'approve_next' | 'reject';
    }
  | {
      type: 'club_request_resolve_batch';
      requestIds: string[];
      action: 'approve_append' | 'approve_next' | 'reject';
    }
  | { type: 'club_set_role'; targetMemberId: string; role: 'dj' | 'guest' }
  | { type: 'club_kick'; targetMemberId: string }
  | { type: 'club_update_profile'; displayName?: string; avatarUrl?: string | null }
  | {
      type: 'club_update_settings';
      name?: string;
      allowGuests?: boolean;
      allowSongRequests?: boolean;
      sharedPlayback?: boolean;
      invitePermission?: ClubInvitePermission;
      isPublic?: boolean;
      password?: string | null;
      includePasswordInDiscordInvite?: boolean;
      maxMembers?: number;
    }
  | { type: 'club_close' };

export type ClubServerWsMessage =
  | {
      type: 'clock_sync_ack';
      clientSendMs: number;
      serverRecvMs: number;
      serverSendMs: number;
    }
  | {
      type: 'club_hello';
      serverNowMs: number;
      selfMemberId: string;
      club: ClubState;
    }
  | { type: 'club_state'; club: ClubState; serverNowMs: number }
  | { type: 'club_playback_state'; playback: PlaybackSnapshot; fromMemberId: string; serverNowMs: number }
  | { type: 'club_queue_state'; queue: QueueSnapshot; fromMemberId: string; serverNowMs: number }
  | { type: 'club_chat_message'; message: ClubChatMessage }
  | { type: 'club_requests_update'; requests: ClubSongRequest[] }
  | { type: 'club_members_update'; members: ClubMember[]; hostMemberId: string }
  | { type: 'club_closed'; reason: string }
  | { type: 'club_error'; message: string };
