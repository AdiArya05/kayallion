import { createServer } from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, statSync, createReadStream } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { resolve, extname, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import QRCode from 'qrcode';
import { questions } from './questions.mjs';
import { findAnswer, gradeRarity, normalize, rarityProfile } from './gameplay.mjs';
import { openAIJudge } from './opponent.mjs';
import { connectSupabase } from './supabase-store.mjs';

const base = import.meta.dirname;
const assets = resolve(base, 'public');
const data = process.env.SEA_LION_DATA_DIR || resolve(base, '.data');
const openAIKey = process.env.OPENAI_API_KEY?.trim();
const openAIModel = process.env.OPENAI_MODEL?.trim() || 'gpt-5-mini';
const modelReady = Boolean(openAIKey && process.env.SEA_LION_ANSWER_CHECKS !== 'local' && process.env.SEA_LION_OPPONENT !== 'house');
let modelBlockedUntil = 0;
const roofFloor = 57;
const scoringVersion = 3;
const hosted = process.env.VERCEL === '1' || process.env.SEA_LION_HOSTED === '1';
const requestRoom = new AsyncLocalStorage();
const cloud = connectSupabase();
const rideDeck = ['hawker-dishes', 'homegrown', 'malls', 'singlish', 'green', 'public-holidays', 'expressways'];
const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const roundMs = Number(process.env.SEA_LION_ROUND_MS) || 30_000;
const waitForBot = Number(process.env.SEA_LION_BOT_MS) || 6_500;
const playerLimit = 150;
const port = Number(process.env.PORT) || 4173;
const routes = new Map(questions.map((question) => [question.id, question]));
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};

if (!hosted) mkdirSync(data, { recursive: true });
const db = hosted ? null : new DatabaseSync(resolve(data, 'sea-lion.sqlite'));
db?.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS rooms (
    code TEXT PRIMARY KEY,
    updated INTEGER NOT NULL,
    state TEXT NOT NULL
  );
  DELETE FROM rooms WHERE updated < unixepoch('now', '-14 days') * 1000;
  CREATE TABLE IF NOT EXISTS runs (
    room TEXT NOT NULL, player TEXT NOT NULL, name TEXT NOT NULL,
    score INTEGER NOT NULL, beat_bot INTEGER NOT NULL, mode TEXT NOT NULL, finished INTEGER NOT NULL,
    PRIMARY KEY (room, player)
  );
  CREATE TABLE IF NOT EXISTS answer_popularity (
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    picks INTEGER NOT NULL,
    PRIMARY KEY (question, answer)
  );
  CREATE TABLE IF NOT EXISTS cloud_outbox (
    room TEXT PRIMARY KEY,
    payload TEXT NOT NULL
  );
`);

if (db && !db.prepare('PRAGMA table_info(runs)').all().some(({ name }) => name === 'rule_version')) {
  db.exec('ALTER TABLE runs ADD COLUMN rule_version INTEGER NOT NULL DEFAULT 1');
}

const active = new Map(db?.prepare('SELECT state FROM rooms').all().map(({ state }) => {
  const room = JSON.parse(state);
  return [room.code, room];
}));
const sessions = new Map();
const timers = new Map();
const guessChecks = new Map();
const storeRoom = db?.prepare(`
  INSERT INTO rooms VALUES (?, ?, ?)
  ON CONFLICT(code) DO UPDATE SET updated=excluded.updated, state=excluded.state
`);
const storeRun = db?.prepare(`
  INSERT OR IGNORE INTO runs (room, player, name, score, beat_bot, mode, finished, rule_version)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const readPopularity = db?.prepare('SELECT answer, picks FROM answer_popularity WHERE question = ?');
const recordPick = db?.prepare(`
  INSERT INTO answer_popularity (question, answer, picks) VALUES (?, ?, 1)
  ON CONFLICT(question, answer) DO UPDATE SET picks=picks+1
`);
const enqueueCloud = db?.prepare('INSERT OR IGNORE INTO cloud_outbox VALUES (?, ?)');
const queuedCloud = db?.prepare('SELECT room, payload FROM cloud_outbox LIMIT 20');
const sentCloud = db?.prepare('DELETE FROM cloud_outbox WHERE room = ?');
let cloudPopularity = new Map();
let cloudSync;
let cloudOnline = false;
let lastCloudRead = 0;

