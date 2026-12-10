import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { questions } from '../questions.mjs';

test('room scoring, live updates, persistence, and solo expiry', async (context) => {
  const data = await mkdtemp(join(tmpdir(), 'sea-lion-test-'));
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((done) => reservation.close(done));
  const url = 'http://127.0.0.1:' + port + '/api/';
  let server;
  async function launch() {
    server = spawn(process.execPath, ['server.mjs'], {
      cwd: join(import.meta.dirname, '..'),
      env: { ...process.env, PORT: String(port), SEA_LION_DATA_DIR: data, SEA_LION_ROUND_MS: '850', SEA_LION_OPPONENT: 'house', SEA_LION_SUPABASE_PROJECT: '' },
    });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server startup timed out')), 15_000);
      server.stdout.on('data', (chunk) => {
        if (!chunk.toString().includes('kayallion')) return;
        clearTimeout(timeout);
        resolve();
      });
      server.once('error', reject);
    });
  }
  async function stop() {
    if (server?.exitCode !== null || server.signalCode) return;
    const exit = once(server, 'exit');
    server.kill();
    await exit;
  }
  context.after(async () => {
    if (server) await stop();
    await rm(data, { recursive: true, force: true });
  });
  await launch();

  async function request(path, key, payload, expected = 200) {
    const response = await fetch(url + path, {
      method: payload ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Player-Key': key } : {}) },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  }

  const host = await request('rooms', null, { mode: 'room', name: 'Kaya' }, 201);
  const root = 'rooms/' + host.room.code;
  assert.equal(host.room.standings[0].floor, 57);
  const config = await request('config');
  assert.equal(config.answerChecks, 'local');
  assert.equal(config.rounds, 7);
  await request(root + '/start', host.key, {}, 409);
  await request(root, null, null, 401);
  const joinKey = 'ab12'.repeat(12);
  const guest = await request(root + '/join', null, { name: 'Kopi', joinKey }, 201);
  const guestRetry = await request(root + '/join', null, { name: 'Kopi', joinKey }, 201);
  assert.equal(guestRetry.key, guest.key);
  assert.equal(guestRetry.room.viewer.id, guest.room.viewer.id);
  assert.equal(guestRetry.room.players.length, 2);
  await request(root + '/join', null, { name: 'kopi' }, 409);

  const events = await fetch(url + root + '/events');
  const live = events.body.getReader();
  assert.match(new TextDecoder().decode((await live.read()).value), /event: change/);
  await request(root + '/start', guest.key, {}, 409);
  let round = await request(root + '/start', host.key, {});
  assert.equal(round.phase, 'open');
  assert.ok(!Object.hasOwn(round.question, 'answers'));
  assert.equal(round.reveal, null);
  assert.match(new TextDecoder().decode((await live.read()).value), /event: change/);
  assert.match((await request(root + '/invite', host.key)).qr, /^data:image\/svg\+xml;base64,/);
  await request(root + '/join', null, { name: 'Late' }, 409);

  const correction = await request(root + '/guess', host.key, { answer: 'Chikcen rice', round: 0 }, 422);
  assert.deepEqual(correction.suggestions, ['Chicken rice']);
  const rejected = await request(root + '/guess', host.key, { answer: 'A bicycle', round: 0 }, 422);
  assert.deepEqual(rejected.suggestions, []);
  assert.deepEqual((await request(root, host.key)).submitted, []);
  const chosen = [
    ['hawker-dishes', 'Hainanese chicken rice', 'Chicken rice'],
    ['homegrown', 'Supabase Pte Ltd', 'Supabase'],
    ['malls', 'JEM', 'JEM'],
    ['singlish', 'boh jio', 'Bo jio'],
    ['green', 'Bishan Park', 'Bishan-Ang Mo Kio Park'],
    ['public-holidays', 'Diwali', 'Deepavali'],
    ['expressways', 'PIE', 'Pan Island Expressway'],
  ];
  for (let index = 0; index < round.roundCount; index++) {
    const [questionId, input, canonical] = chosen[index];
    const bank = questions.find((entry) => entry.id === questionId);
    assert.equal(round.question.title, bank.title);
    const empty = 'A thing that definitely does not exist';
    await request(root + '/guess', guest.key, { answer: canonical, round: index + 1 }, 409);
    const before = await request(root + '/guess', host.key, { answer: input, round: index });
    assert.equal(before.phase, 'open');
    assert.equal((await request(root, guest.key)).entry, null);
    const after = await request(root + '/guess', guest.key, {
      answer: index === 0 ? canonical : empty,
      round: index, review: index !== 0,
    });
    assert.equal(after.phase, 'reveal');
    const replayed = await request(root + '/guess', guest.key, { answer: 'A different guess', round: index });
    assert.equal(replayed.version, after.version);
    assert.deepEqual(replayed.reveal.answers, after.reveal.answers);
    assert.equal(Object.hasOwn(after.reveal, 'bot'), false);
    assert.equal(after.reveal.answers.find(({ id }) => id === host.room.viewer.id).label, canonical);
    assert.equal(after.reveal.answers[0].rarity.sampleSize, 0);
    assert.equal(after.reveal.answers[0].shared, index === 0 ? 2 : 1);
    for (const player of after.standings) {
      const previousFloor = before.standings.find(({ id }) => id === player.id).floor;
      const answer = after.reveal.answers.find(({ id }) => id === player.id);
      const drop = answer.label ? 2 + 2 * answer.rarity.bonus : 0;
      assert.equal(answer.drop, drop);
      assert.equal(answer.points, answer.label ? 2 + answer.rarity.bonus + 2 * Number(answer.unique) : 0);
      assert.equal(player.floor, Math.max(1, previousFloor - drop));
    }
    if (index === 1) {
      assert.equal(after.reveal.answers.find((entry) => entry.id === guest.room.viewer.id).points, 0);
      const review = { player: guest.room.viewer.id, round: index, label: canonical };
      await request(root + '/review', guest.key, review, 409);
      const revised = await request(root + '/review', host.key, review);
      assert.equal(revised.reveal.answers.find((entry) => entry.id === guest.room.viewer.id).shared, 2);
    }
    round = await request(root + '/advance', host.key, { round: index });
  }
  assert.equal(round.phase, 'finished');
  assert.equal(round.results.length, 7);
  const records = await request('records?mode=room');
  assert.equal(records.length, 2);
  assert.ok(records[0].score > 0);
  await live.cancel();
  await stop();
  await launch();
  assert.equal((await request(root, guest.key)).phase, 'finished');
  assert.equal((await request('records?mode=room')).length, 2);

  const replay = await request('rooms', null, { mode: 'room', name: 'Repeat' }, 201);
  const replayRoot = 'rooms/' + replay.room.code;
  const newGuest = await request(replayRoot + '/join', null, { name: 'Second' }, 201);
  await request(replayRoot + '/start', replay.key, {});
  const example = chosen[0][2];
  await request(replayRoot + '/guess', replay.key, { answer: example, round: 0 });
  const secondReveal = await request(replayRoot + '/guess', newGuest.key, { answer: example, round: 0 });
  assert.equal(secondReveal.reveal.answers[0].rarity.observed, 2);
  assert.equal(secondReveal.reveal.answers[0].rarity.sampleSize, 2);

  const solo = await request('rooms', null, { mode: 'solo', name: 'Teh' }, 201);
  assert.equal(solo.room.phase, 'open');
  await sleep(1050);
  const expired = await request('rooms/' + solo.room.code, solo.key);
  assert.equal(expired.phase, 'reveal');
  assert.deepEqual(expired.reveal.answers, []);
  assert.equal(expired.standings[0].floor, 57);

  const crowd = await request('rooms', null, { mode: 'room', name: 'Crowd host' }, 201);
  const crowdRoot = 'rooms/' + crowd.room.code;
  assert.equal(crowd.room.playerLimit, 150);
  const joined = await Promise.all(Array.from({ length: 149 }, (_, index) =>
    request(crowdRoot + '/join', null, { name: 'Guest ' + (index + 1) }, 201)));
  assert.equal(new Set(joined.map(({ room }) => room.viewer.id)).size, 149);
  assert.equal((await request(crowdRoot, crowd.key)).players.length, 150);
  await request(crowdRoot + '/join', null, { name: 'Extra guest' }, 409);
});
