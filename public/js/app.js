import { soundEngine } from './audio.js';

/* ==========================================================================
   DOM References
   ========================================================================== */

const views = {
  landing: document.getElementById('view-landing'),
  host: document.getElementById('view-host'),
  seatPicker: document.getElementById('view-seat-picker'),
  player: document.getElementById('view-player'),
};

const el = {
  navBrandLink: document.getElementById('nav-brand-link'),
  btnSoundToggle: document.getElementById('btn-sound-toggle'),
  connDot: document.getElementById('conn-dot'),
  connText: document.getElementById('conn-text'),
  toastStack: document.getElementById('toast-stack'),

  // Landing
  formCreateRoom: document.getElementById('form-create-room'),
  inputRoomTitle: document.getElementById('input-room-title'),
  inputPlayerCount: document.getElementById('input-player-count'),
  btnCountDec: document.getElementById('btn-count-dec'),
  btnCountInc: document.getElementById('btn-count-inc'),
  btnToggleBulk: document.getElementById('btn-toggle-bulk'),
  rosterInputs: document.getElementById('roster-inputs'),
  bulkNamesWrap: document.getElementById('bulk-names-wrap'),
  textareaBulkNames: document.getElementById('textarea-bulk-names'),
  modeCreateRankAll: document.getElementById('mode-create-rank-all'),
  modeCreateFirstOnly: document.getElementById('mode-create-first-only'),
  formJoinRoom: document.getElementById('form-join-room'),
  inputJoinCode: document.getElementById('input-join-code'),

  // Host Console
  hostRoomTitle: document.getElementById('host-room-title'),
  hostRoomCode: document.getElementById('host-room-code'),
  btnCopyCode: document.getElementById('btn-copy-code'),
  btnHostLeave: document.getElementById('btn-host-leave'),
  hostRoundLabel: document.getElementById('host-round-label'),
  hostStatePill: document.getElementById('host-state-pill'),
  btnArmBuzzers: document.getElementById('btn-arm-buzzers'),
  btnCountdownStart: document.getElementById('btn-countdown-start'),
  btnLockBuzzers: document.getElementById('btn-lock-buzzers'),
  btnResetRound: document.getElementById('btn-reset-round'),
  hostStageDisplay: document.getElementById('host-stage-display'),
  hostHistoryPanel: document.getElementById('host-history-panel'),
  hostHistoryList: document.getElementById('host-history-list'),
  hostQrFrame: document.getElementById('host-qr-frame'),
  hostShareUrl: document.getElementById('host-share-url'),
  btnCopyLink: document.getElementById('btn-copy-link'),
  hostLanHint: document.getElementById('host-lan-hint'),
  hostRosterSummary: document.getElementById('host-roster-summary'),
  btnHostCapDec: document.getElementById('btn-host-cap-dec'),
  inputHostCap: document.getElementById('input-host-cap'),
  btnHostCapInc: document.getElementById('btn-host-cap-inc'),
  hostModeRankAll: document.getElementById('host-mode-rank-all'),
  hostModeFirstOnly: document.getElementById('host-mode-first-only'),
  hostRosterList: document.getElementById('host-roster-list'),
  formAddPlayer: document.getElementById('form-add-player'),
  inputAddPlayer: document.getElementById('input-add-player'),

  // Seat Picker
  pickerRoomCode: document.getElementById('picker-room-code'),
  headingPickSeat: document.getElementById('heading-pick-seat'),
  pickerSubtitle: document.getElementById('picker-subtitle'),
  btnPickerBack: document.getElementById('btn-picker-back'),
  seatGrid: document.getElementById('seat-grid'),
  openSlotBox: document.getElementById('open-slot-box'),
  openSlotCount: document.getElementById('open-slot-count'),
  formCustomSeat: document.getElementById('form-custom-seat'),
  inputCustomName: document.getElementById('input-custom-name'),

  // Player Buzzer Stage
  playerNameDisplay: document.getElementById('player-name-display'),
  playerRoomMeta: document.getElementById('player-room-meta'),
  btnPlayerSwitch: document.getElementById('btn-player-switch'),
  btnBuzzer: document.getElementById('btn-buzzer'),
  buzzerMainText: document.getElementById('buzzer-main-text'),
  buzzerSubText: document.getElementById('buzzer-sub-text'),
  playerStatusCaption: document.getElementById('player-status-caption'),
  playerRankingsPanel: document.getElementById('player-rankings-panel'),
  playerRankingsRound: document.getElementById('player-rankings-round'),
  playerBuzzList: document.getElementById('player-buzz-list'),
};

/* ==========================================================================
   Client State
   ========================================================================== */

const state = {
  ws: null,
  wsConnected: false,
  reconnectDelay: 800,
  pendingMessages: [],

  activeView: 'landing',
  role: null, // 'host' | 'player' | 'viewer' | null
  roomCode: null,
  hostToken: null,
  playerToken: null,
  playerId: null,
  room: null,

  // Create form state
  createCount: 4,
  createNames: ['', '', '', ''],
  createBulkMode: false,
  createMode: 'rank_all',

  // UI helpers
  soundEnabled: true,
  serverInfo: null,
  liveTimerRaf: null,
  armedLocalPerfMs: null,
  buzzPendingLocal: false,
};

