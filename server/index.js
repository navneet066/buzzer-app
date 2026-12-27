import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import QRCode from 'qrcode';
import { WebSocketServer, WebSocket } from 'ws';
import { RoomManager } from './roomManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        addresses.push(entry.address);
      }
    }
  }
  return addresses;
}

export function createAppServer({ countdownIntervalMs = 1000 } = {}) {
  const app = express();
  const roomManager = new RoomManager();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  /** @type {Map<string, Set<WebSocket>>} */
  const roomSockets = new Map();
  /** @type {Map<string, NodeJS.Timeout>} */
  const countdownTimers = new Map();

  app.use(express.json());
  app.use(express.static(PUBLIC_DIR));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, rooms: roomManager.rooms.size });
  });

  app.get('/api/info', (_req, res) => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : Number(process.env.PORT) || 3000;
    res.json({
      lanAddresses: getLanAddresses(),
      port,
    });
  });

  app.get('/api/rooms/:code', (req, res) => {
    const state = roomManager.getPublicState(req.params.code);
    if (!state) {
      return res.status(404).json({ error: 'Room not found' });
    }
    res.json({ state });
  });

  app.get('/api/qr', async (req, res) => {
    const text = typeof req.query.text === 'string' ? req.query.text.trim() : '';
    if (!text || text.length > 512) {
      return res.status(400).json({ error: 'Invalid QR text' });
    }
    try {
      const svg = await QRCode.toString(text, {
        type: 'svg',
        margin: 1,
        width: 220,
        color: {
          dark: '#141518',
          light: '#F6F5F0',
        },
      });
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.send(svg);
    } catch {
      res.status(500).json({ error: 'Failed to generate QR code' });
    }
  });

  // Fallback to index.html for clean URLs
  app.get('*', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  function sendJson(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function joinSocketRoom(ws, code) {
    const prevCode = ws.meta.roomCode;
    if (prevCode && prevCode !== code) {
      const prevSet = roomSockets.get(prevCode);
      if (prevSet) {
        prevSet.delete(ws);
        if (prevSet.size === 0) roomSockets.delete(prevCode);
      }
    }
    ws.meta.roomCode = code;
    if (!roomSockets.has(code)) {
      roomSockets.set(code, new Set());
    }
    roomSockets.get(code).add(ws);
  }

  function leaveSocketRoom(ws) {
    const code = ws.meta.roomCode;
    if (!code) return;
    const set = roomSockets.get(code);
    if (set) {
      set.delete(ws);
      if (set.size === 0) roomSockets.delete(code);
    }
    ws.meta.roomCode = null;
  }

  function broadcastToRoom(code, payload) {
    const sockets = roomSockets.get(code);
    if (!sockets) return;
    const serialized = JSON.stringify(payload);
    for (const client of sockets) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }

  function notifyEvictedPlayer(code, evictedToken, reason) {
    if (!evictedToken) return;
    const sockets = roomSockets.get(code);
    if (!sockets) return;
    for (const client of sockets) {
      if (client.meta.role === 'player' && client.meta.token === evictedToken) {
        client.meta.role = 'viewer';
        client.meta.token = null;
        sendJson(client, {
          type: 'seat_evicted',
          reason,
          state: roomManager.getPublicState(code),
        });
      }
    }
  }

  function clearCountdown(code) {
    const timer = countdownTimers.get(code);
    if (timer) {
      clearTimeout(timer);
      countdownTimers.delete(code);
    }
  }

  function runCountdownStep(code, hostToken, remaining) {
    clearCountdown(code);
    const room = roomManager.getRoom(code);
    if (!room || room.status !== 'COUNTDOWN') return;

    if (remaining <= 0) {
      const res = roomManager.armBuzzers(code, hostToken);
      if (res.ok) {
        broadcastToRoom(code, {
          type: 'buzzers_armed',
          state: roomManager.getPublicState(code),
        });
      }
      return;
    }

    room.countdownValue = remaining;
    broadcastToRoom(code, {
      type: 'countdown_tick',
      value: remaining,
      state: roomManager.getPublicState(code),
    });

    const timer = setTimeout(() => {
      runCountdownStep(code, hostToken, remaining - 1);
    }, countdownIntervalMs);
    countdownTimers.set(code, timer);
  }

  function handleMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return sendJson(ws, { type: 'error', message: 'Invalid JSON payload' });
    }

    if (!msg || typeof msg.type !== 'string') {
      return sendJson(ws, { type: 'error', message: 'Missing message type' });
    }

    switch (msg.type) {
      case 'create_room': {
        const { room, hostToken, publicState } = roomManager.createRoom({
          title: msg.title,
          maxPlayers: msg.maxPlayers,
          playerNames: msg.playerNames,
          mode: msg.mode,
        });
        ws.meta.role = 'host';
        ws.meta.token = hostToken;
        joinSocketRoom(ws, room.code);
        const address = server.address();
        const port =
          typeof address === 'object' && address ? address.port : Number(process.env.PORT) || 3000;
        return sendJson(ws, {
          type: 'room_created',
          code: room.code,
          hostToken,
          state: publicState,
          serverInfo: { lanAddresses: getLanAddresses(), port },
        });
      }

      case 'reconnect_host': {
        const code = String(msg.code || '').trim().toUpperCase();
        const res = roomManager.setHostConnected(code, msg.hostToken, true);
        if (!res.ok) {
          return sendJson(ws, { type: 'session_invalid', message: res.error });
        }
        ws.meta.role = 'host';
        ws.meta.token = msg.hostToken;
        joinSocketRoom(ws, code);
        const state = roomManager.getPublicState(code);
        const address = server.address();
        const port =
          typeof address === 'object' && address ? address.port : Number(process.env.PORT) || 3000;
        sendJson(ws, {
          type: 'host_connected',
          code,
          state,
          serverInfo: { lanAddresses: getLanAddresses(), port },
        });
        broadcastToRoom(code, { type: 'state_update', state });
        return;
      }

      case 'request_qr': {
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (!text || text.length > 512) return;
        QRCode.toString(text, {
          type: 'svg',
          margin: 1,
          width: 220,
          color: { dark: '#141518', light: '#F6F5F0' },
        })
          .then((svg) => sendJson(ws, { type: 'qr_svg', text, svg }))
          .catch(() => {});
        return;
      }

      case 'inspect_room': {
        const code = String(msg.code || '').trim().toUpperCase();
        const state = roomManager.getPublicState(code);
        if (!state) {
          return sendJson(ws, { type: 'error', message: 'Room not found. Check the room code and try again.' });
        }
        ws.meta.role = 'viewer';
        ws.meta.token = null;
        joinSocketRoom(ws, code);
        return sendJson(ws, { type: 'room_inspected', state });
      }

      case 'claim_seat': {
        const code = String(msg.code || ws.meta.roomCode || '').trim().toUpperCase();
        const res = roomManager.claimSeat(code, {
          playerId: msg.playerId,
          customName: msg.customName,
        });
        if (!res.ok) {
          return sendJson(ws, { type: 'error', message: res.error });
        }
        ws.meta.role = 'player';
        ws.meta.token = res.playerToken;
        joinSocketRoom(ws, code);
        const state = roomManager.getPublicState(code);
        sendJson(ws, {
          type: 'seat_claimed',
          code,
          playerId: res.player.id,
          playerName: res.player.name,
          playerToken: res.playerToken,
          state,
        });
        broadcastToRoom(code, { type: 'state_update', state });
        return;
      }

      case 'reconnect_player': {
        const code = String(msg.code || '').trim().toUpperCase();
        const res = roomManager.reconnectPlayer(code, msg.playerToken);
        if (!res.ok) {
          return sendJson(ws, {
            type: 'session_invalid',
            message: res.error,
            state: roomManager.getPublicState(code),
          });
        }
        ws.meta.role = 'player';
        ws.meta.token = msg.playerToken;
        joinSocketRoom(ws, code);
        const state = roomManager.getPublicState(code);
        sendJson(ws, {
          type: 'player_connected',
          code,
          playerId: res.player.id,
          playerName: res.player.name,
          state,
        });
        broadcastToRoom(code, { type: 'state_update', state });
        return;
      }

      case 'leave_seat': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'player') return;
        const res = roomManager.leaveSeat(code, ws.meta.token);
        if (!res.ok) {
          return sendJson(ws, { type: 'error', message: res.error });
        }
        ws.meta.role = 'viewer';
        ws.meta.token = null;
        const state = roomManager.getPublicState(code);
        sendJson(ws, { type: 'seat_left', state });
        broadcastToRoom(code, { type: 'state_update', state });
        return;
      }

      case 'buzz': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'player') {
          return sendJson(ws, { type: 'error', message: 'Join a seat before buzzing' });
        }
        const res = roomManager.buzz(code, ws.meta.token);
        if (!res.ok) {
          return sendJson(ws, {
            type: 'buzz_rejected',
            reason: res.reason || 'rejected',
            message: res.error,
          });
        }
        const state = roomManager.getPublicState(code);
        broadcastToRoom(code, {
          type: 'buzz_registered',
          buzz: res.buzz,
          isFirst: res.isFirst,
          autoLocked: res.autoLocked,
          state,
        });
        return;
      }

      case 'arm_buzzers': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        clearCountdown(code);
        const res = roomManager.armBuzzers(code, ws.meta.token);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        broadcastToRoom(code, {
          type: 'buzzers_armed',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'start_countdown': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        const seconds = Math.max(1, Math.min(5, Number.parseInt(msg.seconds, 10) || 3));
        clearCountdown(code);
        const res = roomManager.setCountdown(code, ws.meta.token, seconds);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        runCountdownStep(code, ws.meta.token, seconds);
        return;
      }

      case 'lock_buzzers': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        clearCountdown(code);
        const res = roomManager.lockBuzzers(code, ws.meta.token);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        broadcastToRoom(code, {
          type: 'buzzers_locked',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'reset_round': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        clearCountdown(code);
        const res = roomManager.resetRound(code, ws.meta.token);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        broadcastToRoom(code, {
          type: 'round_reset',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'add_player': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        const res = roomManager.addPlayer(code, ws.meta.token, msg.name);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        broadcastToRoom(code, {
          type: 'state_update',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'rename_player': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        const res = roomManager.renamePlayer(code, ws.meta.token, msg.playerId, msg.name);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        broadcastToRoom(code, {
          type: 'state_update',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'remove_player': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        const res = roomManager.removePlayer(code, ws.meta.token, msg.playerId);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        notifyEvictedPlayer(code, res.evictedToken, 'The host removed your seat from this room.');
        broadcastToRoom(code, {
          type: 'state_update',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'release_seat': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        const res = roomManager.releaseSeat(code, ws.meta.token, msg.playerId);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        notifyEvictedPlayer(code, res.evictedToken, 'The host released your seat so you can pick another name.');
        broadcastToRoom(code, {
          type: 'state_update',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'set_max_players': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        const res = roomManager.setMaxPlayers(code, ws.meta.token, msg.maxPlayers);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        broadcastToRoom(code, {
          type: 'state_update',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'adjust_score': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        const res = roomManager.adjustScore(code, ws.meta.token, msg.playerId, msg.delta);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        broadcastToRoom(code, {
          type: 'state_update',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'set_mode': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        const res = roomManager.setMode(code, ws.meta.token, msg.mode);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        broadcastToRoom(code, {
          type: 'state_update',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'update_title': {
        const code = ws.meta.roomCode;
        if (!code || ws.meta.role !== 'host') {
          return sendJson(ws, { type: 'error', message: 'Host permissions required' });
        }
        const res = roomManager.updateTitle(code, ws.meta.token, msg.title);
        if (!res.ok) return sendJson(ws, { type: 'error', message: res.error });
        broadcastToRoom(code, {
          type: 'state_update',
          state: roomManager.getPublicState(code),
        });
        return;
      }

      case 'ping': {
        return sendJson(ws, { type: 'pong', ts: Date.now() });
      }

      default:
        return sendJson(ws, { type: 'error', message: `Unknown message type: ${msg.type}` });
    }
  }

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.meta = { role: null, roomCode: null, token: null };

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (data) => {
      handleMessage(ws, data);
    });

    ws.on('close', () => {
      const { role, roomCode, token } = ws.meta;
      leaveSocketRoom(ws);

      if (!roomCode) return;

      if (role === 'host') {
        const stillHasHost = [...(roomSockets.get(roomCode) || [])].some(
          (client) => client.meta.role === 'host'
        );
        if (!stillHasHost) {
          roomManager.setHostConnected(roomCode, token, false);
          const state = roomManager.getPublicState(roomCode);
          if (state) broadcastToRoom(roomCode, { type: 'state_update', state });
        }
      } else if (role === 'player' && token) {
        const stillHasPlayer = [...(roomSockets.get(roomCode) || [])].some(
          (client) => client.meta.role === 'player' && client.meta.token === token
        );
        if (!stillHasPlayer) {
          roomManager.disconnectPlayer(roomCode, token);
          const state = roomManager.getPublicState(roomCode);
          if (state) broadcastToRoom(roomCode, { type: 'state_update', state });
        }
      }
    });
  });

  const heartbeatInterval = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30_000);
  heartbeatInterval.unref();

  const cleanupInterval = setInterval(() => {
    roomManager.cleanupIdleRooms();
  }, 15 * 60_000);
  cleanupInterval.unref();

  function closeAll() {
    clearInterval(heartbeatInterval);
    clearInterval(cleanupInterval);
    for (const timer of countdownTimers.values()) {
      clearTimeout(timer);
    }
    countdownTimers.clear();
    for (const ws of wss.clients) {
      ws.terminate();
    }
    return new Promise((resolve) => {
      wss.close(() => {
        server.close(() => resolve());
      });
    });
  }

  return { app, server, wss, roomManager, closeAll };
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const PORT = Number.parseInt(process.env.PORT, 10) || 3000;
  const HOST = process.env.HOST || '0.0.0.0';
  const { server } = createAppServer();

  server.listen(PORT, HOST, () => {
    const lan = getLanAddresses();
    console.log(`\n  BUZZSTAGE — Real-time Multiplayer Buzzer`);
    console.log(`  Local:   http://localhost:${PORT}`);
    for (const ip of lan) {
      console.log(`  Network: http://${ip}:${PORT}`);
    }
    console.log('');
  });
}
