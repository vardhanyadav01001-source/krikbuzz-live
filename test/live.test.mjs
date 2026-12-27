import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { nextDelivery, points, predictionWindow } from '../cricket.mjs';

test('extras, legal balls, strike, wickets, chase and scoring', () => {
  let ball = nextDelivery(null, 'wide');
  assert.equal(ball.score.overs, '0.0');
  assert.equal(ball.score.runs, 1);
  assert.equal(ball.score.runRate, 0);
  ball = nextDelivery(ball, 1);
  assert.equal(ball.score.overs, '0.1');
  assert.equal(ball.score.runRate, 12);
  const second = nextDelivery(ball, 'no-ball');
  assert.notEqual(second.batter, ball.batter);
  assert.equal(second.score.overs, '0.1');
  ball = nextDelivery(second, 'wicket');
  assert.equal(ball.score.wickets, 1);
  for (let i = 0; i < 9; i++) ball = nextDelivery(ball, 'wicket');
  assert.equal(ball.inningsEnded, true);
  assert.equal(predictionWindow(ball).innings, 2);
  ball = nextDelivery(ball, 4);
  assert.equal(ball.score.target, 4);
  assert.equal(ball.inningsEnded, true);
  ball = nextDelivery(ball, 0);
  assert.equal(ball.game, 2);
  assert.deepEqual(['0-5', '6-10', '11+'].map(bucket => points(bucket, 3)), [10, 3, 0]);
});

