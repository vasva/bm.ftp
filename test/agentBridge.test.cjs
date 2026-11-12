const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const test = require('node:test');
const { AgentBridge } = require('../out/agentBridge.js');

async function send(endpoint, message) {
  const socket = net.createConnection(endpoint);
  socket.setEncoding('utf8');
  await once(socket, 'connect');
  socket.write(`${message}\n`);
  let data = '';
  for await (const chunk of socket) {
    data += chunk;
    const newline = data.indexOf('\n');
    if (newline >= 0) {
      socket.destroy();
      return JSON.parse(data.slice(0, newline));
    }
  }
  throw new Error('Bridge closed without a response.');
}

test('agent bridge accepts an authenticated request and returns its result', async (t) => {
  const bridge = new AgentBridge(async ({ method, params }) => ({ method, params }));
  await bridge.start();
  t.after(() => bridge.dispose());
  const response = await send(bridge.endpoint, JSON.stringify({ id: 7, token: bridge.token, method: 'list_directory', params: { path: '/' } }));
  assert.deepEqual(response, { id: 7, result: { method: 'list_directory', params: { path: '/' } } });
});

test('agent bridge forwards opted-in progress notifications before the result', async (t) => {
  const bridge = new AgentBridge(async ({ onProgress }) => {
    onProgress?.({ phase: 'scanning', completed: 1, total: 2 });
    return { completedCount: 2 };
  });
  await bridge.start();
  t.after(() => bridge.dispose());
  const socket = net.createConnection(bridge.endpoint);
  socket.setEncoding('utf8');
  await once(socket, 'connect');
  const received = new Promise((resolve, reject) => {
    const messages = [];
    let pending = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      pending += chunk;
      for (;;) {
        const newline = pending.indexOf('\n');
        if (newline < 0) break;
        messages.push(JSON.parse(pending.slice(0, newline)));
        pending = pending.slice(newline + 1);
        if ('result' in messages.at(-1)) resolve(messages);
      }
    });
  });
  socket.write(`${JSON.stringify({ id: 8, token: bridge.token, method: 'download_to_local', params: {}, reportProgress: true })}\n`);
  const messages = await received;
  socket.destroy();
  assert.deepEqual(messages, [
    { id: 8, progress: { phase: 'scanning', completed: 1, total: 2 } },
    { id: 8, result: { completedCount: 2 } }
  ]);
});

test('agent bridge rejects an invalid token without calling the handler', async (t) => {
  let called = false;
  const bridge = new AgentBridge(async () => { called = true; return {}; });
  await bridge.start();
  t.after(() => bridge.dispose());
  const response = await send(bridge.endpoint, JSON.stringify({ id: 1, token: 'wrong', method: 'get_session', params: {} }));
  assert.equal(response.error, 'Access denied.');
  assert.equal(called, false);
});

test('agent bridge rejects malformed JSON', async (t) => {
  const bridge = new AgentBridge(async () => ({}));
  await bridge.start();
  t.after(() => bridge.dispose());
  const response = await send(bridge.endpoint, '{');
  assert.match(response.error, /JSON|property|position/i);
});

test('revoking the bridge closes clients with an in-flight request', async (t) => {
  let finish;
  const bridge = new AgentBridge(() => new Promise((resolve) => { finish = resolve; }));
  await bridge.start();
  t.after(() => bridge.dispose());
  const socket = net.createConnection(bridge.endpoint);
  await once(socket, 'connect');
  socket.write(`${JSON.stringify({ id: 1, token: bridge.token, method: 'read_file', params: {} })}\n`);
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  const closed = once(socket, 'close');
  bridge.dispose();
  finish('secret contents');
  await closed;
  assert.equal(socket.destroyed, true);
});

test('closing the client aborts the bridge request', async (t) => {
  let observed;
  const aborted = new Promise((resolve) => { observed = resolve; });
  const bridge = new AgentBridge(async ({ signal }) => {
    signal.addEventListener('abort', observed, { once: true });
    return new Promise(() => {});
  });
  await bridge.start();
  t.after(() => bridge.dispose());
  const socket = net.createConnection(bridge.endpoint);
  await once(socket, 'connect');
  socket.write(`${JSON.stringify({ id: 1, token: bridge.token, method: 'download_to_local', params: {} })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  socket.destroy();
  await aborted;
});
