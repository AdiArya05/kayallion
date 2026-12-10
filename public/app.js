const $ = (value) => document.querySelector(value);
const panel = $('#panel');
const dialog = $('#dialog');
const toast = $('#toast');
const roofFloor = 57;
const tierNames = [
  ['Confirm Got', 'Default Order', 'Everyone Also Know'],
  ['Steady Lah', 'Can Make It', 'Got Standard'],
  ['Wah, Can', 'Kaki Pick', 'Got Some Depth'],
  ['Local Lobang', 'Power Sia', 'Wah, You Know This?'],
  ['Deep Cut, Sia', 'Wah, This One Also Know Ah?', 'You Got Lobang, Sia'],
];
const missedLines = [
  ['Wah, pai seh.', 'Can chope a table, cannot chope extra time.'],
  ['Alamak, empty ah?', 'Even the MRT doors close faster than your answer.'],
  ['Still thinking, is it?', 'The kopitiam uncle already closed shop, boss.'],
  ['Lift stuck, sia.', 'Wait until the lift uncle also give up.'],
  ['Gone already, lah.', 'Your answer taking the scenic route, is it?'],
  ['Eh, where’s the answer?', 'You type with a tissue packet ah?'],
  ['Aiyo, ran out of time.', 'Can take your own sweet time after the lift ride.'],
];
const pad = (value) => String(value).padStart(2, '0');
const safe = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);

let screen = 'home';
let state = null;
let session = null;
let feed = null;
let invite = null;
let reconnect = null;
let refreshing = null;
let clockOffset = 0;
let lastUpdate = '';
let lastRound = '';
let toastTimer = null;
let draft = '';
let correction = null;
let checkingGuess = false;
let liftPosition = roofFloor;
let liftTarget = roofFloor;
let liftFrame;
let cameraPush = 0;
let sound = localStorage.getItem('sea-lion-sound') === 'on';
let audio;
let recordsMode = 'solo';

function roomFromURL() {
  return (new URLSearchParams(location.search).get('room') || '').trim().toUpperCase().replace(/[^A-Z2-9]/g, '').slice(0, 5);
}

async function api(path, options = {}) {
  const headers = {};
  if (options.data) headers['Content-Type'] = 'application/json';
  if (options.session?.key) headers['X-Player-Key'] = options.session.key;
  const response = await fetch('/api/' + path, {
    method: options.data ? 'POST' : 'GET',
    headers,
    body: options.data ? JSON.stringify(options.data) : undefined,
    cache: 'no-store',
  });
  if (response.status === 204) return null;
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || 'The lift stalled. Try once more.'), { status: response.status, suggestions: data.suggestions });
  return data;
}

function message(value) {
  toast.textContent = value;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4600);
}

function beep(kind) {
  if (!sound) return;
  try {
    audio ||= new AudioContext();
    void audio.resume();
    const patterns = { start: [392, 523], correct: [440, 554, 659], move: [523, 659], finish: [440, 554, 659, 880], lift: [698, 523] };
    const notes = patterns[kind] || [349];
    notes.forEach((frequency, index) => {
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      const start = audio.currentTime + index * .09;
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(.0001, start);
      gain.gain.exponentialRampToValueAtTime(.075, start + .02);
      gain.gain.exponentialRampToValueAtTime(.0001, start + .19);
      oscillator.connect(gain);
      gain.connect(audio.destination);
      oscillator.start(start);
      oscillator.stop(start + .2);
    });
  } catch { /* The game remains playable with audio unavailable. */ }
}

function updateSound() {
  const control = $('#sound');
  control.setAttribute('aria-pressed', String(sound));
  control.setAttribute('aria-label', sound ? 'Turn sound off' : 'Turn sound on');
  $('#sound-label').textContent = sound ? 'Sound on' : 'Sound off';
}

function landing(floor) {
  if (floor === roofFloor) return 'SKYPARK ROOF';
  if (floor === 1) return 'BAYFRONT';
  if (floor <= 12) return 'THE PODIUM';
  if (floor <= 28) return 'BAY VIEW';
  if (floor <= 43) return 'MIDTOWER';
  return 'UPPER TOWER';
}

function rider() {
  return state?.standings.find((row) => row.id === state.viewer.id);
}

function tierName(answer) {
  const names = tierNames[answer?.rarity?.bonus ?? 0];
  return names[Math.max(0, state.index) % names.length];
}

