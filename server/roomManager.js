import crypto from 'node:crypto';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_PLAYERS_LIMIT = 50;
const MAX_HISTORY_ENTRIES = 50;
const ROOM_IDLE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

function randomToken(bytes = 18) {
  return crypto.randomBytes(bytes).toString('hex');
}

function sanitizeText(value, maxLen = 40) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

export class RoomManager {
  constructor() {
    /** @type {Map<string, object>} */
    this.rooms = new Map();
  }

  generateRoomCode() {
    for (let attempt = 0; attempt < 25; attempt++) {
      let code = '';
      const bytes = crypto.randomBytes(CODE_LENGTH);
      for (let i = 0; i < CODE_LENGTH; i++) {
        code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
      }
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('Could not generate unique room code');
  }

  createRoom({ title, maxPlayers = 4, playerNames = [], mode = 'rank_all' } = {}) {
    const cleanTitle = sanitizeText(title, 48) || 'Buzzer Round';
    const parsedMax = Number.parseInt(maxPlayers, 10);
    const boundedMax = Number.isFinite(parsedMax)
      ? Math.max(1, Math.min(MAX_PLAYERS_LIMIT, parsedMax))
      : 4;

    const cleanNames = Array.isArray(playerNames)
      ? playerNames
          .map((n) => sanitizeText(n, 32))
          .filter((n) => n.length > 0)
          .slice(0, MAX_PLAYERS_LIMIT)
      : [];

    const effectiveMax = Math.max(boundedMax, cleanNames.length);
    const code = this.generateRoomCode();
    const hostToken = randomToken();

    const slots = cleanNames.map((name) => ({
      id: randomToken(8),
      name,
      score: 0,
      claimed: false,
      connected: false,
      token: null,
    }));

    const room = {
      code,
      title: cleanTitle,
      hostToken,
      hostConnected: true,
      maxPlayers: effectiveMax,
      mode: mode === 'first_only' ? 'first_only' : 'rank_all',
      status: 'LOCKED', // 'LOCKED' | 'COUNTDOWN' | 'ARMED'
      countdownValue: 0,
      roundNumber: 1,
      armedAtNs: null,
      armedAtIso: null,
      slots,
      buzzes: [], // { playerId, playerName, rank, reactionMs, deltaMs, timestampNs }
      history: [], // { roundNumber, winnerName, totalBuzzes, buzzes: [...] }
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    };

    this.rooms.set(code, room);
    return {
      room,
      hostToken,
      publicState: this.getPublicState(code),
    };
  }

  getRoom(code) {
    if (typeof code !== 'string') return null;
    const normalized = code.trim().toUpperCase();
    return this.rooms.get(normalized) || null;
  }

  verifyHost(code, hostToken) {
    const room = this.getRoom(code);
    if (!room) return { ok: false, error: 'Room not found' };
    if (!hostToken || room.hostToken !== hostToken) {
      return { ok: false, error: 'Unauthorized host action' };
    }
    room.lastActivityAt = Date.now();
    return { ok: true, room };
  }

  getPublicState(code) {
    const room = this.getRoom(code);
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
      hostConnected: room.hostConnected,
      armedAtIso: room.armedAtIso,
      players: room.slots.map((slot) => ({
        id: slot.id,
        name: slot.name,
        score: slot.score,
        claimed: slot.claimed,
        connected: slot.connected,
      })),
      buzzes: room.buzzes.map(({ timestampNs, ...rest }) => rest),
      history: room.history,
    };
  }

