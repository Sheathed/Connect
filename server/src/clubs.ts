import crypto from 'node:crypto';
import type { WebSocket } from 'ws';
import type {
  ClubChatMessage,
  ClubClientWsMessage,
  ClubInvitePermission,
  ClubMember,
  ClubRole,
  ClubServerWsMessage,
  ClubSongRequest,
  ClubState,
  ClubSummary,
  ConnectUser,
  PlaybackSnapshot,
  QueueSnapshot,
  QueueTrackItem,
} from '@saturn-connect/shared';

interface ClubClientConn {
  ws: WebSocket;
  member: ClubMember;
  handedOff?: boolean;
}

interface ActiveClub {
  code: string;
  name: string;
  hostUserId: string;
  hostMemberId: string;
  allowedPlatforms: string[];
  allowGuests: boolean;
  allowSongRequests: boolean;
  sharedPlayback: boolean;
  invitePermission: ClubInvitePermission;
  isPublic: boolean;
  password: string | null;
  includePasswordInDiscordInvite: boolean;
  maxMembers: number;
  clients: Map<string, ClubClientConn>; // memberId -> conn
  playback: PlaybackSnapshot;
  queue: QueueSnapshot;
  requests: ClubSongRequest[];
  chat: ClubChatMessage[];
  createdAtMs: number;
}

const MAX_CHAT_HISTORY = 120;
const MAX_SONG_REQUESTS = 100;
const MAX_CLUB_MEMBERS_CAP = 500; // sanity cap; 0 = unlimited

function defaultClubPlayback(): PlaybackSnapshot {
  return {
    activeDeviceId: null,
    playing: false,
    buffering: false,
    positionMs: 0,
    serverTimestampMs: Date.now(),
    pausedAtServerMs: null,
    speed: 1.0,
    volume: 1.0,
    shuffle: false,
    repeatMode: 'none',
    currentIndex: 0,
    queueRev: 0,
    currentTrack: null,
  };
}

function defaultClubQueue(): QueueSnapshot {
  return {
    queueRev: 0,
    currentIndex: 0,
    items: [],
  };
}

function randomClubCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

export interface CreateClubOptions {
  name: string;
  allowedPlatforms: string[];
  allowGuests: boolean;
  allowSongRequests: boolean;
  sharedPlayback?: boolean;
  invitePermission?: ClubInvitePermission;
  isPublic?: boolean;
  password?: string | null;
  includePasswordInDiscordInvite?: boolean;
  maxMembers?: number;
  hostDisplayName: string;
  hostAvatarUrl?: string | null;
  hostUser: ConnectUser;
}

export class ClubHub {
  private readonly clubs = new Map<string, ActiveClub>();

  createClub(opts: CreateClubOptions): { code: string; summary: ClubSummary } {
    let code = randomClubCode();
    while (this.clubs.has(code)) {
      code = randomClubCode();
    }
    const cleanPlatforms = Array.from(
      new Set(
        opts.allowedPlatforms
          .map((p) => p.trim().toLowerCase())
          .filter((p) => p.length > 0),
      ),
    );
    // 0 means unlimited members
    const rawMax = opts.maxMembers ?? 0;
    const clampedMax =
      rawMax <= 0 ? 0 : Math.max(2, Math.min(MAX_CLUB_MEMBERS_CAP, Math.round(rawMax)));
    const rawPassword = opts.password?.trim() ?? '';
    const cleanPassword = rawPassword.length > 0 ? rawPassword.slice(0, 64) : null;
    const club: ActiveClub = {
      code,
      name: opts.name.trim().slice(0, 64) || `${opts.hostDisplayName}'s Club`,
      hostUserId: opts.hostUser.id,
      hostMemberId: '',
      allowedPlatforms: cleanPlatforms.length > 0 ? cleanPlatforms : ['youtube_music'],
      allowGuests: opts.allowGuests,
      allowSongRequests: opts.allowSongRequests,
      sharedPlayback: opts.sharedPlayback === true,
      invitePermission:
        opts.invitePermission === 'host' || opts.invitePermission === 'djs'
          ? opts.invitePermission
          : 'everyone',
      isPublic: opts.isPublic !== false,
      password: cleanPassword,
      includePasswordInDiscordInvite: opts.includePasswordInDiscordInvite === true,
      maxMembers: clampedMax,
      clients: new Map(),
      playback: defaultClubPlayback(),
      queue: defaultClubQueue(),
      requests: [],
      chat: [],
      createdAtMs: Date.now(),
    };
    this.clubs.set(code, club);

    // Clean up abandoned clubs that never had anyone connect within 2 minutes.
    setTimeout(() => {
      const current = this.clubs.get(code);
      if (current && current.clients.size === 0) {
        this.clubs.delete(code);
      }
    }, 120_000);

    return { code, summary: this.toSummary(club) };
  }

