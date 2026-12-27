import { createServer } from 'node:http';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { teams, points, nextDelivery, predictionWindow, buckets } from './cricket.mjs';
import { answer, commentary, moderate, highlights, aiEnabled } from './ai.mjs';

const derive = promisify(scrypt);
const path = process.env.DB_PATH || 'data/live.sqlite';
mkdirSync(dirname(path), { recursive: true });
const db = new DatabaseSync(path);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT, password TEXT, role TEXT);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER REFERENCES users(id), expires INTEGER);
  CREATE TABLE IF NOT EXISTS balls (seq INTEGER PRIMARY KEY, game INTEGER, innings INTEGER, batter TEXT, bat_runs INTEGER, data TEXT, commentary TEXT);
  CREATE INDEX IF NOT EXISTS balls_by_game ON balls(game, innings);
  CREATE TABLE IF NOT EXISTS predictions (
    user_id INTEGER REFERENCES users(id), game INTEGER, innings INTEGER, over INTEGER, bucket TEXT, points INTEGER,
    PRIMARY KEY (user_id, game, innings, over)
  );
  CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), name TEXT, text TEXT, time INTEGER);
  CREATE TABLE IF NOT EXISTS chat_attempts (user_id INTEGER, time INTEGER);
  CREATE INDEX IF NOT EXISTS chat_attempt_by_time ON chat_attempts(time);
  CREATE TABLE IF NOT EXISTS summaries (seq INTEGER PRIMARY KEY REFERENCES balls(seq), data TEXT);