function syncCloud() {
  if (!cloud || cloudSync) return cloudSync;
  cloudSync = (async () => {
    try {
      for (const { room, payload } of queuedCloud?.all() || []) {
        await cloud.record(JSON.parse(payload));
        sentCloud.run(room);
      }
      const next = new Map();
      for (const row of await cloud.popularity()) {
        if (!next.has(row.question)) next.set(row.question, []);
        next.get(row.question).push(row);
      }
      cloudPopularity = next;
      cloudOnline = true;
      lastCloudRead = Date.now();
    } catch {
      if (cloudOnline) console.warn('Supabase sync paused. Finished rides remain saved locally.');
      cloudOnline = false;
    } finally {
      cloudSync = null;
    }
  })();
  return cloudSync;
}

function popularityFor(question) {
  const counts = new Map(readPopularity?.all(question).map(({ answer, picks }) => [answer, picks]));
  for (const { answer, picks } of cloudPopularity.get(question) || []) {
    counts.set(answer, Math.max(picks, counts.get(answer) || 0));
  }
  return Array.from(counts, ([answer, picks]) => ({ answer, picks }));
}

function modelAvailable() {
  return modelReady && Date.now() >= modelBlockedUntil;
}

const hash = (value) => createHash('sha256').update(value).digest('hex');