  getClubSummary(code: string): ClubSummary | null {
    const club = this.clubs.get(code.trim().toUpperCase());
    if (!club) return null;
    return this.toSummary(club);
  }

  listPublicClubs(): ClubSummary[] {
    const out: ClubSummary[] = [];
    for (const club of this.clubs.values()) {
      if (club.clients.size > 0 && club.isPublic) {
        out.push(this.toSummary(club));
      }
    }
    return out;
  }

  private toSummary(club: ActiveClub): ClubSummary {
    const host = club.clients.get(club.hostMemberId)?.member;
    return {
      code: club.code,
      name: club.name,
      hostName: host?.displayName ?? 'Host',
      allowedPlatforms: [...club.allowedPlatforms],
      allowGuests: club.allowGuests,
      allowSongRequests: club.allowSongRequests,
      sharedPlayback: club.sharedPlayback,
      invitePermission: club.invitePermission,
      isPublic: club.isPublic,
      hasPassword: club.password !== null,
      memberCount: club.clients.size,
      maxMembers: club.maxMembers,
      currentTrack: club.playback.currentTrack,
      playing: club.playback.playing,
    };
  }

  private toState(club: ActiveClub, includeSecretPassword = false): ClubState {
    const members = Array.from(club.clients.values())
      .map((c) => c.member)
      .sort((a, b) => {
        const rank = (r: ClubRole) => (r === 'host' ? 0 : r === 'dj' ? 1 : 2);
        const diff = rank(a.role) - rank(b.role);
        return diff !== 0 ? diff : a.joinedAtMs - b.joinedAtMs;
      });
    return {
      code: club.code,
      name: club.name,
      hostMemberId: club.hostMemberId,
      allowedPlatforms: [...club.allowedPlatforms],
      allowGuests: club.allowGuests,
      allowSongRequests: club.allowSongRequests,
      sharedPlayback: club.sharedPlayback,
      invitePermission: club.invitePermission,
      isPublic: club.isPublic,
      hasPassword: club.password !== null,
      includePasswordInDiscordInvite: club.includePasswordInDiscordInvite,
      ...(includeSecretPassword ? { password: club.password } : {}),
      maxMembers: club.maxMembers,
      members,
      playback: club.playback,
      queue: club.queue,
      requests: [...club.requests],
      chat: [...club.chat],
      createdAtMs: club.createdAtMs,
    };
  }

  private canMemberInvite(club: ActiveClub, member: ClubMember): boolean {
    if (club.invitePermission === 'everyone') return true;
    if (club.invitePermission === 'djs') {
      return member.role === 'host' || member.role === 'dj';
    }
    return member.role === 'host';
  }

  private broadcastClubState(club: ActiveClub): void {
    const now = Date.now();
    for (const conn of club.clients.values()) {
      const canSeePassword =
        conn.member.role === 'host' ||
        conn.member.role === 'dj' ||
        (club.includePasswordInDiscordInvite &&
          this.canMemberInvite(club, conn.member));
      this.send(conn.ws, {
        type: 'club_state',
        club: this.toState(club, canSeePassword),
        serverNowMs: now,
      });
    }
  }