/* ==========================================================================
   Utilities
   ========================================================================== */

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(3)}s`;
}

function formatDelta(ms) {
  if (ms === 0) return 'FIRST';
  return `+${(ms / 1000).toFixed(3)}s`;
}

function showToast(message, variant = 'default') {
  const toast = document.createElement('div');
  toast.className = `toast${variant !== 'default' ? ` toast-${variant}` : ''}`;
  toast.textContent = message;
  el.toastStack.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 200ms ease';
    setTimeout(() => toast.remove(), 220);
  }, 3200);
}

function showView(viewKey) {
  state.activeView = viewKey;
  for (const [key, node] of Object.entries(views)) {
    node.classList.toggle('hidden', key !== viewKey);
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
  if (viewKey !== 'host') {
    stopLiveTimer();
  }
}

function setUrlRoomParam(code) {
  const url = new URL(window.location.href);
  if (code) {
    url.searchParams.set('room', code);
  } else {
    url.searchParams.delete('room');
  }
  window.history.replaceState({}, '', url.toString());
}

function saveSession(role, code, payload) {
  try {
    sessionStorage.setItem(`buzzstage_${role}_${code}`, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

function loadSession(role, code) {
  try {
    const raw = sessionStorage.getItem(`buzzstage_${role}_${code}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function clearSession(role, code) {
  if (!code) return;
  try {
    sessionStorage.removeItem(`buzzstage_${role}_${code}`);
  } catch {
    // Ignore
  }
}

function copyText(text, label = 'Copied') {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showToast(label, 'success'),
      () => fallbackCopy(text, label)
    );
  } else {
    fallbackCopy(text, label);
  }
}

function fallbackCopy(text, label) {
  const input = document.createElement('input');
  input.value = text;
  document.body.appendChild(input);
  input.select();
  try {
    document.execCommand('copy');
    showToast(label, 'success');
  } catch {
    showToast('Copy failed — select and copy manually', 'error');
  }
  input.remove();
}

/* ==========================================================================
   WebSocket Layer
   ========================================================================== */

function updateConnectionBadge(status, label) {
  el.connDot.className = `dot dot-${status}`;
  el.connText.textContent = label;
}

function sendWs(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  } else {
    state.pendingMessages.push(payload);
  }
}