function placeCamera(position, push = 0) {
  cameraPush = push;
  const progress = (roofFloor - position) / (roofFloor - 1);
  const zoom = 1.38 + push * .73;
  const carHeight = .192 + .552 * progress;
  const screenHeight = .215 + .34 * progress + push * .095;
  const camera = $('#camera');
  camera.style.setProperty('--zoom', zoom);
  camera.style.setProperty('--camera-y', (screenHeight - carHeight * zoom) * 100 + 'dvh');
  $('#ride-stamp').style.setProperty('--stamp-y', (screenHeight + .075) * 100 + 'dvh');
}

function artwork() {
  const destination = rider()?.floor ?? roofFloor;
  const game = $('#game');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (destination === liftTarget) {
    if (!game.dataset.moving) placeCamera(liftPosition, !reducedMotion && game.hasAttribute('data-answering') ? .38 : 0);
    return;
  }
  liftTarget = destination;
  cancelAnimationFrame(liftFrame);
  const lift = $('#lift');
  const marker = $('#ruler-marker');
  const display = $('#floor');
  const cabTag = $('#cab-tag');
  const stop = $('#stop');
  const start = liftPosition;
  const direction = destination > start ? 'up' : 'down';
  const stamp = $('#ride-stamp');
  const answer = state?.reveal?.answers.find(({ id }) => id === state.viewer.id);
  const duration = Math.min(3200, 1800 + Math.abs(destination - start) * 135);
  const initialPush = cameraPush;
  let startTime;

  function move(position, push = 0) {
    liftPosition = position;
    const distance = (roofFloor - position) / (roofFloor - 1) * 100 + '%';
    lift.style.setProperty('--travel', distance);
    marker.style.setProperty('--travel', distance);
    const floor = pad(direction === 'down' ? Math.ceil(position) : Math.floor(position));
    display.textContent = floor;
    cabTag.textContent = 'YOU · ' + floor;
    placeCamera(position, push);
  }

  function arrive() {
    move(destination);
    stop.textContent = pad(destination) + ' · ' + landing(destination);
    delete game.dataset.moving;
    stamp.hidden = true;
  }
  if (!state || state.phase === 'lobby' || reducedMotion) return arrive();
  game.dataset.moving = direction;
  stop.textContent = (direction === 'down' ? 'DESCENDING' : 'ASCENDING') + ' · L' + pad(destination);
  if (answer?.label) {
    $('#stamp-answer').textContent = answer.label;
    $('#stamp-rarity').textContent = tierName(answer) + ' · L' + pad(destination);
    stamp.dataset.tier = answer.rarity?.bonus ?? 0;
    stamp.hidden = false;
  }
  function travel(now) {
    startTime ??= now;
    const elapsed = Math.min((now - startTime) / duration, 1);
    if (elapsed === 1) {
      arrive();
      beep('lift');
      return;
    }
    const travelProgress = Math.max(0, Math.min(1, (elapsed - .13) / .74));
    const eased = travelProgress * travelProgress * (3 - 2 * travelProgress);
    const zoomIn = Math.sin(Math.PI / 2 * Math.min(1, elapsed / .23));
    const zoomOut = Math.cos(Math.PI / 2 * Math.max(0, (elapsed - .68) / .32));
    move(start + (destination - start) * eased, (initialPush + (1 - initialPush) * zoomIn) * zoomOut);
    liftFrame = requestAnimationFrame(travel);
  }
  liftFrame = requestAnimationFrame(travel);
}

function nav(name) {
  const url = new URL(location.href);
  if (name) url.searchParams.set('room', name);
  else url.searchParams.delete('room');
  history.replaceState(null, '', url);
}

function dropConnection() {
  feed?.close();
  clearInterval(reconnect);
  feed = null;
  reconnect = null;
  invite = null;
  lastUpdate = '';
  lastRound = '';
}

function receive(next) {
  if (next.code !== session?.code || state && next.version < state.version) return;
  clockOffset = next.now - Date.now();
  if (state?.version === next.version) return;
  const old = state;
  state = next;
  const key = next.code + ':' + next.index;
  if (lastRound !== key) {
    lastRound = key;
    draft = '';
    correction = null;
    checkingGuess = false;
  }
  if (next.phase !== 'open' || next.entry) correction = null;
  if (old?.phase !== next.phase) {
    if (next.phase === 'reveal') {
      const answer = next.reveal.answers.find((line) => line.id === next.viewer.id);
      beep(answer?.label ? 'correct' : 'move');
    } else if (next.phase === 'open') beep('start');
    else if (next.phase === 'finished') beep('finish');
  }
  render();
}