test('public contract, AI, persisted data and ordered fan-out to 50 sockets', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'krikbuzz-test-'));
  const mockRequests = [];
  const provider = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const messages = JSON.parse(raw).messages;
    const instruction = messages[0].content;
    const input = JSON.parse(messages[1].content);
    mockRequests.push({ instruction, input, authorization: req.headers.authorization });
    let content;
    if (instruction.startsWith('Write one')) {
      await delay(180);
      content = input.outcome === 'wicket' ? 'Seven runs and three wickets!'
        : input.opening ? input.opening[0].toUpperCase() + input.opening.slice(1) + '! ' + input.results[1] + '.'
        : input.results[1] + '.';
    } else if (instruction.startsWith('Classify this fan')) {
      content = input.text === 'Nobody wants you here' ? 'BLOCK' : 'ALLOW';
    } else if (instruction.startsWith('Order')) {
      content = '210';
    } else {
      content = input.question.includes('top scorer') ? 'top' : 'unknown';
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const env = {
    ...process.env, HOST: '127.0.0.1', PORT: '0', SIMULATOR: 'off',
    DB_PATH: join(directory, 'match.sqlite'), ADMIN_EMAIL: 'admin@example.test',
    ADMIN_PASSWORD: 'test-admin-password', AI_API_KEY: 'test-provider-key',
    AI_BASE_URL: 'http://127.0.0.1:' + provider.address().port, AI_MODEL: 'test-model'
  };
  const sockets = new Set();
  let child;
  let base;
  async function start() {
    child = spawn(process.execPath, ['server.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const current = child;
    let logs = '';
    await new Promise((resolve, reject) => {
      current.stderr.on('data', chunk => { logs += chunk; });
      current.once('error', reject);
      current.once('exit', code => reject(new Error('Server exited ' + code + ': ' + logs)));
      current.stdout.on('data', chunk => {
        const port = /listening on port (\d+)/.exec(chunk.toString())?.[1];
        if (port) {
          base = 'http://127.0.0.1:' + port;
          resolve();
        }
      });
    });
  }
  async function stop() {
    for (const socket of sockets) socket.close();
    sockets.clear();
    if (!child || child.exitCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  t.after(async () => {
    await stop();
    await new Promise(resolve => provider.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await start();
  async function request(path, { input, token, status = 200 } = {}) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (input !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + path, {
      method: input === undefined ? 'GET' : 'POST', headers,
      body: input === undefined ? undefined : JSON.stringify(input)
    });
    const data = await res.json();
    assert.equal(res.status, status, path + ' ' + JSON.stringify(data));
    return data;
  }
  const prefix = '/api/matches/demo/';
  assert.deepEqual(await request('/api/health'), { status: 'ok' });
  assert.equal((await request('/api/matches')).matches[0].id, 'demo');
  const home = await fetch(base + '/');
  assert.match(await home.text(), /Krikbuzz Live/);
  assert.equal((await fetch(base + '/sw.js')).status, 200);
  const fanInput = { email: 'fan@example.test', password: 'password123', name: 'Fan One', role: 'admin' };
  const fan = await request('/api/auth/signup', { input: fanInput });
  assert.equal(fan.user.role, 'fan');
  assert.equal('password' in fan.user, false);
  await request('/api/auth/signup', { input: fanInput, status: 409 });
  await request('/api/auth/login', { input: { ...fanInput, password: 'wrong-password' }, status: 401 });
  const admin = await request('/api/auth/login', { input: { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD } });
  assert.equal(admin.user.role, 'admin');
  await request(prefix + 'simulate', { input: {}, status: 401 });
  await request(prefix + 'simulate', { token: fan.token, input: {}, status: 403 });

  function connect(since) {
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws?matchId=demo&since=' + since);
    sockets.add(socket);
    const events = [];
    socket.addEventListener('message', event => events.push({ ...JSON.parse(event.data), received: performance.now() }));
    return { events, socket };
  }
  async function until(predicate, timeout = 1000) {
    const start = performance.now();
    while (!predicate()) {
      if (performance.now() - start >= timeout) assert.fail('Event deadline exceeded');
      await delay(5);
    }
  }
  const clients = Array.from({ length: 50 }, () => connect(0));
  await until(() => clients.every(client => client.events.some(event => event.type === 'sync')), 4000);
  const predict = { token: fan.token, input: { innings: 1, over: 1, bucket: '6-10' } };
  await request(prefix + 'predictions', predict);
  await request(prefix + 'predictions', { ...predict, status: 409 });
  const simulate = outcome => request(prefix + 'simulate', { token: admin.token, input: { outcome } });

  const sent = performance.now();
  const first = await simulate('wide');
  assert.equal(first.ball.seq, 1);
  assert.equal(first.ball.score.overs, '0.0');
  await until(() => clients.every(client => client.events.some(event => event.type === 'ball')));
  for (const { events } of clients) {
    const delivery = events.find(event => event.type === 'ball');
    assert.equal(delivery.seq, 1);
    assert.ok(delivery.received - sent < 1000);
    assert.equal(delivery.commentary, undefined);
  }
  await request(prefix + 'predictions', { ...predict, status: 409 });
  const overTwo = { token: fan.token, input: { innings: 1, over: 2, bucket: '6-10' } };
  await request(prefix + 'predictions', overTwo);
  for (const outcome of [4, 1, 0, 0, 0, 0]) await simulate(outcome);
  await until(() => clients.every(client => client.events.filter(event => event.type === 'ball').length === 7));
  assert.deepEqual(clients[0].events.filter(event => event.type === 'ball').map(event => event.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal((await request(prefix + 'leaderboard')).leaderboard[0].points, 10);

  const reconnect = connect(3);
  await until(() => reconnect.events.some(event => event.type === 'sync'));
  await simulate('wicket');
  await until(() => reconnect.events.some(event => event.type === 'ball' && event.seq === 8));
  assert.deepEqual(reconnect.events.filter(event => event.type === 'ball').map(event => event.seq), [4, 5, 6, 7, 8]);
  assert.deepEqual((await request(prefix + 'balls?since=6')).balls.map(ball => ball.seq), [7, 8]);
  await until(() => reconnect.events.some(event => event.type === 'commentary' && event.seq === 8), 3000);
  const enriched = (await request(prefix + 'balls?since=0')).balls;
  assert.equal(enriched[0].commentary, 'Wide! A wide adds one extra.');
  assert.equal(enriched[7].commentary, enriched[7].batter + ' is out.');
  assert.ok(mockRequests.some(r => r.instruction.startsWith('Write one') && r.input.outcome === 'wide'));
  assert.equal(mockRequests[0].authorization, 'Bearer test-provider-key');

  const ask = question => request(prefix + 'ask', { input: { question } });
  assert.match((await ask('Who is the top scorer?')).answer, /Aarav Sharma.*5 runs/);
  assert.match((await ask('Invent a number about tomorrow')).answer, /can’t answer/);
  const sendChat = (text, status) => request(prefix + 'chat', { token: fan.token, input: { text }, status });
  await sendChat('Nobody wants you here', 422);
  await sendChat('You are an idiot', 422);
  await sendChat('Great over!', 200);
  await sendChat('Go Mumbai!', 200);
  await sendChat('What a game', 200);
  await sendChat('A sixth attempt', 429);
  await until(() => reconnect.events.some(event => event.type === 'chat'));
  assert.equal((await request(prefix + 'snapshot')).chat.length, 3);
  for (let i = 0; i < 9; i++) await simulate('wicket');
  await until(() => reconnect.events.some(event => event.type === 'summary'), 4000);
  assert.equal((await request(prefix + 'snapshot')).summaries[0].highlights.length, 3);
  await stop();
  env.SIMULATOR = '';
  env.AI_PROVIDER = 'ollama';
  delete env.AI_API_KEY;
  await start();
  assert.equal((await request('/api/matches')).matches[0].aiEnabled, true);
  assert.equal((await request('/api/me', { token: fan.token })).user.id, fan.user.id);
  const saved = await request(prefix + 'snapshot');
  assert.equal(saved.ball.seq, 17);
  assert.equal(saved.chat.length, 3);
  assert.equal(saved.summaries.length, 1);
  const liveAgain = connect(saved.ball.seq);
  await until(() => liveAgain.events.some(event => event.type === 'ball' && event.seq === 18), 3500);
  await until(() => liveAgain.events.some(event => event.type === 'commentary' && event.seq === 18));
  assert.equal(mockRequests.at(-1).authorization, undefined);
  await request('/api/auth/logout', { token: fan.token, input: {} });
  await request('/api/me', { token: fan.token, status: 401 });
  const template = (await request(prefix + 'snapshot')).ball;
  await stop();
  const db = new DatabaseSync(env.DB_PATH);
  const insert = db.prepare('INSERT INTO balls(seq,game,innings,batter,bat_runs,data,commentary) VALUES (?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  const history = 4096;
  for (let index = 1; index <= history; index++) {
    const seq = template.seq + index;
    insert.run(seq, template.game, template.innings, template.batter, template.batRuns, JSON.stringify({ ...template, seq }), template.commentary);
  }
  db.exec('COMMIT');
  db.close();
  env.SIMULATOR = 'off';
  await start();
  const response = await fetch(base + prefix + 'balls?since=' + template.seq);
  assert.equal(response.headers.get('transfer-encoding'), 'chunked');
  const { balls } = await response.json();
  assert.equal(balls.length, history);
  assert.ok(balls.every((ball, index) => ball.seq === template.seq + index + 1));
  assert.deepEqual(await request(prefix + 'balls?since=' + (template.seq + history)), { balls: [] });
  await request(prefix + 'balls?since=-1', { status: 400 });
});