function connectWebSocket() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/ws`;
  updateConnectionBadge('warn', 'Connecting');

  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.addEventListener('open', () => {
    state.wsConnected = true;
    state.reconnectDelay = 800;
    updateConnectionBadge('online', 'Connected');

    // Re-attach active session on reconnect
    if (state.role === 'host' && state.roomCode && state.hostToken) {
      ws.send(JSON.stringify({
        type: 'reconnect_host',
        code: state.roomCode,
        hostToken: state.hostToken,
      }));
    } else if (state.role === 'player' && state.roomCode && state.playerToken) {
      ws.send(JSON.stringify({
        type: 'reconnect_player',
        code: state.roomCode,
        playerToken: state.playerToken,
      }));
    } else if (state.role === 'viewer' && state.roomCode) {
      ws.send(JSON.stringify({
        type: 'inspect_room',
        code: state.roomCode,
      }));
    }

    // Flush queued messages
    while (state.pendingMessages.length > 0) {
      ws.send(JSON.stringify(state.pendingMessages.shift()));
    }
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  });

  ws.addEventListener('close', () => {
    state.wsConnected = false;
    updateConnectionBadge('offline', 'Reconnecting');
    setTimeout(() => {
      state.reconnectDelay = Math.min(state.reconnectDelay * 1.6, 5000);
      connectWebSocket();
    }, state.reconnectDelay);
  });

  ws.addEventListener('error', () => {
    ws.close();
  });
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'room_created': {
      state.role = 'host';
      state.roomCode = msg.code;
      state.hostToken = msg.hostToken;
      state.room = msg.state;
      if (msg.serverInfo) state.serverInfo = msg.serverInfo;
      saveSession('host', msg.code, { code: msg.code, hostToken: msg.hostToken });
      setUrlRoomParam(msg.code);
      showView('host');
      renderHostView();
      showToast(`Room ${msg.code} created`, 'success');
      break;
    }

    case 'host_connected': {
      state.role = 'host';
      state.roomCode = msg.code;
      state.room = msg.state;
      if (msg.serverInfo) state.serverInfo = msg.serverInfo;
      setUrlRoomParam(msg.code);
      showView('host');
      renderHostView();
      break;
    }

    case 'qr_svg': {
      if (msg.text === getShareUrl() && typeof msg.svg === 'string' && msg.svg.startsWith('<svg')) {
        el.hostQrFrame.innerHTML = msg.svg;
      }
      break;
    }

    case 'room_inspected': {
      state.role = 'viewer';
      state.roomCode = msg.state.code;
      state.room = msg.state;
      setUrlRoomParam(msg.state.code);
      showView('seatPicker');
      renderSeatPicker();
      break;
    }

    case 'seat_claimed': {
      state.role = 'player';
      state.roomCode = msg.code;
      state.playerId = msg.playerId;
      state.playerToken = msg.playerToken;
      state.room = msg.state;
      state.buzzPendingLocal = false;
      saveSession('player', msg.code, {
        code: msg.code,
        playerId: msg.playerId,
        playerToken: msg.playerToken,
      });
      setUrlRoomParam(msg.code);
      showView('player');
      renderPlayerView();
      showToast(`Joined as ${msg.playerName}`, 'success');
      break;
    }

    case 'player_connected': {
      state.role = 'player';
      state.roomCode = msg.code;
      state.playerId = msg.playerId;
      state.room = msg.state;
      state.buzzPendingLocal = false;
      setUrlRoomParam(msg.code);
      showView('player');
      renderPlayerView();
      break;
    }

    case 'seat_left': {
      clearSession('player', state.roomCode);
      state.role = 'viewer';
      state.playerId = null;
      state.playerToken = null;
      state.room = msg.state;
      showView('seatPicker');
      renderSeatPicker();
      break;
    }

    case 'seat_evicted': {
      clearSession('player', state.roomCode);
      state.role = 'viewer';
      state.playerId = null;
      state.playerToken = null;
      state.room = msg.state;
      showView('seatPicker');
      renderSeatPicker();
      showToast(msg.reason || 'Your seat was released by the host', 'error');
      break;
    }

    case 'session_invalid': {
      if (state.roomCode) {
        clearSession('host', state.roomCode);
        clearSession('player', state.roomCode);
      }
      if (msg.state) {
        state.role = 'viewer';
        state.room = msg.state;
        state.playerId = null;
        state.playerToken = null;
        showView('seatPicker');
        renderSeatPicker();
      } else {
        resetToLanding();
      }
      showToast(msg.message || 'Session expired', 'error');
      break;
    }

    case 'state_update': {
      state.room = msg.state;
      renderCurrentView();
      break;
    }

    case 'countdown_tick': {
      state.room = msg.state;
      state.buzzPendingLocal = false;
      soundEngine.playCountdownTick();
      renderCurrentView();
      break;
    }

    case 'buzzers_armed': {
      state.room = msg.state;
      state.buzzPendingLocal = false;
      state.armedLocalPerfMs = performance.now();
      soundEngine.playArmed();
      renderCurrentView();
      break;
    }

    case 'buzzers_locked': {
      state.room = msg.state;
      state.buzzPendingLocal = false;
      soundEngine.playLock();
      renderCurrentView();
      break;
    }

    case 'round_reset': {
      state.room = msg.state;
      state.buzzPendingLocal = false;
      state.armedLocalPerfMs = null;
      renderCurrentView();
      break;
    }

    case 'buzz_registered': {
      state.room = msg.state;
      if (msg.buzz && msg.buzz.playerId === state.playerId) {
        state.buzzPendingLocal = false;
      }
      if (msg.isFirst) {
        soundEngine.playFirstBuzz();
      } else {
        soundEngine.playSecondaryBuzz();
      }
      renderCurrentView();
      break;
    }

    case 'buzz_rejected': {
      state.buzzPendingLocal = false;
      if (msg.reason === 'not_armed') {
        showToast('Wait for the host to activate buzzers', 'error');
      }
      renderCurrentView();
      break;
    }

    case 'error': {
      showToast(msg.message || 'Something went wrong', 'error');
      break;
    }
  }
}

function renderCurrentView() {
  if (state.activeView === 'host') renderHostView();
  else if (state.activeView === 'seatPicker') renderSeatPicker();
  else if (state.activeView === 'player') renderPlayerView();
}

function resetToLanding() {
  state.role = null;
  state.roomCode = null;
  state.hostToken = null;
  state.playerToken = null;
  state.playerId = null;
  state.room = null;
  setUrlRoomParam(null);
  showView('landing');
}

/* ==========================================================================
   Landing — Create Room Roster Builder
   ========================================================================== */

function syncCreateRosterCount(newCount) {
  const bounded = Math.max(1, Math.min(50, Number.parseInt(newCount, 10) || 1));
  state.createCount = bounded;
  el.inputPlayerCount.value = String(bounded);

  while (state.createNames.length < bounded) {
    state.createNames.push('');
  }
  state.createNames.length = bounded;
  renderCreateRosterInputs();
}

function renderCreateRosterInputs() {
  el.rosterInputs.innerHTML = '';
  for (let i = 0; i < state.createCount; i++) {
    const wrap = document.createElement('div');
    wrap.className = 'player-input-wrap';

    const num = document.createElement('span');
    num.className = 'player-num';
    num.textContent = String(i + 1).padStart(2, '0');

    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 32;
    input.placeholder = `Player ${i + 1}`;
    input.value = state.createNames[i] || '';
    input.dataset.index = String(i);
    input.setAttribute('aria-label', `Player ${i + 1} name`);

    input.addEventListener('input', (e) => {
      state.createNames[i] = e.target.value;
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const next = el.rosterInputs.querySelector(`input[data-index="${i + 1}"]`);
        if (next) next.focus();
      }
    });

    wrap.append(num, input);
    el.rosterInputs.appendChild(wrap);
  }
}

function toggleBulkMode() {
  state.createBulkMode = !state.createBulkMode;
  if (state.createBulkMode) {
    el.textareaBulkNames.value = state.createNames.filter((n) => n.trim()).join('\n');
    el.rosterInputs.classList.add('hidden');
    el.bulkNamesWrap.classList.remove('hidden');
    el.btnToggleBulk.textContent = 'Individual fields';
    el.textareaBulkNames.focus();
  } else {
    const lines = el.textareaBulkNames.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length > 0) {
      state.createCount = Math.max(state.createCount, Math.min(50, lines.length));
      el.inputPlayerCount.value = String(state.createCount);
      state.createNames = Array.from({ length: state.createCount }, (_, idx) => lines[idx] || '');
    }
    el.bulkNamesWrap.classList.add('hidden');
    el.rosterInputs.classList.remove('hidden');
    el.btnToggleBulk.textContent = 'Bulk paste';
    renderCreateRosterInputs();
  }
}

/* ==========================================================================
   Host Console Rendering
   ========================================================================== */

function getShareUrl() {
  if (!state.roomCode) return window.location.origin;
  const isLocalhost =
    window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  if (isLocalhost && state.serverInfo && state.serverInfo.lanAddresses?.length > 0) {
    const lanIp = state.serverInfo.lanAddresses[0];
    const port = window.location.port || state.serverInfo.port || 3000;
    return `${window.location.protocol}//${lanIp}:${port}/?room=${state.roomCode}`;
  }
  return `${window.location.origin}/?room=${state.roomCode}`;
}