async function refresh(current = session) {
  if (!current || refreshing === current) return;
  refreshing = current;
  try {
    const version = state?.code === current.code && state.transport === 'poll' ? '?since=' + state.version : '';
    const next = await api('rooms/' + current.code + version, { session: current });
    if (next && session === current) receive(next);
  } catch (error) {
    if (session !== current) return;
    if (error.status === 401 || error.status === 404) {
      sessionStorage.removeItem('sea-lion:' + current.code);
      goHome(false);
      message(error.message);
    }
  } finally {
    if (refreshing === current) refreshing = null;
  }
}

async function loadInvite(current) {
  try {
    const info = await api('rooms/' + current.code + '/invite', { session: current });
    if (session === current) {
      invite = info;
      if (state?.phase === 'lobby') render();
    }
  } catch {
    if (session === current) message('Share the room code from the join screen.');
  }
}

function connect(key, next) {
  dropConnection();
  state = null;
  session = { key, code: next.code };
  const current = session;
  sessionStorage.setItem('sea-lion:' + current.code, key);
  if (next.mode === 'room') nav(current.code);
  receive(next);
  if (next.transport === 'poll') {
    const poll = async () => {
      if (session !== current || state?.phase === 'finished') return;
      if (!document.hidden) await refresh(current);
      if (session === current) {
        const base = state?.players.length >= 50 ? 2600 : 1600;
        reconnect = setTimeout(poll, base + Math.random() * 650);
      }
    };
    reconnect = setTimeout(poll, 1200 + Math.random() * 650);
  } else {
    feed = new EventSource('/api/rooms/' + current.code + '/events');
    feed.addEventListener('change', () => { void refresh(current); });
    reconnect = setInterval(() => { void refresh(current); }, 4600);
  }
  if (next.mode === 'room' && next.phase === 'lobby') void loadInvite(current);
}

function goHome(clearURL = true) {
  dropConnection();
  state = null;
  session = null;
  screen = 'home';
  correction = null;
  if (clearURL) nav(null);
  if (dialog.open) dialog.close();
  render();
}

function formNickname(name, placeholder) {
  return `<div class="control"><label for="nickname">Nickname</label>
    <input id="nickname" name="nickname" type="text" maxlength="22" required autocomplete="nickname" placeholder="${safe(placeholder)}" value="${safe(name)}"></div>`;
}

function home() {
  return `<p class="kicker">Singapore trivia</p>
    <h1>Kayallion</h1>
    <p class="home-subtitle">Krillion for Singapore</p>
    <p class="desc">Seven Singapore questions. The rarer your answer, the further your lift descends.</p>
    <div class="actions">
      <button type="button" class="btn btn-primary btn-start" data-action="solo">Play solo <span aria-hidden="true">↘</span></button>
      <button type="button" class="btn btn-start" data-action="host-view">Host a room <span aria-hidden="true">+</span></button>
      <button type="button" class="flat" data-action="join-view">Join with a code</button>
    </div>`;
}

function entryPanel(isHost) {
  const code = roomFromURL();
  return `<p class="kicker">Live room</p>
    <h2>${isHost ? 'Host a room' : 'Join the ride'}</h2>
    <p>${isHost ? 'Give the room a nickname to look for. Your friends can join with a link, QR or code.' : 'Enter the room code and the nickname you want on the scoreboard.'}</p>
    <form id="${isHost ? 'host-form' : 'join-form'}" class="form">
      ${isHost ? '' : `<div class="control"><label for="room-code">Room code</label>
        <input class="code-input" id="room-code" name="code" maxlength="5" minlength="5" required autocomplete="off" spellcheck="false" value="${safe(code)}" placeholder="ABCDE"></div>`}
      ${formNickname(localStorage.getItem('sea-lion-name') || '', 'e.g. Kaya Toast')}
      <button class="btn btn-primary" type="submit">${isHost ? 'Create room' : 'Join room'}</button>
      <button type="button" class="flat" data-action="back">Back to Kayallion</button>
    </form>`;
}

function roster() {
  return `<ul class="roster">${state.players.map((player) =>
    `<li class="${state.submitted.includes(player.id) ? 'ready' : ''}">${safe(player.name)}${player.id === state.viewer.id ? ' (you)' : ''}</li>`).join('')}</ul>`;
}