function clean(value, limit) {
  return String(value ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim().replace(/\s+/g, ' ').slice(0, limit);
}

function makePlayer(value, fallback, key = randomBytes(24).toString('hex')) {
  return { id: randomUUID(), key, name: clean(value, 22) || fallback };
}

function findPlayer(room, key) {
  if (typeof key !== 'string' || !/^[a-f0-9]{48}$/.test(key)) return;
  const keyHash = hosted ? hash(key) : null;
  return room.players.find((player) => player.key === key || (hosted && player.keyHash === keyHash));
}

function createRoom(mode, value) {
  let code;
  do {
    code = Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join('');
  } while (active.has(code) || requestRoom.getStore()?.room?.code === code);
  const player = makePlayer(value, mode === 'solo' ? 'Player' : 'Host');
  const room = { code, mode, players: [player], host: player.id, phase: 'lobby', deck: [],
    index: -1, guesses: {}, history: [], version: 0, ruleVersion: scoringVersion, closes: null };
  if (!hosted) active.set(code, room);
  if (mode === 'solo') start(room);
  else save(room);
  return { room, player };
}

function save(room) {
  room.version += 1;
  if (hosted) {
    const players = room.players.map(({ key, keyHash, ...player }) => ({
      ...player, keyHash: keyHash || hash(key), nameKey: normalize(player.name),
    }));
    requestRoom.getStore().writes.set(room.code, { ...room, players });
    return;
  }
  storeRoom.run(room.code, Date.now(), JSON.stringify(room));
  for (const listener of sessions.get(room.code) || []) {
    listener.write(`event: change\ndata: ${room.version}\n\n`);
  }
}

function awaitingGuess(room, player) {
  if (!hosted) return guessChecks.get(room.code)?.pending.has(player);
  return room.pendingGuesses?.[player]?.until > Date.now();
}

function expiredRound(room) {
  if (room?.phase !== 'open' || room.closes > Date.now()) return false;
  return hosted ? !Object.keys(room.pendingGuesses || {}).some((player) => awaitingGuess(room, player)) :
    !guessChecks.get(room.code)?.pending.size;
}

function finishRoundIfReady(room) {
  if (room.phase !== 'open') return;
  const ready = Object.keys(room.guesses).length === room.players.length;
  if (ready || expiredRound(room)) reveal(room);
}

function scheduleClose(room) {
  if (hosted) return;
  clearTimeout(timers.get(room.code));
  const timer = setTimeout(() => {
    timers.delete(room.code);
    finishRoundIfReady(room);
  }, Math.max(0, room.closes - Date.now()));
  timers.set(room.code, timer);
}

function activeQuestion(room) {
  return routes.get(room.deck[room.index]);
}

function openRound(room) {
  room.phase = 'open';
  room.closes = Date.now() + roundMs;
  save(room);
  scheduleClose(room);
}

function startRound(room) {
  room.index += 1;
  room.guesses = {};
  room.guessAttempts = {};
  room.pendingGuesses = {};
  delete room.expiryClaimUntil;
  if (hosted) room.roundPopularity = popularityFor(activeQuestion(room).id);
  openRound(room);
}

function start(room) {
  room.deck = rideDeck;
  room.index = -1;
  room.history = [];
  startRound(room);
}

function scoreRound(round, room) {
  const counts = new Map();
  for (const guess of Object.values(round.guesses)) {
    if (guess.label) {
      const key = normalize(guess.label);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return Object.entries(round.guesses).map(([id, guess]) => {
    const key = normalize(guess.label);
    const shared = guess.label ? counts.get(key) : 0;
    const unique = Boolean(shared === 1 && room.players.length > 1 && room.mode === 'room');
    const beatBot = Boolean(room.ruleVersion < scoringVersion && round.bot?.label && guess.label && key !== normalize(round.bot.label));
    const rarity = guess.label ? gradeRarity(round.profile, key, counts) : null;
    return { id, ...guess, shared, unique, beatBot, rarity, drop: guess.label ? 2 + 2 * (rarity?.bonus ?? 0) : 0,
      points: Number(Boolean(guess.label)) * 2 + Number(unique) * 2 + Number(beatBot) + (rarity?.bonus || 0) };
  });
}

function standings(room) {
  const rows = new Map(room.players.map(({ id, name }) => [id, { id, name, score: 0, beatBot: 0, unique: 0, floor: roofFloor }]));
  for (const round of room.history) {
    for (const answer of scoreRound(round, room)) {
      const row = rows.get(answer.id);
      row.score += answer.points;
      row.beatBot += Number(answer.beatBot);
      row.unique += Number(answer.unique);
      row.floor = Math.max(1, row.floor - answer.drop);
    }
  }
  const ranked = Array.from(rows.values()).sort((a, b) => b.score - a.score || b.beatBot - a.beatBot || a.name.localeCompare(b.name));
  let rank = 0;
  return ranked.map((row, index) => {
    const previous = ranked[index - 1];
    if (!previous || previous.score !== row.score || previous.beatBot !== row.beatBot) rank = index + 1;
    return { ...row, rank };
  });
}

function reveal(room) {
  clearTimeout(timers.get(room.code));
  timers.delete(room.code);
  guessChecks.delete(room.code);
  const question = activeQuestion(room);
  const newKeys = Object.values(room.guesses).filter(({ adjudicated }) => adjudicated).map(({ label }) => normalize(label));
  const profile = room.ruleVersion >= 2 ? rarityProfile(question, room.roundPopularity || popularityFor(question.id), newKeys) : null;
  const round = { question: question.id, guesses: room.guesses, profile };
  if (room.ruleVersion < scoringVersion && room.bot) round.bot = room.bot;
  room.history.push(round);
  room.phase = 'reveal';
  room.closes = null;
  save(room);
}

function complete(room) {
  room.phase = 'finished';
  const scores = standings(room).map(({ id, name, score, beatBot }) => ({
    room: room.code, player: id, name, score, beat_bot: beatBot, mode: room.mode,
    finished: Date.now(), rule_version: room.ruleVersion || 1,
  }));
  const picks = [];
  for (const round of room.history) {
    if (!round.profile) continue;
    for (const [player, guess] of Object.entries(round.guesses)) {
      const answer = normalize(guess.label);
      if (Object.hasOwn(round.profile.choices, answer)) picks.push({ room: room.code, question: round.question, player, answer });
    }
  }
  if (hosted) {
    requestRoom.getStore().completed.push({ scores, picks });
    save(room);
    return;
  }
  db.exec('BEGIN');
  try {
    for (const row of scores) {
      storeRun.run(row.room, row.player, row.name, row.score, row.beat_bot, row.mode, row.finished, row.rule_version);
    }
    for (const { question, answer } of picks) recordPick.run(question, answer);
    // Commit a completed ride, its scores and its answer counts together.
    if (cloud) enqueueCloud.run(room.code, JSON.stringify({ scores, picks }));
    save(room);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    room.phase = 'reveal';
    throw error;
  }
  void syncCloud();
}

function revealState(room, round) {
  const question = routes.get(round.question);
  const known = scoreRound(round, room);
  const used = new Set(known.map((answer) => answer.label).filter(Boolean));
  return {
    title: question.title,
    note: question.note,
    source: question.source,
    examples: question.answers.filter((answer) => !used.has(answer.label)).slice(-5).map((answer) => answer.label),
    answers: known.map(({ beatBot, ...answer }) => ({ ...answer, name: room.players.find((player) => player.id === answer.id).name })),
  };
}

function snapshot(room, player) {
  if (!hosted || requestRoom.getStore()?.writes) finishRoundIfReady(room);
  const question = activeQuestion(room);
  const own = room.guesses[player.id];
  return {
    code: room.code,
    mode: room.mode,
    phase: room.phase,
    version: room.version,
    playerLimit,
    transport: hosted ? 'poll' : 'events',
    viewer: { id: player.id, name: player.name, host: room.host === player.id },
    players: room.players.map(({ id, name }) => ({ id, name, host: id === room.host })),
    submitted: Object.keys(room.guesses),
    entry: own ? { raw: own.raw } : null,
    index: room.index,
    roundCount: room.deck.length || rideDeck.length,
    closes: room.closes,
    now: Date.now(),
    duration: roundMs,
    question: question && { title: question.title, category: question.category, clue: question.clue },
    reveal: room.phase === 'reveal' ? revealState(room, room.history.at(-1)) : null,
    results: room.phase === 'finished' ? room.history.map((round) => revealState(room, round)) : null,
    standings: standings(room),
  };
}

async function checkUnfamiliarGuess(room, player, question, raw) {
  if (!modelAvailable()) return { verdict: 'unavailable' };
  if (!guessChecks.has(room.code)) guessChecks.set(room.code, { pending: new Set(), attempts: new Map() });
  const { pending, attempts } = guessChecks.get(room.code);
  const previous = attempts.get(player.id) || 0;
  if (previous >= 3) return { verdict: 'unavailable' };
  attempts.set(player.id, previous + 1);
  pending.add(player.id);
  try {
    return await judgeGuess(question, raw);
  } finally {
    pending.delete(player.id);
  }
}

async function judgeGuess(question, raw) {
  try {
    return await openAIJudge({
      key: openAIKey, model: openAIModel, timeout: waitForBot, question, answer: raw,
    }) || { verdict: 'unavailable' };
  } catch (error) {
    if ([401, 403, 429].includes(error.status)) modelBlockedUntil = Date.now() + 60_000;
    return { verdict: 'unavailable' };
  }
}

function reserveGuess(room, player, question, raw) {
  const attempts = room.guessAttempts?.[player.id] || 0;
  if (!modelAvailable() || attempts >= 3) return false;
  const token = randomUUID();
  room.guessAttempts ||= {};
  room.pendingGuesses ||= {};
  room.guessAttempts[player.id] = attempts + 1;
  room.pendingGuesses[player.id] = { token, until: Date.now() + waitForBot + 6000 };
  save(room);
  requestRoom.getStore().validation = { player: player.id, round: room.index, token, question, raw };
  return true;
}

function storeGuess(room, player, raw, label, adjudicated = false) {
  room.guesses[player.id] = { raw, label, ...(adjudicated ? { adjudicated } : {}) };
  finishRoundIfReady(room);
  if (room.phase === 'open') save(room);
}

function resolveGuess(room, player, question, raw, verdict, res) {
  const answer = verdict.verdict === 'accept' ? clean(verdict.label, 80) : '';
  if (normalize(answer)) {
    storeGuess(room, player, raw, findAnswer(question, answer).match || answer, true);
    return json(res, snapshot(room, player));
  }
  finishRoundIfReady(room);
  if (room.phase !== 'open') return json(res, snapshot(room, player));
  const error = verdict.verdict === 'reject' ? 'That doesn’t fit this prompt. Try another.' :
    'Couldn’t verify that one. Try another answer.';
  return json(res, { error, suggestions: [] }, 422);
}

function requireThat(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status });
}

async function body(req) {
  if (req.body && typeof req.body === 'object') {
    requireThat(!Array.isArray(req.body) && !Buffer.isBuffer(req.body), 'Invalid request.');
    requireThat(JSON.stringify(req.body).length <= 4096, 'That request is too large.', 413);
    return req.body;
  }
  let data = '';
  for await (const chunk of req) {
    data += chunk.toString();
    requireThat(data.length <= 4096, 'That request is too large.', 413);
  }
  if (!data) return {};
  try {
    const input = JSON.parse(data);
    requireThat(input && typeof input === 'object' && !Array.isArray(input), 'Invalid request.');
    return input;
  } catch {
    throw Object.assign(new Error('Invalid request.'), { status: 400 });
  }
}

function json(res, payload, status = 200) {
  const scope = requestRoom.getStore();
  if (scope?.writes) {
    scope.response = { payload, status };
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function lanAddress() {
  return Object.entries(networkInterfaces()).sort(([a], [b]) => Number(b === 'en0') - Number(a === 'en0'))
    .filter(([name]) => !/^(utun|awdl|llw|bridge|docker|veth)/.test(name))
    .flatMap(([, values]) => values || []).find((item) => item.family === 'IPv4' && !item.internal)?.address;
}

function inviteURL(host, code) {
  if (hosted) return `https://${host}/?room=${code}`;
  const isLoopback = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host);
  const lan = lanAddress();
  return `http://${isLoopback && lan ? lan + ':' + port : host}/?room=${code}`;
}

function stream(req, res, room) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(`retry: 1200\nevent: change\ndata: ${room.version}\n\n`);
  if (!sessions.has(room.code)) sessions.set(room.code, new Set());
  sessions.get(room.code).add(res);
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 20_000);
  res.on('close', () => {
    clearInterval(heartbeat);
    const roomSessions = sessions.get(room.code);
    roomSessions?.delete(res);
    if (roomSessions?.size === 0) sessions.delete(room.code);
  });
}

