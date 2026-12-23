const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('stdio MCP server exposes FTP tools through the authenticated bridge', async (t) => {
  const { Client } = await import('@modelcontextprotocol/client');
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\bmftp-test-${process.pid}-${Date.now()}`
    : path.join(os.tmpdir(), `bmftp-test-${process.pid}-${Date.now()}.sock`);
  const token = 'test-only-agent-token';
  const requests = [];
  const bridge = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let pending = '';
    socket.on('data', (chunk) => {
      pending += chunk;
      const newline = pending.indexOf('\n');
      if (newline < 0) return;
      const message = JSON.parse(pending.slice(0, newline));
      requests.push(message);
      if (message.method === 'download_to_local' && message.params.paths?.[0] === '/failure') {
        socket.end(`${JSON.stringify({ id: message.id, error: 'Transfer failed.\nCompleted 2 paths of 3; 1 remaining.\n/local/site/a.txt' })}\n`);
        return;
      }
      if (message.method === 'start_copy_to_local') {
        socket.end(`${JSON.stringify({ id: message.id, result: { jobId: 'job-1', status: 'queued' } })}\n`);
        return;
      }
      if (message.method === 'get_copy_status' && message.params.jobId === 'failed-job') {
        socket.end(`${JSON.stringify({ id: message.id, result: { jobId: 'failed-job', status: 'failed', error: 'Completed 2 paths of 3; 1 remaining.' } })}\n`);
        return;
      }
      const result = message.method === 'get_session'
        ? { sessionId: 'session-1', connected: true, protocol: 'ftps', allowedRoot: '/', capabilities: ['list_directory', 'search_files', 'read_file'], limits: {} }
        : message.method === 'download_to_local'
          ? { cancelled: false, completedCount: 1002, pathsTruncated: true, paths: Array.from({ length: 100 }, (_, i) => `/local/f${i}`) }
          : { path: message.params.path, text: 'safe test contents' };
      if (message.reportProgress) socket.write(`${JSON.stringify({ id: message.id, progress: { phase: 'scanning', completed: 1, total: 1, message: 'Scanned test folder.' } })}\n`);
      socket.end(`${JSON.stringify({ id: message.id, result })}\n`);
    });
  });
  if (process.platform !== 'win32') t.after(() => fs.rm(endpoint, { force: true }));
  await new Promise((resolve) => bridge.listen(endpoint, resolve));
  t.after(() => new Promise((resolve) => bridge.close(resolve)));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve(__dirname, '../mcp/server.mjs')],
    env: { ...process.env, BM_FTP_AGENT_ENDPOINT: endpoint, BM_FTP_AGENT_TOKEN: token },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'bm-ftp-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['cancel_copy', 'copy_to_local', 'download_to_local', 'find_local_directories', 'get_copy_status', 'get_local_pane', 'get_session', 'list_directory', 'list_local_directory', 'list_remote_directory', 'navigate_local', 'read_file', 'read_local_file', 'rename', 'search_files', 'search_local_text_and_select', 'select_local_files', 'select_remote_files']);
  assert.match(client.getInstructions(), /use copy_to_local.*recursively copies that folder and all descendants/s);
  assert.match(client.getInstructions(), /get_copy_status.*completed, cancelled, or failed/s);
  assert.match(tools.find((tool) => tool.name === 'copy_to_local').description, /entire folder tree is copied recursively/);
  assert.match(tools.find((tool) => tool.name === 'copy_to_local').description, /poll get_copy_status/);
  assert.match(tools.find((tool) => tool.name === 'download_to_local').description, /do not enumerate or copy its files individually/);
  assert.equal(tools.find((tool) => tool.name === 'list_local_directory').annotations.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === 'select_local_files').annotations.readOnlyHint, false);
  assert.equal(tools.find((tool) => tool.name === 'list_remote_directory').annotations.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === 'select_remote_files').annotations.readOnlyHint, false);
  const session = await client.callTool({ name: 'get_session', arguments: {} });
  assert.equal(session.structuredContent.sessionId, 'session-1');
  const rename = tools.find((tool) => tool.name === 'rename');
  assert.equal(rename.annotations.readOnlyHint, false);
  assert.equal(rename.annotations.destructiveHint, true);
  const args = { sessionId: 'session-1', pane: 'remote', path: '/old.txt', newName: 'new.txt' };
  await client.callTool({ name: 'rename', arguments: args });
  assert.equal(requests.at(-1).method, 'rename');
  assert.deepEqual(requests.at(-1).params, args);
  const invalidRename = await client.callTool({ name: 'rename', arguments: { ...args, newName: '../other' } });
  assert.equal(invalidRename.isError, true);
  const file = await client.callTool({ name: 'read_file', arguments: { sessionId: 'session-1', path: '/README.md' } });
  assert.equal(file.structuredContent.text, 'safe test contents');
  const download = await client.callTool({ name: 'download_to_local', arguments: { sessionId: 'session-1', paths: ['/large'], destination: '/local' } });
  assert.equal(download.structuredContent.completedCount, 1002);
  assert.equal(download.structuredContent.pathsTruncated, true);
  assert.equal(download.structuredContent.paths.length, 100);
  const failed = await client.callTool({ name: 'download_to_local', arguments: { sessionId: 'session-1', paths: ['/failure'], destination: '/local' } });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /Completed 2 paths of 3; 1 remaining/);
  assert.match(failed.content[0].text, /\/local\/site\/a\.txt/);
  const manyPaths = Array.from({ length: 101 }, (_, i) => `/f${i}`);
  const manyDownload = await client.callTool({ name: 'download_to_local', arguments: { sessionId: 'session-1', paths: manyPaths, destination: '/local' } });
  assert.equal(manyDownload.isError, undefined);
  assert.deepEqual(requests.at(-1).params.paths, manyPaths);
  const progressUpdates = [];
  const folderCopy = await client.callTool(
    { name: 'copy_to_local', arguments: { sessionId: 'session-1', paths: ['/ucetnictvi-klatovy.cz'], destination: '/local' } },
    { onprogress: (progress) => progressUpdates.push(progress), resetTimeoutOnProgress: true }
  );
  assert.equal(folderCopy.isError, undefined);
  assert.equal(requests.at(-1).method, 'start_copy_to_local');
  assert.deepEqual(requests.at(-1).params.paths, ['/ucetnictvi-klatovy.cz']);
  assert.equal(folderCopy.structuredContent.jobId, 'job-1');
  const failedStatus = await client.callTool({ name: 'get_copy_status', arguments: { sessionId: 'session-1', jobId: 'failed-job' } });
  assert.equal(failedStatus.isError, true);
  assert.match(failedStatus.structuredContent.error, /Completed 2 paths of 3; 1 remaining/);
  await client.callTool({ name: 'select_local_files', arguments: { sessionId: 'session-1', nameContains: '.' } });
  assert.equal(requests.at(-1).method, 'select_local_files');
  assert.equal(requests.at(-1).params.includeDirectories, false);
  const invalid = await client.callTool({ name: 'select_local_files', arguments: { sessionId: 'session-1', names: ['a'], nameContains: '.' } });
  assert.equal(invalid.isError, true);
  await client.callTool({ name: 'select_remote_files', arguments: { sessionId: 'session-1', nameContains: '.' } });
  assert.equal(requests.at(-1).method, 'select_remote_files');
  assert.equal(requests.at(-1).params.includeDirectories, false);
  const invalidRemote = await client.callTool({ name: 'select_remote_files', arguments: { sessionId: 'session-1', names: ['a'], nameContains: '.' } });
  assert.equal(invalidRemote.isError, true);
  assert.ok(requests.every((request) => request.token === token));
  assert.ok(requests.every((request) => !('password' in request.params)));
});