function lobby() {
  const host = state.viewer.host;
  return `<p class="kicker">Rooftop lobby</p>
    <h2>Doors are open.</h2>
    <p>Get everyone into the lift before you start.</p>
    <div class="invite">
      ${invite ? `<a class="qr-link" href="${safe(invite.url)}" target="_blank" rel="noopener noreferrer" aria-label="Open invite for room ${safe(state.code)}"><img class="qr" src="${safe(invite.qr)}" width="156" height="156" alt="Scan to join room ${safe(state.code)}"></a>` : '<div class="qr" aria-hidden="true"></div>'}
      <div>
        <p class="room-code" aria-label="Room code ${safe(state.code)}">${safe(state.code)}</p>
        <p class="small">${state.transport === 'poll' ? 'Open the link or scan to join.' : 'For phones on the same Wi-Fi.'}</p>
        <button class="flat" type="button" data-action="copy">Copy invite link</button>
      </div>
    </div>
    <div class="shelf">
      <div class="row-head"><h3>In the lift</h3><span class="tag">${state.players.length} / ${state.playerLimit}</span></div>
      ${roster()}
    </div>
    <div class="actions">
      ${host
        ? `<button class="btn btn-primary btn-start" type="button" data-action="start" ${state.players.length < 2 ? 'disabled' : ''}>Start the ride <span aria-hidden="true">↓</span></button>
            ${state.players.length < 2 ? '<p class="form-hint">Invite one more player to start.</p>' : ''}`
        : '<p class="status">Waiting for the host to start.</p>'}
    </div>`;
}

function progress() {
  return `<div class="stops" aria-label="Round ${state.index + 1} of ${state.roundCount}">${Array.from({ length: state.roundCount }, (_, index) =>
    `<i aria-hidden="true" class="${index < state.index || index === state.index && state.phase === 'reveal' ? 'done' : index === state.index ? 'current' : ''}"></i>`).join('')}</div>`;
}

function scoreboard(rows = state.standings, viewer = state.viewer.id) {
  return `<ul class="standings">${rows.map((row, index) =>
    `<li class="${row.id && row.id === viewer ? 'own-row' : ''}"><span class="rank">${pad(row.rank ?? index + 1)}</span>
      <strong>${safe(row.name)}${row.id && row.id === viewer ? ' (you)' : ''}</strong>
      <span class="score">${row.score} <span class="small">pts</span></span>
      ${row.floor === undefined ? '' : `<span class="board-floor">L${pad(row.floor)}</span>`}</li>`).join('')}</ul>`;
}

function correctionPanel() {
  if (checkingGuess) return '<div class="guess-note" role="status">Checking that answer…</div>';
  if (!correction) return '<div id="corrections" hidden></div>';
  const suggestion = correction.options[0];
  return `<div class="guess-note ${suggestion ? 'has-suggestion' : 'wrong-guess'}" id="corrections" role="status">
    ${suggestion ? `<p>“${safe(correction.raw)}” <span aria-hidden="true">→</span> <strong>${safe(suggestion)}</strong></p>
      <p class="small">Lock in the correction, or edit your answer.</p>` : `<p>${safe(correction.message)}</p>`}
    ${correction.options.length > 1 ? `<div class="correction-picks" aria-label="Other spellings">${correction.options.slice(1).map((choice) =>
      `<button class="btn btn-sm" type="button" data-correction="${safe(choice)}">${safe(choice)}</button>`).join('')}</div>` : ''}
    ${state.mode === 'room' && !suggestion ? '<button class="flat" type="button" data-action="queue-review">Ask the host to review</button>' : ''}
  </div>`;
}

function openRound() {
  const waiting = state.phase === 'preparing';
  return `<article class="prompt-box">
      <p class="kicker">${safe(state.question.category)}</p>
      <h2 class="question">${safe(state.question.title)}</h2>
      <p class="clue">${safe(state.question.clue)}</p>
    </article>
    <div class="answer-dock">
    ${waiting ? '<p class="dock-status">Opening the round…</p>' :
      `
      ${state.entry
        ? `<p class="dock-status locked">Locked in “${safe(state.entry.raw)}” · Waiting for the room</p>`
        : `<form class="form" id="answer-form">
            ${correctionPanel()}
            <label class="sr-only" for="answer">Your answer</label>
            <div class="field-row">
              <input maxlength="80" id="answer" name="answer" value="${safe(draft)}" placeholder="Type your answer…" autocomplete="off" spellcheck="false" ${checkingGuess ? 'readonly' : ''} required>
              <button class="btn btn-primary" id="lock-answer" type="submit" ${checkingGuess ? 'disabled' : ''}>Lock in <span aria-hidden="true">↵</span></button>
            </div>
          </form>`}
      <div class="timer-wrap" aria-label="Time remaining">
        <div class="timer-track"><div id="timer-fill" class="timer-fill"></div></div><span class="timer" id="timer">–</span>
        ${state.mode === 'room' ? `<span class="tag">${state.submitted.length} / ${state.players.length} locked</span>` : ''}
      </div>`}
    </div>`;
}