function updateShareLinks() {
  if (!state.roomCode) return;
  const shareUrl = getShareUrl();
  el.hostShareUrl.textContent = shareUrl;

  if (el.hostQrFrame.dataset.qrText !== shareUrl) {
    el.hostQrFrame.dataset.qrText = shareUrl;
    sendWs({ type: 'request_qr', text: shareUrl });
  }

  const isLocalhost =
    window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  if (isLocalhost && state.serverInfo && state.serverInfo.lanAddresses?.length > 0) {
    el.hostLanHint.classList.remove('hidden');
    el.hostLanHint.innerHTML = `Same Wi-Fi share URL: <code>${escapeHtml(shareUrl)}</code>`;
  } else {
    el.hostLanHint.classList.add('hidden');
  }
}

function stopLiveTimer() {
  if (state.liveTimerRaf) {
    cancelAnimationFrame(state.liveTimerRaf);
    state.liveTimerRaf = null;
  }
}

function startLiveTimer() {
  stopLiveTimer();
  const tick = () => {
    const timerEl = document.getElementById('host-live-timer');
    if (!timerEl || !state.room || state.room.status !== 'ARMED' || state.room.buzzes.length > 0) {
      stopLiveTimer();
      return;
    }
    const baseMs = state.armedLocalPerfMs ?? performance.now();
    const elapsedSec = Math.max(0, (performance.now() - baseMs) / 1000);
    timerEl.textContent = `${elapsedSec.toFixed(1)}s`;
    state.liveTimerRaf = requestAnimationFrame(tick);
  };
  state.liveTimerRaf = requestAnimationFrame(tick);
}

function renderHostView() {
  const room = state.room;
  if (!room) return;

  el.hostRoomTitle.textContent = room.title;
  el.hostRoomCode.textContent = room.code;
  el.hostRoundLabel.textContent = `Round ${room.roundNumber}`;
  updateShareLinks();

  // Status pill
  if (room.status === 'ARMED') {
    el.hostStatePill.className = 'state-pill state-pill-armed';
    el.hostStatePill.textContent = 'Buzzers Live';
  } else if (room.status === 'COUNTDOWN') {
    el.hostStatePill.className = 'state-pill state-pill-countdown';
    el.hostStatePill.textContent = `Starting in ${room.countdownValue}`;
  } else {
    el.hostStatePill.className = 'state-pill state-pill-locked';
    el.hostStatePill.textContent = 'Standby';
  }

  // Control buttons state
  const hasBuzzes = room.buzzes.length > 0;
  el.btnArmBuzzers.querySelector('span').textContent = hasBuzzes
    ? 'Next Round & Activate'
    : 'Activate Buzzers';
  el.btnArmBuzzers.disabled = room.status === 'ARMED' && !hasBuzzes;
  el.btnCountdownStart.disabled = room.status === 'COUNTDOWN';
  el.btnLockBuzzers.disabled = room.status === 'LOCKED';
  el.btnResetRound.disabled = room.status === 'LOCKED' && !hasBuzzes;

  // Stage display
  renderHostStage(room);

  // Mode toggle & capacity
  el.inputHostCap.value = String(room.maxPlayers);
  el.btnHostCapDec.disabled = room.maxPlayers <= Math.max(1, room.players.length);
  el.btnHostCapInc.disabled = room.maxPlayers >= 50;
  el.hostModeRankAll.classList.toggle('active', room.mode === 'rank_all');
  el.hostModeFirstOnly.classList.toggle('active', room.mode === 'first_only');

  const claimedCount = room.players.filter((p) => p.claimed).length;
  el.hostRosterSummary.textContent = `(${claimedCount} joined · ${room.players.length}/${room.maxPlayers} seats)`;

  // Roster list
  renderHostRoster(room);

  // History list
  renderHostHistory(room);
}

