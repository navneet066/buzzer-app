import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomManager } from '../server/roomManager.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('creates room for N players with pre-populated names and open slots', () => {
  const manager = new RoomManager();
  const { room, hostToken, publicState } = manager.createRoom({
    title: 'Trivia Showdown',
    maxPlayers: 5,
    playerNames: ['Alice', 'Bob', 'Charlie'],
  });

  assert.equal(room.code.length, 6);
  assert.ok(hostToken.length >= 16);
  assert.equal(publicState.title, 'Trivia Showdown');
  assert.equal(publicState.maxPlayers, 5);
  assert.equal(publicState.players.length, 3);
  assert.equal(publicState.openSlotsRemaining, 2);
  assert.deepEqual(
    publicState.players.map((p) => p.name),
    ['Alice', 'Bob', 'Charlie']
  );
  assert.equal(publicState.status, 'LOCKED');
});

test('players can claim pre-named seats and open slots up to N', () => {
  const manager = new RoomManager();
  const { room, publicState } = manager.createRoom({
    maxPlayers: 3,
    playerNames: ['Alice', 'Bob'],
  });

  const aliceId = publicState.players[0].id;
  const claimAlice = manager.claimSeat(room.code, { playerId: aliceId });
  assert.equal(claimAlice.ok, true);
  assert.equal(claimAlice.player.name, 'Alice');

  // Cannot double-claim same seat
  const duplicateClaim = manager.claimSeat(room.code, { playerId: aliceId });
  assert.equal(duplicateClaim.ok, false);

  // Can claim remaining open slot with custom name
  const claimDana = manager.claimSeat(room.code, { customName: 'Dana' });
  assert.equal(claimDana.ok, true);
  assert.equal(claimDana.player.name, 'Dana');

  // Typing a pre-named unclaimed seat's name claims that seat
  const claimBobByName = manager.claimSeat(room.code, { customName: 'bob' });
  assert.equal(claimBobByName.ok, true);
  assert.equal(claimBobByName.player.name, 'Bob');

  // Room is now at capacity (3/3)
  const overflow = manager.claimSeat(room.code, { customName: 'Eve' });
  assert.equal(overflow.ok, false);
});

test('ranks buzzes accurately in order with millisecond deltas', async () => {
  const manager = new RoomManager();
  const { room, hostToken, publicState } = manager.createRoom({
    maxPlayers: 3,
    playerNames: ['Alice', 'Bob', 'Charlie'],
    mode: 'rank_all',
  });

  const p1 = manager.claimSeat(room.code, { playerId: publicState.players[0].id });
  const p2 = manager.claimSeat(room.code, { playerId: publicState.players[1].id });
  const p3 = manager.claimSeat(room.code, { playerId: publicState.players[2].id });

  // Buzz while locked must be rejected
  const earlyBuzz = manager.buzz(room.code, p1.playerToken);
  assert.equal(earlyBuzz.ok, false);
  assert.equal(earlyBuzz.reason, 'not_armed');

  // Host arms buzzers
  const armed = manager.armBuzzers(room.code, hostToken);
  assert.equal(armed.ok, true);

  await sleep(15);
  const b1 = manager.buzz(room.code, p2.playerToken); // Bob buzzes first
  assert.equal(b1.ok, true);
  assert.equal(b1.isFirst, true);
  assert.equal(b1.buzz.rank, 1);
  assert.equal(b1.buzz.deltaMs, 0);
  assert.equal(b1.buzz.playerName, 'Bob');

  // Duplicate buzz by Bob is ignored
  const dup = manager.buzz(room.code, p2.playerToken);
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'already_buzzed');

  await sleep(25);
  const b2 = manager.buzz(room.code, p3.playerToken); // Charlie second
  assert.equal(b2.ok, true);
  assert.equal(b2.isFirst, false);
  assert.equal(b2.buzz.rank, 2);
  assert.ok(b2.buzz.deltaMs >= 15);

  await sleep(20);
  const b3 = manager.buzz(room.code, p1.playerToken); // Alice third
  assert.equal(b3.ok, true);
  assert.equal(b3.buzz.rank, 3);
  assert.ok(b3.buzz.deltaMs > b2.buzz.deltaMs);

  const state = manager.getPublicState(room.code);
  assert.deepEqual(
    state.buzzes.map((b) => b.playerName),
    ['Bob', 'Charlie', 'Alice']
  );

  // Resetting archives the round and increments roundNumber
  manager.resetRound(room.code, hostToken);
  const afterReset = manager.getPublicState(room.code);
  assert.equal(afterReset.roundNumber, 2);
  assert.equal(afterReset.buzzes.length, 0);
  assert.equal(afterReset.history.length, 1);
  assert.equal(afterReset.history[0].winnerName, 'Bob');
});

test('first_only mode locks room immediately after 1st buzz', () => {
  const manager = new RoomManager();
  const { room, hostToken, publicState } = manager.createRoom({
    maxPlayers: 2,
    playerNames: ['Alice', 'Bob'],
    mode: 'first_only',
  });

  const p1 = manager.claimSeat(room.code, { playerId: publicState.players[0].id });
  const p2 = manager.claimSeat(room.code, { playerId: publicState.players[1].id });

  manager.armBuzzers(room.code, hostToken);

  const first = manager.buzz(room.code, p1.playerToken);
  assert.equal(first.ok, true);
  assert.equal(first.autoLocked, true);
  assert.equal(manager.getPublicState(room.code).status, 'LOCKED');

  const second = manager.buzz(room.code, p2.playerToken);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'not_armed');
});

test('host permissions, score tracking, renaming, and seat release work cleanly', () => {
  const manager = new RoomManager();
  const { room, hostToken, publicState } = manager.createRoom({
    maxPlayers: 2,
    playerNames: ['Alice'],
  });

  // Invalid host token rejected
  assert.equal(manager.armBuzzers(room.code, 'wrong-token').ok, false);

  // Add player, rename, adjust score
  const added = manager.addPlayer(room.code, hostToken, 'Bob');
  assert.equal(added.ok, true);

  const renamed = manager.renamePlayer(room.code, hostToken, added.player.id, 'Robert');
  assert.equal(renamed.ok, true);
  assert.equal(renamed.player.name, 'Robert');

  const scored = manager.adjustScore(room.code, hostToken, added.player.id, 3);
  assert.equal(scored.ok, true);
  assert.equal(scored.player.score, 3);

  // Claim and release seat
  const claimed = manager.claimSeat(room.code, { playerId: added.player.id });
  assert.equal(claimed.ok, true);

  const released = manager.releaseSeat(room.code, hostToken, added.player.id);
  assert.equal(released.ok, true);
  assert.equal(released.evictedToken, claimed.playerToken);
  assert.equal(manager.reconnectPlayer(room.code, claimed.playerToken).ok, false);
});