  private send(ws: WebSocket, msg: ClubServerWsMessage): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private broadcast(club: ActiveClub, msg: ClubServerWsMessage, excludeMemberId?: string): void {
    const raw = JSON.stringify(msg);
    for (const [id, conn] of club.clients) {
      if (excludeMemberId && id === excludeMemberId) continue;
      if (conn.ws.readyState === conn.ws.OPEN) {
        conn.ws.send(raw);
      }
    }
  }

  private pushSystemMessage(club: ActiveClub, text: string): void {
    const msg: ClubChatMessage = {
      id: crypto.randomUUID(),
      senderId: 'system',
      senderName: 'Club',
      senderAvatarUrl: null,
      senderRole: 'host',
      text,
      system: true,
      timestampMs: Date.now(),
    };
    club.chat.push(msg);
    if (club.chat.length > MAX_CHAT_HISTORY) {
      club.chat.splice(0, club.chat.length - MAX_CHAT_HISTORY);
    }
    this.broadcast(club, { type: 'club_chat_message', message: msg });
  }

  private uniqueDisplayName(
    club: ActiveClub,
    desired: string,
    excludeMemberId?: string,
    alsoExcludeMemberId?: string,
  ): string {
    const base = desired.trim().slice(0, 36) || 'Guest';
    const taken = new Set<string>();
    for (const [id, conn] of club.clients) {
      if (excludeMemberId && id === excludeMemberId) continue;
      if (alsoExcludeMemberId && id === alsoExcludeMemberId) continue;
      taken.add(conn.member.displayName.trim().toLowerCase());
    }
    if (!taken.has(base.toLowerCase())) return base;
    let suffix = 2;
    while (taken.has(`${base} ${suffix}`.toLowerCase())) {
      suffix++;
    }
    return `${base} ${suffix}`.slice(0, 40);
  }

  private isDjOrHost(club: ActiveClub, memberId: string): boolean {
    const m = club.clients.get(memberId)?.member;
    return m?.role === 'host' || m?.role === 'dj';
  }

  private canControlPlayback(club: ActiveClub, memberId: string): boolean {
    return club.sharedPlayback || this.isDjOrHost(club, memberId);
  }

  private isTrackAllowed(club: ActiveClub, track: QueueTrackItem): boolean {
    const pid = track.platformId?.trim().toLowerCase();
    if (!pid) return false;
    return club.allowedPlatforms.includes(pid);
  }