function resultReason(answer) {
  if (!answer?.label) return answer ? 'This answer still needs a host check.' : 'Time’s up. Your lift stays here.';
  const bits = [];
  if (answer.rarity) bits.push(answer.rarity.label + ' answer');
  if (answer.unique) bits.push('only you');
  if (answer.shared > 1) bits.push(answer.shared + ' picked this');
  return bits.join(' · ');
}

function revealPanel() {
  const info = state.reveal;
  const you = info.answers.find((row) => row.id === state.viewer.id);
  const ranked = [...info.answers].sort((a, b) => b.points - a.points);
  const tier = you?.rarity?.bonus ?? 0;
  const missed = missedLines[state.index % missedLines.length];
  return `<article class="prompt-box reveal-box">
    <p class="kicker">${safe(state.question.category)} · Reveal</p>
    <h2>${you?.label ? tierName(you) : you ? 'Hold the lift' : missed[0]}</h2>
    <div class="result-hero ${you?.label ? '' : 'missed'}" data-tier="${tier}">
      <div><h3>${safe(you?.label || you?.raw || 'Time’s up')}</h3><p class="small">${safe(you ? resultReason(you) : missed[1])}</p></div>
      <div class="landing-score"><strong class="score">+${you?.points ?? 0}</strong><span>FLOOR ${pad(rider()?.floor ?? roofFloor)}</span></div>
    </div>
    </article>
    <div class="answer-dock reveal-dock">
    <div class="reveal-details">
    <details class="game-details"><summary>Answer breakdown</summary>
    ${you?.rarity ? `<div class="score-notes">
      <span>+2 correct</span><span>+${you.rarity.bonus} rarity</span>
      ${you.unique ? '<span>+2 only you</span>' : ''}
    </div><p class="small rarity-note">${you.rarity.curated ? 'Curated deep cut.' : you.rarity.sampleSize ?
      `Picked ${you.rarity.observed} / ${you.rarity.sampleSize} times in earlier rides. This round’s picks also count.` :
      'Starting estimate adjusted by this round’s picks. Completed rides add real answer history.'}</p>` : ''}
    ${state.mode === 'room' ? `<div class="scroll-area shelf">
      <div class="row-head"><h3>Room answers</h3><span class="tag">${info.answers.length} / ${state.players.length}</span></div>
      ${ranked.length ? `<ul class="answer-list">${ranked.map((answer) =>
        `<li><span><strong>${safe(answer.label || answer.raw)}</strong> <span class="small">${safe(answer.name)}${answer.label ? ' · ' + tierName(answer) : ''}</span></span>
          ${state.viewer.host && (!answer.label || answer.reviewed) ? `<button class="btn btn-sm manual" type="button" data-review="${safe(answer.id)}">${answer.reviewed ? 'Undo' : 'Review'}</button>` : ''}
          <span class="score">+${answer.points}</span></li>`).join('')}</ul>` : '<p class="small">Nobody locked in.</p>'}
    </div>` : ''}
      ${info.examples.length ? `<p class="small">${info.examples.map(safe).join(' · ')}</p>` : ''}
      <p class="small">${safe(info.note)} <a class="link" href="${safe(info.source[1])}" target="_blank" rel="noopener noreferrer">${safe(info.source[0])}</a></p>
    </details>
    ${state.mode === 'room' ? `<details class="game-details"><summary>Live standings</summary><div class="scroll-area">${scoreboard()}</div></details>` : ''}
    </div>
    <div class="actions">
      ${state.viewer.host ? `<button type="button" class="btn btn-primary btn-start" data-action="advance">${state.index === state.roundCount - 1 ? 'See final standings' : 'Continue down'} <span aria-hidden="true">↓</span></button>` : '<p class="status">Waiting for the host to continue.</p>'}
    </div></div>`;
}

