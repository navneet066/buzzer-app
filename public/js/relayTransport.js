/**
 * Cloud WSS Relay transport (MQTT over TLS WebSockets) for static hosting (GitHub Pages).
 * Works reliably on 5G cellular (CGNAT / Symmetric NAT), strict Wi-Fi, iOS Safari, and Android Chrome.
 * Retains room state on the broker so players can immediately see the room even if the organizer
 * momentarily switches apps (e.g. to WhatsApp) to share the room code or link.
 */

const PRIMARY_FIRST_CHARS = 'ABCDEFGHJKLM'; // Broker 0 (HiveMQ Frankfurt)
const FALLBACK_FIRST_CHARS = 'NPQRSTUVWXYZ'; // Broker 1 (EMQX Global)
const REST_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_PLAYERS_LIMIT = 50;
const MAX_HISTORY_ENTRIES = 50;
const ROOM_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours
const TOPIC_PREFIX = 'buzzstage/v2';

const BROKERS = [
  {
    index: 0,
    name: 'HiveMQ',
    url: 'wss://broker.hivemq.com:8884/mqtt',
    firstChars: PRIMARY_FIRST_CHARS,
  },
  {
    index: 1,
    name: 'EMQX',
    url: 'wss://broker.emqx.io:8084/mqtt',
    firstChars: FALLBACK_FIRST_CHARS,
  },
];

function randomToken(bytes = 12) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function generateRoomCode(brokerIndex = 0) {
  const broker = BROKERS[brokerIndex] || BROKERS[0];
  const arr = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(arr);
  let code = broker.firstChars[arr[0] % broker.firstChars.length];
  for (let i = 1; i < CODE_LENGTH; i++) {
    code += REST_ALPHABET[arr[i] % REST_ALPHABET.length];
  }
  return code;
}

function brokerForRoomCode(code) {
  const first = String(code || '').trim().toUpperCase().charAt(0);
  if (FALLBACK_FIRST_CHARS.includes(first)) return BROKERS[1];
  return BROKERS[0];
}

function sanitizeText(value, maxLen = 40) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

function roomStorageKey(code) {
  return `buzzstage_relay_room_${code}`;
}

export class RelayTransport {
  constructor({ onMessage, onStatus }) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.mode = 'relay';

    this.clientId = `bz_${randomToken(8)}`;
    this.mqttClient = null;
    this.activeBroker = null;

    // Host state
    this.isHost = false;
    this.room = null;
    this.seq = 0;
    this.countdownTimer = null;
    this.processedReqIds = new Set();
    /** @type {Map<string, string>} token -> remote clientId */
    this.tokenToClientId = new Map();

    // Player / viewer state
    this.targetCode = null;
    this.inspectedRoomReceived = false;
    this.lastSeqSeen = 0;
    this.joinTimeout = null;
    this.pendingRequestTimers = new Map();
    this.playerToken = null;

