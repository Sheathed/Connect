<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type {
    AdminConfig,
    AdminUserSummary,
    ConnectDevice,
    ConnectUser,
    DevicePlatform,
    HistoryEntry,
    PlaybackSnapshot,
    QueueSnapshot,
    ServerPublicConfig,
    SyncPlaylist,
    SyncSettingsPayload,
    ThemeScheme,
    UserPreferences,
  } from '@saturn-connect/shared';
  import { api, ConnectWebSocket } from './lib/api';

  type Tab = 'controller' | 'devices' | 'sync' | 'settings' | 'admin';

  const TAB_PATHS: Record<Tab, string> = {
    controller: '/',
    devices: '/devices',
    sync: '/sync',
    settings: '/settings',
    admin: '/admin',
  };

  function tabFromPath(pathname: string): Tab {
    const clean = pathname.replace(/\/+$/, '') || '/';
    switch (clean) {
      case '/devices':
        return 'devices';
      case '/sync':
        return 'sync';
      case '/settings':
        return 'settings';
      case '/admin':
        return 'admin';
      default:
        return 'controller';
    }
  }

  const PREFS_STORAGE_KEY = 'saturn_connect_theme_prefs';
  const SEED_PRESETS = [
    { name: 'Amethyst', hex: '#9b6bff' },
    { name: 'Sapphire', hex: '#4f7df3' },
    { name: 'Emerald', hex: '#2e9e6f' },
    { name: 'Crimson', hex: '#d94862' },
    { name: 'Amber', hex: '#d98c2b' },
    { name: 'Teal', hex: '#14b8a6' },
  ];

  function loadLocalPrefs(): UserPreferences {
    try {
      const raw = localStorage.getItem(PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<UserPreferences>;
        return {
          seedColor:
            parsed.seedColor && /^#[0-9a-fA-F]{6}$/.test(parsed.seedColor)
              ? parsed.seedColor
              : '#9b6bff',
          themeScheme: parsed.themeScheme === 'light' ? 'light' : 'dark',
        };
      }
    } catch {}
    return { seedColor: '#9b6bff', themeScheme: 'dark' };
  }

  let preferences = $state<UserPreferences>(loadLocalPrefs());
  let prefsNotice = $state<string | null>(null);

  let loading = $state(true);
  let publicConfig = $state<ServerPublicConfig | null>(null);
  let user = $state<ConnectUser | null>(null);
  let authVia = $state<string>('session');
  let activeTab = $state<Tab>(
    typeof window !== 'undefined' ? tabFromPath(window.location.pathname) : 'controller',
  );

  function navigateTab(tab: Tab, { replace = false } = {}) {
    const targetTab: Tab = tab === 'admin' && user?.role !== 'admin' ? 'controller' : tab;
    activeTab = targetTab;
    if (typeof window !== 'undefined') {
      const targetPath = TAB_PATHS[targetTab];
      if (window.location.pathname !== targetPath) {
        if (replace) {
          window.history.replaceState({}, '', targetPath);
        } else {
          window.history.pushState({}, '', targetPath);
        }
      }
    }
    if (targetTab === 'sync') void loadSyncData();
    if (targetTab === 'admin' && user?.role === 'admin') void loadAdminData();
  }

  // Auth form state
  let authMode = $state<'login' | 'register'>('login');
  let username = $state('');
  let displayName = $state('');
  let password = $state('');
  let inviteCode = $state('');
  let authError = $state('');
  let authBusy = $state(false);

  // Real-time Connect hub state
  let wsConnected = $state(false);
  let clockOffsetMs = $state(0);
  let clockRttMs = $state(0);
  let devices = $state<ConnectDevice[]>([]);
  let playback = $state<PlaybackSnapshot>({
    activeDeviceId: null,
    playing: false,
    positionMs: 0,
    serverTimestampMs: Date.now(),
    pausedAtServerMs: null,
    speed: 1,
    volume: 1,
    shuffle: false,
    repeatMode: 'none',
    currentIndex: 0,
    queueRev: 0,
    currentTrack: null,
  });
  let queue = $state<QueueSnapshot>({ queueRev: 0, currentIndex: 0, items: [] });
  let interpolatedPosMs = $state(0);
  let scrubPosMs = $state<number | null>(null);
  let seekLockUntilMs = 0;
  let dragQueueIndex = $state<number | null>(null);
  let dragOverQueueIndex = $state<number | null>(null);

  // Devices & Pairing
  let pairCodeInput = $state('');
  let pairStatus = $state('');
  let pairError = $state('');

  // Sync data
  let syncSettings = $state<SyncSettingsPayload | null>(null);
  let syncHistory = $state<HistoryEntry[]>([]);
  let syncPlaylists = $state<SyncPlaylist[]>([]);
  let confirmDeletePlaylistId = $state<string | null>(null);

  // Admin state
  let adminConfig = $state<AdminConfig | null>(null);
  let oidcSecretInput = $state('');
  let adminUsers = $state<AdminUserSummary[]>([]);
  let adminInvites = $state<
    Array<{ code: string; role: string; max_uses: number; uses: number; expires_at_ms: number }>
  >([]);
  let adminNotice = $state('');
  // Radio is detectable from the track itself (same as the Saturn apps): ids
  // are `radio:<station>`.
  const isRadioPlayback = $derived(playback.currentTrack?.id?.startsWith('radio:') === true);
  const adminStats = $derived({
    users: adminUsers.length,
    admins: adminUsers.filter((u) => u.role === 'admin').length,
    suspended: adminUsers.filter((u) => u.disabled).length,
    devices: adminUsers.reduce((n, u) => n + u.deviceCount, 0),
    sessions: adminUsers.reduce((n, u) => n + u.sessionCount, 0),
  });
  let modNotice = $state('');
  let newInviteRole = $state<'member' | 'admin'>('member');
  let newInviteMaxUses = $state(1);
  let confirmDeleteUserId = $state<string | null>(null);
  let resetPasswordUserId = $state<string | null>(null);
  let resetPasswordInput = $state('');
  let copiedText = $state<string | null>(null);

  let socket: ConnectWebSocket | null = null;
  let tickInterval: number | null = null;

  $effect(() => {
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(preferences));
      document.documentElement.style.colorScheme = preferences.themeScheme;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) {
        meta.setAttribute('content', preferences.themeScheme === 'light' ? '#fef7ff' : '#141218');
      }
    } catch {}
  });

  async function applyPreferences(seedColor: string, themeScheme: ThemeScheme) {
    preferences = { seedColor, themeScheme };
    if (!user) return;
    prefsNotice = 'Saving...';
    try {
      const saved = await api.savePreferences({ seedColor, themeScheme });
      preferences = saved;
      prefsNotice = 'Saved';
      window.setTimeout(() => {
        if (prefsNotice === 'Saved') prefsNotice = null;
      }, 1800);
    } catch (err) {
      prefsNotice = err instanceof Error ? err.message : 'Save failed';
    }
  }

  function formatMs(ms: number): string {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  function formatPlatformLabel(platformId?: string): string {
    switch ((platformId ?? '').toLowerCase()) {
      case 'deezer':
        return 'Deezer';
      case 'ytm':
      case 'youtube':
      case 'youtube_music':
        return 'YouTube Music';
      case 'soundcloud':
        return 'SoundCloud';
      case 'neurokaraoke':
      case 'neuro_karaoke':
        return 'Neuro Karaoke';
      case 'spotify':
        return 'Spotify';
      case 'local':
        return 'Local';
      default:
        return platformId ? platformId.toUpperCase() : '';
    }
  }

  function platformIcon(platform: DevicePlatform): string {
    switch (platform) {
      case 'android':
      case 'ios':
        return 'smartphone';
      case 'web':
      case 'controller':
        return 'public';
      case 'macos':
      case 'windows':
      case 'linux':
      default:
        return 'computer';
    }
  }

  async function copyToClipboard(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      copiedText = label;
      window.setTimeout(() => {
        if (copiedText === label) copiedText = null;
      }, 1800);
    } catch {}
  }

  function moveQueueItem(oldIndex: number, newIndex: number) {
    if (
      oldIndex === newIndex ||
      oldIndex < 0 ||
      newIndex < 0 ||
      oldIndex >= queue.items.length ||
      newIndex >= queue.items.length
    ) {
      return;
    }
    const nextItems = [...queue.items];
    const [moved] = nextItems.splice(oldIndex, 1);
    nextItems.splice(newIndex, 0, moved);

    let nextCurrent = queue.currentIndex;
    if (nextCurrent === oldIndex) {
      nextCurrent = newIndex;
    } else if (oldIndex < nextCurrent && newIndex >= nextCurrent) {
      nextCurrent -= 1;
    } else if (oldIndex > nextCurrent && newIndex <= nextCurrent) {
      nextCurrent += 1;
    }

    queue = {
      ...queue,
      currentIndex: nextCurrent,
      items: nextItems,
    };
    socket?.sendCommand({ kind: 'queue_move', oldIndex, newIndex });
  }

  function updateInterpolatedPosition() {
    if (scrubPosMs !== null) {
      interpolatedPosMs = scrubPosMs;
      return;
    }
    if (!playback.playing || playback.buffering) {
      interpolatedPosMs = playback.positionMs;
      return;
    }
    const serverNow = Date.now() + clockOffsetMs;
    const elapsed = Math.max(0, (serverNow - playback.serverTimestampMs) * playback.speed);
    const maxDur = playback.currentTrack?.durationMs ?? Number.POSITIVE_INFINITY;
    interpolatedPosMs = Math.min(maxDur, Math.round(playback.positionMs + elapsed));
  }

  function startSocket() {
    socket?.close();
    socket = new ConnectWebSocket({
      onStatus: (c) => (wsConnected = c),
      onClockSync: (offset, rtt) => {
        clockOffsetMs = offset;
        clockRttMs = rtt;
        updateInterpolatedPosition();
      },
      onHello: (devs, pb, q) => {
        devices = devs;
        playback = pb;
        queue = q;
        updateInterpolatedPosition();
      },
      onDevices: (devs) => (devices = devs),
      onPlayback: (pb) => {
        if (Date.now() < seekLockUntilMs && pb.playing === playback.playing) {
          // Ignore stale pre-seek position snapshots right after a web seek
          playback = {
            ...pb,
            positionMs: playback.positionMs,
            serverTimestampMs: playback.serverTimestampMs,
          };
        } else {
          playback = pb;
        }
        if (queue.currentIndex !== pb.currentIndex) {
          queue = { ...queue, currentIndex: pb.currentIndex };
        }
        updateInterpolatedPosition();
      },
      onQueue: (q) => (queue = q),
      onSyncChanged: () => {
        if (activeTab === 'sync') void loadSyncData();
      },
    });
    socket.connect();
  }

  async function loadSyncData() {
    const [s, h, p] = await Promise.all([
      api.getSyncSettings().catch(() => null),
      api.getSyncHistory(50).catch(() => ({ entries: [] })),
      api.getSyncPlaylists().catch(() => ({ playlists: [] })),
    ]);
    syncSettings = s;
    syncHistory = h.entries;
    syncPlaylists = p.playlists.filter((pl) => !pl.deleted);
  }

  async function loadAdminData() {
    if (user?.role !== 'admin') return;
    const [cfg, u, inv] = await Promise.all([
      api.getAdminConfig(),
      api.listUsers(),
      api.listInvites(),
    ]);
    adminConfig = cfg;
    adminUsers = u.users;
    adminInvites = inv.invites;
  }

  async function bootstrap() {
    loading = true;
    try {
      publicConfig = await api.getConfig();
      const me = await api.getMe().catch(() => null);
      if (me) {
        user = me.user;
        authVia = me.via;
        if (me.preferences) {
          preferences = me.preferences;
        }
        if (activeTab === 'admin' && me.user.role !== 'admin') {
          navigateTab('controller', { replace: true });
        }
        startSocket();
        void loadSyncData();
        if (me.user.role === 'admin') void loadAdminData();
      }
    } finally {
      loading = false;
    }
  }

  async function handleAuthSubmit(e: Event) {
    e.preventDefault();
    authError = '';
    authBusy = true;
    try {
      if (publicConfig?.setupRequired) {
        const res = await api.setup(username, displayName, password);
        user = res.user;
      } else if (authMode === 'register') {
        const res = await api.register(inviteCode, username, displayName, password);
        user = res.user;
      } else {
        const res = await api.login(username, password);
        user = res.user;
      }
      publicConfig = await api.getConfig();
      const serverPrefs = await api.getPreferences().catch(() => null);
      if (serverPrefs) preferences = serverPrefs;
      startSocket();
      void loadSyncData();
      if (user.role === 'admin') void loadAdminData();
    } catch (err) {
      authError = err instanceof Error ? err.message : String(err);
    } finally {
      authBusy = false;
    }
  }

  async function handleLogout() {
    await api.logout();
    socket?.close();
    socket = null;
    user = null;
    wsConnected = false;
  }

  async function handleDeletePlaylist(pl: SyncPlaylist) {
    if (confirmDeletePlaylistId !== pl.id) {
      confirmDeletePlaylistId = pl.id;
      return;
    }
    await api.deleteSyncPlaylist(pl.id);
    confirmDeletePlaylistId = null;
    await loadSyncData();
  }

  async function handleApprovePairing(e: Event) {
    e.preventDefault();
    pairError = '';
    pairStatus = '';
    try {
      const res = await api.confirmPairing(pairCodeInput);
      pairStatus = `Paired "${res.deviceName}" (${res.platform})`;
      pairCodeInput = '';
      const list = await api.listDevices();
      devices = list.devices;
    } catch (err) {
      pairError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleRevokeDevice(id: string) {
    await api.revokeDevice(id);
    const list = await api.listDevices();
    devices = list.devices;
  }

  async function handleSaveAdminConfig(e: Event) {
    e.preventDefault();
    if (!adminConfig) return;
    adminNotice = '';
    try {
      const saved = await api.saveAdminConfig({
        ...adminConfig,
        ...(oidcSecretInput ? { oidcClientSecret: oidcSecretInput } : {}),
      });
      adminConfig = saved;
      oidcSecretInput = '';
      publicConfig = await api.getConfig();
      adminNotice = 'Configuration saved.';
      window.setTimeout(() => {
        if (adminNotice === 'Configuration saved.') adminNotice = '';
      }, 2500);
    } catch (err) {
      adminNotice = err instanceof Error ? err.message : 'Failed to save configuration';
    }
  }

  function showModNotice(msg: string) {
    modNotice = msg;
    window.setTimeout(() => {
      if (modNotice === msg) modNotice = '';
    }, 3000);
  }

  function closeUserActions(event: Event) {
    if (event.currentTarget instanceof HTMLElement) {
      event.currentTarget.closest('details')?.removeAttribute('open');
    }
  }

  async function handleCreateInvite() {
    await api.createInvite(newInviteMaxUses, 72, newInviteRole);
    await loadAdminData();
    showModNotice(`Created ${newInviteRole} invite code.`);
  }

  async function handleDeleteInvite(code: string) {
    await api.deleteInvite(code);
    await loadAdminData();
    showModNotice(`Revoked invite ${code}.`);
  }

  async function handleToggleUserRole(u: AdminUserSummary) {
    const nextRole = u.role === 'admin' ? 'member' : 'admin';
    try {
      await api.updateUser(u.id, { role: nextRole });
      await loadAdminData();
      showModNotice(`Updated @${u.username} to ${nextRole}.`);
    } catch (err) {
      showModNotice(err instanceof Error ? err.message : 'Failed to update role');
    }
  }

  async function handleToggleUserDisabled(u: AdminUserSummary) {
    const nextDisabled = !u.disabled;
    try {
      await api.updateUser(u.id, { disabled: nextDisabled });
      await loadAdminData();
      showModNotice(nextDisabled ? `Suspended @${u.username}.` : `Re-enabled @${u.username}.`);
    } catch (err) {
      showModNotice(err instanceof Error ? err.message : 'Failed to update account status');
    }
  }

  async function handleRevokeUserSessions(u: AdminUserSummary, revokeDevices: boolean) {
    try {
      await api.revokeUserSessions(u.id, revokeDevices);
      await loadAdminData();
      showModNotice(
        revokeDevices
          ? `Signed out and revoked all devices for @${u.username}.`
          : `Signed out all active sessions for @${u.username}.`,
      );
    } catch (err) {
      showModNotice(err instanceof Error ? err.message : 'Failed to revoke sessions');
    }
  }

  async function handleResetUserPassword(u: AdminUserSummary) {
    if (resetPasswordInput.length < 6) {
      showModNotice('Password must be at least 6 characters.');
      return;
    }
    try {
      await api.updateUser(u.id, { newPassword: resetPasswordInput });
      resetPasswordUserId = null;
      resetPasswordInput = '';
      showModNotice(`Reset password for @${u.username}.`);
    } catch (err) {
      showModNotice(err instanceof Error ? err.message : 'Failed to reset password');
    }
  }

  async function handleDeleteUser(u: AdminUserSummary) {
    if (confirmDeleteUserId !== u.id) {
      confirmDeleteUserId = u.id;
      return;
    }
    try {
      await api.deleteUser(u.id);
      confirmDeleteUserId = null;
      await loadAdminData();
      showModNotice(`Removed @${u.username} and all their synced data.`);
    } catch (err) {
      showModNotice(err instanceof Error ? err.message : 'Failed to delete user');
    }
  }

  function handlePopState() {
    const next = tabFromPath(window.location.pathname);
    activeTab = next === 'admin' && user?.role !== 'admin' ? 'controller' : next;
    if (activeTab === 'sync') void loadSyncData();
    if (activeTab === 'admin' && user?.role === 'admin') void loadAdminData();
  }

  onMount(() => {
    void bootstrap();
    tickInterval = window.setInterval(updateInterpolatedPosition, 250);
    window.addEventListener('popstate', handlePopState);
  });

  onDestroy(() => {
    socket?.close();
    if (tickInterval != null) window.clearInterval(tickInterval);
    if (typeof window !== 'undefined') {
      window.removeEventListener('popstate', handlePopState);
    }
  });

  const activeDevice = $derived(devices.find((d) => d.id === playback.activeDeviceId) ?? null);
  const audioDevices = $derived(devices.filter((d) => d.canPlayAudio && d.online));
  const callbackUrl = $derived(
    typeof window !== 'undefined' ? `${window.location.origin}/api/auth/oidc/callback` : '',
  );
  const isCustomColor = $derived(
    !SEED_PRESETS.some((p) => p.hex.toLowerCase() === preferences.seedColor.toLowerCase()),
  );
  const userInitials = $derived(
    (user?.displayName || user?.username || 'S')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() ?? '')
      .join(''),
  );

  const navItems = $derived<Array<{ id: Tab; label: string; icon: string }>>([
    { id: 'controller', label: 'Controller', icon: 'speaker_group' },
    { id: 'devices', label: 'Devices', icon: 'devices' },
    { id: 'sync', label: 'Sync', icon: 'sync' },
    { id: 'settings', label: 'Settings', icon: 'settings' },
    ...(user?.role === 'admin'
      ? [{ id: 'admin' as Tab, label: 'Admin', icon: 'admin_panel_settings' }]
      : []),
  ]);

  const activeTabTitle = $derived(
    navItems.find((n) => n.id === activeTab)?.label ?? 'Saturn Connect',
  );

  $effect(() => {
    if (typeof document === 'undefined') return;
    if (!user) {
      document.title = publicConfig?.setupRequired
        ? 'Setup · Saturn Connect'
        : 'Sign In · Saturn Connect';
      return;
    }
    if (activeTab === 'controller' && playback.currentTrack) {
      const prefix = playback.playing ? '▶ ' : '';
      document.title = `${prefix}${playback.currentTrack.title} · Saturn Connect`;
      return;
    }
    const pageTitle =
      activeTab === 'controller'
        ? 'Remote Controller'
        : activeTab === 'devices'
          ? 'Paired Devices'
          : activeTab === 'sync'
            ? 'Synced Library'
            : activeTab === 'admin'
              ? 'Admin Panel'
              : 'Settings';
    document.title = `${pageTitle} · Saturn Connect`;
  });
</script>

<m3e-theme color={preferences.seedColor} scheme={preferences.themeScheme} motion="expressive">
  <div class="theme-root">
    {#if loading}
      <div class="auth-page">
        <m3e-loading-indicator></m3e-loading-indicator>
      </div>
    {:else if !user}
      <div class="auth-page">
        <m3e-card variant="filled" class="auth-card">
          <div slot="content">
            <div class="auth-header">
              <div class="icon-tile primary" style="width: 48px; height: 48px; border-radius: 16px;">
                <m3e-icon name="planet"></m3e-icon>
              </div>
              <div class="text-stack">
                <m3e-heading variant="title" size="large">Saturn Connect</m3e-heading>
                <div class="row-sub">
                  {#if publicConfig?.setupRequired}
                    Create your admin account to get started
                  {:else if authMode === 'register'}
                    Join with a family invite code
                  {:else}
                    Sign in to your self-hosted instance
                  {/if}
                </div>
              </div>
            </div>

            {#if publicConfig?.oidcEnabled && !publicConfig.setupRequired}
              <m3e-button
                variant="tonal"
                style="width: 100%; margin-bottom: 14px;"
                onclick={() => (window.location.href = '/api/auth/oidc/login')}
              >
                <m3e-icon slot="icon" name="passkey"></m3e-icon>
                Continue with {publicConfig.oidcDisplayName}
              </m3e-button>
              <m3e-divider style="margin: 14px 0;"></m3e-divider>
            {/if}

            <form class="auth-form" onsubmit={handleAuthSubmit}>
              {#if authMode === 'register' && !publicConfig?.setupRequired}
                <m3e-form-field variant="outlined">
                  <label slot="label" for="auth-invite">Invite code</label>
                  <input
                    id="auth-invite"
                    bind:value={inviteCode}
                    placeholder="ABCD-1234"
                    required
                  />
                </m3e-form-field>
              {/if}

              <m3e-form-field variant="outlined">
                <label slot="label" for="auth-user">Username</label>
                <input
                  id="auth-user"
                  bind:value={username}
                  autocomplete="username"
                  required
                />
              </m3e-form-field>

              {#if publicConfig?.setupRequired || authMode === 'register'}
                <m3e-form-field variant="outlined">
                  <label slot="label" for="auth-display">Display name</label>
                  <input
                    id="auth-display"
                    bind:value={displayName}
                    placeholder="Optional"
                  />
                </m3e-form-field>
              {/if}

              <m3e-form-field variant="outlined">
                <label slot="label" for="auth-pass">Password</label>
                <input
                  id="auth-pass"
                  type="password"
                  bind:value={password}
                  autocomplete={publicConfig?.setupRequired ? 'new-password' : 'current-password'}
                  required
                />
              </m3e-form-field>

              {#if authError}
                <div class="status-banner error">{authError}</div>
              {/if}

              <m3e-button
                variant="filled"
                type="submit"
                disabled={authBusy}
                style="width: 100%; margin-top: 4px;"
              >
                {#if publicConfig?.setupRequired}
                  Create Admin Account
                {:else if authMode === 'register'}
                  Create Account
                {:else}
                  Sign In
                {/if}
              </m3e-button>
            </form>

            {#if !publicConfig?.setupRequired}
              <div style="margin-top: 14px; text-align: center;">
                <m3e-button
                  variant="text"
                  onclick={() => {
                    authMode = authMode === 'login' ? 'register' : 'login';
                    authError = '';
                  }}
                >
                  {authMode === 'login'
                    ? 'Have a family invite code? Register'
                    : 'Back to Sign In'}
                </m3e-button>
              </div>
            {/if}
          </div>
        </m3e-card>
      </div>
    {:else}
      <div class="app-shell">
        <!-- Desktop Navigation Rail -->
        <aside class="nav-rail" aria-label="Primary navigation">
          <div class="rail-brand" title="Saturn Connect">
            <m3e-icon name="album"></m3e-icon>
          </div>

          <nav class="rail-items">
            {#each navItems as item}
              <button
                type="button"
                class="rail-item"
                class:active={activeTab === item.id}
                onclick={() => navigateTab(item.id)}
              >
                <span class="pill">
                  <m3e-icon name={item.icon}></m3e-icon>
                </span>
                <span class="label">{item.label}</span>
              </button>
            {/each}
          </nav>

          <div class="rail-footer">
            <div class="user-avatar-sm" title={`${user.displayName} (@${user.username})`}>
              {userInitials}
            </div>
            <m3e-icon-button
              aria-label="Sign out"
              title="Sign out"
              onclick={handleLogout}
            >
              <m3e-icon name="logout"></m3e-icon>
            </m3e-icon-button>
          </div>
        </aside>

        <!-- Main Column -->
        <div class="main-column">
          <!-- Mobile Compact Top App Bar -->
          <header class="mobile-topbar">
            <div class="mobile-brand">
              <div class="mobile-brand-mark">
                <m3e-icon name="album" style="font-size: 18px;"></m3e-icon>
              </div>
              <span class="mobile-brand-title">{activeTabTitle}</span>
            </div>

            <div class="actions-inline">
              <span class="pill-badge {wsConnected ? 'live' : 'offline'}" style="padding: 4px 10px; font-size: 11px;">
                <span class="live-dot"></span>
                {#if wsConnected}
                  {clockRttMs}ms
                {:else}
                  Offline
                {/if}
              </span>
              <m3e-icon-button aria-label="Sign out" onclick={handleLogout}>
                <m3e-icon name="logout"></m3e-icon>
              </m3e-icon-button>
            </div>
          </header>

          <main class="content">
            <!-- ============================================================ -->
            <!-- CONTROLLER TAB                                               -->
            <!-- ============================================================ -->
            {#if activeTab === 'controller'}
              <div class="page-header">
                <div>
                  <m3e-heading variant="headline" size="medium">Remote Controller</m3e-heading>
                  <p class="page-subtitle">
                    Control playback, switch audio output, and edit the live queue across your devices.
                  </p>
                </div>
                <div class="status-pills">
                  <span class="pill-badge {wsConnected ? 'live' : 'offline'}">
                    <span class="live-dot"></span>
                    {wsConnected ? 'Live Hub Connected' : 'Reconnecting...'}
                  </span>
                  <span class="pill-badge mono">
                    RTT {clockRttMs}ms · Δ{clockOffsetMs >= 0 ? `+${clockOffsetMs}` : clockOffsetMs}ms
                  </span>
                </div>
              </div>

              <!-- Now Playing Hero Card -->
              <m3e-card variant="filled" class="now-playing-card">
                <div slot="content">
                  <div class="np-top">
                    <span class="section-label" style="padding: 0;">Now Playing</span>
                    <span class="np-device-label {activeDevice ? 'active' : ''}">
                      <m3e-icon name={activeDevice ? platformIcon(activeDevice.platform) : 'speaker_notes_off'} style="font-size: 15px;"></m3e-icon>
                      <span>{activeDevice ? activeDevice.name : 'No active player'}</span>
                    </span>
                  </div>

                  <div class="np-body">
                    {#if playback.currentTrack?.artUrl}
                      <img class="np-art" src={playback.currentTrack.artUrl} alt="" />
                    {:else}
                      <div class="np-art">
                        <m3e-icon name="music_note" style="font-size: 34px;"></m3e-icon>
                      </div>
                    {/if}
                    <div class="np-meta">
                      <div class="np-title">
                        {playback.currentTrack?.title ?? 'Nothing playing'}
                      </div>
                      <div class="np-artist">
                        {playback.currentTrack?.artist ?? 'Start Saturn on any paired device'}
                      </div>
                      {#if playback.currentTrack?.album}
                        <div class="np-album">{playback.currentTrack.album}</div>
                      {/if}
                      {#if playback.currentTrack?.qualityFormat || playback.currentTrack?.platformId}
                        <div class="np-tech-meta">
                          {#if playback.currentTrack?.qualityFormat}
                            <span>{playback.currentTrack.qualityFormat}{playback.currentTrack.qualityBitrate ? ` · ${playback.currentTrack.qualityBitrate} kbps` : ''}</span>
                          {/if}
                          {#if playback.currentTrack?.qualityFormat && playback.currentTrack?.platformId}
                            <span class="np-dot">·</span>
                          {/if}
                          {#if playback.currentTrack?.platformId}
                            <span>{formatPlatformLabel(playback.currentTrack.platformId)}</span>
                          {/if}
                        </div>
                      {/if}
                    </div>
                  </div>

                  <!-- Scrubber -->
                  <div class="scrubber-wrap">
                    <m3e-slider
                      style="width: 100%; display: block;"
                      min={0}
                      max={Math.max(1, playback.currentTrack?.durationMs ?? 100)}
                      disabled={!playback.currentTrack || isRadioPlayback}
                    >
                      <m3e-slider-thumb
                        value={scrubPosMs ?? interpolatedPosMs}
                        oninput={(e: Event) => {
                          const val = Math.round(
                            Number((e.currentTarget as unknown as { value: number }).value),
                          );
                          scrubPosMs = val;
                          interpolatedPosMs = val;
                        }}
                        onchange={(e: Event) => {
                          const val = Math.round(
                            Number((e.currentTarget as unknown as { value: number }).value),
                          );
                          scrubPosMs = null;
                          seekLockUntilMs = Date.now() + 900;
                          playback = {
                            ...playback,
                            positionMs: val,
                            serverTimestampMs: Date.now() + clockOffsetMs,
                          };
                          interpolatedPosMs = val;
                          socket?.sendCommand({ kind: 'seek', positionMs: val });
                        }}
                      ></m3e-slider-thumb>
                    </m3e-slider>
                    <div class="time-row">
                      {#if isRadioPlayback}
                        <span class="live-badge">● LIVE</span>
                        <span>Radio</span>
                      {:else}
                        <span>{formatMs(scrubPosMs ?? interpolatedPosMs)}</span>
                        <span>{formatMs(playback.currentTrack?.durationMs ?? 0)}</span>
                      {/if}
                    </div>
                  </div>

                  <!-- Transport Controls -->
                  <div class="transport-row">
                    <m3e-icon-button
                      aria-label="Shuffle"
                      disabled={isRadioPlayback}
                      variant={playback.shuffle ? 'tonal' : 'standard'}
                      onclick={() =>
                        socket?.sendCommand({ kind: 'set_shuffle', enabled: !playback.shuffle })}
                    >
                      <m3e-icon name="shuffle"></m3e-icon>
                    </m3e-icon-button>

                    <m3e-icon-button
                      aria-label="Previous"
                      disabled={isRadioPlayback}
                      onclick={() => socket?.sendCommand({ kind: 'previous' })}
                    >
                      <m3e-icon name="skip_previous"></m3e-icon>
                    </m3e-icon-button>

                    <button
                      type="button"
                      class="play-fab"
                      aria-label={playback.buffering ? 'Buffering' : playback.playing ? 'Pause' : 'Play'}
                      onclick={() => socket?.sendCommand({ kind: 'toggle_play_pause' })}
                    >
                      {#if playback.buffering}
                        <m3e-loading-indicator style="--m3e-loading-indicator-active-indicator-size: 26px; --m3e-loading-indicator-active-indicator-color: var(--md-sys-color-on-primary);"></m3e-loading-indicator>
                      {:else}
                        <m3e-icon name={playback.playing ? 'pause' : 'play_arrow'} style="font-size: 28px;"></m3e-icon>
                      {/if}
                    </button>

                    <m3e-icon-button
                      aria-label="Next"
                      disabled={isRadioPlayback}
                      onclick={() => socket?.sendCommand({ kind: 'next' })}
                    >
                      <m3e-icon name="skip_next"></m3e-icon>
                    </m3e-icon-button>

                    <m3e-icon-button
                      aria-label="Repeat"
                      disabled={isRadioPlayback}
                      variant={playback.repeatMode !== 'none' ? 'tonal' : 'standard'}
                      onclick={() => {
                        const next =
                          playback.repeatMode === 'none'
                            ? 'all'
                            : playback.repeatMode === 'all'
                              ? 'one'
                              : 'none';
                        socket?.sendCommand({ kind: 'set_repeat', mode: next });
                      }}
                    >
                      <m3e-icon name={playback.repeatMode === 'one' ? 'repeat_one' : 'repeat'}></m3e-icon>
                    </m3e-icon-button>
                  </div>

                  <!-- Volume -->
                  <div class="volume-row">
                    <m3e-icon name={playback.volume === 0 ? 'volume_off' : 'volume_up'} style="font-size: 20px;"></m3e-icon>
                    <div style="flex: 1; min-width: 0;">
                      <m3e-slider
                        style="width: 100%; display: block;"
                        min={0}
                        max={100}
                        step={1}
                      >
                        <m3e-slider-thumb
                          value={Math.round(playback.volume * 100)}
                          oninput={(e: Event) =>
                            socket?.sendCommand({
                              kind: 'set_volume',
                              volume:
                                Number((e.currentTarget as unknown as { value: number }).value) / 100,
                            })}
                        ></m3e-slider-thumb>
                      </m3e-slider>
                    </div>
                    <span class="mono" style="font-size: 12px; width: 40px; text-align: right;">
                      {Math.round(playback.volume * 100)}%
                    </span>
                  </div>
                </div>
              </m3e-card>

              <!-- Output Devices -->
              <section class="section-group">
                <div class="section-label">
                  <span>Output Devices</span>
                  <span>{audioDevices.length} online</span>
                </div>
                <div class="card-stack">
                  {#if audioDevices.length === 0}
                    <m3e-card variant="filled">
                      <div slot="content" class="empty-state">
                        <m3e-icon name="devices_off" style="font-size: 28px; opacity: 0.65;"></m3e-icon>
                        <div class="row-title">No Saturn audio clients online</div>
                        <div class="row-sub-wrap" style="max-width: 380px;">
                          Pair a Desktop, Android, or iOS client in the <strong>Devices</strong> tab to transfer playback and switch audio output here.
                        </div>
                      </div>
                    </m3e-card>
                  {:else}
                    {#each audioDevices as dev}
                      <m3e-card variant="filled">
                        <div slot="content" class="card-row">
                          <div class="leading-group">
                            <div class="icon-tile {dev.isActive ? 'primary' : ''}">
                              <m3e-icon name={platformIcon(dev.platform)}></m3e-icon>
                            </div>
                            <div class="text-stack">
                              <div class="row-title">{dev.name}</div>
                              <div class="row-sub">{dev.platform} · Online</div>
                            </div>
                          </div>
                          {#if dev.isActive}
                            <span class="pill-badge primary">
                              <m3e-icon name="graphic_eq" style="font-size: 15px;"></m3e-icon>
                              Active Output
                            </span>
                          {:else}
                            <m3e-button
                              variant="tonal"
                              onclick={() => socket?.transfer(dev.id, true)}
                            >
                              <m3e-icon slot="icon" name="cast"></m3e-icon>
                              Play here
                            </m3e-button>
                          {/if}
                        </div>
                      </m3e-card>
                    {/each}
                  {/if}
                </div>
              </section>

              <!-- Active Queue -->
              <section class="section-group">
                <div class="section-label">
                  <span>Active Queue</span>
                  <span>{queue.items.length} tracks</span>
                </div>
                <div class="card-stack">
                  {#if queue.items.length === 0}
                    <m3e-card variant="filled">
                      <div slot="content" class="empty-state">
                        <m3e-icon name="queue_music" style="font-size: 28px; opacity: 0.65;"></m3e-icon>
                        <div class="row-title">Queue is empty</div>
                        <div class="row-sub">Tracks playing on your active Saturn device appear here live.</div>
                      </div>
                    </m3e-card>
                  {:else}
                    {#each queue.items as item, idx (`${item.id}:${idx}`)}
                      <m3e-card
                        variant="filled"
                        draggable={true}
                        class="queue-card-wrap {dragQueueIndex === idx ? 'dragging' : ''} {dragQueueIndex !== null && dragOverQueueIndex === idx && dragQueueIndex > idx ? 'drop-before' : ''} {dragQueueIndex !== null && dragOverQueueIndex === idx && dragQueueIndex < idx ? 'drop-after' : ''}"
                        ondragstart={(e: DragEvent) => {
                          dragQueueIndex = idx;
                          if (e.dataTransfer) {
                            e.dataTransfer.effectAllowed = 'move';
                            e.dataTransfer.setData('text/plain', String(idx));
                          }
                        }}
                        ondragover={(e: DragEvent) => {
                          e.preventDefault();
                          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                          if (dragQueueIndex !== null && dragOverQueueIndex !== idx) {
                            dragOverQueueIndex = idx;
                          }
                        }}
                        ondrop={(e: DragEvent) => {
                          e.preventDefault();
                          const from = dragQueueIndex;
                          dragQueueIndex = null;
                          dragOverQueueIndex = null;
                          if (from !== null && from !== idx) {
                            moveQueueItem(from, idx);
                          }
                        }}
                        ondragend={() => {
                          dragQueueIndex = null;
                          dragOverQueueIndex = null;
                        }}
                      >
                        <div slot="content" class="card-row-nowrap">
                          <div class="leading-group">
                            <span class="queue-drag-handle" title="Drag to reorder">
                              <m3e-icon name="drag_indicator" style="font-size: 18px;"></m3e-icon>
                            </span>
                            <span class="queue-index">
                              {#if idx === queue.currentIndex}
                                <m3e-icon name="equalizer" style="font-size: 18px; color: var(--md-sys-color-primary);"></m3e-icon>
                              {:else}
                                {idx + 1}
                              {/if}
                            </span>
                            {#if item.artUrl}
                              <img class="track-thumb" src={item.artUrl} alt="" draggable="false" />
                            {:else}
                              <div class="track-thumb">
                                <m3e-icon name="music_note" style="font-size: 18px;"></m3e-icon>
                              </div>
                            {/if}
                            <button
                              type="button"
                              class="text-stack"
                              style="background: none; border: none; color: inherit; text-align: left; cursor: pointer; padding: 0; font: inherit;"
                              onclick={() => socket?.sendCommand({ kind: 'jump_to_index', index: idx })}
                            >
                              <div class="row-title" style={idx === queue.currentIndex ? 'color: var(--md-sys-color-primary);' : ''}>
                                {item.title}
                              </div>
                              <div class="row-sub">{item.artist}</div>
                            </button>
                          </div>

                          <div class="actions-inline">
                            <m3e-icon-button
                              aria-label="Remove from queue"
                              onclick={() => socket?.sendCommand({ kind: 'queue_remove', index: idx })}
                            >
                              <m3e-icon name="close"></m3e-icon>
                            </m3e-icon-button>
                          </div>
                        </div>
                      </m3e-card>
                    {/each}
                  {/if}
                </div>
              </section>

            <!-- ============================================================ -->
            <!-- DEVICES TAB                                                  -->
            <!-- ============================================================ -->
            {:else if activeTab === 'devices'}
              <div class="page-header">
                <div>
                  <m3e-heading variant="headline" size="medium">Paired Devices</m3e-heading>
                  <p class="page-subtitle">
                    Link Desktop, Android, iOS, and Web Saturn clients to your Connect account.
                  </p>
                </div>
              </div>

              <!-- Quick Pair -->
              <section class="section-group">
                <div class="section-label">
                  <span>Pair a New Device</span>
                </div>
                <div class="card-stack">
                  <m3e-card variant="filled">
                    <div slot="content" style="display: flex; flex-direction: column; gap: 14px;">
                      <div class="leading-group">
                        <div class="icon-tile primary">
                          <m3e-icon name="link"></m3e-icon>
                        </div>
                        <div class="text-stack">
                          <div class="row-title">Enter 6-character pairing code</div>
                          <div class="row-sub-wrap">
                            Open Saturn on your device → Settings → Saturn Connect to generate a code.
                          </div>
                        </div>
                      </div>

                      <form class="pair-form" onsubmit={handleApprovePairing} novalidate>
                        <m3e-form-field variant="outlined">
                          <label slot="label" for="pair-code">Pairing code</label>
                          <input
                            id="pair-code"
                            class="mono"
                            style="text-transform: uppercase; letter-spacing: 0.14em;"
                            bind:value={pairCodeInput}
                            placeholder="A7K9M2"
                            maxlength="6"
                          />
                        </m3e-form-field>
                        <m3e-button variant="filled" type="submit">
                          <m3e-icon slot="icon" name="check"></m3e-icon>
                          Approve
                        </m3e-button>
                      </form>

                      {#if pairStatus}
                        <div class="status-banner success">{pairStatus}</div>
                      {/if}
                      {#if pairError}
                        <div class="status-banner error">{pairError}</div>
                      {/if}
                    </div>
                  </m3e-card>
                </div>
              </section>

              <!-- Device List -->
              <section class="section-group">
                <div class="section-label">
                  <span>Your Devices</span>
                  <span>{devices.length} total</span>
                </div>
                <div class="card-stack">
                  {#if devices.length === 0}
                    <m3e-card variant="filled">
                      <div slot="content" class="empty-state">
                        <m3e-icon name="devices" style="font-size: 28px; opacity: 0.65;"></m3e-icon>
                        <div class="row-title">No devices paired yet</div>
                        <div class="row-sub">Approve a pairing code above to add your first Saturn client.</div>
                      </div>
                    </m3e-card>
                  {:else}
                    {#each devices as dev}
                      <m3e-card variant="filled">
                        <div slot="content" class="card-row">
                          <div class="leading-group">
                            <div class="icon-tile {dev.online ? 'live' : 'surface'}">
                              <m3e-icon name={platformIcon(dev.platform)}></m3e-icon>
                            </div>
                            <div class="text-stack">
                              <div class="row-title">{dev.name}</div>
                              <div class="row-sub">
                                {dev.platform} · Last seen {new Date(dev.lastSeenAtMs).toLocaleString()}
                              </div>
                            </div>
                          </div>

                          <div class="actions-inline">
                            {#if dev.isActive}
                              <span class="pill-badge primary">Active</span>
                            {/if}
                            <span class="pill-badge {dev.online ? 'live' : ''}">
                              <span class="live-dot"></span>
                              {dev.online ? 'Online' : 'Offline'}
                            </span>
                            {#if dev.platform !== 'controller'}
                              <m3e-button variant="text" onclick={() => handleRevokeDevice(dev.id)}>
                                Revoke
                              </m3e-button>
                            {/if}
                          </div>
                        </div>
                      </m3e-card>
                    {/each}
                  {/if}
                </div>
              </section>

            <!-- ============================================================ -->
            <!-- SYNC TAB                                                     -->
            <!-- ============================================================ -->
            {:else if activeTab === 'sync'}
              <div class="page-header">
                <div>
                  <m3e-heading variant="headline" size="medium">Synced Library & Settings</m3e-heading>
                  <p class="page-subtitle">
                    Per-user isolated playlists, listening history, and portable preferences.
                  </p>
                </div>
                <m3e-button variant="tonal" onclick={loadSyncData}>
                  <m3e-icon slot="icon" name="refresh"></m3e-icon>
                  Refresh
                </m3e-button>
              </div>

              <div class="card-stack">
                <m3e-card variant="filled">
                  <div slot="content" class="card-row">
                    <div class="leading-group">
                      <div class="icon-tile">
                        <m3e-icon name="verified_user"></m3e-icon>
                      </div>
                      <div class="text-stack">
                        <div class="row-title">Zero credential sync</div>
                        <div class="row-sub-wrap">
                          Platform logins, ARLs, cookies, proxy credentials, and Last.fm secrets are stripped on both client and server and are never stored in Saturn Connect.
                        </div>
                      </div>
                    </div>
                  </div>
                </m3e-card>
              </div>

              <!-- Synced Playlists -->
              <section class="section-group">
                <div class="section-label">
                  <span>Synced Playlists</span>
                  <span>{syncPlaylists.length}</span>
                </div>
                <div class="card-stack">
                  {#if syncPlaylists.length === 0}
                    <m3e-card variant="filled">
                      <div slot="content" class="empty-state">
                        <m3e-icon name="library_music" style="font-size: 28px; opacity: 0.65;"></m3e-icon>
                        <div class="row-title">No synced playlists yet</div>
                        <div class="row-sub">Playlists created or marked offline in Saturn will sync here automatically.</div>
                      </div>
                    </m3e-card>
                  {:else}
                    {#each syncPlaylists as pl}
                      <m3e-card variant="filled">
                        <div slot="content" class="card-row">
                          <div class="leading-group">
                            <div class="icon-tile">
                              <m3e-icon name="playlist_play"></m3e-icon>
                            </div>
                            <div class="text-stack">
                              <div class="row-title">{pl.title}</div>
                              <div class="row-sub">{pl.tracks.length} tracks</div>
                            </div>
                          </div>
                          <div class="actions-inline">
                            {#if pl.keepOffline}
                              <span class="pill-badge tonal">
                                <m3e-icon name="download_for_offline" style="font-size: 15px;"></m3e-icon>
                                Keep Offline
                              </span>
                            {/if}
                            {#if confirmDeletePlaylistId === pl.id}
                              <m3e-button
                                variant="filled"
                                onclick={() => void handleDeletePlaylist(pl)}
                              >
                                <m3e-icon slot="icon" name="delete_forever"></m3e-icon>
                                Confirm Delete
                              </m3e-button>
                              <m3e-button
                                variant="text"
                                onclick={() => (confirmDeletePlaylistId = null)}
                              >
                                Cancel
                              </m3e-button>
                            {:else}
                              <m3e-button
                                variant="text"
                                onclick={() => void handleDeletePlaylist(pl)}
                              >
                                <m3e-icon slot="icon" name="delete"></m3e-icon>
                                Delete
                              </m3e-button>
                            {/if}
                          </div>
                        </div>
                      </m3e-card>
                    {/each}
                  {/if}
                </div>
              </section>

              <!-- Listening History -->
              <section class="section-group">
                <div class="section-label">
                  <span>Recent Listening History</span>
                  <span>{syncHistory.length}</span>
                </div>
                <div class="card-stack">
                  {#if syncHistory.length === 0}
                    <m3e-card variant="filled">
                      <div slot="content" class="empty-state">
                        <m3e-icon name="history" style="font-size: 28px; opacity: 0.65;"></m3e-icon>
                        <div class="row-title">No history synced yet</div>
                        <div class="row-sub">Tracks you listen to across paired Saturn devices merge here chronologically.</div>
                      </div>
                    </m3e-card>
                  {:else}
                    {#each syncHistory.slice(0, 20) as entry}
                      <m3e-card variant="filled">
                        <div slot="content" class="card-row-nowrap">
                          <div class="leading-group">
                            {#if entry.artUrl}
                              <img class="track-thumb" src={entry.artUrl} alt="" />
                            {:else}
                              <div class="track-thumb">
                                <m3e-icon name="music_note" style="font-size: 18px;"></m3e-icon>
                              </div>
                            {/if}
                            <div class="text-stack">
                              <div class="row-title">{entry.title}</div>
                              <div class="row-sub">{entry.artist} · {formatPlatformLabel(entry.platformId)}</div>
                            </div>
                          </div>
                          <span class="row-sub mono" style="flex-shrink: 0;">
                            {new Date(entry.playedAtMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                      </m3e-card>
                    {/each}
                  {/if}
                </div>
              </section>

              <!-- Portable Settings -->
              <section class="section-group">
                <div class="section-label">
                  <span>Portable App Settings</span>
                  <span>{syncSettings ? `Rev ${syncSettings.rev}` : 'Not synced'}</span>
                </div>
                <div class="card-stack">
                  <m3e-card variant="filled">
                    <div slot="content" class="card-row">
                      <div class="leading-group">
                        <div class="icon-tile surface">
                          <m3e-icon name="tune"></m3e-icon>
                        </div>
                        <div class="text-stack">
                          <div class="row-title">
                            {syncSettings
                              ? `${Object.keys(syncSettings.data).length} portable keys synced`
                              : 'No portable settings uploaded yet'}
                          </div>
                          <div class="row-sub">
                            {syncSettings?.updatedAtMs
                              ? `Updated ${new Date(syncSettings.updatedAtMs).toLocaleString()}`
                              : 'EQ, crossfade, theme, visualizer, and playback preferences sync here'}
                          </div>
                        </div>
                      </div>
                    </div>
                  </m3e-card>
                </div>
              </section>

            <!-- ============================================================ -->
            <!-- SETTINGS TAB (PERSONAL)                                      -->
            <!-- ============================================================ -->
            {:else if activeTab === 'settings'}
              <div class="page-header">
                <div>
                  <m3e-heading variant="headline" size="medium">Settings</m3e-heading>
                  <p class="page-subtitle">
                    Appearance, accent color, and your personal account session.
                  </p>
                </div>
                {#if prefsNotice}
                  <span class="pill-badge tonal">
                    <m3e-icon name="check_circle" style="font-size: 15px;"></m3e-icon>
                    {prefsNotice}
                  </span>
                {/if}
              </div>

              <!-- Appearance Section -->
              <section class="section-group">
                <div class="section-label"><span>Appearance</span></div>
                <div class="card-stack">
                  <!-- Theme Mode -->
                  <m3e-card variant="filled">
                    <div slot="content" class="card-row">
                      <div class="leading-group">
                        <div class="icon-tile">
                          <m3e-icon name={preferences.themeScheme === 'dark' ? 'dark_mode' : 'light_mode'}></m3e-icon>
                        </div>
                        <div class="text-stack">
                          <div class="row-title">Theme Mode</div>
                          <div class="row-sub">Synced to your account across browsers</div>
                        </div>
                      </div>

                      <m3e-segmented-button>
                        <m3e-button-segment
                          value="dark"
                          checked={preferences.themeScheme === 'dark'}
                          onclick={() => void applyPreferences(preferences.seedColor, 'dark')}
                        >
                          <m3e-icon slot="icon" name="dark_mode"></m3e-icon>
                          Dark
                        </m3e-button-segment>
                        <m3e-button-segment
                          value="light"
                          checked={preferences.themeScheme === 'light'}
                          onclick={() => void applyPreferences(preferences.seedColor, 'light')}
                        >
                          <m3e-icon slot="icon" name="light_mode"></m3e-icon>
                          Light
                        </m3e-button-segment>
                      </m3e-segmented-button>
                    </div>
                  </m3e-card>

                  <!-- Accent Seed Color -->
                  <m3e-card variant="filled">
                    <div slot="content" style="display: flex; flex-direction: column; gap: 14px;">
                      <div class="card-row">
                        <div class="leading-group">
                          <div class="icon-tile">
                            <m3e-icon name="palette"></m3e-icon>
                          </div>
                          <div class="text-stack">
                            <div class="row-title">Accent Color</div>
                            <div class="row-sub">Generates your full Material 3 Expressive tonal palette</div>
                          </div>
                        </div>

                        <label class="color-pill mono" class:custom={isCustomColor} title="Pick custom accent hex color">
                          <span class="color-swatch" style="background: {preferences.seedColor};"></span>
                          <span>{preferences.seedColor}</span>
                          <input
                            type="color"
                            value={preferences.seedColor}
                            onchange={(e) =>
                              void applyPreferences(
                                (e.currentTarget as HTMLInputElement).value,
                                preferences.themeScheme,
                              )}
                            class="sr-only"
                          />
                        </label>
                      </div>

                      <m3e-chip-set>
                        {#each SEED_PRESETS as preset}
                          <m3e-filter-chip
                            selected={preferences.seedColor.toLowerCase() === preset.hex.toLowerCase()}
                            onclick={() => void applyPreferences(preset.hex, preferences.themeScheme)}
                          >
                            <span
                              slot="icon"
                              class="color-swatch"
                              style="background: {preset.hex};"
                            ></span>
                            {preset.name}
                          </m3e-filter-chip>
                        {/each}
                      </m3e-chip-set>
                    </div>
                  </m3e-card>
                </div>
              </section>

              <!-- Account & Connection Section -->
              <section class="section-group">
                <div class="section-label"><span>Account & Connection</span></div>
                <div class="card-stack">
                  <m3e-card variant="filled">
                    <div slot="content" class="card-row">
                      <div class="leading-group">
                        <div class="icon-tile primary" style="border-radius: 999px; font-weight: 700;">
                          {userInitials}
                        </div>
                        <div class="text-stack">
                          <div class="row-title">{user.displayName}</div>
                          <div class="row-sub mono">@{user.username}</div>
                        </div>
                      </div>
                      <div class="actions-inline">
                        <span class="pill-badge tonal">
                          <m3e-icon name="verified_user" style="font-size: 14px;"></m3e-icon>
                          {user.role}
                        </span>
                        <span class="pill-badge mono">{user.authSource} · {authVia}</span>
                      </div>
                    </div>
                  </m3e-card>

                  <m3e-card variant="filled">
                    <div slot="content" class="card-row">
                      <div class="leading-group">
                        <div class="icon-tile {wsConnected ? 'live' : 'offline'}">
                          <m3e-icon name={wsConnected ? 'sensors' : 'sensors_off'}></m3e-icon>
                        </div>
                        <div class="text-stack">
                          <div class="row-title">
                            Connect Hub · {wsConnected ? 'Connected' : 'Reconnecting'}
                          </div>
                          <div class="row-sub mono">
                            RTT {clockRttMs}ms · Clock offset {clockOffsetMs >= 0 ? `+${clockOffsetMs}` : clockOffsetMs}ms
                          </div>
                        </div>
                      </div>
                      <m3e-button variant="tonal" onclick={() => socket?.sendClockSync()}>
                        <m3e-icon slot="icon" name="bolt"></m3e-icon>
                        Sync Clock
                      </m3e-button>
                    </div>
                  </m3e-card>
                </div>
              </section>

            <!-- ============================================================ -->
            <!-- ADMIN PANEL TAB (ADMINS ONLY)                                -->
            <!-- ============================================================ -->
            {:else if activeTab === 'admin' && user.role === 'admin'}
              <div class="page-header">
                <div>
                  <m3e-heading variant="headline" size="medium">Admin Panel</m3e-heading>
                  <p class="page-subtitle">
                    Moderate users, manage family invites, and configure Authentik SSO & hub settings.
                  </p>
                </div>
                {#if modNotice}
                  <span class="pill-badge tonal">
                    <m3e-icon name="check_circle" style="font-size: 15px;"></m3e-icon>
                    {modNotice}
                  </span>
                {/if}
              </div>

              <!-- Overview -->
              <div class="admin-stats">
                <div class="admin-stat"><strong>{adminStats.users}</strong><span>Users</span></div>
                <div class="admin-stat"><strong>{adminStats.admins}</strong><span>Admins</span></div>
                <div class="admin-stat"><strong>{adminStats.suspended}</strong><span>Suspended</span></div>
                <div class="admin-stat"><strong>{adminStats.devices}</strong><span>Devices</span></div>
                <div class="admin-stat"><strong>{adminStats.sessions}</strong><span>Sessions</span></div>
                <div class="admin-stat"><strong>{adminInvites.length}</strong><span>Invites</span></div>
              </div>

              <!-- Family Invites -->
              <section class="section-group">
                <div class="section-label">
                  <span>Family Invites</span>
                  <span>{adminInvites.length} active</span>
                </div>
                <div class="card-stack">
                  <m3e-card variant="filled">
                    <div slot="content" class="card-row">
                      <div class="leading-group">
                        <div class="icon-tile">
                          <m3e-icon name="person_add"></m3e-icon>
                        </div>
                        <div class="text-stack">
                          <div class="row-title">Create Invite Code</div>
                          <div class="row-sub">Expires in 72 hours · choose role & uses</div>
                        </div>
                      </div>
                      <div class="actions-inline" style="flex-wrap: wrap;">
                        <m3e-segmented-button>
                          <m3e-button-segment
                            value="member"
                            checked={newInviteRole === 'member'}
                            onclick={() => (newInviteRole = 'member')}
                          >
                            Member
                          </m3e-button-segment>
                          <m3e-button-segment
                            value="admin"
                            checked={newInviteRole === 'admin'}
                            onclick={() => (newInviteRole = 'admin')}
                          >
                            Admin
                          </m3e-button-segment>
                        </m3e-segmented-button>
                        <m3e-button variant="filled" onclick={handleCreateInvite}>
                          <m3e-icon slot="icon" name="add"></m3e-icon>
                          Generate
                        </m3e-button>
                      </div>
                    </div>
                  </m3e-card>

                  {#if adminInvites.length === 0}
                    <m3e-card variant="filled">
                      <div slot="content" class="empty-state" style="padding: 12px;">
                        <div class="row-sub">No active invite codes.</div>
                      </div>
                    </m3e-card>
                  {:else}
                    {#each adminInvites as inv}
                      <m3e-card variant="filled">
                        <div slot="content" class="card-row">
                          <div class="leading-group">
                            <div class="icon-tile surface">
                              <m3e-icon name="confirmation_number"></m3e-icon>
                            </div>
                            <div class="text-stack">
                              <div class="row-title mono">{inv.code}</div>
                              <div class="row-sub">
                                {inv.role} · {inv.uses}/{inv.max_uses} used · expires {new Date(inv.expires_at_ms).toLocaleDateString()}
                              </div>
                            </div>
                          </div>
                          <div class="actions-inline">
                            <m3e-button
                              variant="text"
                              onclick={() => void copyToClipboard(inv.code, inv.code)}
                            >
                              <m3e-icon slot="icon" name={copiedText === inv.code ? 'check' : 'content_copy'}></m3e-icon>
                              {copiedText === inv.code ? 'Copied' : 'Copy'}
                            </m3e-button>
                            <m3e-button
                              variant="text"
                              onclick={() => void handleDeleteInvite(inv.code)}
                            >
                              <m3e-icon slot="icon" name="delete"></m3e-icon>
                              Revoke
                            </m3e-button>
                          </div>
                        </div>
                      </m3e-card>
                    {/each}
                  {/if}
                </div>
              </section>

              <!-- Authentik SSO & Hub Config -->
              {#if adminConfig}
                <form onsubmit={handleSaveAdminConfig} style="display: flex; flex-direction: column; gap: 24px;">
                  <section class="section-group">
                    <div class="section-label">
                      <span>Authentik SSO & Hub Config</span>
                    </div>
                    <div class="card-stack">
                      <!-- Authentik Native OIDC -->
                      <m3e-card variant="filled">
                        <div slot="content" style="display: flex; flex-direction: column; gap: 14px;">
                          <div class="card-row">
                            <div class="leading-group">
                              <div class="icon-tile primary">
                                <m3e-icon name="passkey"></m3e-icon>
                              </div>
                              <div class="text-stack">
                                <div class="row-title">Authentik Native OIDC (PKCE)</div>
                                <div class="row-sub">Sign in directly with an Authentik OAuth2/OIDC provider</div>
                              </div>
                            </div>
                            <m3e-switch
                              checked={adminConfig.oidcEnabled}
                              onchange={() => {
                                if (adminConfig) adminConfig.oidcEnabled = !adminConfig.oidcEnabled;
                              }}
                            ></m3e-switch>
                          </div>

                          <div
                            class="card-row"
                            style="padding: 10px 12px; border-radius: 12px; background: var(--md-sys-color-surface-container-highest);"
                          >
                            <div class="text-stack">
                              <div style="font-size: 11px; opacity: 0.7; text-transform: uppercase; letter-spacing: 0.05em;">
                                Redirect URI
                              </div>
                              <div class="mono" style="font-size: 12px; word-break: break-all;">
                                {callbackUrl}
                              </div>
                            </div>
                            <m3e-button
                              variant="text"
                              type="button"
                              onclick={() => void copyToClipboard(callbackUrl, 'callback')}
                            >
                              <m3e-icon slot="icon" name={copiedText === 'callback' ? 'check' : 'content_copy'}></m3e-icon>
                              {copiedText === 'callback' ? 'Copied' : 'Copy'}
                            </m3e-button>
                          </div>

                          <div class="form-grid">
                            <m3e-form-field variant="outlined">
                              <label slot="label" for="oidc-label">Button label</label>
                              <input id="oidc-label" bind:value={adminConfig.oidcDisplayName} />
                            </m3e-form-field>

                            <m3e-form-field variant="outlined">
                              <label slot="label" for="oidc-admin-group">Admin group</label>
                              <input id="oidc-admin-group" bind:value={adminConfig.oidcAdminGroup} />
                            </m3e-form-field>

                            <div class="span-2">
                              <m3e-form-field variant="outlined">
                                <label slot="label" for="oidc-issuer">Issuer URL (Discovery)</label>
                                <input
                                  id="oidc-issuer"
                                  bind:value={adminConfig.oidcIssuerUrl}
                                  placeholder="https://auth.example.com/application/o/saturn-connect/"
                                />
                              </m3e-form-field>
                            </div>

                            <m3e-form-field variant="outlined">
                              <label slot="label" for="oidc-client-id">Client ID</label>
                              <input id="oidc-client-id" bind:value={adminConfig.oidcClientId} />
                            </m3e-form-field>

                            <m3e-form-field variant="outlined">
                              <label slot="label" for="oidc-client-secret">
                                Client Secret {adminConfig.oidcClientSecretSet ? '(set)' : ''}
                              </label>
                              <input
                                id="oidc-client-secret"
                                type="password"
                                bind:value={oidcSecretInput}
                                placeholder={adminConfig.oidcClientSecretSet ? 'Leave blank to keep existing' : 'Optional for public PKCE'}
                              />
                            </m3e-form-field>
                          </div>
                        </div>
                      </m3e-card>

                      <!-- Authentik Forward-Auth Headers -->
                      <m3e-card variant="filled">
                        <div slot="content" style="display: flex; flex-direction: column; gap: 14px;">
                          <div class="card-row">
                            <div class="leading-group">
                              <div class="icon-tile">
                                <m3e-icon name="shield_person"></m3e-icon>
                              </div>
                              <div class="text-stack">
                                <div class="row-title">Authentik Forward-Auth Headers</div>
                                <div class="row-sub">Trust reverse-proxy headers from Authentik outpost</div>
                              </div>
                            </div>
                            <m3e-switch
                              checked={adminConfig.trustedHeaderEnabled}
                              onchange={() => {
                                if (adminConfig) {
                                  adminConfig.trustedHeaderEnabled = !adminConfig.trustedHeaderEnabled;
                                }
                              }}
                            ></m3e-switch>
                          </div>

                          <div class="form-grid">
                            <m3e-form-field variant="outlined">
                              <label slot="label" for="hdr-user">Username header</label>
                              <input id="hdr-user" bind:value={adminConfig.trustedHeaderUser} />
                            </m3e-form-field>

                            <m3e-form-field variant="outlined">
                              <label slot="label" for="hdr-groups">Groups header</label>
                              <input id="hdr-groups" bind:value={adminConfig.trustedHeaderGroups} />
                            </m3e-form-field>

                            <m3e-form-field variant="outlined">
                              <label slot="label" for="hdr-admin-group">Admin group name</label>
                              <input id="hdr-admin-group" bind:value={adminConfig.trustedHeaderAdminGroup} />
                            </m3e-form-field>

                            <m3e-form-field variant="outlined">
                              <label slot="label" for="pause-grace">Pause grace window (sec)</label>
                              <input
                                id="pause-grace"
                                type="number"
                                min="5"
                                max="3600"
                                bind:value={adminConfig.pauseGraceWindowSec}
                              />
                            </m3e-form-field>
                          </div>

                          <div class="card-row" style="padding-top: 4px;">
                            <div class="row-sub">
                              {#if adminNotice}
                                <span style="color: var(--md-sys-color-primary); font-weight: 500;">
                                  {adminNotice}
                                </span>
                              {:else}
                                Changes take effect immediately for all clients.
                              {/if}
                            </div>
                            <m3e-button variant="filled" type="submit">
                              <m3e-icon slot="icon" name="save"></m3e-icon>
                              Save Configuration
                            </m3e-button>
                          </div>
                        </div>
                      </m3e-card>
                    </div>
                  </section>
                </form>
              {/if}

              <!-- User Moderation -->
              <section class="section-group">
                <div class="section-label">
                  <span>Users & Moderation</span>
                  <span>{adminUsers.length} total</span>
                </div>
                <div class="card-stack">
                  {#each adminUsers as u (u.id)}
                    <m3e-card variant="filled">
                      <div slot="content">
                        <div class="card-row">
                          <div class="leading-group">
                            <div class="icon-tile {u.disabled ? 'offline' : u.role === 'admin' ? 'primary' : 'surface'}">
                              <m3e-icon name={u.disabled ? 'person_off' : u.role === 'admin' ? 'shield_person' : 'person'}></m3e-icon>
                            </div>
                            <div class="text-stack">
                              <div class="row-title">
                                {u.displayName} <span class="mono" style="opacity: 0.7; font-weight: 400;">@{u.username}</span>
                              </div>
                              <div class="row-sub">
                                {u.authSource} · {u.deviceCount} device{u.deviceCount === 1 ? '' : 's'} · {u.sessionCount} active session{u.sessionCount === 1 ? '' : 's'}
                                {#if u.lastSeenAtMs}
                                  · last seen {new Date(u.lastSeenAtMs).toLocaleDateString()}
                                {/if}
                              </div>
                            </div>
                          </div>

                          <div class="actions-inline user-admin-actions">
                            {#if u.disabled}
                              <span class="pill-badge offline">Suspended</span>
                            {/if}
                            <span class="pill-badge {u.role === 'admin' ? 'primary' : 'tonal'}">
                              {u.role}
                            </span>
                            {#if u.id === user.id}
                              <span class="pill-badge">You</span>
                            {:else}
                              <details class="user-actions-dropdown">
                                <summary aria-label={`Manage @${u.username}`}>
                                  <m3e-icon name="more_vert"></m3e-icon>
                                </summary>
                                <div class="user-actions-menu">
                                  <m3e-button
                                    variant="text"
                                    onclick={(event) => {
                                      closeUserActions(event);
                                      void handleToggleUserRole(u);
                                    }}
                                  >
                                    <m3e-icon slot="icon" name={u.role === 'admin' ? 'arrow_downward' : 'admin_panel_settings'}></m3e-icon>
                                    {u.role === 'admin' ? 'Make Member' : 'Make Admin'}
                                  </m3e-button>

                                  <m3e-button
                                    variant="text"
                                    onclick={(event) => {
                                      closeUserActions(event);
                                      void handleToggleUserDisabled(u);
                                    }}
                                  >
                                    <m3e-icon slot="icon" name={u.disabled ? 'how_to_reg' : 'block'}></m3e-icon>
                                    {u.disabled ? 'Unsuspend' : 'Suspend'}
                                  </m3e-button>

                                  <m3e-button
                                    variant="text"
                                    onclick={(event) => {
                                      closeUserActions(event);
                                      void handleRevokeUserSessions(u, true);
                                    }}
                                  >
                                    <m3e-icon slot="icon" name="logout"></m3e-icon>
                                    Kick & Revoke Devices
                                  </m3e-button>

                                  {#if u.authSource === 'local'}
                                    <m3e-button
                                      variant="text"
                                      onclick={(event) => {
                                        closeUserActions(event);
                                        resetPasswordUserId = resetPasswordUserId === u.id ? null : u.id;
                                        resetPasswordInput = '';
                                      }}
                                    >
                                      <m3e-icon slot="icon" name="key"></m3e-icon>
                                      Reset Password
                                    </m3e-button>
                                  {/if}

                                  {#if confirmDeleteUserId === u.id}
                                    <m3e-button
                                      variant="filled"
                                      onclick={(event) => {
                                        closeUserActions(event);
                                        void handleDeleteUser(u);
                                      }}
                                    >
                                      <m3e-icon slot="icon" name="delete_forever"></m3e-icon>
                                      Confirm Remove
                                    </m3e-button>
                                    <m3e-button
                                      variant="text"
                                      onclick={(event) => {
                                        closeUserActions(event);
                                        confirmDeleteUserId = null;
                                      }}
                                    >
                                      Cancel
                                    </m3e-button>
                                  {:else}
                                    <m3e-button
                                      variant="text"
                                      onclick={() => void handleDeleteUser(u)}
                                    >
                                      <m3e-icon slot="icon" name="delete"></m3e-icon>
                                      Remove
                                    </m3e-button>
                                  {/if}
                                </div>
                              </details>
                            {/if}
                          </div>
                        </div>

                        {#if resetPasswordUserId === u.id}
                          <div class="reset-pw-row">
                            <m3e-form-field variant="outlined">
                              <label slot="label" for={`reset-pw-${u.id}`}>New password (min 6 chars)</label>
                              <input
                                id={`reset-pw-${u.id}`}
                                type="password"
                                bind:value={resetPasswordInput}
                                placeholder="Enter new password"
                              />
                            </m3e-form-field>
                            <m3e-button
                              variant="filled"
                              onclick={() => void handleResetUserPassword(u)}
                            >
                              Save Password
                            </m3e-button>
                          </div>
                        {/if}
                      </div>
                    </m3e-card>
                  {/each}
                </div>
              </section>
            {/if}
          </main>
        </div>

        <!-- Mobile Fixed Bottom Navigation Bar -->
        <nav class="mobile-bottom-nav" aria-label="Primary navigation">
          {#each navItems as item}
            <button
              type="button"
              class="bottom-nav-item"
              class:active={activeTab === item.id}
              onclick={() => navigateTab(item.id)}
            >
              <span class="pill">
                <m3e-icon name={item.icon}></m3e-icon>
              </span>
              <span class="label">{item.label}</span>
            </button>
          {/each}
        </nav>
      </div>
    {/if}
  </div>
</m3e-theme>