function renderHostStage(room) {
  if (room.status === 'COUNTDOWN') {
    stopLiveTimer();
    el.hostStageDisplay.innerHTML = `
      <div class="stage-empty">
        <div class="countdown-big">${room.countdownValue}</div>
        <p class="stage-empty-sub" style="margin-top: 10px;">Get ready to buzz…</p>
      </div>
    `;
    return;
  }

  if (room.buzzes.length === 0) {
    if (room.status === 'ARMED') {
      if (!state.armedLocalPerfMs) state.armedLocalPerfMs = performance.now();
      el.hostStageDisplay.innerHTML = `
        <div class="stage-empty">
          <div id="host-live-timer" class="live-timer">0.0s</div>
          <p class="stage-empty-title">Buzzers are LIVE</p>
          <p class="stage-empty-sub">Waiting for the first player to buzz in…</p>
        </div>
      `;
      startLiveTimer();
    } else {
      stopLiveTimer();
      el.hostStageDisplay.innerHTML = `
        <div class="stage-empty">
          <p class="stage-empty-title">Buzzers in Standby</p>
          <p class="stage-empty-sub">
            Click <strong>Activate Buzzers</strong> or press <strong>Spacebar</strong> when ready for Round ${room.roundNumber}.
          </p>
        </div>
      `;
    }
    return;
  }

  // At least one player buzzed!
  stopLiveTimer();
  const [first, ...rest] = room.buzzes;
  const rowsHtml = [first, ...rest]
    .map((b) => {
      const firstClass = b.rank === 1 ? ' buzz-row-first' : '';
      return `
        <li class="buzz-row${firstClass}">
          <span class="rank-num">#${b.rank}</span>
          <span class="buzz-player-name">${escapeHtml(b.playerName)}</span>
          <div class="buzz-timing">
            <div class="buzz-delta">${formatDelta(b.deltaMs)}</div>
            <div class="buzz-reaction">${formatSeconds(b.reactionMs)}</div>
          </div>
        </li>
      `;
    })
    .join('');

  el.hostStageDisplay.innerHTML = `
    <div class="winner-card">
      <div>
        <div class="winner-rank-tag">1st to Buzz · Round ${room.roundNumber}</div>
        <h3 class="winner-name">${escapeHtml(first.playerName)}</h3>
        <div class="winner-meta">
          <span>Reaction: ${formatSeconds(first.reactionMs)}</span>
          <span>·</span>
          <span>${room.buzzes.length} of ${room.players.length || room.maxPlayers} buzzed</span>
        </div>
      </div>
      <div style="display: flex; gap: 8px; flex-shrink: 0;">
        <button class="btn btn-emerald" type="button" data-award-player="${escapeHtml(first.playerId)}" data-delta="1">
          +1 Point
        </button>
      </div>
    </div>
    <ol class="buzz-list">${rowsHtml}</ol>
  `;

  const awardBtn = el.hostStageDisplay.querySelector('[data-award-player]');
  if (awardBtn) {
    awardBtn.addEventListener('click', () => {
      sendWs({
        type: 'adjust_score',
        playerId: awardBtn.dataset.awardPlayer,
        delta: 1,
      });
      showToast(`Awarded +1 point to ${first.playerName}`, 'success');
    });
  }
}