    this._onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        this._ensureAwake();
      }
    };
    this._onOnline = () => {
      this._ensureAwake();
    };
  }

  start() {
    document.addEventListener('visibilitychange', this._onVisibilityChange);
    window.addEventListener('online', this._onOnline);
    this.onStatus('online', 'Ready (Cloud Relay)');
  }

  destroy() {
    document.removeEventListener('visibilitychange', this._onVisibilityChange);
    window.removeEventListener('online', this._onOnline);
    this._teardown();
  }

  disconnectRoom() {
    if (this.isHost && this.room && this.mqttClient?.connected) {
      // Clear retained state on broker when host explicitly leaves
      try {
        this.mqttClient.publish(`${TOPIC_PREFIX}/${this.room.code}/state`, '', {
          qos: 1,
          retain: true,
        });
      } catch {
        // Ignore
      }
    }
    this._teardown();
    this.onStatus('online', 'Ready (Cloud Relay)');
  }

  _teardown() {
    if (this.countdownTimer) {
      clearTimeout(this.countdownTimer);
      this.countdownTimer = null;
    }
    if (this.joinTimeout) {
      clearTimeout(this.joinTimeout);
      this.joinTimeout = null;
    }
    for (const timer of this.pendingRequestTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingRequestTimers.clear();

    if (this.mqttClient) {
      try {
        this.mqttClient.end(true);
      } catch {
        // Ignore
      }
      this.mqttClient = null;
    }

    this.activeBroker = null;
    this.isHost = false;
    this.room = null;
    this.seq = 0;
    this.processedReqIds.clear();
    this.tokenToClientId.clear();
    this.targetCode = null;
    this.inspectedRoomReceived = false;
    this.lastSeqSeen = 0;
    this.playerToken = null;
  }

  _ensureAwake() {
    if (!this.mqttClient) return;
    if (!this.mqttClient.connected) {
      try {
        this.mqttClient.reconnect();
      } catch {
        // Ignore
      }
    }
  }

  _connectBroker(broker, { onReady, onFail }) {
    if (typeof window.mqtt?.connect !== 'function') {
      onFail('Real-time client library failed to load. Please refresh the page.');
      return;
    }

    if (this.mqttClient && this.activeBroker?.index === broker.index && this.mqttClient.connected) {
      onReady(this.mqttClient);
      return;
    }

    if (this.mqttClient) {
      try {
        this.mqttClient.end(true);
      } catch {
        // Ignore
      }
      this.mqttClient = null;
    }

    this.activeBroker = broker;
    let settled = false;

    const client = window.mqtt.connect(broker.url, {
      clientId: `${this.clientId}_${Math.floor(Math.random() * 1000)}`,
      clean: true,
      keepalive: 30,
      reconnectPeriod: 1500,
      connectTimeout: 5500,
    });
    this.mqttClient = client;

    const initialTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          client.end(true);
        } catch {
          // Ignore
        }
        onFail(`Timed out connecting to ${broker.name} relay`);
      }
    }, 6000);

    client.on('connect', () => {
      if (!settled) {
        settled = true;
        clearTimeout(initialTimer);
        onReady(client);
      } else {
        // Reconnected after mobile sleep or network blip
        this._resubscribeOnReconnect(client);
      }
    });

    client.on('reconnect', () => {
      if (settled) {
        this.onStatus('warn', 'Reconnecting…');
      }
    });

    client.on('offline', () => {
      if (settled) {
        this.onStatus('warn', 'Reconnecting…');
      }
    });

    client.on('message', (topic, payload) => {
      this._handleMqttMessage(topic, payload);
    });

    client.on('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(initialTimer);
        try {
          client.end(true);
        } catch {
          // Ignore
        }
        onFail(`Failed to connect to ${broker.name} relay`);
      }
    });
  }

  _resubscribeOnReconnect(client) {
    if (this.isHost && this.room) {
      const code = this.room.code;
      client.subscribe(`${TOPIC_PREFIX}/${code}/req`, { qos: 1 });
      this._publishRoomState('state_update');
      this.onStatus('online', 'Live');
    } else if (this.targetCode) {
      const code = this.targetCode;
      client.subscribe(`${TOPIC_PREFIX}/${code}/state`, { qos: 1 });
      client.subscribe(`${TOPIC_PREFIX}/${code}/reply/${this.clientId}`, { qos: 1 });
      this.onStatus('online', 'Connected');
    }
  }

  send(msg) {
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'create_room') {
      this._createHostRoom(msg);
      return;
    }

    if (msg.type === 'reconnect_host') {
      this._reconnectHostRoom(msg);
      return;
    }

    if (this.isHost && this.room && this._isHostCommand(msg.type)) {
      this._handleHostCommand(msg);
      return;
    }

    if (msg.type === 'inspect_room' || msg.type === 'reconnect_player') {
      const code = String(msg.code || this.targetCode || '').trim().toUpperCase();
      if (!code) {
        this.onMessage({ type: 'error', message: 'Missing room code' });
        return;
      }
      this._joinAsPlayerOrViewer(code, msg);
      return;
    }

    if (msg.type === 'claim_seat') {
      const code = String(msg.code || this.targetCode || '').trim().toUpperCase();
      if (!code) {
        this.onMessage({ type: 'error', message: 'Missing room code' });
        return;
      }
      if (!this.mqttClient || !this.mqttClient.connected || this.targetCode !== code) {
        this._joinAsPlayerOrViewer(code, msg);
      } else {
        this._sendPlayerRequest(code, msg, { retryable: true });
      }
      return;
    }

    if (this.targetCode && this.mqttClient?.connected) {
      const retryable = msg.type === 'leave_seat';
      this._sendPlayerRequest(this.targetCode, msg, { retryable });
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
     HOST IMPLEMENTATION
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
      // Ignore storage errors
    }
  }

  _publishRoomState(eventType, extra = {}) {
    if (!this.room) return;
    this.seq += 1;
    const publicState = this._getPublicState();
    this._persistHostRoom();

    const localPayload = {
      type: eventType,
      ...extra,
      state: publicState,
    };
    this.onMessage(localPayload);

    if (this.mqttClient?.connected) {
      const wirePayload = JSON.stringify({
        seq: this.seq,
        eventType,
        ...extra,
        state: publicState,
        updatedAt: Date.now(),
      });
      this.mqttClient.publish(`${TOPIC_PREFIX}/${this.room.code}/state`, wirePayload, {
        qos: 1,
        retain: true,
      });
    }
  }

  _sendHostReply(clientId, payload) {
    if (!this.room || !clientId || !this.mqttClient?.connected) return;
    this.mqttClient.publish(
      `${TOPIC_PREFIX}/${this.room.code}/reply/${clientId}`,
      JSON.stringify(payload),
      { qos: 1, retain: false }
    );
  }

  _createHostRoom(msg, brokerIdx = 0) {
    this._teardown();
    const broker = BROKERS[brokerIdx];
    if (!broker) {
      this.onStatus('offline', 'Connection failed');
      this.onMessage({
        type: 'error',
        message: 'Could not reach the real-time relay servers. Check your internet connection and retry.',
      });
      return;
    }

    this.onStatus('warn', 'Opening room…');

    this._connectBroker(broker, {
      onReady: (client) => {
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

        const code = generateRoomCode(broker.index);
        const hostToken = randomToken();

        this.isHost = true;
        this.seq = 0;
        this.room = {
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

        client.subscribe(`${TOPIC_PREFIX}/${code}/req`, { qos: 1 }, (err) => {
          if (err) {
            this.onMessage({ type: 'error', message: 'Failed to open room channel. Please try again.' });
            return;
          }
          this.onStatus('online', 'Live');
          this._persistHostRoom();

          const publicState = this._getPublicState();
          this.seq += 1;
          client.publish(
            `${TOPIC_PREFIX}/${code}/state`,
            JSON.stringify({
              seq: this.seq,
              eventType: 'state_update',
              state: publicState,
              updatedAt: Date.now(),
            }),
            { qos: 1, retain: true }
          );

          this.onMessage({
            type: 'room_created',
            code,
            hostToken,
            state: publicState,
          });
        });
      },
      onFail: () => {
        // Automatically fail over to secondary broker
        this._createHostRoom(msg, brokerIdx + 1);
      },
    });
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

    if (saved.status === 'COUNTDOWN') {
      saved.status = 'LOCKED';
      saved.countdownValue = 0;
    }

    this._teardown();
    const broker = brokerForRoomCode(code);
    this.onStatus('warn', 'Restoring room…');

    this._connectBroker(broker, {
      onReady: (client) => {
        this.isHost = true;
        this.room = saved;
        client.subscribe(`${TOPIC_PREFIX}/${code}/req`, { qos: 1 }, () => {
          this.onStatus('online', 'Live');
          const publicState = this._getPublicState();
          this.seq += 1;
          client.publish(
            `${TOPIC_PREFIX}/${code}/state`,
            JSON.stringify({
              seq: this.seq,
              eventType: 'state_update',
              state: publicState,
              updatedAt: Date.now(),
            }),
            { qos: 1, retain: true }
          );
          this.onMessage({
            type: 'host_connected',
            code,
            state: publicState,
          });
        });
      },
      onFail: (reason) => {
        this.onStatus('offline', 'Not connected');
        this.onMessage({ type: 'error', message: reason });
      },
    });
  }

  _handleHostRemoteRequest(envelope) {
    const room = this.room;
    if (!room || !envelope || !envelope.msg) return;

    const { reqId, clientId, msg } = envelope;
    if (reqId) {
      if (this.processedReqIds.has(reqId)) return;
      this.processedReqIds.add(reqId);
      if (this.processedReqIds.size > 500) {
        const oldest = this.processedReqIds.values().next().value;
        this.processedReqIds.delete(oldest);
      }
    }

    switch (msg.type) {
      case 'inspect_room': {
        this._sendHostReply(clientId, {
          reqId,
          type: 'room_inspected',
          state: this._getPublicState(),
        });
        return;
      }

      case 'claim_seat': {
        if (msg.playerId) {
          const slot = room.slots.find((s) => s.id === msg.playerId);
          if (!slot) {
            this._sendHostReply(clientId, { reqId, type: 'error', message: 'Seat not found in this room' });
            return;
          }
          if (slot.claimed) {
            this._sendHostReply(clientId, {
              reqId,
              type: 'error',
              message: `${slot.name} is already taken. Ask the host to release it if needed.`,
            });
            return;
          }
          const playerToken = randomToken();
          slot.claimed = true;
          slot.connected = true;
          slot.token = playerToken;
          this.tokenToClientId.set(playerToken, clientId);

          const state = this._getPublicState();
          this._sendHostReply(clientId, {
            reqId,
            type: 'seat_claimed',
            code: room.code,
            playerId: slot.id,
            playerName: slot.name,
            playerToken,
            state,
          });
          this._publishRoomState('state_update');
          return;
        }

        const cleanName = sanitizeText(msg.customName, 32);
        if (!cleanName) {
          this._sendHostReply(clientId, {
            reqId,
            type: 'error',
            message: 'Select your name or enter a name to join',
          });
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
          this.tokenToClientId.set(playerToken, clientId);
          const state = this._getPublicState();
          this._sendHostReply(clientId, {
            reqId,
            type: 'seat_claimed',
            code: room.code,
            playerId: matching.id,
            playerName: matching.name,
            playerToken,
            state,
          });
          this._publishRoomState('state_update');
          return;
        }

        if (room.slots.length >= room.maxPlayers) {
          this._sendHostReply(clientId, {
            reqId,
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
        this.tokenToClientId.set(playerToken, clientId);
        const state = this._getPublicState();
        this._sendHostReply(clientId, {
          reqId,
          type: 'seat_claimed',
          code: room.code,
          playerId: slot.id,
          playerName: slot.name,
          playerToken,
          state,
        });
        this._publishRoomState('state_update');
        return;
      }

      case 'reconnect_player': {
        const slot = room.slots.find((s) => s.token && s.token === msg.playerToken);
        if (!slot) {
          this._sendHostReply(clientId, {
            reqId,
            type: 'session_invalid',
            message: 'Seat session expired or released by host',
            state: this._getPublicState(),
          });
          return;
        }
        slot.connected = true;
        this.tokenToClientId.set(slot.token, clientId);
        const state = this._getPublicState();
        this._sendHostReply(clientId, {
          reqId,
          type: 'player_connected',
          code: room.code,
          playerId: slot.id,
          playerName: slot.name,
          state,
        });
        this._publishRoomState('state_update');
        return;
      }

      case 'leave_seat': {
        const slot = room.slots.find((s) => s.token && s.token === msg.playerToken);
        if (slot) {
          this.tokenToClientId.delete(slot.token);
          slot.claimed = false;
          slot.connected = false;
          slot.token = null;
        }
        this._sendHostReply(clientId, {
          reqId,
          type: 'seat_left',
          state: this._getPublicState(),
        });
        this._publishRoomState('state_update');
        return;
      }

      case 'buzz': {
        const slot = room.slots.find((s) => s.token && s.token === msg.playerToken);
        if (!slot) {
          this._sendHostReply(clientId, { reqId, type: 'error', message: 'Join a seat before buzzing' });
          return;
        }
        if (room.status !== 'ARMED') {
          this._sendHostReply(clientId, {
            reqId,
            type: 'buzz_rejected',
            reason: 'not_armed',
            message: 'Buzzers are not active yet',
          });
          return;
        }
        if (room.buzzes.some((b) => b.playerId === slot.id)) {
          this._sendHostReply(clientId, {
            reqId,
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
        this._publishRoomState('buzz_registered', {
          buzz: publicEntry,
          isFirst: rank === 1,
          autoLocked,
        });
        return;
      }
    }
  }

  _notifyEvicted(evictedToken, reason) {
    if (!evictedToken) return;
    const clientId = this.tokenToClientId.get(evictedToken);
    this.tokenToClientId.delete(evictedToken);
    if (clientId) {
      this._sendHostReply(clientId, {
        type: 'seat_evicted',
        reason,
        state: this._getPublicState(),
      });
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
      this._publishRoomState('buzzers_armed');
      return;
    }

    this.room.countdownValue = remaining;
    this._publishRoomState('countdown_tick', { value: remaining });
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
        this._publishRoomState('buzzers_armed');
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
        this._publishRoomState('buzzers_locked');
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
        this._publishRoomState('round_reset');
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
        this._publishRoomState('state_update');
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
        this._publishRoomState('state_update');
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
        this._publishRoomState('state_update');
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
        this._publishRoomState('state_update');
        return;
      }

      case 'set_max_players': {
        const parsed = Number.parseInt(msg.maxPlayers, 10);
        if (!Number.isFinite(parsed) || parsed < room.slots.length || parsed > MAX_PLAYERS_LIMIT) {
          return;
        }
        room.maxPlayers = parsed;
        this._publishRoomState('state_update');
        return;
      }

      case 'adjust_score': {
        const slot = room.slots.find((s) => s.id === msg.playerId);
        const delta = Number(msg.delta);
        if (!slot || !Number.isFinite(delta)) return;
        slot.score = Math.round(slot.score + delta);
        this._publishRoomState('state_update');
        return;
      }

      case 'set_mode': {
        if (msg.mode !== 'rank_all' && msg.mode !== 'first_only') return;
        room.mode = msg.mode;
        this._publishRoomState('state_update');
        return;
      }

      case 'update_title': {
        const clean = sanitizeText(msg.title, 48);
        if (!clean) return;
        room.title = clean;
        this._publishRoomState('state_update');
        return;
      }
    }
  }

  /* ========================================================================
     PLAYER / VIEWER IMPLEMENTATION
     ======================================================================== */

  _joinAsPlayerOrViewer(code, initialMsg) {
    this._teardown();
    this.targetCode = code;
    this.inspectedRoomReceived = false;
    this.lastSeqSeen = 0;

    if (initialMsg.playerToken) {
      this.playerToken = initialMsg.playerToken;
    }

    const broker = brokerForRoomCode(code);
    this.onStatus('warn', `Joining ${code}…`);

    this._connectBroker(broker, {
      onReady: (client) => {
        const stateTopic = `${TOPIC_PREFIX}/${code}/state`;
        const replyTopic = `${TOPIC_PREFIX}/${code}/reply/${this.clientId}`;

        client.subscribe([stateTopic, replyTopic], { qos: 1 }, (err) => {
          if (err) {
            this.onStatus('offline', 'Not connected');
            this.onMessage({ type: 'error', message: 'Failed to join room channel.' });
            return;
          }

          // Also ping host directly if reconnecting or claiming immediately
          if (initialMsg.type === 'reconnect_player' || initialMsg.type === 'claim_seat') {
            this._sendPlayerRequest(code, initialMsg, { retryable: true });
          } else {
            this._sendPlayerRequest(code, { type: 'inspect_room', code }, { retryable: false });
          }

          this.joinTimeout = setTimeout(() => {
            if (!this.inspectedRoomReceived && this.targetCode === code) {
              this.onStatus('offline', 'Not connected');
              this.onMessage({
                type: 'error',
                message: `Room ${code} was not found. Double-check the room code and make sure the organizer created the room.`,
              });
            }
          }, 5500);
        });
      },
      onFail: () => {
        this.onStatus('offline', 'Not connected');
        this.onMessage({
          type: 'error',
          message: 'Could not reach the real-time relay server. Check your internet connection and retry.',
        });
      },
    });
  }

  _sendPlayerRequest(code, msg, { retryable = false } = {}) {
    if (!this.mqttClient?.connected) return;
    const reqId = randomToken(6);
    const enrichedMsg =
      this.playerToken && !msg.playerToken ? { ...msg, playerToken: this.playerToken } : msg;

    const sendOnce = () => {
      if (!this.mqttClient?.connected || this.targetCode !== code) return;
      this.mqttClient.publish(
        `${TOPIC_PREFIX}/${code}/req`,
        JSON.stringify({ reqId, clientId: this.clientId, msg: enrichedMsg }),
        { qos: 1, retain: false }
      );
    };

    sendOnce();

    if (retryable) {
      let attempts = 1;
      const scheduleRetry = () => {
        const timer = setTimeout(() => {
          if (!this.pendingRequestTimers.has(reqId)) return;
          if (attempts >= 4) {
            this.pendingRequestTimers.delete(reqId);
            this.onMessage({
              type: 'error',
              message:
                'Organizer did not respond yet. Ask the organizer to keep the host screen open, then try again.',
            });
            return;
          }
          attempts += 1;
          sendOnce();
          scheduleRetry();
        }, 2500);
        this.pendingRequestTimers.set(reqId, timer);
      };
      scheduleRetry();
    }
  }

  _clearPendingRequest(reqId) {
    if (!reqId) return;
    const timer = this.pendingRequestTimers.get(reqId);
    if (timer) {
      clearTimeout(timer);
      this.pendingRequestTimers.delete(reqId);
    }
  }

  _handleMqttMessage(topic, payloadBuf) {
    const raw = payloadBuf.toString();
    if (!raw) return;

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }

    // Host receives player requests
    if (this.isHost && this.room && topic === `${TOPIC_PREFIX}/${this.room.code}/req`) {
      this._handleHostRemoteRequest(data);
      return;
    }

    if (!this.targetCode) return;

    // Player receives targeted reply from host
    if (topic === `${TOPIC_PREFIX}/${this.targetCode}/reply/${this.clientId}`) {
      this._clearPendingRequest(data.reqId);
      if (data.type === 'seat_claimed' && data.playerToken) {
        this.playerToken = data.playerToken;
      } else if (data.type === 'seat_left' || data.type === 'seat_evicted') {
        this.playerToken = null;
      }

      if (data.type === 'room_inspected' || data.type === 'seat_claimed' || data.type === 'player_connected') {
        this.inspectedRoomReceived = true;
        if (this.joinTimeout) {
          clearTimeout(this.joinTimeout);
          this.joinTimeout = null;
        }
        this.onStatus('online', 'Connected');
      }

      this.onMessage(data);
      return;
    }

    // Player / viewer receives retained or live room state broadcast
    if (topic === `${TOPIC_PREFIX}/${this.targetCode}/state`) {
      if (!data.state || !data.state.code) return;
      if (data.updatedAt && Date.now() - data.updatedAt > ROOM_MAX_AGE_MS) {
        return; // Ignore very old retained room
      }

      if (!this.inspectedRoomReceived) {
        this.inspectedRoomReceived = true;
        if (this.joinTimeout) {
          clearTimeout(this.joinTimeout);
          this.joinTimeout = null;
        }
        this.lastSeqSeen = data.seq || 0;
        this.onStatus('online', 'Connected');
        // If we are still a viewer waiting to inspect, open seat picker immediately!
        if (!this.playerToken) {
          this.onMessage({ type: 'room_inspected', state: data.state });
        } else {
          this.onMessage({ type: 'state_update', state: data.state });
        }
        return;
      }

      if (data.seq && data.seq <= this.lastSeqSeen) return;
      if (data.seq) this.lastSeqSeen = data.seq;

      this.onMessage({
        type: data.eventType || 'state_update',
        buzz: data.buzz,
        isFirst: data.isFirst,
        autoLocked: data.autoLocked,
        value: data.value,
        state: data.state,
      });
    }
  }
}
