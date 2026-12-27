import { RelayTransport } from './relayTransport.js';

function shouldForceRelay() {
  const params = new URLSearchParams(window.location.search);
  const override = params.get('transport');
  if (override === 'relay' || override === 'p2p') return true;
  if (override === 'ws') return false;
  if (window.location.protocol === 'file:') return true;
  if (window.location.hostname.endsWith('.github.io')) return true;
  return false;
}

/**
 * Hybrid transport that uses the Node.js WebSocket server when available,
 * and seamlessly switches to the 5G-safe MQTT-over-WSS cloud relay on GitHub Pages / static hosts.
 */
export class HybridTransport {
  constructor({ onMessage, onStatus, getReconnectPayload }) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.getReconnectPayload = getReconnectPayload;

    this.mode = 'ws';
    this.ws = null;
    this.relay = null;
    this.wsEverOpened = false;
    this.reconnectDelay = 800;
    this.pendingMessages = [];
  }

  start() {
    if (shouldForceRelay()) {
      this._switchToRelay();
      return;
    }
    this._connectWs();
  }

  send(payload) {
    if (this.mode === 'relay' && this.relay) {
      this.relay.send(payload);
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    } else {
      this.pendingMessages.push(payload);
    }
  }

  disconnectRoom() {
    if (this.mode === 'relay' && this.relay) {
      this.relay.disconnectRoom();
    }
  }

  _switchToRelay() {
    this.mode = 'relay';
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

    this.relay = new RelayTransport({
      onMessage: this.onMessage,
      onStatus: this.onStatus,
    });
    this.relay.start();

    while (this.pendingMessages.length > 0) {
      this.relay.send(this.pendingMessages.shift());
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
      this._switchToRelay();
      return;
    }
    this.ws = ws;

    const initialTimer = !this.wsEverOpened
      ? setTimeout(() => {
          if (!this.wsEverOpened && this.mode === 'ws') {
            this._switchToRelay();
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
        // No WebSocket server available on this host — fall back to cloud WSS relay
        this._switchToRelay();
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