function renderHostRoster(room) {
  el.hostRosterList.innerHTML = '';

  if (room.players.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'field-hint';
    empty.style.padding = '12px 4px';
    empty.textContent = 'No named seats yet. Players can type their own name when joining, or add names below.';
    el.hostRosterList.appendChild(empty);
    return;
  }

  for (const player of room.players) {
    const li = document.createElement('li');
    li.className = 'roster-item';

    const dotClass = player.connected ? 'dot-online' : player.claimed ? 'dot-warn' : '';
    const statusText = player.connected
      ? 'Online'
      : player.claimed
      ? 'Reconnecting'
      : 'Unclaimed';

    li.innerHTML = `
      <div class="roster-player-info">
        <span class="dot ${dotClass}" title="${statusText}"></span>
        <div style="min-width: 0;">
          <button class="roster-name-btn" type="button" data-action="rename" title="Click to rename">
            ${escapeHtml(player.name)}
          </button>
          <div class="roster-status-label">${statusText}</div>
        </div>
      </div>
      <div class="roster-actions">
        <div class="score-pill" aria-label="Score for ${escapeHtml(player.name)}">
          <button class="score-btn" type="button" data-action="score-dec" title="Subtract point">−</button>
          <span class="score-val">${player.score}</span>
          <button class="score-btn" type="button" data-action="score-inc" title="Add point">+</button>
        </div>
        ${
          player.claimed
            ? `<button class="btn-danger-ghost" type="button" data-action="release" title="Release seat so another device can claim it">Release</button>`
            : ''
        }
        <button class="btn-danger-ghost" type="button" data-action="remove" title="Remove player">✕</button>
      </div>
    `;

    li.querySelector('[data-action="rename"]').addEventListener('click', () => {
      const updated = window.prompt('Rename player:', player.name);
      if (updated && updated.trim() && updated.trim() !== player.name) {
        sendWs({ type: 'rename_player', playerId: player.id, name: updated.trim() });
      }
    });

    li.querySelector('[data-action="score-dec"]').addEventListener('click', () => {
      sendWs({ type: 'adjust_score', playerId: player.id, delta: -1 });
    });

    li.querySelector('[data-action="score-inc"]').addEventListener('click', () => {
      sendWs({ type: 'adjust_score', playerId: player.id, delta: 1 });
    });

    const releaseBtn = li.querySelector('[data-action="release"]');
    if (releaseBtn) {
      releaseBtn.addEventListener('click', () => {
        sendWs({ type: 'release_seat', playerId: player.id });
      });
    }

    li.querySelector('[data-action="remove"]').addEventListener('click', () => {
      sendWs({ type: 'remove_player', playerId: player.id });
    });

    el.hostRosterList.appendChild(li);
  }
}

function renderHostHistory(room) {
  if (!room.history || room.history.length === 0) {
    el.hostHistoryPanel.classList.add('hidden');
    return;
  }

  el.hostHistoryPanel.classList.remove('hidden');
  el.hostHistoryList.innerHTML = room.history
    .slice(0, 8)
    .map((entry) => {
      const orderStr = entry.buzzes
        .map((b) => `#${b.rank} ${escapeHtml(b.playerName)}`)
        .join(' → ');
      return `
        <li class="history-item">
          <div style="min-width: 0;">
            <span class="history-round">R${entry.roundNumber}</span>
            <strong>${escapeHtml(entry.winnerName)}</strong>
            <div class="history-order">${orderStr}</div>
          </div>
          <span class="field-hint" style="flex-shrink: 0;">${entry.totalBuzzes} buzz${entry.totalBuzzes === 1 ? '' : 'es'}</span>
        </li>
      `;
    })
    .join('');
}

/* ==========================================================================
   Seat Picker Rendering
   ========================================================================== */

function renderSeatPicker() {
  const room = state.room;
  if (!room) return;

  el.pickerRoomCode.textContent = `ROOM ${room.code} · ${room.title.toUpperCase()}`;
  el.seatGrid.innerHTML = '';

  if (room.players.length > 0) {
    el.pickerSubtitle.textContent = 'Tap your name below to claim your buzzer.';
    for (const player of room.players) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'seat-card';
      btn.disabled = player.claimed;
      btn.innerHTML = `
        <span class="seat-card-name">${escapeHtml(player.name)}</span>
        <span class="seat-card-status">${player.claimed ? 'Already joined' : 'Tap to join'}</span>
      `;
      btn.addEventListener('click', () => {
        soundEngine.unlock();
        sendWs({ type: 'claim_seat', code: room.code, playerId: player.id });
      });
      el.seatGrid.appendChild(btn);
    }
  } else {
    el.pickerSubtitle.textContent = 'Enter your name below to join the buzzer room.';
  }

  if (room.openSlotsRemaining > 0) {
    el.openSlotBox.classList.remove('hidden');
    el.openSlotCount.textContent = String(room.openSlotsRemaining);
  } else {
    el.openSlotBox.classList.add('hidden');
  }
}

/* ==========================================================================
   Player Buzzer Stage Rendering
   ========================================================================== */

function triggerPlayerBuzz() {
  const room = state.room;
  if (!room || state.role !== 'player') return;
  if (room.status !== 'ARMED') return;
  if (state.buzzPendingLocal) return;
  if (room.buzzes.some((b) => b.playerId === state.playerId)) return;

  soundEngine.unlock();
  state.buzzPendingLocal = true;
  el.btnBuzzer.classList.add('pressed');
  if (navigator.vibrate) {
    navigator.vibrate(45);
  }
  sendWs({ type: 'buzz' });
}

