const $ = id => document.getElementById(id);
const teams = ['Mumbai Meteors', 'Delhi Falcons'];
const base = '/api/matches/demo/';
const state = { balls: [], chat: [], leaderboard: [], summaries: [], batters: [], ball: null, prediction: null };
const cacheKey = 'krikbuzz-scorecard';
let token = sessionStorage.getItem('krikbuzz-token');
let user;
let selected;
let shownWindow;
let socket;
let timer;
let retries = 0;
let signup = false;
let loading = false;

async function api(path, input) {
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  const options = { headers };
  if (input !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.method = 'POST';
    options.body = JSON.stringify(input);
  }
  const response = await fetch(path, options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || 'The request failed.');
  return payload;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function chip(ball) {
  const label = { wicket: 'W', wide: 'Wd', 'no-ball': 'Nb' }[ball.outcome] ?? String(ball.runs);
  const node = element('span', label, 'badge' + (ball.wicket ? ' wicket' : ball.batRuns >= 4 ? ' boundary' : ''));
  node.setAttribute('aria-label', ball.wicket ? 'Wicket' : ball.legal ? label + ' runs' : ball.outcome);
  return node;
}
function renderScore() {
  const ball = state.ball;
  if (!ball) return;
  const { score } = ball;
  const batting = score.innings - 1;
  $('batting').textContent = teams[batting];
  $('team-mark').textContent = batting === 0 ? 'MM' : 'DF';
  $('team-mark').classList.toggle('delhi', batting === 1);
  $('scorecard-team').textContent = teams[batting];
  $('opponent').textContent = teams[1 - batting];
  $('runs').textContent = score.runs + '/' + score.wickets;
  $('overs').replaceChildren(score.overs + ' ', element('small', '/ 20'));
  $('rate').textContent = score.runRate.toFixed(2);
  $('innings').textContent = 'Innings ' + ball.innings + (ball.inningsEnded ? ' complete' : '');
  $('game').textContent = 'Game ' + ball.game;
  $('chase').textContent = ball.result || (score.target
    ? teams[1] + ' need ' + (score.target - score.runs) + ' from ' + (120 - score.legal) + ' legal balls'
    : ball.inningsEnded ? 'Target ' + (score.runs + 1) : 'First innings');
  const table = $('batters');
  table.replaceChildren(...[...state.batters].sort((a, b) => b.runs - a.runs || a.batter.localeCompare(b.batter)).map(row => {
    const tr = document.createElement('tr');
    tr.append(element('th', row.batter), element('td', row.runs));
    tr.firstChild.scope = 'row';
    return tr;
  }));
  $('batters-empty').hidden = Boolean(state.batters.length);
}
function renderFeed() {
  $('recent').replaceChildren(...state.balls.slice(-6).map(chip));
  $('feed-empty').hidden = Boolean(state.balls.length);
  $('feed-empty').textContent = 'Waiting for the first delivery.';
  $('feed').replaceChildren(...state.balls.slice().reverse().map(ball => {
    const item = element('li', undefined, ball.wicket ? 'feed-wicket' : ball.batRuns >= 4 ? 'feed-boundary' : '');
    const time = element('span', ball.score.overs, 'feed-over');
    const detail = element('div', ball.commentary || (
      ball.wicket ? ball.batter + ' is out.' : !ball.legal ? 'One extra for a ' + ball.outcome + '.' :
        ball.batter + (ball.batRuns ? ' scores ' + ball.batRuns + (ball.batRuns === 1 ? ' run.' : ' runs.') : ' faces a dot ball.')
    ));
    detail.append(element('small', 'Game ' + ball.game + ' · Innings ' + ball.innings + ' · Over ' + ball.over));
    item.append(time, chip(ball), detail);
    return item;
  }));
}
function renderChat() {
  const list = $('messages');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
  list.replaceChildren(...state.chat.map(message => {
    const item = element('li');
    item.append(element('strong', message.name), document.createTextNode(message.text));
    return item;
  }));
  if (nearBottom) list.scrollTop = list.scrollHeight;
  $('chat-empty').hidden = Boolean(state.chat.length);
}
function renderLeaderboard() {
  $('leaders').replaceChildren(...state.leaderboard.map((fan, index) => {
    const item = element('li');
    item.append(element('span', index + 1), element('span', fan.name), element('strong', fan.points + ' pts'));
    return item;
  }));
  $('leader-empty').hidden = Boolean(state.leaderboard.length);
}
function renderSummaries() {
  $('summary-card').hidden = !state.summaries.length;
  $('summary').replaceChildren(...state.summaries.map(summary => {
    const section = element('section');
    const list = element('ul');
    list.append(...summary.highlights.map(line => element('li', line)));
    section.append(element('strong', 'Game ' + summary.game + ' · Innings ' + summary.innings), list);
    return section;
  }));
}

const windowKey = window => window && [window.game, window.innings, window.over].join(':');
async function restorePick() {
  if (!user || user.role !== 'fan' || !state.prediction) return;
  const key = windowKey(state.prediction);
  try {
    const { prediction, window } = await api(base + 'predictions');
    if (key === windowKey(window) && key === windowKey(state.prediction) && user && prediction) {
      selected = prediction.bucket;
      $('pick-status').textContent = 'Prediction saved.';
      renderPrediction();
    }
  } catch {
    // A fresh prediction request will report a lost session or connection.
  }
}
function renderPrediction() {
  const window = state.prediction;
  const key = windowKey(window);
  if (key !== shownWindow) {
    shownWindow = key;
    selected = null;
    $('pick-status').textContent = '10 points for a correct call, 3 for the adjacent bucket.';
    void restorePick();
  }
  $('window').textContent = !window ? 'Loading prediction window…' : window.open
    ? 'Game ' + window.game + ' · Innings ' + window.innings + ' · Over ' + window.over
    : 'Predictions reopen when the innings ends.';
  for (const button of document.querySelectorAll('[data-bucket]')) {
    button.disabled = loading || Boolean(selected) || !window?.open;
    button.classList.toggle('selected', selected === button.dataset.bucket);
  }
}
function cacheScore() {
  try {
    localStorage.setItem(cacheKey, JSON.stringify({ balls: state.balls, ball: state.ball, batters: state.batters, summaries: state.summaries }));
  } catch {
    // Live viewing works if storage is full or unavailable.
  }
}
function acceptBall(ball) {
  if (ball.seq <= (state.ball?.seq ?? 0)) return;
  if (state.ball && ball.seq !== state.ball.seq + 1) {
    socket?.close();
    return;
  }
  if (state.ball?.game !== ball.game || state.ball?.innings !== ball.innings) state.batters = [];
  let batter = state.batters.find(row => row.batter === ball.batter);
  if (!batter) {
    batter = { batter: ball.batter, runs: 0 };
    state.batters.push(batter);
  }
  batter.runs += ball.batRuns;
  state.ball = ball;
  state.balls = [...state.balls.slice(-29), ball];
  state.prediction = ball.inningsEnded
    ? { game: ball.game + Number(ball.innings === 2), innings: ball.innings === 1 ? 2 : 1, over: 1, open: true }
    : { game: ball.game, innings: ball.innings, over: ball.over + 1, open: ball.over < 20 };
  renderScore();
  renderFeed();
  renderPrediction();
  cacheScore();
  if (ball.wicket && Date.now() - ball.time < 5000 && localStorage.getItem('krikbuzz-wickets') === 'yes') {
    navigator.serviceWorker.ready.then(registration => registration.showNotification('Wicket!', {
      body: ball.batter + ' is out · ' + ball.score.runs + '/' + ball.score.wickets,
      icon: '/icon.svg', tag: 'wicket-' + ball.seq
    })).catch(() => {});
  }
}
function connect() {
  clearTimeout(timer);
  const since = state.ball?.seq ?? 0;
  const url = new URL('/ws', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({ matchId: 'demo', since });
  socket = new WebSocket(url);
  socket.addEventListener('open', () => {
    $('connection').textContent = 'Catching up…';
  });
  socket.addEventListener('message', ({ data }) => {
    const event = JSON.parse(data);
    switch (event.type) {
      case 'ball': acceptBall(event); break;
      case 'commentary': {
        const ball = state.balls.find(ball => ball.seq === event.seq);
        if (ball) {
          ball.commentary = event.text;
          renderFeed();
          cacheScore();
        }
        break;
      }
      case 'chat': {
        if (!state.chat.some(message => message.id === event.message.id)) state.chat = [...state.chat.slice(-39), event.message];
        renderChat();
        break;
      }
      case 'leaderboard':
        state.leaderboard = event.leaderboard;
        renderLeaderboard();
        break;
      case 'summary':
        state.summaries = [event, ...state.summaries.filter(summary => summary.seq !== event.seq)].sort((a, b) => b.seq - a.seq).slice(0, 2);
        renderSummaries();
        cacheScore();
        break;
      case 'sync':
        retries = 0;
        $('connection').textContent = 'Live';
        $('problem').hidden = true;
        Object.assign(state, event.snapshot);
        renderAll();
        break;
    }
  });
  socket.addEventListener('close', () => {
    $('connection').textContent = navigator.onLine ? 'Reconnecting…' : 'Offline';
    $('problem').textContent = 'Live connection lost. Showing the last available score.';
    $('problem').hidden = false;
    timer = setTimeout(connect, Math.min(10000, 600 * 2 ** retries++));
  });
}
function renderAll() {
  renderScore();
  renderFeed();
  renderChat();
  renderLeaderboard();
  renderSummaries();
  renderPrediction();
  cacheScore();
}

function setUser(current) {
  user = current;
  $('account').textContent = user ? 'Sign out' : 'Sign in';
  if (user) $('account').setAttribute('aria-label', 'Sign out ' + user.name);
  else $('account').removeAttribute('aria-label');
}
function showAuth() {
  $('auth-status').textContent = '';
  if (!$('auth-dialog').open) $('auth-dialog').showModal();
}
$('account').addEventListener('click', async () => {
  if (!user) return showAuth();
  try {
    await api('/api/auth/logout', {});
  } catch (error) {
    $('problem').textContent = error.message;
    $('problem').hidden = false;
  }
  token = null;
  sessionStorage.removeItem('krikbuzz-token');
  selected = null;
  $('pick-status').textContent = 'Sign in to predict.';
  setUser(null);
  renderPrediction();
});
$('close-auth').addEventListener('click', () => $('auth-dialog').close());
$('switch-auth').addEventListener('click', () => {
  signup = !signup;
  $('auth-title').textContent = $('auth-submit').textContent = signup ? 'Create an account' : 'Sign in';
  $('switch-auth').textContent = signup ? 'Back to sign in' : 'Create an account';
  $('name-label').hidden = !signup;
  $('name').required = signup;
  $('password').autocomplete = signup ? 'new-password' : 'current-password';
  $('auth-status').textContent = '';
});
$('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('auth-submit').disabled = true;
  $('auth-status').textContent = 'Please wait…';
  try {
    const result = await api('/api/auth/' + (signup ? 'signup' : 'login'), Object.fromEntries(new FormData(event.currentTarget)));
    token = result.token;
    sessionStorage.setItem('krikbuzz-token', token);
    setUser(result.user);
    $('auth-dialog').close();
    $('password').value = '';
    void restorePick();
  } catch (error) {
    $('auth-status').textContent = error.message;
  } finally {
    $('auth-submit').disabled = false;
  }
});

for (const button of document.querySelectorAll('[data-bucket]')) {
  button.addEventListener('click', async () => {
    if (!user) return showAuth();
    const window = state.prediction;
    const { bucket } = button.dataset;
    loading = true;
    renderPrediction();
    try {
      await api(base + 'predictions', { ...window, bucket });
      if (windowKey(window) === windowKey(state.prediction)) {
        selected = bucket;
        $('pick-status').textContent = 'Prediction saved.';
      }
    } catch (error) {
      $('pick-status').textContent = error.message;
      void restorePick();
    } finally {
      loading = false;
      renderPrediction();
    }
  });
}
$('chat-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!user) return showAuth();
  const input = $('message');
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try {
    const message = await api(base + 'chat', { text: input.value });
    if (!state.chat.some(item => item.id === message.id)) {
      state.chat = [...state.chat.slice(-39), message];
      renderChat();
    }
    input.value = '';
    $('chat-status').textContent = '';
  } catch (error) {
    $('chat-status').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
const askForm = $('ask-form');
askForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = askForm.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  $('answer').textContent = 'Checking the scorecard…';
  try {
    $('answer').textContent = (await api(base + 'ask', { question: $('question').value })).answer;
  } catch (error) {
    $('answer').textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
for (const suggestion of document.querySelectorAll('.suggestions button')) {
  suggestion.addEventListener('click', () => {
    $('question').value = suggestion.textContent;
    askForm.requestSubmit();
  });
}
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Speech) {
  $('voice').hidden = false;
  $('voice').addEventListener('click', () => {
    const recognition = new Speech();
    recognition.lang = 'en-IN';
    recognition.onstart = () => { $('voice').disabled = true; $('answer').textContent = 'Listening…'; };
    recognition.onend = () => { $('voice').disabled = false; };
    recognition.onerror = () => { $('answer').textContent = 'Could not capture speech. You can type your question.'; };
    recognition.onresult = event => {
      $('question').value = event.results[0][0].transcript.slice(0, 300);
      askForm.requestSubmit();
    };
    try {
      recognition.start();
    } catch {
      $('answer').textContent = 'Speech recognition is unavailable.';
    }
  });
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then(() => {
    if (!('Notification' in window)) return;
    const button = $('wicket-alerts');
    button.hidden = false;
    const show = () => { button.textContent = localStorage.getItem('krikbuzz-wickets') === 'yes' ? 'Turn off wicket alerts' : 'Wicket alerts'; };
    show();
    button.addEventListener('click', async () => {
      if (localStorage.getItem('krikbuzz-wickets') === 'yes') localStorage.removeItem('krikbuzz-wickets');
      else if (await Notification.requestPermission() === 'granted') localStorage.setItem('krikbuzz-wickets', 'yes');
      else {
        $('problem').textContent = 'Enable notifications in your browser to receive wicket alerts.';
        $('problem').hidden = false;
      }
      show();
    });
  }).catch(() => {});
}

async function start() {
  try {
    const saved = JSON.parse(localStorage.getItem(cacheKey));
    if (saved?.ball) {
      Object.assign(state, saved);
      renderAll();
    }
  } catch {
    // Ignore invalid offline snapshots.
  }
  if (token) {
    void api('/api/me').then(result => { setUser(result.user); return restorePick(); }).catch(() => {});
  }
  try {
    Object.assign(state, await api(base + 'snapshot'));
    renderAll();
  } catch {
    $('problem').textContent = state.ball ? 'Offline scorecard. Showing the last available score.' : 'The match is unavailable. Retrying the live connection.';
    $('problem').hidden = false;
  }
  connect();
}
window.addEventListener('online', () => {
  if (!socket || socket.readyState === WebSocket.CLOSED) connect();
});
void start();