  handleConnection(
    ws: WebSocket,
    params: {
      code: string;
      user: ConnectUser | null;
      deviceId?: string | null;
      displayName: string;
      avatarUrl?: string | null;
      password?: string | null;
      takeoverMemberId?: string | null;
    },
  ): void {
    const code = params.code.trim().toUpperCase();
    const club = this.clubs.get(code);
    if (!club) {
      this.send(ws, { type: 'club_error', message: 'Club not found or has ended.' });
      ws.close(4404, 'Club not found');
      return;
    }

    if (!params.user && !club.allowGuests) {
      this.send(ws, {
        type: 'club_error',
        message: 'This club only allows members signed into Saturn Connect.',
      });
      ws.close(4403, 'Guests not allowed');
      return;
    }

    // Use a per-device / per-session memberId so joining from a second device
    // on the same Saturn Connect account never kicks the host's first device.
    const memberId = params.deviceId
      ? `d_${params.deviceId}`
      : params.user
        ? `u_${params.user.id}_${crypto.randomUUID().slice(0, 6)}`
        : `g_${crypto.randomUUID().slice(0, 8)}`;

    const existing = club.clients.get(memberId);
    const rawTakeover = params.takeoverMemberId
      ? club.clients.get(params.takeoverMemberId)
      : undefined;
    const isValidTakeover =
      rawTakeover !== undefined &&
      rawTakeover.member.id !== memberId &&
      ((params.user?.id != null &&
        rawTakeover.member.userId === params.user.id) ||
        (rawTakeover.member.isGuestAccount &&
          (club.password === null ||
            (params.password?.trim() ?? '') === club.password)));
    const takeoverTarget = isValidTakeover ? rawTakeover : undefined;

    if (
      club.maxMembers > 0 &&
      club.clients.size >= club.maxMembers &&
      !existing &&
      !takeoverTarget
    ) {
      this.send(ws, { type: 'club_error', message: 'This club is full.' });
      ws.close(4403, 'Club full');
      return;
    }

    const hasActiveHost =
      club.hostMemberId.length > 0 && club.clients.has(club.hostMemberId);
    const isHost =
      takeoverTarget?.member.role === 'host' ||
      memberId === club.hostMemberId ||
      (!hasActiveHost &&
        (club.clients.size === 0 || params.user?.id === club.hostUserId));
    if (club.password !== null && !isHost && !existing && !takeoverTarget) {
      const provided = params.password?.trim() ?? '';
      if (provided !== club.password) {
        this.send(ws, {
          type: 'club_error',
          message: provided ? 'Incorrect club password.' : 'This club requires a password.',
        });
        ws.close(4403, 'Invalid club password');
        return;
      }
    }
    if (isHost) {
      club.hostMemberId = memberId;
    }

    const preservedRole: ClubRole = isHost
      ? 'host'
      : takeoverTarget?.member.role === 'dj'
        ? 'dj'
        : existing?.member.role === 'dj'
          ? 'dj'
          : 'guest';
    if (takeoverTarget) {
      takeoverTarget.handedOff = true;
      if (takeoverTarget.member.role === 'host') {
        takeoverTarget.member.role = 'guest';
      }
    }
    if (existing && existing.ws !== ws) {
      try {
        existing.ws.close(4000, 'Reconnected from same device');
      } catch {}
    }

    const rawName = (
      params.displayName.trim() ||
      takeoverTarget?.member.displayName ||
      params.user?.displayName ||
      'Guest'
    ).slice(0, 40);
    const member: ClubMember = {
      id: memberId,
      userId: params.user?.id ?? null,
      displayName: this.uniqueDisplayName(
        club,
        rawName,
        memberId,
        takeoverTarget?.member.id,
      ),
      avatarUrl:
        params.avatarUrl?.trim() || takeoverTarget?.member.avatarUrl || null,
      role: preservedRole,
      isGuestAccount: params.user === null,
      joinedAtMs:
        takeoverTarget?.member.joinedAtMs ??
        existing?.member.joinedAtMs ??
        Date.now(),
    };

    club.clients.set(memberId, { ws, member });

    const canSeePassword =
      member.role === 'host' ||
      member.role === 'dj' ||
      (club.includePasswordInDiscordInvite && this.canMemberInvite(club, member));
    this.send(ws, {
      type: 'club_hello',
      serverNowMs: Date.now(),
      selfMemberId: memberId,
      club: this.toState(club, canSeePassword),
    });

    this.broadcast(
      club,
      {
        type: 'club_members_update',
        members: this.toState(club).members,
        hostMemberId: club.hostMemberId,
      },
      memberId,
    );

    if (!existing && !takeoverTarget) {
      this.pushSystemMessage(club, `${member.displayName} joined the club`);
    }

    ws.on('message', (data) => {
      let msg: ClubClientWsMessage;
      try {
        msg = JSON.parse(String(data)) as ClubClientWsMessage;
      } catch {
        return;
      }
      this.handleMessage(club, memberId, msg);
    });

    ws.on('close', () => {
      const current = club.clients.get(memberId);
      if (!current || current.ws !== ws) return;
      club.clients.delete(memberId);

      if (club.clients.size === 0) {
        this.clubs.delete(club.code);
        return;
      }

      if (current.handedOff) {
        this.broadcast(club, {
          type: 'club_members_update',
          members: this.toState(club).members,
          hostMemberId: club.hostMemberId,
        });
        return;
      }

      if (club.hostMemberId === memberId) {
        // Promote the earliest DJ, or otherwise the earliest remaining member, to Host
        const remaining = Array.from(club.clients.values()).sort((a, b) => {
          const rank = (r: ClubRole) => (r === 'dj' ? 0 : 1);
          const diff = rank(a.member.role) - rank(b.member.role);
          return diff !== 0 ? diff : a.member.joinedAtMs - b.member.joinedAtMs;
        });
        const nextHost = remaining[0];
        if (nextHost) {
          nextHost.member.role = 'host';
          club.hostMemberId = nextHost.member.id;
          this.pushSystemMessage(
            club,
            `${member.displayName} left. ${nextHost.member.displayName} is now the host`,
          );
        }
      } else {
        this.pushSystemMessage(club, `${member.displayName} left the club`);
      }

      this.broadcast(club, {
        type: 'club_members_update',
        members: this.toState(club).members,
        hostMemberId: club.hostMemberId,
      });
    });
  }