function renderPlayerView() {
  const room = state.room;
  if (!room) return;

  const me = room.players.find((p) => p.id === state.playerId);
  if (!me) return;

  el.playerNameDisplay.textContent = me.name;
  el.playerRoomMeta.textContent = `${room.title} · Room ${room.code} · Round ${room.roundNumber} · Score: ${me.score}`;

  const myBuzz = room.buzzes.find((b) => b.playerId === state.playerId);
  el.btnBuzzer.classList.remove('pressed');

  if (myBuzz) {
    const isFirst = myBuzz.rank === 1;
    el.btnBuzzer.dataset.state = isFirst ? 'buzzed-first' : 'buzzed-other';
    el.btnBuzzer.disabled = true;
    el.buzzerMainText.className = 'buzzer-main-label';
    el.buzzerMainText.textContent = isFirst ? '#1 FIRST!' : `RANK #${myBuzz.rank}`;
    el.buzzerSubText.textContent = isFirst
      ? formatSeconds(myBuzz.reactionMs)
      : `${formatDelta(myBuzz.deltaMs)} BEHIND #1`;
    el.playerStatusCaption.textContent = isFirst
      ? `You buzzed in first in ${formatSeconds(myBuzz.reactionMs)}!`
      : `You buzzed #${myBuzz.rank} (${formatDelta(myBuzz.deltaMs)} behind ${room.buzzes[0].playerName}).`;
  } else if (room.status === 'COUNTDOWN') {
    el.btnBuzzer.dataset.state = 'countdown';
    el.btnBuzzer.disabled = true;
    el.buzzerMainText.className = 'buzzer-countdown-num';
    el.buzzerMainText.textContent = String(room.countdownValue);
    el.buzzerSubText.textContent = 'GET READY';
    el.playerStatusCaption.textContent = 'Hold tight — buzzers activate in a moment…';
  } else if (room.status === 'ARMED') {
    el.btnBuzzer.dataset.state = 'armed';
    el.btnBuzzer.disabled = false;
    el.buzzerMainText.className = 'buzzer-main-label';
    el.buzzerMainText.textContent = 'BUZZ!';
    el.buzzerSubText.textContent = 'TAP OR PRESS SPACE';
    el.playerStatusCaption.textContent =
      room.buzzes.length > 0
        ? `${room.buzzes[0].playerName} buzzed 1st — buzz now to lock your rank!`
        : 'BUZZERS ARE LIVE — Hit the button!';
  } else {
    el.btnBuzzer.dataset.state = 'locked';
    el.btnBuzzer.disabled = true;
    el.buzzerMainText.className = 'buzzer-main-label';
    el.buzzerMainText.textContent = 'STANDBY';
    el.buzzerSubText.textContent = 'WAIT FOR HOST';
    el.playerStatusCaption.textContent =
      room.buzzes.length > 0
        ? `Round locked. ${room.buzzes[0].playerName} buzzed first.`
        : 'Waiting for the organizer to activate buzzers…';
  }

  // Player live rankings panel
  if (room.buzzes.length > 0) {
    el.playerRankingsPanel.classList.remove('hidden');
    el.playerRankingsRound.textContent = `Round ${room.roundNumber}`;
    el.playerBuzzList.innerHTML = room.buzzes
      .map((b) => {
        const isMe = b.playerId === state.playerId;
        const classes = ['buzz-row'];
        if (b.rank === 1) classes.push('buzz-row-first');
        if (isMe) classes.push('buzz-row-me');
        return `
          <li class="${classes.join(' ')}">
            <span class="rank-num">#${b.rank}</span>
            <span class="buzz-player-name">${escapeHtml(b.playerName)}${isMe ? ' (You)' : ''}</span>
            <div class="buzz-timing">
              <div class="buzz-delta">${formatDelta(b.deltaMs)}</div>
              <div class="buzz-reaction">${formatSeconds(b.reactionMs)}</div>
            </div>
          </li>
        `;
      })
      .join('');
  } else {
    el.playerRankingsPanel.classList.add('hidden');
  }
}

/* ==========================================================================
   Event Wiring
   ========================================================================== */

el.navBrandLink.addEventListener('click', (e) => {
  e.preventDefault();
  if (state.activeView !== 'landing') {
    if (state.role === 'player') {
      sendWs({ type: 'leave_seat' });
    }
    resetToLanding();
  }
});

el.btnSoundToggle.addEventListener('click', () => {
  state.soundEnabled = !state.soundEnabled;
  soundEngine.setEnabled(state.soundEnabled);
  el.btnSoundToggle.textContent = state.soundEnabled ? 'Sound: On' : 'Sound: Off';
  el.btnSoundToggle.setAttribute('aria-pressed', String(state.soundEnabled));
  if (state.soundEnabled) soundEngine.unlock();
});

// Landing: player count stepper
el.btnCountDec.addEventListener('click', () => syncCreateRosterCount(state.createCount - 1));
el.btnCountInc.addEventListener('click', () => syncCreateRosterCount(state.createCount + 1));
el.inputPlayerCount.addEventListener('change', (e) => syncCreateRosterCount(e.target.value));
el.btnToggleBulk.addEventListener('click', toggleBulkMode);

// Landing: buzzer mode selector
for (const btn of [el.modeCreateRankAll, el.modeCreateFirstOnly]) {
  btn.addEventListener('click', () => {
    state.createMode = btn.dataset.mode;
    el.modeCreateRankAll.classList.toggle('active', state.createMode === 'rank_all');
    el.modeCreateFirstOnly.classList.toggle('active', state.createMode === 'first_only');
  });
}