  setHostConnected(code, hostToken, connected) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    check.room.hostConnected = Boolean(connected);
    return { ok: true, room: check.room };
  }

  updateTitle(code, hostToken, title) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const clean = sanitizeText(title, 48);
    if (!clean) return { ok: false, error: 'Room title cannot be empty' };
    check.room.title = clean;
    return { ok: true, room: check.room };
  }

  setMode(code, hostToken, mode) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    if (mode !== 'rank_all' && mode !== 'first_only') {
      return { ok: false, error: 'Invalid mode' };
    }
    check.room.mode = mode;
    return { ok: true, room: check.room };
  }

  setMaxPlayers(code, hostToken, maxPlayers) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const parsed = Number.parseInt(maxPlayers, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_PLAYERS_LIMIT) {
      return { ok: false, error: `Player limit must be between 1 and ${MAX_PLAYERS_LIMIT}` };
    }
    if (parsed < check.room.slots.length) {
      return {
        ok: false,
        error: `Cannot set limit below current player count (${check.room.slots.length})`,
      };
    }
    check.room.maxPlayers = parsed;
    return { ok: true, room: check.room };
  }

  addPlayer(code, hostToken, name) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const room = check.room;

    const cleanName = sanitizeText(name, 32);
    if (!cleanName) return { ok: false, error: 'Player name cannot be empty' };
    if (room.slots.length >= MAX_PLAYERS_LIMIT) {
      return { ok: false, error: `Maximum of ${MAX_PLAYERS_LIMIT} players reached` };
    }

    const slot = {
      id: randomToken(8),
      name: cleanName,
      score: 0,
      claimed: false,
      connected: false,
      token: null,
    };
    room.slots.push(slot);
    if (room.slots.length > room.maxPlayers) {
      room.maxPlayers = room.slots.length;
    }
    return { ok: true, room, player: slot };
  }

  renamePlayer(code, hostToken, playerId, newName) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const room = check.room;

    const cleanName = sanitizeText(newName, 32);
    if (!cleanName) return { ok: false, error: 'Player name cannot be empty' };

    const slot = room.slots.find((s) => s.id === playerId);
    if (!slot) return { ok: false, error: 'Player not found' };

    slot.name = cleanName;
    for (const b of room.buzzes) {
      if (b.playerId === playerId) b.playerName = cleanName;
    }
    return { ok: true, room, player: slot };
  }

  removePlayer(code, hostToken, playerId) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const room = check.room;

    const idx = room.slots.findIndex((s) => s.id === playerId);
    if (idx === -1) return { ok: false, error: 'Player not found' };

    const [removed] = room.slots.splice(idx, 1);
    const oldToken = removed.token;

    // Remove from current buzzes and re-rank remaining buzzes
    const prevLen = room.buzzes.length;
    room.buzzes = room.buzzes.filter((b) => b.playerId !== playerId);
    if (room.buzzes.length !== prevLen && room.buzzes.length > 0) {
      const firstReactionMs = room.buzzes[0].reactionMs;
      room.buzzes.forEach((b, i) => {
        b.rank = i + 1;
        b.deltaMs = i === 0 ? 0 : Math.max(0, b.reactionMs - firstReactionMs);
      });
    }

    return { ok: true, room, removedPlayer: removed, evictedToken: oldToken };
  }

  releaseSeat(code, hostToken, playerId) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const room = check.room;

    const slot = room.slots.find((s) => s.id === playerId);
    if (!slot) return { ok: false, error: 'Player not found' };

    const oldToken = slot.token;
    slot.claimed = false;
    slot.connected = false;
    slot.token = null;

    return { ok: true, room, player: slot, evictedToken: oldToken };
  }

  adjustScore(code, hostToken, playerId, delta) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const room = check.room;

    const slot = room.slots.find((s) => s.id === playerId);
    if (!slot) return { ok: false, error: 'Player not found' };

    const numericDelta = Number(delta);
    if (!Number.isFinite(numericDelta)) {
      return { ok: false, error: 'Invalid score delta' };
    }
    slot.score = Math.round(slot.score + numericDelta);
    return { ok: true, room, player: slot };
  }

  claimSeat(code, { playerId, customName } = {}) {
    const room = this.getRoom(code);
    if (!room) return { ok: false, error: 'Room not found' };
    room.lastActivityAt = Date.now();

    if (playerId) {
      const slot = room.slots.find((s) => s.id === playerId);
      if (!slot) return { ok: false, error: 'Seat not found in this room' };
      if (slot.claimed) {
        return {
          ok: false,
          error: `${slot.name} is already taken. Ask the host to release it if needed.`,
        };
      }

      const playerToken = randomToken();
      slot.claimed = true;
      slot.connected = true;
      slot.token = playerToken;
      return { ok: true, room, player: slot, playerToken };
    }

    const cleanName = sanitizeText(customName, 32);
    if (!cleanName) {
      return { ok: false, error: 'Select your name or enter a name to join' };
    }

    // If a pre-named unclaimed seat matches the typed name case-insensitively, claim it
    const matchingUnclaimed = room.slots.find(
      (s) => !s.claimed && s.name.toLowerCase() === cleanName.toLowerCase()
    );
    if (matchingUnclaimed) {
      const playerToken = randomToken();
      matchingUnclaimed.claimed = true;
      matchingUnclaimed.connected = true;
      matchingUnclaimed.token = playerToken;
      return { ok: true, room, player: matchingUnclaimed, playerToken };
    }

    if (room.slots.length >= room.maxPlayers) {
      return {
        ok: false,
        error: 'Room is full. Pick an available name from the list or ask the host to increase capacity.',
      };
    }

    const playerToken = randomToken();
    const slot = {
      id: randomToken(8),
      name: cleanName,
      score: 0,
      claimed: true,
      connected: true,
      token: playerToken,
    };
    room.slots.push(slot);
    return { ok: true, room, player: slot, playerToken };
  }

  reconnectPlayer(code, playerToken) {
    const room = this.getRoom(code);
    if (!room) return { ok: false, error: 'Room not found' };
    if (!playerToken) return { ok: false, error: 'Missing player token' };

    const slot = room.slots.find((s) => s.token === playerToken);
    if (!slot) return { ok: false, error: 'Seat session expired or released by host' };

    slot.connected = true;
    room.lastActivityAt = Date.now();
    return { ok: true, room, player: slot };
  }

  disconnectPlayer(code, playerToken) {
    const room = this.getRoom(code);
    if (!room || !playerToken) return { ok: false };
    const slot = room.slots.find((s) => s.token === playerToken);
    if (!slot) return { ok: false };
    slot.connected = false;
    room.lastActivityAt = Date.now();
    return { ok: true, room, player: slot };
  }

  leaveSeat(code, playerToken) {
    const room = this.getRoom(code);
    if (!room || !playerToken) return { ok: false, error: 'Room not found' };
    const slot = room.slots.find((s) => s.token === playerToken);
    if (!slot) return { ok: false, error: 'Seat not found' };

    slot.claimed = false;
    slot.connected = false;
    slot.token = null;
    room.lastActivityAt = Date.now();
    return { ok: true, room, player: slot };
  }

  _archiveCurrentRoundIfNeeded(room) {
    if (room.buzzes.length === 0) return false;
    const snapshot = {
      roundNumber: room.roundNumber,
      winnerName: room.buzzes[0].playerName,
      winnerId: room.buzzes[0].playerId,
      totalBuzzes: room.buzzes.length,
      buzzes: room.buzzes.map(({ timestampNs, ...rest }) => rest),
      recordedAt: new Date().toISOString(),
    };
    room.history.unshift(snapshot);
    if (room.history.length > MAX_HISTORY_ENTRIES) {
      room.history.length = MAX_HISTORY_ENTRIES;
    }
    room.roundNumber += 1;
    room.buzzes = [];
    return true;
  }

  setCountdown(code, hostToken, value) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const room = check.room;

    if (room.buzzes.length > 0) {
      this._archiveCurrentRoundIfNeeded(room);
    }

    room.status = 'COUNTDOWN';
    room.countdownValue = Math.max(1, Number.parseInt(value, 10) || 3);
    room.armedAtNs = null;
    room.armedAtIso = null;
    return { ok: true, room };
  }

  armBuzzers(code, hostToken) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const room = check.room;

    if (room.buzzes.length > 0) {
      this._archiveCurrentRoundIfNeeded(room);
    }

    room.status = 'ARMED';
    room.countdownValue = 0;
    room.armedAtNs = process.hrtime.bigint();
    room.armedAtIso = new Date().toISOString();
    return { ok: true, room };
  }

  lockBuzzers(code, hostToken) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const room = check.room;

    room.status = 'LOCKED';
    room.countdownValue = 0;
    return { ok: true, room };
  }

  resetRound(code, hostToken) {
    const check = this.verifyHost(code, hostToken);
    if (!check.ok) return check;
    const room = check.room;

    this._archiveCurrentRoundIfNeeded(room);
    room.buzzes = [];
    room.status = 'LOCKED';
    room.countdownValue = 0;
    room.armedAtNs = null;
    room.armedAtIso = null;
    return { ok: true, room };
  }

  buzz(code, playerToken) {
    const room = this.getRoom(code);
    if (!room) return { ok: false, error: 'Room not found' };
    if (!playerToken) return { ok: false, error: 'Not seated in this room' };

    const slot = room.slots.find((s) => s.token === playerToken);
    if (!slot) return { ok: false, error: 'Seat not claimed' };

    room.lastActivityAt = Date.now();

    if (room.status !== 'ARMED') {
      return { ok: false, accepted: false, reason: 'not_armed', error: 'Buzzers are not active yet' };
    }

    if (room.buzzes.some((b) => b.playerId === slot.id)) {
      return { ok: false, accepted: false, reason: 'already_buzzed', error: 'You already buzzed this round' };
    }

    const nowNs = process.hrtime.bigint();
    const reactionMs = room.armedAtNs
      ? Math.max(0, Math.round(Number(nowNs - room.armedAtNs) / 1e6))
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
      timestampNs: nowNs,
    };

    room.buzzes.push(entry);

    let autoLocked = false;
    if (room.mode === 'first_only' && rank === 1) {
      room.status = 'LOCKED';
      autoLocked = true;
    }

    const { timestampNs, ...publicEntry } = entry;
    return {
      ok: true,
      accepted: true,
      room,
      buzz: publicEntry,
      isFirst: rank === 1,
      autoLocked,
    };
  }

  cleanupIdleRooms(now = Date.now(), ttlMs = ROOM_IDLE_TTL_MS) {
    let removed = 0;
    for (const [code, room] of this.rooms.entries()) {
      const anyConnected = room.hostConnected || room.slots.some((s) => s.connected);
      if (!anyConnected && now - room.lastActivityAt > ttlMs) {
        this.rooms.delete(code);
        removed += 1;
      }
    }
    return removed;
  }
}