  private handleMessage(club: ActiveClub, memberId: string, msg: ClubClientWsMessage): void {
    const sender = club.clients.get(memberId);
    if (!sender) return;

    switch (msg.type) {
      case 'clock_sync': {
        const recvMs = Date.now();
        this.send(sender.ws, {
          type: 'clock_sync_ack',
          clientSendMs: msg.clientSendMs,
          serverRecvMs: recvMs,
          serverSendMs: Date.now(),
        });
        break;
      }

      case 'club_playback_update': {
        if (!this.canControlPlayback(club, memberId)) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'Only the host or a DJ can control club playback.',
          });
          return;
        }
        const track = msg.snapshot.currentTrack;
        if (track && !this.isTrackAllowed(club, track)) {
          this.send(sender.ws, {
            type: 'club_error',
            message: `Platform "${track.platformId}" is not enabled in this club.`,
          });
          return;
        }
        const now = Date.now();
        club.playback = {
          ...msg.snapshot,
          activeDeviceId: memberId,
          serverTimestampMs:
            msg.snapshot.serverTimestampMs > 0 ? msg.snapshot.serverTimestampMs : now,
        };
        this.broadcast(
          club,
          {
            type: 'club_playback_state',
            playback: club.playback,
            fromMemberId: memberId,
            serverNowMs: now,
          },
          memberId,
        );
        break;
      }

      case 'club_queue_update': {
        if (!this.canControlPlayback(club, memberId)) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'Only the host or a DJ can modify the club queue.',
          });
          return;
        }
        const prevRev = club.queue.queueRev;
        const prevIds = new Set(club.queue.items.map((t) => `${t.platformId}:${t.id}`));
        const filteredItems = msg.queue.items.filter((t) => this.isTrackAllowed(club, t));
        // Ignore transient empty-queue wipes when a client is mid-transition.
        if (filteredItems.length === 0 && club.queue.items.length > 0) {
          break;
        }
        const added = filteredItems.filter((t) => !prevIds.has(`${t.platformId}:${t.id}`));
        const nextIdx =
          filteredItems.length > 0
            ? Math.max(0, Math.min(msg.queue.currentIndex, filteredItems.length - 1))
            : 0;
        club.queue = {
          queueRev: club.queue.queueRev + 1,
          currentIndex: nextIdx,
          items: filteredItems,
        };
        this.broadcast(
          club,
          {
            type: 'club_queue_state',
            queue: club.queue,
            fromMemberId: memberId,
            serverNowMs: Date.now(),
          },
          memberId,
        );
        const customAnnouncement = msg.announcement?.trim();
        if (customAnnouncement) {
          this.pushSystemMessage(
            club,
            `${sender.member.displayName} queued ${customAnnouncement.slice(0, 160)}`,
          );
        } else if (prevRev > 0 && added.length > 0) {
          if (added.length === 1) {
            const t = added[0]!;
            const artistPart = t.artist ? ` by ${t.artist}` : '';
            this.pushSystemMessage(
              club,
              `${sender.member.displayName} queued "${t.title}"${artistPart}`,
            );
          } else if (added.length <= 3) {
            const titles = added.map((t) => `"${t.title}"`).join(', ');
            this.pushSystemMessage(
              club,
              `${sender.member.displayName} queued ${titles}`,
            );
          } else {
            this.pushSystemMessage(
              club,
              `${sender.member.displayName} queued ${added.length} tracks`,
            );
          }
        }
        break;
      }

      case 'club_chat_send': {
        const text = (msg.text ?? '').trim().slice(0, 500);
        if (!text) return;
        const chatMsg: ClubChatMessage = {
          id: crypto.randomUUID(),
          senderId: sender.member.id,
          senderName: sender.member.displayName,
          senderAvatarUrl: sender.member.avatarUrl,
          senderRole: sender.member.role,
          text,
          timestampMs: Date.now(),
        };
        club.chat.push(chatMsg);
        if (club.chat.length > MAX_CHAT_HISTORY) {
          club.chat.splice(0, club.chat.length - MAX_CHAT_HISTORY);
        }
        this.broadcast(club, { type: 'club_chat_message', message: chatMsg });
        break;
      }

      case 'club_request_song': {
        if (!club.allowSongRequests && !this.isDjOrHost(club, memberId)) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'Song requests are currently disabled in this club.',
          });
          return;
        }
        if (!this.isTrackAllowed(club, msg.track)) {
          this.send(sender.ws, {
            type: 'club_error',
            message: `This club only allows tracks from: ${club.allowedPlatforms.join(', ')}.`,
          });
          return;
        }
        if (club.requests.length >= MAX_SONG_REQUESTS) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'The song request queue is full.',
          });
          return;
        }
        const alreadyInQueue =
          club.playback.currentTrack?.id === msg.track.id ||
          club.queue.items.some((t) => t.id === msg.track.id);
        if (alreadyInQueue) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'That song is already in the club queue.',
          });
          return;
        }
        if (club.requests.some((r) => r.track.id === msg.track.id)) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'That song has already been requested.',
          });
          return;
        }
        const req: ClubSongRequest = {
          id: crypto.randomUUID(),
          track: msg.track,
          requestedById: sender.member.id,
          requestedByName: sender.member.displayName,
          requestedByAvatarUrl: sender.member.avatarUrl,
          createdAtMs: Date.now(),
        };
        club.requests.push(req);
        this.broadcast(club, { type: 'club_requests_update', requests: [...club.requests] });
        this.pushSystemMessage(
          club,
          `${sender.member.displayName} requested "${msg.track.title}" by ${msg.track.artist}`,
        );
        break;
      }

      case 'club_request_batch': {
        if (!club.allowSongRequests && !this.isDjOrHost(club, memberId)) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'Song requests are currently disabled in this club.',
          });
          return;
        }
        const incoming = Array.isArray(msg.tracks) ? msg.tracks : [];
        if (incoming.length === 0) return;
        const remaining = MAX_SONG_REQUESTS - club.requests.length;
        if (remaining <= 0) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'The song request queue is full.',
          });
          return;
        }
        const existingQueueIds = new Set<string>(
          club.queue.items.map((t) => t.id),
        );
        if (club.playback.currentTrack?.id) {
          existingQueueIds.add(club.playback.currentTrack.id);
        }
        const existingRequestIds = new Set<string>(
          club.requests.map((r) => r.track.id),
        );
        const batchId = crypto.randomUUID().slice(0, 8);
        const batchTitle = msg.collectionTitle?.trim().slice(0, 120) || undefined;
        let addedCount = 0;
        for (const track of incoming) {
          if (addedCount >= remaining) break;
          if (!track?.id || !this.isTrackAllowed(club, track)) continue;
          if (existingQueueIds.has(track.id) || existingRequestIds.has(track.id)) {
            continue;
          }
          existingRequestIds.add(track.id);
          club.requests.push({
            id: crypto.randomUUID(),
            track,
            requestedById: sender.member.id,
            requestedByName: sender.member.displayName,
            requestedByAvatarUrl: sender.member.avatarUrl,
            createdAtMs: Date.now(),
            batchId,
            batchTitle,
          });
          addedCount++;
        }
        if (addedCount === 0) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'All tracks from this collection are already queued, requested, or on a disallowed platform.',
          });
          return;
        }
        this.broadcast(club, { type: 'club_requests_update', requests: [...club.requests] });
        const label = msg.collectionTitle?.trim();
        this.pushSystemMessage(
          club,
          label
            ? `${sender.member.displayName} requested ${label.slice(0, 120)} (${addedCount} ${addedCount === 1 ? 'track' : 'tracks'})`
            : `${sender.member.displayName} requested ${addedCount} ${addedCount === 1 ? 'track' : 'tracks'}`,
        );
        break;
      }

      case 'club_request_resolve': {
        if (!this.canControlPlayback(club, memberId)) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'Only the host or a DJ can manage song requests.',
          });
          return;
        }
        const idx = club.requests.findIndex((r) => r.id === msg.requestId);
        if (idx === -1) return;
        const [removed] = club.requests.splice(idx, 1);
        if (!removed) return;

        if (msg.action === 'approve_append' || msg.action === 'approve_next') {
          const items = [...club.queue.items];
          let activeIdx = club.queue.currentIndex;
          const activeTrackId = club.playback.currentTrack?.id;
          if (activeTrackId) {
            const foundIdx = items.findIndex((t) => t.id === activeTrackId);
            if (foundIdx !== -1) activeIdx = foundIdx;
          }
          if (msg.action === 'approve_next' && items.length > 0) {
            const safeActive = Math.max(0, Math.min(activeIdx, items.length - 1));
            const insertAt = Math.min(safeActive + 1, items.length);
            items.splice(insertAt, 0, removed.track);
          } else {
            items.push(removed.track);
          }
          club.queue = {
            queueRev: club.queue.queueRev + 1,
            currentIndex: items.length > 0 ? Math.max(0, Math.min(activeIdx, items.length - 1)) : 0,
            items,
          };
          this.broadcast(club, {
            type: 'club_queue_state',
            queue: club.queue,
            fromMemberId: 'system',
            serverNowMs: Date.now(),
          });
          this.pushSystemMessage(
            club,
            `${sender.member.displayName} queued "${removed.track.title}" (requested by ${removed.requestedByName})`,
          );
        }
        this.broadcast(club, { type: 'club_requests_update', requests: [...club.requests] });
        break;
      }

      case 'club_request_resolve_batch': {
        if (!this.canControlPlayback(club, memberId)) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'Only the host or a DJ can manage song requests.',
          });
          return;
        }
        const idSet = new Set(
          Array.isArray(msg.requestIds)
            ? msg.requestIds.map((id) => String(id))
            : [],
        );
        if (idSet.size === 0) return;

        const matched: ClubSongRequest[] = [];
        const remaining: ClubSongRequest[] = [];
        for (const req of club.requests) {
          if (idSet.has(req.id)) {
            matched.push(req);
          } else {
            remaining.push(req);
          }
        }
        if (matched.length === 0) return;
        club.requests = remaining;

        if (msg.action === 'approve_append' || msg.action === 'approve_next') {
          const items = [...club.queue.items];
          let activeIdx = club.queue.currentIndex;
          const activeTrackId = club.playback.currentTrack?.id;
          if (activeTrackId) {
            const foundIdx = items.findIndex((t) => t.id === activeTrackId);
            if (foundIdx !== -1) activeIdx = foundIdx;
          }
          const tracksToAdd = matched.map((r) => r.track);
          if (msg.action === 'approve_next' && items.length > 0) {
            const safeActive = Math.max(0, Math.min(activeIdx, items.length - 1));
            const insertAt = Math.min(safeActive + 1, items.length);
            items.splice(insertAt, 0, ...tracksToAdd);
          } else {
            items.push(...tracksToAdd);
          }
          club.queue = {
            queueRev: club.queue.queueRev + 1,
            currentIndex:
              items.length > 0 ? Math.max(0, Math.min(activeIdx, items.length - 1)) : 0,
            items,
          };
          this.broadcast(club, {
            type: 'club_queue_state',
            queue: club.queue,
            fromMemberId: 'system',
            serverNowMs: Date.now(),
          });
          const batchLabel =
            matched.find((r) => r.batchTitle)?.batchTitle ||
            matched.find((r) => r.track.album)?.track.album;
          const requester = matched[0]?.requestedByName ?? 'Guest';
          this.pushSystemMessage(
            club,
            batchLabel
              ? `${sender.member.displayName} queued ${batchLabel} (${matched.length} ${matched.length === 1 ? 'track' : 'tracks'}, requested by ${requester})`
              : `${sender.member.displayName} queued ${matched.length} ${matched.length === 1 ? 'track' : 'tracks'} (requested by ${requester})`,
          );
        }
        this.broadcast(club, { type: 'club_requests_update', requests: [...club.requests] });
        break;
      }

      case 'club_set_role': {
        if (club.hostMemberId !== memberId) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'Only the host can promote or demote DJs.',
          });
          return;
        }
        if (msg.targetMemberId === club.hostMemberId) return;
        const target = club.clients.get(msg.targetMemberId);
        if (!target) return;
        target.member.role = msg.role;
        this.broadcast(club, {
          type: 'club_members_update',
          members: this.toState(club).members,
          hostMemberId: club.hostMemberId,
        });
        this.broadcastClubState(club);
        this.pushSystemMessage(
          club,
          msg.role === 'dj'
            ? `${target.member.displayName} is now a DJ`
            : `${target.member.displayName} is no longer a DJ`,
        );
        break;
      }

      case 'club_kick': {
        if (club.hostMemberId !== memberId) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'Only the host can kick members.',
          });
          return;
        }
        if (msg.targetMemberId === club.hostMemberId) return;
        const target = club.clients.get(msg.targetMemberId);
        if (!target) return;
        this.send(target.ws, {
          type: 'club_closed',
          reason: 'You were removed from the club by the host.',
        });
        try {
          target.ws.close(4403, 'Kicked');
        } catch {}
        break;
      }

      case 'club_update_profile': {
        if (msg.displayName && msg.displayName.trim()) {
          sender.member.displayName = this.uniqueDisplayName(
            club,
            msg.displayName.trim(),
            memberId,
          );
        }
        if (msg.avatarUrl !== undefined) {
          sender.member.avatarUrl = msg.avatarUrl?.trim() || null;
        }
        this.broadcast(club, {
          type: 'club_members_update',
          members: this.toState(club).members,
          hostMemberId: club.hostMemberId,
        });
        break;
      }

      case 'club_update_settings': {
        if (!this.isDjOrHost(club, memberId)) {
          this.send(sender.ws, {
            type: 'club_error',
            message: 'Only the host or a DJ can change club settings.',
          });
          return;
        }
        if (msg.name && msg.name.trim()) {
          club.name = msg.name.trim().slice(0, 64);
        }
        if (typeof msg.allowGuests === 'boolean') {
          club.allowGuests = msg.allowGuests;
        }
        if (typeof msg.allowSongRequests === 'boolean') {
          club.allowSongRequests = msg.allowSongRequests;
        }
        if (typeof msg.sharedPlayback === 'boolean') {
          club.sharedPlayback = msg.sharedPlayback;
        }
        if (
          msg.invitePermission === 'everyone' ||
          msg.invitePermission === 'djs' ||
          msg.invitePermission === 'host'
        ) {
          club.invitePermission = msg.invitePermission;
        }
        if (typeof msg.isPublic === 'boolean') {
          club.isPublic = msg.isPublic;
        }
        if (msg.password !== undefined) {
          const cleaned = msg.password?.trim() ?? '';
          club.password = cleaned.length > 0 ? cleaned.slice(0, 64) : null;
        }
        if (typeof msg.includePasswordInDiscordInvite === 'boolean') {
          club.includePasswordInDiscordInvite = msg.includePasswordInDiscordInvite;
        }
        if (typeof msg.maxMembers === 'number' && Number.isFinite(msg.maxMembers)) {
          club.maxMembers =
            msg.maxMembers <= 0
              ? 0
              : Math.max(
                  Math.max(2, club.clients.size),
                  Math.min(MAX_CLUB_MEMBERS_CAP, Math.round(msg.maxMembers)),
                );
        }
        this.broadcastClubState(club);
        break;
      }

      case 'club_close': {
        if (club.hostMemberId !== memberId) return;
        this.broadcast(club, {
          type: 'club_closed',
          reason: 'The host ended the club.',
        });
        for (const conn of club.clients.values()) {
          try {
            conn.ws.close(1000, 'Club closed');
          } catch {}
        }
        this.clubs.delete(club.code);
        break;
      }
    }
  }
}