// Landing: create room submit
el.formCreateRoom.addEventListener('submit', (e) => {
  e.preventDefault();
  soundEngine.unlock();

  let names;
  if (state.createBulkMode) {
    names = el.textareaBulkNames.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } else {
    names = state.createNames.map((s) => s.trim()).filter(Boolean);
  }

  sendWs({
    type: 'create_room',
    title: el.inputRoomTitle.value.trim() || 'Buzzer Round',
    maxPlayers: Math.max(state.createCount, names.length),
    playerNames: names,
    mode: state.createMode,
  });
});

// Landing: join room submit
el.inputJoinCode.addEventListener('input', (e) => {
  e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
});

el.formJoinRoom.addEventListener('submit', (e) => {
  e.preventDefault();
  soundEngine.unlock();
  const code = el.inputJoinCode.value.trim().toUpperCase();
  if (code.length < 4) {
    showToast('Enter a valid 6-character room code', 'error');
    return;
  }
  enterRoomByCode(code);
});

// Host Controls
el.btnCopyCode.addEventListener('click', () => {
  if (state.roomCode) copyText(state.roomCode, `Copied room code ${state.roomCode}`);
});

el.btnCopyLink.addEventListener('click', () => {
  copyText(getShareUrl(), 'Invite link copied');
});

el.btnHostLeave.addEventListener('click', () => {
  resetToLanding();
});

el.btnArmBuzzers.addEventListener('click', () => {
  soundEngine.unlock();
  sendWs({ type: 'arm_buzzers' });
});

el.btnCountdownStart.addEventListener('click', () => {
  soundEngine.unlock();
  sendWs({ type: 'start_countdown', seconds: 3 });
});

el.btnLockBuzzers.addEventListener('click', () => {
  soundEngine.unlock();
  sendWs({ type: 'lock_buzzers' });
});

el.btnResetRound.addEventListener('click', () => {
  soundEngine.unlock();
  sendWs({ type: 'reset_round' });
});

el.btnHostCapDec.addEventListener('click', () => {
  if (!state.room) return;
  sendWs({ type: 'set_max_players', maxPlayers: state.room.maxPlayers - 1 });
});

el.btnHostCapInc.addEventListener('click', () => {
  if (!state.room) return;
  sendWs({ type: 'set_max_players', maxPlayers: state.room.maxPlayers + 1 });
});

for (const btn of [el.hostModeRankAll, el.hostModeFirstOnly]) {
  btn.addEventListener('click', () => {
    sendWs({ type: 'set_mode', mode: btn.dataset.mode });
  });
}

el.formAddPlayer.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = el.inputAddPlayer.value.trim();
  if (!name) return;
  sendWs({ type: 'add_player', name });
  el.inputAddPlayer.value = '';
});

// Seat Picker
el.btnPickerBack.addEventListener('click', () => {
  resetToLanding();
});

el.formCustomSeat.addEventListener('submit', (e) => {
  e.preventDefault();
  soundEngine.unlock();
  const customName = el.inputCustomName.value.trim();
  if (!customName || !state.roomCode) return;
  sendWs({ type: 'claim_seat', code: state.roomCode, customName });
  el.inputCustomName.value = '';
});

// Player Buzzer Stage
el.btnPlayerSwitch.addEventListener('click', () => {
  sendWs({ type: 'leave_seat' });
});

// Use pointerdown for minimum latency on touchscreens & mice
el.btnBuzzer.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  triggerPlayerBuzz();
});

// Keyboard shortcuts (Spacebar for buzzing as player or activating as host)
window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  if (e.repeat) return;

  if (state.activeView === 'player' && (e.code === 'Space' || e.code === 'Enter')) {
    e.preventDefault();
    triggerPlayerBuzz();
  } else if (state.activeView === 'host' && e.code === 'Space') {
    if (state.room && (state.room.status === 'LOCKED' || state.room.buzzes.length > 0)) {
      e.preventDefault();
      soundEngine.unlock();
      sendWs({ type: 'arm_buzzers' });
    }
  }
});

/* ==========================================================================
   Bootstrap
   ========================================================================== */

function enterRoomByCode(code) {
  const normalized = code.trim().toUpperCase();
  const hostSession = loadSession('host', normalized);
  if (hostSession && hostSession.hostToken) {
    state.role = 'host';
    state.roomCode = normalized;
    state.hostToken = hostSession.hostToken;
    sendWs({ type: 'reconnect_host', code: normalized, hostToken: hostSession.hostToken });
    return;
  }

  const playerSession = loadSession('player', normalized);
  if (playerSession && playerSession.playerToken) {
    state.role = 'player';
    state.roomCode = normalized;
    state.playerToken = playerSession.playerToken;
    state.playerId = playerSession.playerId;
    sendWs({ type: 'reconnect_player', code: normalized, playerToken: playerSession.playerToken });
    return;
  }

  state.role = 'viewer';
  state.roomCode = normalized;
  sendWs({ type: 'inspect_room', code: normalized });
}

renderCreateRosterInputs();
connectWebSocket();

const urlParams = new URLSearchParams(window.location.search);
const initialRoom = urlParams.get('room');
if (initialRoom) {
  enterRoomByCode(initialRoom);
}