`);
const sql = query => db.prepare(query);
function transaction(action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const digest = token => createHash('sha256').update(token).digest('hex');
async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return salt + ':' + (await derive(password, salt, 64)).toString('hex');
}
const publicUser = ({ id, email, name, role }) => ({ id, email, name, role });
async function createSession(user) {
  const token = randomBytes(32).toString('hex');
  sql('DELETE FROM sessions WHERE expires <= ?').run(Date.now());
  sql('INSERT INTO sessions VALUES (?, ?, ?)').run(digest(token), user.id, Date.now() + 7 * 86400000);
  return { token, user: publicUser(user) };
}
function auth(req, role) {
  const token = /^Bearer ([a-f0-9]{64})$/i.exec(req.headers.authorization || '')?.[1];
  const user = token && sql('SELECT u.* FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.token = ? AND s.expires > ?').get(digest(token), Date.now());
  if (!user) throw new HttpError(401, 'Sign in to continue.');
  if (role && user.role !== role) throw new HttpError(403, 'This action requires the ' + role + ' role.');
  return user;
}

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
async function account(input, signup) {
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  const { password } = input;
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!emailPattern.test(email) || email.length > 254 || typeof password !== 'string' || password.length < 8 || password.length > 128 || (signup && (!name || name.length > 50))) {
    throw new HttpError(400, 'Enter a valid email, an 8–128 character password, and a name when signing up.');
  }
  let user = sql('SELECT * FROM users WHERE email = ?').get(email);
  if (signup) {
    const secret = await hashPassword(password);
    const created = sql("INSERT INTO users(email,name,password,role) VALUES (?,?,?,'fan') ON CONFLICT(email) DO NOTHING").run(email, name, secret);
    if (!created.changes) throw new HttpError(409, 'That email already has an account.');
    user = { id: Number(created.lastInsertRowid), email, name, role: 'fan' };
  } else {
    const stored = user?.password || '0'.repeat(32) + ':' + '0'.repeat(128);
    const attempt = await hashPassword(password, stored.split(':')[0]);
    if (!user || !timingSafeEqual(Buffer.from(stored), Buffer.from(attempt))) throw new HttpError(401, 'Email or password is incorrect.');
  }
  return createSession(user);
}
if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
  const email = process.env.ADMIN_EMAIL.trim().toLowerCase();
  if (!emailPattern.test(email) || process.env.ADMIN_PASSWORD.length < 12 || process.env.ADMIN_PASSWORD.length > 128) throw new Error('Invalid admin email or password length');
  if (!sql("SELECT 1 FROM users WHERE email = ? AND role = 'admin'").get(email)) {
    sql("INSERT INTO users(email,name,password,role) VALUES (?, 'Match Admin', ?, 'admin')").run(email, await hashPassword(process.env.ADMIN_PASSWORD));
  }
}

const decode = row => ({ ...JSON.parse(row.data), commentary: row.commentary });
const latest = () => {
  const row = sql('SELECT data, commentary FROM balls ORDER BY seq DESC LIMIT 1').get();
  return row ? decode(row) : null;
};
async function* replayJson(since, end) {
  yield '{"balls":[';
  const batch = sql('SELECT seq,data,commentary FROM balls WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT 256');
  let separator = '';
  while (since < end) {
    const rows = batch.all(since, end);
    if (!rows.length) break;
    const chunk = separator + rows.map(row => JSON.stringify(decode(row))).join(',');
    since = rows.at(-1).seq;
    yield chunk;
    separator = ',';
    await yieldToRequests();
  }
  yield ']}';
}
const totals = (game, innings) => innings
  ? sql('SELECT batter, SUM(bat_runs) AS runs FROM balls WHERE game = ? AND innings = ? GROUP BY batter ORDER BY runs DESC, batter').all(game, innings)
  : sql('SELECT batter, SUM(bat_runs) AS runs FROM balls WHERE game = ? GROUP BY batter ORDER BY runs DESC, batter').all(game);
const leaderboard = () => sql(`
  SELECT u.id AS userId,u.name,SUM(p.points) AS points,COUNT(*) AS scored
  FROM predictions p JOIN users u ON p.user_id = u.id WHERE p.points IS NOT NULL
  GROUP BY u.id ORDER BY points DESC,u.name,u.id LIMIT 100`).all();
function snapshot() {
  const ball = latest();
  return {
    ball, prediction: predictionWindow(ball),
    balls: sql('SELECT data, commentary FROM balls ORDER BY seq DESC LIMIT 30').all().reverse().map(decode),
    chat: sql('SELECT id,name,text,time FROM chat ORDER BY id DESC LIMIT 40').all().reverse(),
    leaderboard: leaderboard(),
    summaries: sql('SELECT data FROM summaries ORDER BY seq DESC LIMIT 2').all().map(row => JSON.parse(row.data)),
    batters: ball ? totals(ball.game, ball.innings) : []
  };
}
const sockets = new Set();
function send(socket, payload) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount > 2 * 1024 * 1024) {
    socket.terminate();
    return false;
  }
  socket.send(payload);
  return true;
}
function publish(event) {
  const payload = JSON.stringify(event);
  for (const socket of sockets) send(socket, payload);
}

const outcomes = [0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 4, 4, 6, 'wide', 'no-ball', 'wicket', 'wicket'];
function deliver(outcome = outcomes[Math.floor(Math.random() * outcomes.length)]) {
  if (!outcomes.includes(outcome)) throw new HttpError(400, 'Invalid delivery outcome.');
  const ball = transaction(() => {
    const previous = latest();
    const delivery = nextDelivery(previous, outcome);
    const { score } = delivery;
    const event = { type: 'ball', seq: (previous?.seq || 0) + 1, matchId: 'demo', time: Date.now(), ...delivery };
    if (delivery.inningsEnded && delivery.innings === 2) {
      event.result = score.runs >= score.target ? teams[1] + ' won by ' + (10 - score.wickets) + ' wickets.'
        : score.runs === score.target - 1 ? 'Match tied.' : teams[0] + ' won by ' + (score.target - 1 - score.runs) + ' runs.';
    }
    sql('INSERT INTO balls(seq,game,innings,batter,bat_runs,data) VALUES (?,?,?,?,?,?)')
      .run(event.seq, event.game, event.innings, event.batter, event.batRuns, JSON.stringify(event));
    if (event.overEnded || event.inningsEnded) {
      const update = sql('UPDATE predictions SET points = ? WHERE game = ? AND innings = ? AND over = ? AND bucket = ?');
      for (const bucket of buckets) update.run(points(bucket, event.overRuns), event.game, event.innings, event.over, bucket);
      if (event.inningsEnded) sql('DELETE FROM predictions WHERE game = ? AND innings = ? AND over > ?').run(event.game, event.innings, event.over);
    }
    return event;
  });
  publish(ball);
  if (ball.overEnded || ball.inningsEnded) publish({ type: 'leaderboard', leaderboard: leaderboard() });
  void enrich(ball).catch(error => console.error('Delivery enrichment failed', error));
  return ball;
}
async function enrich(ball, withSummary = true) {
  const line = await commentary(ball);
  sql('UPDATE balls SET commentary = ? WHERE seq = ?').run(line, ball.seq);
  publish({ type: 'commentary', seq: ball.seq, text: line });
  if (withSummary && ball.inningsEnded) {
    const lines = await highlights(ball, totals(ball.game, ball.innings)[0]);
    const event = { type: 'summary', seq: ball.seq, game: ball.game, innings: ball.innings, highlights: lines };
    sql('INSERT OR REPLACE INTO summaries VALUES (?, ?)').run(ball.seq, JSON.stringify(event));
    publish(event);
  }
}

function prediction(user, { game: submittedGame, innings, over, bucket }) {
  if (![1, 2].includes(innings) || !Number.isInteger(over) || over < 1 || over > 20 || !buckets.includes(bucket)) {
    throw new HttpError(400, 'Provide a valid innings, over (1–20), and bucket.');
  }
  return transaction(() => {
    const ball = latest();
    const window = predictionWindow(ball);
    if (!window.open || innings !== window.innings || over !== window.over || (submittedGame !== undefined && submittedGame !== window.game)) {
      throw new HttpError(409, 'Predictions are locked for that over.');
    }
    const { game } = window;
    const added = sql('INSERT INTO predictions VALUES (?,?,?,?,?,NULL) ON CONFLICT DO NOTHING').run(user.id, game, innings, over, bucket);
    if (!added.changes) throw new HttpError(409, 'You already predicted this over.');
    return { game, innings, over, bucket };
  });
}
async function chat(user, text) {
  if (typeof text !== 'string' || !text.trim() || text.trim().length > 280) throw new HttpError(400, 'Chat messages must contain 1–280 characters.');
  const time = Date.now();
  transaction(() => {
    sql('DELETE FROM chat_attempts WHERE time <= ?').run(time - 10000);
    const count = sql('SELECT COUNT(*) AS count FROM chat_attempts WHERE user_id = ?').get(user.id).count;
    if (count >= 5) throw new HttpError(429, 'You can send five messages per ten seconds.');
    sql('INSERT INTO chat_attempts VALUES (?, ?)').run(user.id, time);
  });
  const verdict = await moderate(text.trim());
  if (verdict === null) throw new HttpError(503, 'Chat moderation is temporarily unavailable.');
  if (!verdict) throw new HttpError(422, 'This message did not pass chat moderation.');
  const inserted = sql('INSERT INTO chat(user_id,name,text,time) VALUES (?,?,?,?)').run(user.id, user.name, text.trim(), Date.now());
  const message = sql('SELECT id,name,text,time FROM chat WHERE id = ?').get(inserted.lastInsertRowid);
  publish({ type: 'chat', message });
  return message;
}
async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new HttpError(413, 'Request body is too large.');
    chunks.push(chunk);
  }
  try {
    const input = size ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
    return input;
  } catch {
    throw new HttpError(400, 'Expected a JSON object.');
  }
}
function cursor(url) {
  const value = url.searchParams.get('since') ?? '0';
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new HttpError(400, 'Invalid sequence cursor.');
  return Number(value);
}

const contentTypes = { html: 'text/html', css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml', webmanifest: 'application/manifest+json' };
const assets = new Map(['index.html', 'app.js', 'style.css', 'icon.svg', 'manifest.webmanifest', 'sw.js'].map(name => [
  name === 'index.html' ? '/' : '/' + name, { payload: readFileSync(new URL('./public/' + name, import.meta.url)), type: contentTypes[name.split('.').pop()] }
]));
async function route(req, url) {
  const path = url.pathname;
  const method = req.method;
  if (method === 'GET' && path === '/api/health') return { status: 'ok' };
  if (method === 'POST' && ['/api/auth/signup', '/api/auth/login'].includes(path)) return account(await body(req), path.endsWith('/signup'));
  if (method === 'GET' && path === '/api/me') return { user: publicUser(auth(req)) };
  if (method === 'POST' && path === '/api/auth/logout') {
    auth(req);
    sql('DELETE FROM sessions WHERE token = ?').run(digest(req.headers.authorization.split(' ')[1]));
    return { success: true };
  }
  if (method === 'GET' && path === '/api/matches') {
    const ball = latest();
    return { matches: [{ id: 'demo', teams, title: teams.join(' vs '), status: 'live', ball, prediction: predictionWindow(ball), aiEnabled }] };
  }
  const match = /^\/api\/matches\/demo\/(balls|leaderboard|predictions|chat|ask|simulate|snapshot)$/.exec(path);
  if (!match) throw new HttpError(404, 'Route not found.');
  switch (method + ' ' + match[1]) {
    case 'GET leaderboard': return { leaderboard: leaderboard() };
    case 'GET snapshot': return snapshot();
    case 'GET predictions': {
      const user = auth(req, 'fan');
      const window = predictionWindow(latest());
      return { prediction: sql('SELECT bucket FROM predictions WHERE user_id=? AND game=? AND innings=? AND over=?')
        .get(user.id, window.game, window.innings, window.over) || null, window };
    }
    case 'POST predictions': return prediction(auth(req, 'fan'), await body(req));
    case 'POST chat': return chat(auth(req), (await body(req)).text);
    case 'POST simulate': {
      auth(req, 'admin');
      return { ball: deliver((await body(req)).outcome) };
    }
    case 'POST ask': {
      const { question } = await body(req);
      if (typeof question !== 'string' || !question.trim() || question.length > 300) throw new HttpError(400, 'Enter a question of up to 300 characters.');
      const ball = latest();
      return { answer: await answer(question, ball, ball ? totals(ball.game) : [], ball?.result) };
    }
    default: throw new HttpError(405, 'Method not allowed.');
  }
}

const server = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  try {
    const url = new URL(req.url, 'http://localhost');
    const asset = assets.get(url.pathname);
    if (asset && (req.method === 'GET' || req.method === 'HEAD')) {
      res.setHeader('Content-Type', asset.type + '; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(req.method === 'HEAD' ? undefined : asset.payload);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/api/matches/demo/balls') {
      const since = cursor(url);
      const { end } = sql('SELECT COALESCE(MAX(seq), 0) AS end FROM balls').get();
      await pipeline(replayJson(since, end), res);
      return;
    }
    res.end(JSON.stringify(await route(req, url)));
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) {
      res.destroy(error);
      return;
    }
    if (!(error instanceof HttpError)) console.error(error);
    res.statusCode = error.status || 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: error.status ? error.message : 'Something went wrong.' }));
  }
});

const hub = new WebSocketServer({ noServer: true, maxPayload: 1024 });
server.on('upgrade', (req, socket, head) => {
  let since;
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws' || url.searchParams.get('matchId') !== 'demo') throw new Error();
    since = cursor(url);
  } catch {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  hub.handleUpgrade(req, socket, head, client => {
    client.on('error', () => client.terminate());
    client.on('close', () => sockets.delete(client));
    client.on('pong', () => { client.alive = true; });
    client.alive = true;
    function catchUp() {
      if (client.readyState !== WebSocket.OPEN) return;
      if (client.bufferedAmount > 128 * 1024) {
        setTimeout(catchUp, 20);
        return;
      }
      const batch = sql('SELECT data, commentary FROM balls WHERE seq > ? ORDER BY seq LIMIT 128').all(since);
      for (const row of batch) {
        const ball = decode(row);
        if (!send(client, JSON.stringify(ball))) return;
        since = ball.seq;
      }
      if (batch.length === 128) {
        setImmediate(catchUp);
        return;
      }
      // No await between the final replay, snapshot, and subscription.
      if (send(client, JSON.stringify({ type: 'sync', snapshot: snapshot() }))) sockets.add(client);
    }
    catchUp();
  });
});
const heartbeat = setInterval(() => {
  for (const socket of hub.clients) {
    if (!socket.alive) socket.terminate();
    else if (socket.readyState === WebSocket.OPEN) {
      socket.alive = false;
      socket.ping();
    }
  }
}, 30000);
const simulator = process.env.SIMULATOR === 'off' ? null : setInterval(() => {
  try {
    deliver();
  } catch (error) {
    console.error('Simulator delivery failed', error);
  }
}, 2800);

server.on('close', () => {
  clearInterval(heartbeat);
  clearInterval(simulator);
});
server.listen(Number(process.env.PORT ?? 3000), process.env.HOST || '0.0.0.0', () => {
  console.log('Krikbuzz Live listening on port ' + server.address().port);
});