function results() {
  const you = state.standings.find((row) => row.id === state.viewer.id);
  const winner = state.standings[0];
  return `<p class="kicker">Floor ${pad(you.floor)} · Final standings</p>
    <h2>${state.mode === 'solo' ? 'End of the ride.' : state.standings.filter((row) => row.rank === 1).length > 1 ? 'It’s a tie.' : safe(winner.name) + ' wins.'}</h2>
    <p>You landed at <strong>${landing(you.floor).toLowerCase()}</strong> with <strong>${you.score} points</strong>.</p>
    <div class="shelf scroll-area">${scoreboard()}</div>
    <details class="game-details"><summary>Your ride</summary><ul class="answer-list">${state.results.map((round) => {
      const entry = round.answers.find((answer) => answer.id === state.viewer.id);
      return `<li><span><strong>${safe(round.title)}</strong><br><span class="small">${safe(entry?.label || entry?.raw || 'No answer')}</span></span>
        <span class="score">+${entry?.points ?? 0}</span></li>`;
    }).join('')}</ul></details>
    <div class="actions">
      ${state.viewer.host ? '<button type="button" class="btn btn-primary btn-start" data-action="rematch">Ride again <span aria-hidden="true">↘</span></button>' : ''}
      <button type="button" class="flat" data-action="records">See local records</button>
    </div>`;
}

function render() {
  const existingAnswer = $('#answer');
  const focused = document.activeElement === existingAnswer && existingAnswer;
  const selection = focused ? [existingAnswer.selectionStart, existingAnswer.selectionEnd] : null;
  const openDetails = [...panel.querySelectorAll('details')].map((entry) => entry.open);
  const scroll = [...panel.querySelectorAll('.scroll-area')].map((entry) => entry.scrollTop);
  const view = state ? state.phase === 'lobby' ? 'lobby' : state.phase === 'finished' ? 'results' : 'round' : screen;
  const viewKey = view + ':' + state?.phase + ':' + state?.index;
  const isNewView = lastUpdate !== viewKey;
  const game = $('#game');
  game.dataset.view = view;
  game.toggleAttribute('data-answering', state?.phase === 'open' && Boolean(checkingGuess || state.entry));
  panel.dataset.view = view;
  const html = !state
    ? screen === 'home' ? home() : screen === 'loading' ? '<p class="kicker">Rooftop</p><h2>Calling the lift…</h2>' : entryPanel(screen === 'host')
    : view === 'lobby' ? lobby() : view === 'results' ? results() : state.phase === 'reveal' ? revealPanel() : openRound();
  panel.innerHTML = `<div class="panel-body${isNewView ? ' entering' : ''}">${html}</div>`;
  if (!isNewView) {
    panel.querySelectorAll('details').forEach((entry, index) => { entry.open = Boolean(openDetails[index]); });
    panel.querySelectorAll('.scroll-area').forEach((entry, index) => { entry.scrollTop = scroll[index] || 0; });
  }
  lastUpdate = viewKey;
  artwork();
  $('#current-score').textContent = rider()?.score ?? 0;
  $('#ride-progress').innerHTML = view === 'round' ? `${progress()}<span class="hud-label">ROUND ${pad(state.index + 1)} / ${pad(state.roundCount)}</span>` : '';
  const roomStatus = $('#footer-status');
  roomStatus.hidden = state?.mode !== 'room';
  roomStatus.textContent = state?.mode === 'room' ? 'ROOM ' + state.code : '';
  $('#game-mode').textContent = state?.mode === 'room' ? 'LIVE ROOM' : state?.mode === 'solo' ? 'SOLO RIDE' : '';
  const input = $('#answer');
  if (input && focused) {
    input.focus({ preventScroll: true });
    if (selection) input.setSelectionRange(...selection);
  } else if (input && isNewView && matchMedia('(pointer: fine)').matches) {
    input.focus({ preventScroll: true });
  }
  tick();
}

function tick() {
  if (state?.phase !== 'open') return;
  const remaining = Math.max(0, state.closes - (Date.now() + clockOffset));
  const timer = $('#timer');
  const bar = $('#timer-fill');
  if (!timer || !bar) return;
  timer.textContent = pad(Math.ceil(remaining / 1000));
  bar.style.transform = 'scaleX(' + Math.min(1, remaining / state.duration) + ')';
  bar.classList.toggle('low', remaining <= 5000);
  if (!remaining) {
    const button = $('#lock-answer');
    if (button) button.disabled = true;
  }
}

function openDialog(title, html) {
  dialog.innerHTML = `<div class="dialog-top"><h2 id="dialog-title">${safe(title)}</h2><button class="close" type="button" data-action="close" aria-label="Close">×</button></div>${html}`;
  if (!dialog.open) dialog.showModal();
}

