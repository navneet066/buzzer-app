/**
 * Peer-to-Peer WebRTC transport (via PeerJS) for static hosting (e.g. GitHub Pages).
 * The organizer's browser acts as the authoritative room host and ranks buzzes on
 * its single high-resolution monotonic clock (performance.now()).
 */

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_PLAYERS_LIMIT = 50;
const MAX_HISTORY_ENTRIES = 50;
const PEER_PREFIX = 'buzzstage-v1-';

const PEER_OPTIONS = {
  debug: 0,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ],
  },
};

function randomToken(bytes = 12) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function generateRoomCode() {
  const arr = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(arr);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[arr[i] % CODE_ALPHABET.length];
  }
  return code;
}

function sanitizeText(value, maxLen = 40) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

function roomStorageKey(code) {
  return `buzzstage_p2p_room_${code}`;
}

export class P2PTransport {
  constructor({ onMessage, onStatus }) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.mode = 'p2p';

    // Host state (when this browser tab is hosting)
    this.hostPeer = null;
    this.room = null;
    /** @type {Set<object>} */
    this.clientConns = new Set();
    this.countdownTimer = null;

    // Player / viewer state (when connected to a remote host)
    this.clientPeer = null;
    this.hostConn = null;
    this.targetCode = null;
    this.pendingClientMessages = [];
    this.connectTimeout = null;
  }

  start() {
    this.onStatus('online', 'Ready (Web P2P)');
  }

  destroy() {
    this._teardownHost();
    this._teardownClient();
  }

  _teardownHost() {
    if (this.countdownTimer) {
      clearTimeout(this.countdownTimer);
      this.countdownTimer = null;
    }
    for (const conn of this.clientConns) {
      try {
        conn.close();
      } catch {
        // Ignore
      }
    }
    this.clientConns.clear();
    if (this.hostPeer) {
      try {
        this.hostPeer.destroy();
      } catch {
        // Ignore
      }
      this.hostPeer = null;
    }
    this.room = null;
  }

  _teardownClient() {
    if (this.connectTimeout) {
      clearTimeout(this.connectTimeout);
      this.connectTimeout = null;
    }
    if (this.hostConn) {
      try {
        this.hostConn.close();
      } catch {
        // Ignore
      }
      this.hostConn = null;
    }
    if (this.clientPeer) {
      try {
        this.clientPeer.destroy();
      } catch {
        // Ignore
      }
      this.clientPeer = null;
    }
    this.targetCode = null;
    this.pendingClientMessages = [];
  }

  send(msg) {
    if (!msg || typeof msg.type !== 'string') return;

    // Host creation / host reconnection
    if (msg.type === 'create_room') {
      this._createHostRoom(msg);
      return;
    }

    if (msg.type === 'reconnect_host') {
      this._reconnectHostRoom(msg);
      return;
    }

    // Local host control commands
    if (this.room && this._isHostCommand(msg.type)) {
      this._handleHostCommand(msg);
      return;
    }

    // Player / viewer connecting to a room
    if (
      msg.type === 'inspect_room' ||
      msg.type === 'reconnect_player' ||
      (msg.type === 'claim_seat' && (!this.hostConn || !this.hostConn.open))
    ) {
      const code = String(msg.code || this.targetCode || '').trim().toUpperCase();
      if (!code) {
        this.onMessage({ type: 'error', message: 'Missing room code' });
        return;
      }
      this._connectToHost(code, msg);
      return;
    }

    // Already connected to a remote host — forward directly
    if (this.hostConn && this.hostConn.open) {
      this.hostConn.send(msg);
    } else if (this.targetCode) {
      this.pendingClientMessages.push(msg);
    } else {
      this.onMessage({ type: 'error', message: 'Not connected to a room' });
    }
  }

  _isHostCommand(type) {
    return (
      type === 'arm_buzzers' ||
      type === 'start_countdown' ||
      type === 'lock_buzzers' ||
      type === 'reset_round' ||
      type === 'add_player' ||
      type === 'rename_player' ||
      type === 'remove_player' ||
      type === 'release_seat' ||
      type === 'set_max_players' ||
      type === 'adjust_score' ||
      type === 'set_mode' ||
      type === 'update_title'
    );
  }

  /* ========================================================================
     HOST IMPLEMENTATION (Browser acts as authoritative room server)
     ======================================================================== */

  _getPublicState() {
    const room = this.room;
    if (!room) return null;
    return {
      code: room.code,
      title: room.title,
      maxPlayers: room.maxPlayers,
      openSlotsRemaining: Math.max(0, room.maxPlayers - room.slots.length),
      mode: room.mode,
      status: room.status,
      countdownValue: room.countdownValue,
      roundNumber: room.roundNumber,
      hostConnected: true,
      armedAtIso: room.armedAtIso,
      players: room.slots.map((s) => ({
        id: s.id,
        name: s.name,
        score: s.score,
        claimed: s.claimed,
        connected: s.connected,
      })),
      buzzes: room.buzzes.map(({ timestampMs, ...rest }) => rest),
      history: room.history,
    };
  }

  _persistHostRoom() {
    if (!this.room) return;
    try {
      sessionStorage.setItem(roomStorageKey(this.room.code), JSON.stringify(this.room));
    } catch {
      // Ignore quota errors
    }
  }

  _broadcast(payload) {
    this._persistHostRoom();
    this.onMessage(payload);
    for (const conn of this.clientConns) {
      if (conn.open) {
        try {
          conn.send(payload);
        } catch {
          // Ignore closed channel
        }
      }
    }
  }

  _createHostRoom(msg, attempt = 0) {
    this._teardownClient();
    this._teardownHost();

    if (typeof window.Peer !== 'function') {
      this.onMessage({ type: 'error', message: 'PeerJS failed to load. Please refresh the page.' });
      return;
    }

    const cleanTitle = sanitizeText(msg.title, 48) || 'Buzzer Round';
    const parsedMax = Number.parseInt(msg.maxPlayers, 10);
    const boundedMax = Number.isFinite(parsedMax)
      ? Math.max(1, Math.min(MAX_PLAYERS_LIMIT, parsedMax))
      : 4;
    const cleanNames = Array.isArray(msg.playerNames)
      ? msg.playerNames
          .map((n) => sanitizeText(n, 32))
          .filter((n) => n.length > 0)
          .slice(0, MAX_PLAYERS_LIMIT)
      : [];

    const code = generateRoomCode();
    const hostToken = randomToken();

    const room = {
      code,
      title: cleanTitle,
      hostToken,
      maxPlayers: Math.max(boundedMax, cleanNames.length),
      mode: msg.mode === 'first_only' ? 'first_only' : 'rank_all',
      status: 'LOCKED',
      countdownValue: 0,
      roundNumber: 1,
      armedAtPerfMs: null,
      armedAtIso: null,
      slots: cleanNames.map((name) => ({
        id: randomToken(6),
        name,
        score: 0,
        claimed: false,
        connected: false,
        token: null,
      })),
      buzzes: [],
      history: [],
    };

    this.onStatus('warn', 'Opening room…');
    this._openHostPeer(room, { isCreate: true, attempt, createMsg: msg });
  }

  _reconnectHostRoom(msg) {
    const code = String(msg.code || '').trim().toUpperCase();
    let saved = null;
    try {
      const raw = sessionStorage.getItem(roomStorageKey(code));
      saved = raw ? JSON.parse(raw) : null;
    } catch {
      saved = null;
    }

    if (!saved || saved.hostToken !== msg.hostToken) {
      this.onMessage({ type: 'session_invalid', message: 'Host session expired' });
      return;
    }

    // Reset live connection flags on reload until players reconnect
    saved.slots.forEach((s) => {
      s.connected = false;
    });
    if (saved.status === 'COUNTDOWN') {
      saved.status = 'LOCKED';
      saved.countdownValue = 0;
    }

    this._teardownClient();
    this._teardownHost();
    this.onStatus('warn', 'Restoring room…');
    this._openHostPeer(saved, { isCreate: false, attempt: 0 });
  }

  _openHostPeer(room, { isCreate, attempt, createMsg }) {
    const peer = new window.Peer(`${PEER_PREFIX}${room.code}`, PEER_OPTIONS);
    this.hostPeer = peer;
    let opened = false;

    peer.on('open', () => {
      opened = true;
      this.room = room;
      this._persistHostRoom();
      this.onStatus('online', 'Live (Web P2P)');

      const state = this._getPublicState();
      if (isCreate) {
        this.onMessage({
          type: 'room_created',
          code: room.code,
          hostToken: room.hostToken,
          state,
        });
      } else {
        this.onMessage({
          type: 'host_connected',
          code: room.code,
          state,
        });
      }
    });

    peer.on('connection', (conn) => {
      this._attachRemoteClient(conn);
    });

    peer.on('disconnected', () => {
      if (this.hostPeer === peer && !peer.destroyed) {
        this.onStatus('warn', 'Reconnecting…');
        try {
          peer.reconnect();
        } catch {
          // Ignore
        }
      }
    });

    peer.on('error', (err) => {
      if (!opened && err?.type === 'unavailable-id' && isCreate && attempt < 4) {
        try {
          peer.destroy();
        } catch {
          // Ignore
        }
        this._createHostRoom(createMsg, attempt + 1);
        return;
      }

      if (!opened) {
        this.onStatus('offline', 'Connection error');
        this.onMessage({
          type: 'error',
          message:
            err?.type === 'unavailable-id'
              ? 'This room code is still active in another tab.'
              : 'Could not connect to the P2P signaling server. Please try again.',
        });
      }
    });
  }

  _attachRemoteClient(conn) {
    conn._meta = { role: 'viewer', token: null };
    this.clientConns.add(conn);

    conn.on('data', (data) => {
      if (!this.room || !data || typeof data.type !== 'string') return;
      this._handleRemoteClientMessage(conn, data);
    });

    conn.on('close', () => {
      this.clientConns.delete(conn);
      if (this.room && conn._meta.role === 'player' && conn._meta.token) {
        const stillOpen = [...this.clientConns].some(
          (c) => c.open && c._meta?.role === 'player' && c._meta?.token === conn._meta.token
        );
        if (!stillOpen) {
          const slot = this.room.slots.find((s) => s.token === conn._meta.token);
          if (slot) {
            slot.connected = false;
            this._broadcast({ type: 'state_update', state: this._getPublicState() });
          }
        }
      }
    });
  }

  _handleRemoteClientMessage(conn, msg) {
    const room = this.room;

    switch (msg.type) {
      case 'inspect_room': {
        conn._meta = { role: 'viewer', token: null };
        conn.send({ type: 'room_inspected', state: this._getPublicState() });
        return;
      }

      case 'claim_seat': {
        if (msg.playerId) {
          const slot = room.slots.find((s) => s.id === msg.playerId);
          if (!slot) {
            conn.send({ type: 'error', message: 'Seat not found in this room' });
            return;
          }
          if (slot.claimed) {
            conn.send({
              type: 'error',
              message: `${slot.name} is already taken. Ask the host to release it if needed.`,
            });
            return;
          }
          const playerToken = randomToken();
          slot.claimed = true;
          slot.connected = true;
          slot.token = playerToken;
          conn._meta = { role: 'player', token: playerToken };
          const state = this._getPublicState();
          conn.send({
            type: 'seat_claimed',
            code: room.code,
            playerId: slot.id,
            playerName: slot.name,
            playerToken,
            state,
          });
          this._broadcast({ type: 'state_update', state });
          return;
        }

        const cleanName = sanitizeText(msg.customName, 32);
        if (!cleanName) {
          conn.send({ type: 'error', message: 'Select your name or enter a name to join' });
          return;
        }

        const matching = room.slots.find(
          (s) => !s.claimed && s.name.toLowerCase() === cleanName.toLowerCase()
        );
        if (matching) {
          const playerToken = randomToken();
          matching.claimed = true;
          matching.connected = true;
          matching.token = playerToken;
          conn._meta = { role: 'player', token: playerToken };
          const state = this._getPublicState();
          conn.send({
            type: 'seat_claimed',
            code: room.code,
            playerId: matching.id,
            playerName: matching.name,
            playerToken,
            state,
          });
          this._broadcast({ type: 'state_update', state });
          return;
        }

        if (room.slots.length >= room.maxPlayers) {
          conn.send({
            type: 'error',
            message: 'Room is full. Pick an available name or ask the host to increase capacity.',
          });
          return;
        }

        const playerToken = randomToken();
        const slot = {
          id: randomToken(6),
          name: cleanName,
          score: 0,
          claimed: true,
          connected: true,
          token: playerToken,
        };
        room.slots.push(slot);
        conn._meta = { role: 'player', token: playerToken };
        const state = this._getPublicState();
        conn.send({
          type: 'seat_claimed',
          code: room.code,
          playerId: slot.id,
          playerName: slot.name,
          playerToken,
          state,
        });
        this._broadcast({ type: 'state_update', state });
        return;
      }

      case 'reconnect_player': {
        const slot = room.slots.find((s) => s.token && s.token === msg.playerToken);
        if (!slot) {
          conn._meta = { role: 'viewer', token: null };
          conn.send({
            type: 'session_invalid',
            message: 'Seat session expired or released by host',
            state: this._getPublicState(),
          });
          return;
        }
        slot.connected = true;
        conn._meta = { role: 'player', token: slot.token };
        const state = this._getPublicState();
        conn.send({
          type: 'player_connected',
          code: room.code,
          playerId: slot.id,
          playerName: slot.name,
          state,
        });
        this._broadcast({ type: 'state_update', state });
        return;
      }

      case 'leave_seat': {
        if (conn._meta.role !== 'player' || !conn._meta.token) return;
        const slot = room.slots.find((s) => s.token === conn._meta.token);
        if (slot) {
          slot.claimed = false;
          slot.connected = false;
          slot.token = null;
        }
        conn._meta = { role: 'viewer', token: null };
        const state = this._getPublicState();
        conn.send({ type: 'seat_left', state });
        this._broadcast({ type: 'state_update', state });
        return;
      }

      case 'buzz': {
        if (conn._meta.role !== 'player' || !conn._meta.token) {
          conn.send({ type: 'error', message: 'Join a seat before buzzing' });
          return;
        }
        const slot = room.slots.find((s) => s.token === conn._meta.token);
        if (!slot) return;

        if (room.status !== 'ARMED') {
          conn.send({
            type: 'buzz_rejected',
            reason: 'not_armed',
            message: 'Buzzers are not active yet',
          });
          return;
        }

        if (room.buzzes.some((b) => b.playerId === slot.id)) {
          conn.send({
            type: 'buzz_rejected',
            reason: 'already_buzzed',
            message: 'You already buzzed this round',
          });
          return;
        }

        const nowMs = performance.now();
        const reactionMs = room.armedAtPerfMs
          ? Math.max(0, Math.round(nowMs - room.armedAtPerfMs))
          : 0;
        const deltaMs =
          room.buzzes.length === 0 ? 0 : Math.max(0, reactionMs - room.buzzes[0].reactionMs);
        const rank = room.buzzes.length + 1;

        const entry = {
          playerId: slot.id,
          playerName: slot.name,
          rank,
          reactionMs,
          deltaMs,
          timestampMs: nowMs,
        };
        room.buzzes.push(entry);

        let autoLocked = false;
        if (room.mode === 'first_only' && rank === 1) {
          room.status = 'LOCKED';
          autoLocked = true;
        }

        const { timestampMs, ...publicEntry } = entry;
        this._broadcast({
          type: 'buzz_registered',
          buzz: publicEntry,
          isFirst: rank === 1,
          autoLocked,
          state: this._getPublicState(),
        });
        return;
      }
    }
  }

  _notifyEvicted(evictedToken, reason) {
    if (!evictedToken) return;
    const state = this._getPublicState();
    for (const conn of this.clientConns) {
      if (conn.open && conn._meta?.role === 'player' && conn._meta?.token === evictedToken) {
        conn._meta = { role: 'viewer', token: null };
        conn.send({ type: 'seat_evicted', reason, state });
      }
    }
  }

  _archiveRoundIfNeeded() {
    const room = this.room;
    if (!room || room.buzzes.length === 0) return;
    room.history.unshift({
      roundNumber: room.roundNumber,
      winnerName: room.buzzes[0].playerName,
      winnerId: room.buzzes[0].playerId,
      totalBuzzes: room.buzzes.length,
      buzzes: room.buzzes.map(({ timestampMs, ...rest }) => rest),
      recordedAt: new Date().toISOString(),
    });
    if (room.history.length > MAX_HISTORY_ENTRIES) {
      room.history.length = MAX_HISTORY_ENTRIES;
    }
    room.roundNumber += 1;
    room.buzzes = [];
  }

  _clearCountdown() {
    if (this.countdownTimer) {
      clearTimeout(this.countdownTimer);
      this.countdownTimer = null;
    }
  }

  _runCountdownStep(remaining) {
    this._clearCountdown();
    if (!this.room || this.room.status !== 'COUNTDOWN') return;

    if (remaining <= 0) {
      this.room.status = 'ARMED';
      this.room.countdownValue = 0;
      this.room.armedAtPerfMs = performance.now();
      this.room.armedAtIso = new Date().toISOString();
      this._broadcast({ type: 'buzzers_armed', state: this._getPublicState() });
      return;
    }

    this.room.countdownValue = remaining;
    this._broadcast({
      type: 'countdown_tick',
      value: remaining,
      state: this._getPublicState(),
    });

    this.countdownTimer = setTimeout(() => {
      this._runCountdownStep(remaining - 1);
    }, 1000);
  }

  _handleHostCommand(msg) {
    const room = this.room;
    if (!room) return;

    switch (msg.type) {
      case 'arm_buzzers': {
        this._clearCountdown();
        this._archiveRoundIfNeeded();
        room.status = 'ARMED';
        room.countdownValue = 0;
        room.armedAtPerfMs = performance.now();
        room.armedAtIso = new Date().toISOString();
        this._broadcast({ type: 'buzzers_armed', state: this._getPublicState() });
        return;
      }

      case 'start_countdown': {
        const seconds = Math.max(1, Math.min(5, Number.parseInt(msg.seconds, 10) || 3));
        this._clearCountdown();
        this._archiveRoundIfNeeded();
        room.status = 'COUNTDOWN';
        room.countdownValue = seconds;
        room.armedAtPerfMs = null;
        room.armedAtIso = null;
        this._runCountdownStep(seconds);
        return;
      }

      case 'lock_buzzers': {
        this._clearCountdown();
        room.status = 'LOCKED';
        room.countdownValue = 0;
        this._broadcast({ type: 'buzzers_locked', state: this._getPublicState() });
        return;
      }

      case 'reset_round': {
        this._clearCountdown();
        this._archiveRoundIfNeeded();
        room.buzzes = [];
        room.status = 'LOCKED';
        room.countdownValue = 0;
        room.armedAtPerfMs = null;
        room.armedAtIso = null;
        this._broadcast({ type: 'round_reset', state: this._getPublicState() });
        return;
      }

      case 'add_player': {
        const cleanName = sanitizeText(msg.name, 32);
        if (!cleanName || room.slots.length >= MAX_PLAYERS_LIMIT) return;
        room.slots.push({
          id: randomToken(6),
          name: cleanName,
          score: 0,
          claimed: false,
          connected: false,
          token: null,
        });
        if (room.slots.length > room.maxPlayers) room.maxPlayers = room.slots.length;
        this._broadcast({ type: 'state_update', state: this._getPublicState() });
        return;
      }

      case 'rename_player': {
        const cleanName = sanitizeText(msg.name, 32);
        const slot = room.slots.find((s) => s.id === msg.playerId);
        if (!slot || !cleanName) return;
        slot.name = cleanName;
        for (const b of room.buzzes) {
          if (b.playerId === slot.id) b.playerName = cleanName;
        }
        this._broadcast({ type: 'state_update', state: this._getPublicState() });
        return;
      }

      case 'remove_player': {
        const idx = room.slots.findIndex((s) => s.id === msg.playerId);
        if (idx === -1) return;
        const [removed] = room.slots.splice(idx, 1);
        const prevLen = room.buzzes.length;
        room.buzzes = room.buzzes.filter((b) => b.playerId !== msg.playerId);
        if (room.buzzes.length !== prevLen && room.buzzes.length > 0) {
          const firstReactionMs = room.buzzes[0].reactionMs;
          room.buzzes.forEach((b, i) => {
            b.rank = i + 1;
            b.deltaMs = i === 0 ? 0 : Math.max(0, b.reactionMs - firstReactionMs);
          });
        }
        this._notifyEvicted(removed.token, 'The host removed your seat from this room.');
        this._broadcast({ type: 'state_update', state: this._getPublicState() });
        return;
      }

      case 'release_seat': {
        const slot = room.slots.find((s) => s.id === msg.playerId);
        if (!slot) return;
        const oldToken = slot.token;
        slot.claimed = false;
        slot.connected = false;
        slot.token = null;
        this._notifyEvicted(oldToken, 'The host released your seat so you can pick another name.');
        this._broadcast({ type: 'state_update', state: this._getPublicState() });
        return;
      }

      case 'set_max_players': {
        const parsed = Number.parseInt(msg.maxPlayers, 10);
        if (!Number.isFinite(parsed) || parsed < room.slots.length || parsed > MAX_PLAYERS_LIMIT) {
          return;
        }
        room.maxPlayers = parsed;
        this._broadcast({ type: 'state_update', state: this._getPublicState() });
        return;
      }

      case 'adjust_score': {
        const slot = room.slots.find((s) => s.id === msg.playerId);
        const delta = Number(msg.delta);
        if (!slot || !Number.isFinite(delta)) return;
        slot.score = Math.round(slot.score + delta);
        this._broadcast({ type: 'state_update', state: this._getPublicState() });
        return;
      }

      case 'set_mode': {
        if (msg.mode !== 'rank_all' && msg.mode !== 'first_only') return;
        room.mode = msg.mode;
        this._broadcast({ type: 'state_update', state: this._getPublicState() });
        return;
      }

      case 'update_title': {
        const clean = sanitizeText(msg.title, 48);
        if (!clean) return;
        room.title = clean;
        this._broadcast({ type: 'state_update', state: this._getPublicState() });
        return;
      }
    }
  }

  /* ========================================================================
     PLAYER / VIEWER CLIENT IMPLEMENTATION (Connects to host's WebRTC peer)
     ======================================================================== */

  _connectToHost(code, initialMsg) {
    // Reuse existing open connection if targeting the same room
    if (this.hostConn && this.hostConn.open && this.targetCode === code) {
      this.hostConn.send(initialMsg);
      return;
    }

    this._teardownHost();
    this._teardownClient();

    if (typeof window.Peer !== 'function') {
      this.onMessage({ type: 'error', message: 'PeerJS failed to load. Please refresh the page.' });
      return;
    }

    this.targetCode = code;
    this.pendingClientMessages = [initialMsg];
    this.onStatus('warn', `Joining ${code}…`);

    const peer = new window.Peer(undefined, PEER_OPTIONS);
    this.clientPeer = peer;

    const failConnection = (message) => {
      if (this.connectTimeout) {
        clearTimeout(this.connectTimeout);
        this.connectTimeout = null;
      }
      this.onStatus('offline', 'Not connected');
      this.onMessage({ type: 'error', message });
    };

    this.connectTimeout = setTimeout(() => {
      if (!this.hostConn || !this.hostConn.open) {
        failConnection(
          `Could not reach room ${code}. Double-check the code and make sure the organizer's tab is open.`
        );
      }
    }, 12_000);

    peer.on('open', () => {
      const conn = peer.connect(`${PEER_PREFIX}${code}`, { reliable: true });
      this.hostConn = conn;

      conn.on('open', () => {
        if (this.connectTimeout) {
          clearTimeout(this.connectTimeout);
          this.connectTimeout = null;
        }
        this.onStatus('online', 'Connected (P2P)');
        while (this.pendingClientMessages.length > 0) {
          conn.send(this.pendingClientMessages.shift());
        }
      });

      conn.on('data', (data) => {
        if (data && typeof data.type === 'string') {
          this.onMessage(data);
        }
      });

      conn.on('close', () => {
        if (this.hostConn === conn) {
          this.onStatus('offline', 'Host disconnected');
          this.onMessage({
            type: 'error',
            message: 'Connection to the organizer closed.',
          });
        }
      });

      conn.on('error', () => {
        failConnection(`Connection to room ${code} failed.`);
      });
    });

    peer.on('error', (err) => {
      if (err?.type === 'peer-unavailable') {
        failConnection(
          `Room ${code} was not found. Check the room code and make sure the organizer has the room open.`
        );
      } else if (!this.hostConn || !this.hostConn.open) {
        failConnection('Could not connect via WebRTC. Please check your network and try again.');
      }
    });
  }
}
