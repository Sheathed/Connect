import type { WebSocket } from 'ws';
import {
  CONNECT_MIN_CLIENT_PROTOCOL_VERSION,
  CONNECT_PROTOCOL_VERSION,
  CONNECT_SERVER_VERSION,
  type ClientWsMessage,
  type ClubHandoffInfo,
  type ConnectDevice,
  type ConnectUser,
  type DevicePlatform,
  type PlaybackSnapshot,
  type QueueSnapshot,
  type RemoteCommand,
  type ServerCapabilities,
  type ServerWsMessage,
} from '@saturn-connect/shared';
import type { ConnectDatabase, DbDeviceRow } from './db.js';

interface ConnectedClient {
  ws: WebSocket;
  user: ConnectUser;
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  canPlayAudio: boolean;
  clubHandoff?: ClubHandoffInfo | null;
}

interface UserSessionState {
  clients: Map<string, ConnectedClient>; // deviceId -> client
  playback: PlaybackSnapshot;
  queue: QueueSnapshot;
}

function defaultPlayback(): PlaybackSnapshot {
  return {
    activeDeviceId: null,
    playing: false,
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

function defaultQueue(): QueueSnapshot {
  return {
    queueRev: 0,
    currentIndex: 0,
    items: [],
  };
}

export class ConnectHub {
  private readonly users = new Map<string, UserSessionState>();

  constructor(private readonly database: ConnectDatabase) {}

  private getOrCreateState(userId: string): UserSessionState {
    let state = this.users.get(userId);
    if (!state) {
      state = {
        clients: new Map(),
        playback: defaultPlayback(),
        queue: defaultQueue(),
      };
      this.users.set(userId, state);
    }
    return state;
  }

  private send(ws: WebSocket, msg: ServerWsMessage): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private broadcast(userId: string, msg: ServerWsMessage, excludeDeviceId?: string): void {
    const state = this.users.get(userId);
    if (!state) return;
    const raw = JSON.stringify(msg);
    for (const [devId, client] of state.clients) {
      if (excludeDeviceId && devId === excludeDeviceId) continue;
      if (client.ws.readyState === client.ws.OPEN) {
        client.ws.send(raw);
      }
    }
  }

  listUserDevices(userId: string): ConnectDevice[] {
    const rows = this.database.db
      .prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY last_seen_at_ms DESC')
      .all(userId) as unknown as DbDeviceRow[];
    const state = this.users.get(userId);
    const activeId = state?.playback.activeDeviceId ?? null;
    const result: ConnectDevice[] = rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      name: r.name,
      platform: r.platform as DevicePlatform,
      online: state?.clients.has(r.id) ?? false,
      isActive: activeId === r.id,
      canPlayAudio: r.can_play_audio !== 0,
      lastSeenAtMs: r.last_seen_at_ms,
      createdAtMs: r.created_at_ms,
    }));

    // Include transient browser controller sessions not persisted in `devices`
    if (state) {
      for (const [devId, client] of state.clients) {
        if (!result.some((d) => d.id === devId)) {
          result.push({
            id: devId,
            userId,
            name: client.deviceName,
            platform: client.platform,
            online: true,
            isActive: activeId === devId,
            canPlayAudio: client.canPlayAudio,
            lastSeenAtMs: Date.now(),
            createdAtMs: Date.now(),
          });
        }
      }
    }
    return result;
  }

  disconnectDevice(userId: string, deviceId: string): void {
    const state = this.users.get(userId);
    const existing = state?.clients.get(deviceId);
    if (existing) {
      try {
        existing.ws.close(4001, 'Device revoked');
      } catch {}
    }
  }

  disconnectUser(userId: string, reason = 'Account session revoked'): void {
    const state = this.users.get(userId);
    if (!state) return;
    for (const client of state.clients.values()) {
      try {
        client.ws.close(4003, reason);
      } catch {}
    }
  }

  notifySyncChanged(
    userId: string,
    scope: 'settings' | 'history' | 'playlists' | 'accounts',
    update?: { rev: number; data: Record<string, unknown> },
  ): void {
    this.broadcast(userId, {
      type: 'sync_changed',
      scope,
      updatedAtMs: Date.now(),
      ...(update ?? {}),
    });
  }

  handleConnection(
    ws: WebSocket,
    params: {
      user: ConnectUser;
      deviceId: string;
      deviceName: string;
      platform: DevicePlatform;
      canPlayAudio: boolean;
    },
  ): void {
    const { user, deviceId, deviceName, platform, canPlayAudio } = params;
    const state = this.getOrCreateState(user.id);

    // Replace any stale socket for the same deviceId
    const prev = state.clients.get(deviceId);
    if (prev && prev.ws !== ws) {
      try {
        prev.ws.close(4000, 'Replaced by newer connection');
      } catch {}
    }

    const client: ConnectedClient = {
      ws,
      user,
      deviceId,
      deviceName,
      platform,
      canPlayAudio,
    };
    state.clients.set(deviceId, client);

    const cfg = this.database.getConfig();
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

    this.send(ws, {
      type: 'hello',
      serverNowMs: Date.now(),
      serverVersion: CONNECT_SERVER_VERSION,
      protocolVersion: CONNECT_PROTOCOL_VERSION,
      minClientProtocolVersion: CONNECT_MIN_CLIENT_PROTOCOL_VERSION,
      capabilities,
      user,
      deviceId,
      pauseGraceWindowSec: cfg.pauseGraceWindowSec,
      devices: this.listUserDevices(user.id),
      playback: state.playback,
      queue: state.queue,
    });

    this.broadcast(
      user.id,
      { type: 'devices_update', devices: this.listUserDevices(user.id) },
      deviceId,
    );

    ws.on('message', (rawData) => {
      let msg: ClientWsMessage;
      try {
        msg = JSON.parse(rawData.toString()) as ClientWsMessage;
      } catch {
        return;
      }
      this.handleMessage(state, client, msg);
    });

    ws.on('close', () => {
      if (state.clients.get(deviceId)?.ws === ws) {
        state.clients.delete(deviceId);
        // If the active playback device went offline while playing, mark it paused
        if (state.playback.activeDeviceId === deviceId && state.playback.playing) {
          const now = Date.now();
          state.playback = {
            ...state.playback,
            playing: false,
            pausedAtServerMs: now,
            serverTimestampMs: now,
          };
          this.broadcast(user.id, { type: 'playback_state', playback: state.playback });
        }
        this.broadcast(user.id, {
          type: 'devices_update',
          devices: this.listUserDevices(user.id),
        });
      }
    });
  }

  private handleMessage(
    state: UserSessionState,
    client: ConnectedClient,
    msg: ClientWsMessage,
  ): void {
    const now = Date.now();

    switch (msg.type) {
      case 'clock_sync': {
        this.send(client.ws, {
          type: 'clock_sync_ack',
          clientSendMs: msg.clientSendMs,
          serverRecvMs: now,
          serverSendMs: Date.now(),
        });
        return;
      }

      case 'playback_update': {
        if (!client.canPlayAudio) return;
        const wasPlaying = state.playback.playing;
        const becomingActive =
          state.playback.activeDeviceId === null ||
          state.playback.activeDeviceId === client.deviceId ||
          msg.snapshot.playing ||
          msg.snapshot.buffering;

        if (!becomingActive) return;

        const prevActive = state.playback.activeDeviceId;
        const isQueueCleared = !msg.snapshot.playing && msg.snapshot.currentTrack === null;
        const pausedAt = msg.snapshot.playing
          ? null
          : wasPlaying
            ? now
            : state.playback.pausedAtServerMs ?? now;

        state.playback = {
          ...msg.snapshot,
          activeDeviceId: isQueueCleared ? null : client.deviceId,
          pausedAtServerMs: isQueueCleared ? null : pausedAt,
        };

        if (isQueueCleared) {
          state.queue = {
            queueRev: msg.snapshot.queueRev,
            currentIndex: 0,
            items: [],
          };
        } else {
          state.queue = {
            ...state.queue,
            currentIndex: msg.snapshot.currentIndex,
          };
        }

        // Notify everyone when active device changes (claim, handoff, or queue cleared)
        if (prevActive !== state.playback.activeDeviceId) {
          if (
            prevActive &&
            prevActive !== client.deviceId &&
            (msg.snapshot.playing || msg.snapshot.buffering)
          ) {
            const oldClient = state.clients.get(prevActive);
            if (oldClient) {
              this.send(oldClient.ws, { type: 'transfer_yield', toDeviceId: client.deviceId });
            }
          }
          this.broadcast(client.user.id, {
            type: 'devices_update',
            devices: this.listUserDevices(client.user.id),
          });
        }

        this.broadcast(
          client.user.id,
          { type: 'playback_state', playback: state.playback },
          client.deviceId,
        );
        if (isQueueCleared) {
          this.broadcast(
            client.user.id,
            { type: 'queue_state', queue: state.queue },
            client.deviceId,
          );
        }
        return;
      }

      case 'queue_update': {
        if (!client.canPlayAudio) return;
        if (
          state.playback.activeDeviceId &&
          state.playback.activeDeviceId !== client.deviceId
        ) {
          return;
        }
        state.queue = msg.queue;
        state.playback.queueRev = msg.queue.queueRev;
        state.playback.currentIndex = msg.queue.currentIndex;
        this.broadcast(
          client.user.id,
          { type: 'queue_state', queue: state.queue },
          client.deviceId,
        );
        return;
      }

      case 'transfer': {
        this.transferPlayback(state, client, msg.targetDeviceId, msg.startPlaying);
        return;
      }

      case 'claim_active': {
        if (!client.canPlayAudio) return;
        this.transferPlayback(state, client, client.deviceId, msg.startPlaying ?? true);
        return;
      }

      case 'command': {
        this.routeCommand(state, client, msg.command, msg.targetDeviceId);
        return;
      }

      case 'club_presence': {
        client.clubHandoff = msg.club ?? null;
        return;
      }

      case 'club_transfer_complete': {
        const fromClient = state.clients.get(msg.fromDeviceId);
        if (fromClient && fromClient.deviceId !== client.deviceId) {
          fromClient.clubHandoff = null;
          this.send(fromClient.ws, {
            type: 'club_transfer_yield',
            toDeviceId: client.deviceId,
            code: msg.code,
          });
        }
        state.playback = {
          ...state.playback,
          activeDeviceId: client.deviceId,
          serverTimestampMs: Date.now(),
        };
        this.broadcast(client.user.id, {
          type: 'devices_update',
          devices: this.listUserDevices(client.user.id),
        });
        this.broadcast(client.user.id, {
          type: 'playback_state',
          playback: state.playback,
        });
        return;
      }
    }
  }

  private routeCommand(
    state: UserSessionState,
    sender: ConnectedClient,
    command: RemoteCommand,
    explicitTargetId?: string,
  ): void {
    const now = Date.now();
    const cfg = this.database.getConfig();
    const graceMs = cfg.pauseGraceWindowSec * 1000;

    if (command.kind === 'transfer_here') {
      this.transferPlayback(state, sender, command.targetDeviceId, command.startPlaying);
      return;
    }

    const activeId = explicitTargetId ?? state.playback.activeDeviceId;
    const activeClient = activeId ? state.clients.get(activeId) : undefined;

    // Smart Play-from-Pause heuristic:
    // If the sender is an audio-capable device pressing Play/Toggle while playback
    // is paused on another device, check whether the pause is stale (>= graceWindow)
    // or the remote device is offline. If so, claim playback locally on the sender!
    if (
      (command.kind === 'play' || command.kind === 'toggle_play_pause') &&
      sender.canPlayAudio &&
      !state.playback.playing &&
      activeId !== sender.deviceId
    ) {
      const pauseAgeMs =
        state.playback.pausedAtServerMs != null
          ? now - state.playback.pausedAtServerMs
          : Number.POSITIVE_INFINITY;
      const remoteOffline = !activeClient;
      const pauseIsStale = pauseAgeMs >= graceMs;

      if (remoteOffline || pauseIsStale) {
        this.transferPlayback(state, sender, sender.deviceId, true);
        return;
      }
    }

    // Apply optimistic queue mutations on the server if no audio device is online,
    // or forward directly to the active audio device.
    if (activeClient) {
      this.send(activeClient.ws, {
        type: 'execute_command',
        fromDeviceId: sender.deviceId,
        command,
        serverNowMs: now,
      });
      return;
    }

    // Fallback: pick first online audio-capable device if none is active yet
    for (const candidate of state.clients.values()) {
      if (candidate.canPlayAudio) {
        state.playback.activeDeviceId = candidate.deviceId;
        this.send(candidate.ws, {
          type: 'execute_command',
          fromDeviceId: sender.deviceId,
          command,
          serverNowMs: now,
        });
        this.broadcast(sender.user.id, {
          type: 'devices_update',
          devices: this.listUserDevices(sender.user.id),
        });
        return;
      }
    }
  }

  private transferPlayback(
    state: UserSessionState,
    requester: ConnectedClient,
    targetDeviceId: string,
    startPlayingOverride?: boolean,
  ): void {
    const target = state.clients.get(targetDeviceId);
    if (!target || !target.canPlayAudio) return;

    const now = Date.now();
    const prevActiveId = state.playback.activeDeviceId;

    // If an active (or any other) device on this account is currently in a Club,
    // hand off the Club session instead of doing a detached Connect transfer.
    let clubSource: ConnectedClient | undefined;
    const prevClient = prevActiveId ? state.clients.get(prevActiveId) : undefined;
    if (prevClient?.clubHandoff && prevClient.deviceId !== targetDeviceId) {
      clubSource = prevClient;
    } else if (requester.clubHandoff && requester.deviceId !== targetDeviceId) {
      clubSource = requester;
    } else {
      for (const c of state.clients.values()) {
        if (c.deviceId !== targetDeviceId && c.clubHandoff) {
          clubSource = c;
          break;
        }
      }
    }
    if (clubSource?.clubHandoff) {
      this.send(target.ws, {
        type: 'club_transfer_receive',
        fromDeviceId: clubSource.deviceId,
        club: clubSource.clubHandoff,
        serverNowMs: now,
      });
      return;
    }

    // Compute exact latency-compensated position at server `now`
    const elapsedMs = state.playback.playing
      ? Math.max(0, (now - state.playback.serverTimestampMs) * state.playback.speed)
      : 0;
    const compensatedPosMs = Math.round(state.playback.positionMs + elapsedMs);
    const shouldStartPlaying = startPlayingOverride ?? state.playback.playing;

    if (prevActiveId && prevActiveId !== targetDeviceId) {
      const oldClient = state.clients.get(prevActiveId);
      if (oldClient) {
        this.send(oldClient.ws, { type: 'transfer_yield', toDeviceId: targetDeviceId });
      }
    }

    state.playback = {
      ...state.playback,
      activeDeviceId: targetDeviceId,
      positionMs: compensatedPosMs,
      serverTimestampMs: now,
      playing: shouldStartPlaying,
      pausedAtServerMs: shouldStartPlaying ? null : now,
    };

    this.send(target.ws, {
      type: 'transfer_receive',
      fromDeviceId: requester.deviceId,
      playback: state.playback,
      queue: state.queue,
      startPlaying: shouldStartPlaying,
      serverNowMs: now,
    });

    this.broadcast(requester.user.id, {
      type: 'devices_update',
      devices: this.listUserDevices(requester.user.id),
    });
    this.broadcast(requester.user.id, {
      type: 'playback_state',
      playback: state.playback,
    });
  }
}