function rules() {
  openDialog('How to play', `<p>Seven Singapore questions on the ride down. Lock in one answer each round before the clock runs out.</p>
    <ul class="key-list"><li><strong>+2</strong> for a correct answer, plus up to <strong>+4</strong> for rarity.</li><li><strong>+2</strong> in a live room if nobody else picks your answer.</li></ul>
    <p>Correct answers send your lift down 2–10 floors, depending on rarity. Rarity starts from a curated estimate and learns from the room’s picks and completed rides.</p>
    <p>In solo, go for your best score. In a live room, the highest score wins. Players on equal scores share a rank.</p>
    <button class="btn btn-primary" type="button" data-action="close">Got it</button>`);
}

async function records(mode = recordsMode) {
  recordsMode = mode;
  openDialog(document.title, `<p class="kicker">Leaderboard</p><div class="actions-inline">
      <button class="btn btn-sm ${mode === 'solo' ? 'btn-primary' : ''}" aria-pressed="${mode === 'solo'}" type="button" data-action="records-solo">Solo</button>
      <button class="btn btn-sm ${mode === 'room' ? 'btn-primary' : ''}" aria-pressed="${mode === 'room'}" type="button" data-action="records-room">Rooms</button>
    </div><div id="record-rows" aria-live="polite"><p>Loading scores…</p></div>`);
  try {
    const rows = await api('records?mode=' + mode);
    const list = $('#record-rows');
    if (!list || recordsMode !== mode) return;
    list.innerHTML = rows.length ? scoreboard(rows, null) : '<p>No completed rides yet. First one down gets the board started.</p>';
  } catch (error) {
    if ($('#record-rows')) $('#record-rows').textContent = error.message;
  }
}

function review(id) {
  const row = state.reveal.answers.find((entry) => entry.id === id);
  if (!row) return;
  if (row.reviewed) {
    void act('review', { player: id, round: state.index });
    return;
  }
  openDialog('Review an answer', `<p><strong>${safe(row.name)}</strong> entered “${safe(row.raw)}”. Confirm only if it answers the question. Use the same spelling as an existing answer to group duplicates.</p>
    <form id="review-form" class="form" data-player="${safe(id)}">
      <div class="control"><label for="review-label">Accepted name</label><input id="review-label" name="label" maxlength="80" value="${safe(row.raw)}" required></div>
      <button class="btn btn-primary" type="submit">Accept answer</button>
    </form>`);
}

async function act(action, body = {}, button) {
  const current = session;
  if (!current) return;
  const guess = action === 'guess';
  if (guess && checkingGuess) return;
  if (guess) {
    checkingGuess = true;
    correction = null;
    render();
  }
  if (button) button.disabled = true;
  try {
    const response = await api('rooms/' + current.code + '/' + action, { data: body, session: current });
    if (session !== current) return;
    if (guess) checkingGuess = false;
    if (response.key) connect(response.key, response.room);
    else receive(response);
    if (action === 'review' && dialog.open) dialog.close();
  } catch (error) {
    if (guess && session === current && state.index === body.round) checkingGuess = false;
    if (guess && error.status === 422 && session === current &&
        state.phase === 'open' && state.index === body.round && !state.entry) {
      correction = { message: error.message, options: error.suggestions || [], raw: body.answer };
      if (correction.options.length) draft = correction.options[0];
      render();
      const input = $('#answer');
      if (input && matchMedia('(pointer: fine)').matches) {
        input.focus({ preventScroll: true });
        if (correction.options.length) input.setSelectionRange(input.value.length, input.value.length);
        else input.select();
      }
    } else {
      if (guess && session === current) render();
      message(error.message);
    }
  } finally {
    if (button?.isConnected) button.disabled = false;
  }
}

async function create(mode, name, button) {
  if (button) button.disabled = true;
  try {
    const response = await api('rooms', { data: { mode, name } });
    connect(response.key, response.room);
  } catch (error) {
    message(error.message);
  } finally {
    if (button?.isConnected) button.disabled = false;
  }
}

function soloName() {
  const current = localStorage.getItem('sea-lion-name');
  if (current) return current;
  const name = 'Rider ' + String(Math.floor(100 + Math.random() * 900));
  localStorage.setItem('sea-lion-name', name);
  return name;
}

async function joinRoom(code, name) {
  const pendingKey = 'sea-lion:joining:' + code;
  const joinKey = sessionStorage.getItem(pendingKey) ||
    Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  sessionStorage.setItem(pendingKey, joinKey);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await api('rooms/' + encodeURIComponent(code) + '/join', { data: { name, joinKey } });
      sessionStorage.removeItem(pendingKey);
      return response;
    } catch (error) {
      const retryable = !error.status || [429, 500, 502, 503, 504].includes(error.status);
      if (!retryable || attempt >= 3) throw error;
      await new Promise((done) => setTimeout(done, 420 * 2 ** attempt + Math.random() * 800));
    }
  }
}

