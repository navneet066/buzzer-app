import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createAppServer } from '../server/index.js';

function createWsClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const matchIdx = waiters.findIndex((w) => w.predicate(msg));
      if (matchIdx !== -1) {
        const [waiter] = waiters.splice(matchIdx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.sendJson = (payload) => ws.send(JSON.stringify(payload));

    ws.waitFor = (predicate, timeoutMs = 3000) => {
      const queuedIdx = queue.findIndex(predicate);
      if (queuedIdx !== -1) {
        return Promise.resolve(queue.splice(queuedIdx, 1)[0]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          rej(new Error('Timed out waiting for WebSocket message'));
        }, timeoutMs);
        const entry = { predicate, resolve: res, timer };
        waiters.push(entry);
      });
    };

    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

test('end-to-end WebSocket multiplayer buzzer session', async () => {
  const { server, closeAll } = createAppServer({ countdownIntervalMs: 30 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  const clients = [];
  try {
    // Verify REST health and QR endpoints
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);

    const qrRes = await fetch(`${baseUrl}/api/qr?text=${encodeURIComponent(`${baseUrl}/?room=TEST01`)}`);
    assert.equal(qrRes.status, 200);
    const qrSvg = await qrRes.text();
    assert.ok(qrSvg.includes('<svg'));

    // Host connects and creates a 3-player room
    const hostWs = await createWsClient(wsUrl);
    clients.push(hostWs);
    hostWs.sendJson({
      type: 'create_room',
      title: 'Quiz Finals',
      maxPlayers: 3,
      playerNames: ['Priya', 'Marcus', 'Elena'],
      mode: 'rank_all',
    });

    const created = await hostWs.waitFor((m) => m.type === 'room_created');
    assert.equal(created.state.title, 'Quiz Finals');
    assert.equal(created.state.players.length, 3);
    const roomCode = created.code;

    // 3 players join and claim their named seats
    const playerSockets = [];
    for (let i = 0; i < 3; i++) {
      const pWs = await createWsClient(wsUrl);
      clients.push(pWs);
      pWs.sendJson({ type: 'inspect_room', code: roomCode });
      await pWs.waitFor((m) => m.type === 'room_inspected');

      pWs.sendJson({
        type: 'claim_seat',
        code: roomCode,
        playerId: created.state.players[i].id,
      });
      const claimed = await pWs.waitFor((m) => m.type === 'seat_claimed');
      assert.equal(claimed.playerName, created.state.players[i].name);
      playerSockets.push(pWs);
    }

    // Host starts a short 3-2-1 countdown
    hostWs.sendJson({ type: 'start_countdown', seconds: 2 });
    const tick2 = await playerSockets[0].waitFor((m) => m.type === 'countdown_tick' && m.value === 2);
    assert.equal(tick2.value, 2);

    // Wait for buzzers to automatically arm after countdown
    await Promise.all([
      hostWs.waitFor((m) => m.type === 'buzzers_armed'),
      ...playerSockets.map((ws) => ws.waitFor((m) => m.type === 'buzzers_armed')),
    ]);

    // Elena buzzes 1st, Priya 2nd, Marcus 3rd
    playerSockets[2].sendJson({ type: 'buzz' });
    const firstBuzz = await hostWs.waitFor((m) => m.type === 'buzz_registered' && m.buzz.rank === 1);
    assert.equal(firstBuzz.buzz.playerName, 'Elena');
    assert.equal(firstBuzz.isFirst, true);

    await new Promise((r) => setTimeout(r, 15));
    playerSockets[0].sendJson({ type: 'buzz' });
    const secondBuzz = await hostWs.waitFor((m) => m.type === 'buzz_registered' && m.buzz.rank === 2);
    assert.equal(secondBuzz.buzz.playerName, 'Priya');
    assert.ok(secondBuzz.buzz.deltaMs >= 10);

    await new Promise((r) => setTimeout(r, 15));
    playerSockets[1].sendJson({ type: 'buzz' });
    const thirdBuzz = await hostWs.waitFor((m) => m.type === 'buzz_registered' && m.buzz.rank === 3);
    assert.equal(thirdBuzz.buzz.playerName, 'Marcus');
    assert.deepEqual(
      thirdBuzz.state.buzzes.map((b) => b.playerName),
      ['Elena', 'Priya', 'Marcus']
    );

    // Host awards point & resets round
    hostWs.sendJson({
      type: 'adjust_score',
      playerId: created.state.players[2].id,
      delta: 1,
    });
    const scored = await hostWs.waitFor(
      (m) => m.type === 'state_update' && m.state.players[2].score === 1
    );
    assert.equal(scored.state.players[2].score, 1);

    hostWs.sendJson({ type: 'reset_round' });
    const reset = await playerSockets[2].waitFor((m) => m.type === 'round_reset');
    assert.equal(reset.state.roundNumber, 2);
    assert.equal(reset.state.buzzes.length, 0);
    assert.equal(reset.state.history.length, 1);
    assert.equal(reset.state.history[0].winnerName, 'Elena');
  } finally {
    for (const ws of clients) ws.close();
    await closeAll();
  }
});
