import { P2PTransport } from './p2pTransport.js';

function shouldForceP2P() {
  const params = new URLSearchParams(window.location.search);
  const override = params.get('transport');
  if (override === 'p2p') return true;
  if (override === 'ws') return false;
  if (window.location.protocol === 'file:') return true;
  if (window.location.hostname.endsWith('.github.io')) return true;
  return false;
}

/**
 * Hybrid transport that uses the Node.js WebSocket server when available,
 * and seamlessly switches to WebRTC P2P mode on static hosts like GitHub Pages.
 */
export class HybridTransport {
  constructor({ onMessage, onStatus, getReconnectPayload }) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.getReconnectPayload = getReconnectPayload;

    this.mode = 'ws';
    this.ws = null;
    this.p2p = null;
    this.wsEverOpened = false;
    this.reconnectDelay = 800;
    this.pendingMessages = [];
  }

  start() {
    if (shouldForceP2P()) {
      this._switchToP2P();
      return;
    }
    this._connectWs();
  }

  send(payload) {
    if (this.mode === 'p2p' && this.p2p) {
      this.p2p.send(payload);
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    } else {
      this.pendingMessages.push(payload);
    }
  }

  disconnectRoom() {
    if (this.mode === 'p2p' && this.p2p) {
      this.p2p.destroy();
      this.p2p.start();
    }
  }

  _switchToP2P() {
    this.mode = 'p2p';
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }

    this.p2p = new P2PTransport({
      onMessage: this.onMessage,
      onStatus: this.onStatus,
    });
    this.p2p.start();

    while (this.pendingMessages.length > 0) {
      this.p2p.send(this.pendingMessages.shift());
    }
  }

  _connectWs() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    this.onStatus('warn', 'Connecting');

    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this._switchToP2P();
      return;
    }
    this.ws = ws;

    const initialTimer = !this.wsEverOpened
      ? setTimeout(() => {
          if (!this.wsEverOpened && this.mode === 'ws') {
            this._switchToP2P();
          }
        }, 2500)
      : null;

    ws.onopen = () => {
      if (initialTimer) clearTimeout(initialTimer);
      this.wsEverOpened = true;
      this.reconnectDelay = 800;
      this.onStatus('online', 'Connected');

      const reconnectMsg = this.getReconnectPayload?.();
      if (reconnectMsg) {
        ws.send(JSON.stringify(reconnectMsg));
      }

      while (this.pendingMessages.length > 0) {
        ws.send(JSON.stringify(this.pendingMessages.shift()));
      }
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      this.onMessage(msg);
    };

    ws.onclose = () => {
      if (initialTimer) clearTimeout(initialTimer);
      if (this.mode !== 'ws') return;

      if (!this.wsEverOpened) {
        // No WebSocket server available on this host — fall back to P2P mode
        this._switchToP2P();
        return;
      }

      this.onStatus('offline', 'Reconnecting');
      setTimeout(() => {
        if (this.mode !== 'ws') return;
        this.reconnectDelay = Math.min(this.reconnectDelay * 1.6, 5000);
        this._connectWs();
      }, this.reconnectDelay);
    };

    ws.onerror = () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    };
  }
}