async function copyInvite() {
  if (!invite) {
    message('The room code is ' + state.code + '.');
    return;
  }
  try {
    await navigator.clipboard.writeText(invite.url);
    message('Invite link copied.');
  } catch {
    openDialog('Invite a player', `<p>Copy this link or scan the lobby’s QR code.</p>
      <label for="copy-link">Room link</label><input id="copy-link" value="${safe(invite.url)}" readonly>`);
    $('#copy-link').select();
  }
}

async function onClick(event) {
  const suggestion = event.target.closest('button[data-correction]');
  if (suggestion && state?.phase === 'open') {
    const choice = suggestion.dataset.correction;
    draft = choice;
    correction.options = [choice, ...correction.options.filter((option) => option !== choice)];
    render();
    $('#answer')?.focus({ preventScroll: true });
    return;
  }
  const reviewButton = event.target.closest('button[data-review]');
  if (reviewButton) return review(reviewButton.dataset.review);
  const button = event.target.closest('button[data-action]');
  if (!button || button.disabled) return;
  switch (button.dataset.action) {
    case 'rules': return rules();
    case 'records': return records(state?.mode || 'solo');
    case 'records-solo': return records('solo');
    case 'records-room': return records('room');
    case 'close': return dialog.close();
    case 'back': return goHome();
    case 'host-view':
    case 'join-view':
      screen = button.dataset.action.split('-')[0];
      render();
      return panel.querySelector('input')?.focus();
    case 'solo': return create('solo', soloName(), button);
    case 'start': return act('start', {}, button);
    case 'rematch': return act('rematch', {}, button);
    case 'advance': return act('advance', { round: state.index }, button);
    case 'copy': return copyInvite();
    case 'queue-review':
      if (state?.phase === 'open') {
        return act('guess', { answer: $('#answer')?.value || draft, round: state.index, review: true }, button);
      }
      return;
  }
}

document.addEventListener('click', onClick);
document.addEventListener('input', (event) => {
  if (event.target.id !== 'answer') return;
  draft = event.target.value;
  if (correction) {
    correction = null;
    $('#corrections')?.setAttribute('hidden', '');
  }
});
document.addEventListener('submit', async (event) => {
  const { target: form } = event;
  event.preventDefault();
  const values = new FormData(form);
  const button = form.querySelector('button[type="submit"]');
  if (button?.disabled) return;
  if (form.id === 'answer-form') return act('guess', { answer: values.get('answer'), round: state.index }, button);
  if (form.id === 'review-form') return act('review', { player: form.dataset.player, label: values.get('label'), round: state.index }, button);
  const name = String(values.get('nickname') ?? '').trim();
  if (!name) return message('Add a nickname to continue.');
  localStorage.setItem('sea-lion-name', name);
  if (form.id === 'host-form') return create('room', name, button);
  if (form.id === 'join-form') {
    if (button) {
      button.disabled = true;
      button.textContent = 'Joining…';
    }
    try {
      const code = String(values.get('code')).trim().toUpperCase();
      const response = await joinRoom(code, name);
      connect(response.key, response.room);
    } catch (error) {
      message(error.message);
    } finally {
      if (button?.isConnected) {
        button.disabled = false;
        button.textContent = 'Join room';
      }
    }
  }
});
$('#home').addEventListener('click', () => {
  if (state && ['open', 'preparing', 'reveal', 'lobby'].includes(state.phase)) {
    openDialog('Back to the rooftop?', `<p>You can re-open this room’s link to get back in from this tab.</p>
      <div class="actions-inline"><button class="btn btn-primary" data-action="close">Stay in the lift</button>
      <button class="btn" data-action="back">Go home</button></div>`);
  } else goHome();
});
$('#sound').addEventListener('click', () => {
  sound = !sound;
  localStorage.setItem('sea-lion-sound', sound ? 'on' : 'off');
  updateSound();
  if (sound) beep('start');
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refresh();
});
updateSound();
placeCamera(roofFloor);
setInterval(tick, 150);


const initialRoom = roomFromURL();
if (initialRoom) {
  const key = sessionStorage.getItem('sea-lion:' + initialRoom);
  screen = 'join';
  if (key) {
    screen = 'loading';
    try {
      const info = await api('rooms/' + initialRoom, { session: { code: initialRoom, key } });
      connect(key, info);
    } catch {
      sessionStorage.removeItem('sea-lion:' + initialRoom);
      screen = 'join';
    }
  }
}
if (!state) render();