async function handleAPI(req, res, url, parsedBody) {
  const method = req.method;
  const path = url.pathname;
  if (method === 'GET' && path === '/api/config') {
    return json(res, {
      rounds: rideDeck.length,
      answerChecks: modelAvailable() ? 'openai' : 'local',
      storage: cloudOnline ? 'supabase' : 'local',
    });
  }
  if (method === 'GET' && path === '/api/records') {
    const mode = url.searchParams.get('mode') === 'room' ? 'room' : 'solo';
    if (hosted) return json(res, await cloud.leaderboard(mode, scoringVersion));
    const records = db.prepare('SELECT name, score, beat_bot AS beatBot, finished FROM runs WHERE mode = ? AND rule_version = ? ORDER BY score DESC, beat_bot DESC, finished LIMIT 12').all(mode, scoringVersion);
    if (cloudOnline) {
      try {
        const hosted = await cloud.leaderboard(mode, scoringVersion);
        const newLocal = records.filter((row) => !hosted.some((other) =>
          row.name === other.name && row.score === other.score && row.beatBot === other.beatBot && row.finished === other.finished));
        return json(res, [...hosted, ...newLocal].sort((a, b) => b.score - a.score || b.beatBot - a.beatBot || a.finished - b.finished).slice(0, 12));
      } catch { /* The local leaderboard is available during a connection failure. */ }
    }
    return json(res, records);
  }
  if (method === 'POST' && path === '/api/rooms') {
    const input = parsedBody || await body(req);
    const { room, player } = createRoom(input.mode === 'solo' ? 'solo' : 'room', input.name);
    return json(res, { key: player.key, room: snapshot(room, player) }, 201);
  }

  const match = path.match(/^\/api\/rooms\/([A-Z2-9]{5})(?:\/([a-z]+))?$/);
  requireThat(match, 'That page doesn’t exist.', 404);
  const room = hosted ? requestRoom.getStore()?.room : active.get(match[1]);
  const action = match[2];
  requireThat(room, 'Room not found. Double-check the code.', 404);

  if (!hosted && method === 'GET' && action === 'events') return stream(req, res, room);
  if (method === 'POST' && action === 'join') {
    const input = parsedBody || await body(req);
    const joinKey = input.joinKey;
    requireThat(joinKey === undefined || typeof joinKey === 'string' && /^[a-f0-9]{48}$/.test(joinKey), 'Invalid join key.');
    const existing = findPlayer(room, joinKey);
    if (existing) return json(res, { key: joinKey, room: snapshot(room, existing) }, 201);
    requireThat(room.mode === 'room', 'This is a solo run.', 409);
    requireThat(room.phase === 'lobby', 'This room has started. Ask the host for a fresh room.', 409);
    requireThat(room.players.length < playerLimit, 'That room is full.', 409);
    const player = makePlayer(input.name, 'Guest ' + (room.players.length + 1), joinKey);
    requireThat(!room.players.some((p) => normalize(p.name) === normalize(player.name)),
      'That nickname is taken in this room.', 409);
    room.players.push(player);
    save(room);
    return json(res, { key: player.key, room: snapshot(room, player) }, 201);
  }

  const key = req.headers['x-player-key'];
  const player = findPlayer(room, key);
  requireThat(player, 'Join this room to play.', 401);
  if (method === 'GET' && !action) return json(res, snapshot(room, player));
  if (method === 'GET' && action === 'invite') {
    const invite = inviteURL(req.headers.host || 'localhost:' + port, room.code);
    const svg = await QRCode.toString(invite, { type: 'svg', margin: 4, errorCorrectionLevel: 'M' });
    return json(res, { url: invite, qr: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64') });
  }
  requireThat(method === 'POST', 'That action doesn’t exist.', 404);
  const input = parsedBody || await body(req);
  const host = room.host === player.id;
  if (action === 'start') {
    requireThat(host && room.phase === 'lobby', 'Only the host can start this lobby.', 409);
    requireThat(room.players.length >= 2, 'Invite at least one more player.', 409);
    start(room);
  } else if (action === 'guess') {
    requireThat(input.round === room.index, 'That guess belongs to a previous round.', 409);
    if (room.guesses[player.id]) return json(res, snapshot(room, player));
    requireThat(room.phase === 'open' && room.closes > Date.now(), 'The round has closed.', 409);
    requireThat(!awaitingGuess(room, player.id), 'Your answer is still being checked.', 409);
    const raw = clean(input.answer, 80);
    requireThat(raw && normalize(raw), 'Type an answer before locking in.');
    const question = activeQuestion(room);
    const { match: known, suggestions } = findAnswer(question, raw);
    const forReview = room.mode === 'room' && input.review === true;
    if (!known && !forReview && suggestions.length) {
      return json(res, {
        error: 'Check the spelling.',
        suggestions,
      }, 422);
    }
    if (!known && !forReview) {
      if (hosted && reserveGuess(room, player, question, raw)) return;
      const verdict = hosted ? { verdict: 'unavailable' } : await checkUnfamiliarGuess(room, player, question, raw);
      return resolveGuess(room, player, question, raw, verdict, res);
    }
    storeGuess(room, player, raw, known);
  } else if (action === 'review') {
    requireThat(host && room.mode === 'room' && room.phase === 'reveal', 'Only the host can review this round.', 409);
    requireThat(input.round === room.index, 'That guess belongs to a previous round.', 409);
    const round = room.history.at(-1);
    const guess = round.guesses[input.player];
    requireThat(guess && (!guess.label || guess.reviewed), 'This answer is already verified.', 409);
    if (guess.reviewed) {
      guess.label = null;
      delete guess.reviewed;
    } else {
      const label = clean(input.label, 80) || guess.raw;
      guess.label = findAnswer(activeQuestion(room), label).match || label;
      guess.reviewed = true;
    }
    save(room);
  } else if (action === 'advance') {
    requireThat(host && room.phase === 'reveal' && input.round === room.index,
      'The next stop is already open or waiting for the host.', 409);
    if (room.index === room.deck.length - 1) complete(room);
    else startRound(room);
  } else if (action === 'rematch') {
    requireThat(host && room.phase === 'finished', 'Finish the current ride first.', 409);
    // Give each run a new code so historic scores are immutable.
    const next = createRoom(room.mode, player.name);
    return json(res, { key: next.player.key, room: snapshot(next.room, next.player) }, 201);
  } else {
    requireThat(false, 'That action doesn’t exist.', 404);
  }
  return json(res, snapshot(room, player));
}

async function fastJoin(code, input, res) {
  const { joinKey } = input;
  requireThat(joinKey === undefined || typeof joinKey === 'string' && /^[a-f0-9]{48}$/.test(joinKey), 'Invalid join key.');
  const { key, ...player } = makePlayer(input.name, '', joinKey);
  const result = await cloud.joinRoom(code, { ...player, keyHash: hash(key), nameKey: normalize(player.name) }, playerLimit);
  requireThat(result.status === 201, result.error, result.status);
  return json(res, { key, room: snapshot(result.room, result.player) }, 201);
}

async function fastGuess(code, key, input, res) {
  const room = await cloud.room(code);
  requireThat(room, 'Room not found. Double-check the code.', 404);
  const player = findPlayer(room, key);
  requireThat(player, 'Join this room to play.', 401);
  requireThat(input.round === room.index, 'That guess belongs to a previous round.', 409);
  if (room.guesses[player.id]) return json(res, snapshot(room, player));
  requireThat(room.phase === 'open' && room.closes > Date.now(), 'The round has closed.', 409);
  const raw = clean(input.answer, 80);
  requireThat(raw && normalize(raw), 'Type an answer before locking in.');
  const review = room.mode === 'room' && input.review === true;
  const { match: label, suggestions } = findAnswer(activeQuestion(room), raw);
  if (!label && !review && suggestions.length) return json(res, { error: 'Check the spelling.', suggestions }, 422);
  if (!label && !review) return false;
  const result = await cloud.submitGuess(code, hash(key), input.round, { raw, label });
  requireThat(result.status === 200, result.error, result.status);
  if (!result.ready) return json(res, snapshot(result.room, result.player));
  const reveal = await cloud.withRoom(code, (changes) =>
    requestRoom.run(changes, () => snapshot(changes.room, result.player)));
  return json(res, reveal);
}

async function hostedAPI(req, res, url) {
  requireThat(cloud, 'Hosted storage is unavailable.', 503);
  const code = url.pathname.match(/^\/api\/rooms\/([A-Z2-9]{5})(?:\/|$)/)?.[1];
  const post = req.method === 'POST';
  const parsedBody = post ? await body(req) : undefined;
  if (cloud.httpRooms && post && code) {
    if (url.pathname.endsWith('/join')) return fastJoin(code, parsedBody, res);
    if (url.pathname.endsWith('/guess') && await fastGuess(code, req.headers['x-player-key'], parsedBody, res) !== false) return;
  }
  if (post && url.pathname === '/api/rooms') {
    const address = req.headers['x-vercel-forwarded-for'] || req.socket.remoteAddress || 'unknown';
    requireThat(await cloud.limit('room:' + hash(String(address)), 24), 'Too many rooms created today. Join a room to keep playing.', 429);
  }
  const needsPopularity = url.pathname === '/api/config' || post && (
    url.pathname === '/api/rooms' || /\/(start|advance|rematch)$/.test(url.pathname)
  );
  if (needsPopularity && Date.now() - lastCloudRead > 15000) await syncCloud();
  if (!post && !code) return handleAPI(req, res, url);
  if (!post) {
    const version = url.searchParams.get('since');
    const playerKey = req.headers['x-player-key'];
    if (url.pathname === '/api/rooms/' + code && /^\d{1,10}$/.test(version || '') && typeof playerKey === 'string') {
      const current = await cloud.roomVersion(code, hash(playerKey));
      if (current?.version === Number(version) && (current.phase !== 'open' || current.closes > Date.now())) {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }
    }
    const room = await cloud.room(code);
    const needsReveal = !url.pathname.endsWith('/invite') && expiredRound(room);
    if (!needsReveal) return requestRoom.run({ room }, () => handleAPI(req, res, url));
    if (cloud.httpRooms) {
      const playerKey = req.headers['x-player-key'];
      requireThat(findPlayer(room, playerKey), 'Join this room to play.', 401);
      const claim = await cloud.claimExpiry(code, hash(playerKey));
      if (!claim.claimed) return requestRoom.run({ room: claim.room || room }, () => handleAPI(req, res, url));
    }
  }
  const { response, validation } = await cloud.withRoom(code, async (changes) => {
    await requestRoom.run(changes, () => handleAPI(req, res, url, parsedBody));
    return changes;
  });
  if (validation) {
    let verdict = { verdict: 'unavailable' };
    try {
      if (await cloud.limit('model-actions', 600)) verdict = await judgeGuess(validation.question, validation.raw);
    } catch { /* A failed quota check leaves the player free to try a known answer. */ }
    const checked = await cloud.withRoom(code, async (changes) => {
      const { room } = changes;
      const player = room?.players.find(({ id }) => id === validation.player);
      requireThat(player, 'Room not found. Double-check the code.', 404);
      await requestRoom.run(changes, () => {
        if (room.phase !== 'open' || room.index !== validation.round ||
          room.pendingGuesses?.[player.id]?.token !== validation.token) return json(res, snapshot(room, player));
        delete room.pendingGuesses[player.id];
        save(room);
        return resolveGuess(room, player, validation.question, validation.raw, verdict, res);
      });
      return changes.response;
    });
    return json(res, checked.payload, checked.status);
  }
  json(res, response.payload, response.status);
}

export async function handler(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  try {
    const url = new URL(req.url, 'http://localhost');
    if (hosted && url.pathname === '/api/sea' && url.searchParams.has('sea_path')) {
      url.pathname = '/api/' + url.searchParams.get('sea_path');
    }
    if (url.pathname.startsWith('/api/')) {
      requireThat(req.method !== 'POST' || !req.headers.origin || new URL(req.headers.origin).host === req.headers.host,
        'Open the game directly to play.', 403);
      if (hosted) await hostedAPI(req, res, url);
      else await handleAPI(req, res, url);
      return;
    }
    const path = resolve(assets, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    requireThat(path.startsWith(assets + sep), 'That page doesn’t exist.', 404);
    const type = contentTypes[extname(path)];
    requireThat(type, 'That page doesn’t exist.', 404);
    const info = statSync(path, { throwIfNoEntry: false });
    requireThat(info?.isFile(), 'That page doesn’t exist.', 404);
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size,
      'Cache-Control': path.includes(sep + 'assets' + sep) ? 'public, max-age=3600' : 'no-cache' });
    if (req.method === 'HEAD') res.end();
    else createReadStream(path).pipe(res);
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (!error.status) console.error(error);
    json(res, { error: error.status ? error.message : 'Something tripped the lift. Try again.' }, error.status || 500);
  }
}

if (!hosted && cloud) {
  void syncCloud();
  setInterval(syncCloud, 12_000).unref();
}

for (const room of active.values()) {
  if (room.phase === 'open') scheduleClose(room);
  else if (room.phase === 'preparing') {
    openRound(room);
  }
}
if (!hosted || process.env.SEA_LION_HOSTED_PREVIEW === '1') {
  createServer(handler).listen(port, '0.0.0.0', () => {
    console.log('kayallion  http://localhost:' + port);
    const lan = lanAddress();
    if (lan) console.log('Same Wi-Fi  http://' + lan + ':' + port);
  });
}
