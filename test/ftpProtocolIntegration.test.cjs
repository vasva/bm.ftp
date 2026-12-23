const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ReadOnlyFtpServer } = require('./ftp/loopback-server.cjs');

let activePanel;
let textProvider;
let openedText;
let warningResponse;
let warningCalls;
let nameResponse;
let folderCalls;

const vscodeMock = {
  EventEmitter: class {
    listeners = [];
    event = (listener) => { this.listeners.push(listener); return { dispose() {} }; };
    fire(value) { for (const listener of this.listeners) listener(value); }
    dispose() { this.listeners = []; }
  },
  ViewColumn: { One: 1 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  Uri: {
    joinPath(base, ...parts) {
      const fsPath = path.join(base.fsPath, ...parts);
      return { fsPath, toString: () => `file://${fsPath}` };
    },
    from(value) { return { ...value }; },
    file(fsPath) { return { fsPath, scheme: 'file' }; }
  },
  Disposable: {
    from(...items) { return { dispose() { for (const item of items) item?.dispose?.(); } }; }
  },
  window: {
    activeTextEditor: undefined,
    createStatusBarItem() { return { text: '', tooltip: '', command: '', show() {}, hide() {}, dispose() {} }; },
    onDidChangeActiveTextEditor() { return { dispose() {} }; },
    createWebviewPanel() { return activePanel; },
    async showInputBox(...args) { folderCalls.push(args); return undefined; },
    async openTextDocument(uri) { return uri; },
    async showTextDocument(document) { return document; }
  },
  workspace: {
    get workspaceFolders() { return activePanel ? [{ uri: { fsPath: activePanel.workspaceRoot } }] : []; },
    getWorkspaceFolder(uri) {
      if (!activePanel) return undefined;
      const relative = path.relative(activePanel.workspaceRoot, uri.fsPath);
      return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
        ? { uri: { fsPath: activePanel.workspaceRoot } }
        : undefined;
    },
    registerTextDocumentContentProvider(_scheme, provider) {
      textProvider = provider;
      return { dispose() { textProvider = undefined; } };
    },
    onDidCloseTextDocument() { return { dispose() {} }; },
    async openTextDocument(uri) {
      if (uri.scheme === 'bm-ftp-readonly') {
        const content = await textProvider.provideTextDocumentContent(uri);
        openedText = content;
        return { uri, getText: () => content };
      }
      return { uri };
    },
    async findFiles() { return []; }
  },
  env: { clipboard: { async writeText() {} } }
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};
const { CommanderPanel } = require('../out/commanderPanel.js');
Module._load = originalLoad;

async function createHost(t, port) {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-ftp-protocol-'));
  activePanel = {
    workspaceRoot,
    webview: {
      html: '',
      cspSource: 'vscode-webview:',
      asWebviewUri(uri) { return uri; },
      onDidReceiveMessage(listener) { this.receive = listener; return { dispose() {} }; },
      async postMessage(message) {
        this.messages.push(message);
        if (message.type === 'copy-progress' && message.progress?.recovery?.retryLabel) {
          queueMicrotask(() => panel.webview.receive({ type: 'copy-recovery', requestId: message.progress.recovery.requestId, action: 'retry' }));
        }
        if (message.type === 'show-message') {
          if ((message.title === 'Rename' || message.title === 'New folder')) {
            queueMicrotask(() => panel.webview.receive({ type: 'message-dialog-result', requestId: message.requestId, confirmed: nameResponse !== undefined, name: nameResponse }));
            return true;
          }
          if (message.severity === 'warning') warningCalls.push([message.message, { modal: true }, message.confirmLabel]);
          queueMicrotask(() => panel.webview.receive({
            type: 'message-dialog-result', requestId: message.requestId,
            confirmed: warningResponse === message.confirmLabel || (!!message.skipLabel && warningResponse === message.skipLabel),
            skipIdentical: !!message.skipLabel && warningResponse === message.skipLabel
          }));
        }
        return true;
      },
      messages: []
    },
    onDidDispose(listener) { this.disposeListener = listener; return { dispose() {} }; },
    reveal() {}
  };
  const panel = activePanel;
  const secrets = new Map();
  const context = {
    extensionUri: { fsPath: path.resolve(__dirname, '..') },
    extensionPath: path.resolve(__dirname, '..'),
    globalStorageUri: { fsPath: path.join(workspaceRoot, 'storage') },
    subscriptions: [],
    globalState: { get() { return undefined; }, async update() {} },
    secrets: { async get(key) { return secrets.get(key); }, async store(key, value) { secrets.set(key, value); } }
  };
  textProvider = undefined;
  openedText = undefined;
  warningResponse = undefined;
  warningCalls = [];
  folderCalls = [];
  nameResponse = undefined;
  const readonlyProvider = CommanderPanel.registerReadonlyDocuments();
  t.after(() => readonlyProvider.dispose());
  CommanderPanel.createOrShow(context);
  const instance = CommanderPanel.current;

  panel.webview.receive({ type: 'ready' });
  await instance.operationQueue.enqueue(async () => undefined);

  t.after(async () => {
    panel.disposeListener?.();
    await fs.rm(workspaceRoot, { recursive: true, force: true });
    if (activePanel === panel) activePanel = undefined;
  });

  async function send(message) {
    panel.webview.receive(message);
    await instance.operationQueue.enqueue(async () => undefined);
  }

  return {
    panel, instance, send, port,
    get messages() { return panel.webview.messages; },
    get warningCalls() { return warningCalls; },
    get folderCalls() { return folderCalls; },
    setWarningResponse(value) { warningResponse = value; },
    setNameResponse(value) { nameResponse = value; }
  };
}

function profile(port, password = 'correct-password') {
  return {
    type: 'connect',
    profile: { host: '127.0.0.1', port, username: 'tester', protocol: 'ftp' },
    password
  };
}

function trustFixtureForTransport(transport, cert) {
  const configure = (client) => {
    const access = client.access.bind(client);
    client.access = (options) => access({ ...options, secureOptions: { ca: cert } });
    return client;
  };
  configure(transport.client);
  const createClient = transport.createClient.bind(transport);
  transport.createClient = () => configure(createClient());
}

function assertNoWriteCommands(server) {
  const writes = server.commands.filter(({ command }) => ['STOR', 'APPE', 'DELE', 'MKD', 'RMD', 'RNFR', 'RNTO'].includes(command));
  assert.deepEqual(writes, []);
}

async function createWritableFixture(t, options = {}) {
  const server = new ReadOnlyFtpServer({ writable: true, ...options });
  const port = await server.listen();
  t.after(() => server.close());
  const host = await createHost(t, port);
  await host.send(profile(port));
  assert.equal(host.instance.connected, true);
  return { server, host, port };
}

function copyProgress(host) {
  return host.messages
    .filter((message) => message.type === 'copy-progress')
    .map((message) => message.progress);
}

function assertNoRemoteStaging(server) {
  assert.deepEqual([...server.files.keys()].filter((file) => /\.bmftp-.*\.(?:uploading|backup)$/.test(file)), []);
}

async function assertNoLocalStaging(root) {
  const pending = [root];
  const staging = [];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (/^\.bmftp-.*\.part$/.test(entry.name)) staging.push(entryPath);
      else if (entry.isDirectory()) pending.push(entryPath);
    }
  }
  assert.deepEqual(staging, []);
}

test('real basic-ftp client connects, lists, navigates, reads a file, and disconnects against loopback', async (t) => {
  const server = new ReadOnlyFtpServer();
  const port = await server.listen();
  t.after(() => server.close());
  const host = await createHost(t, port);

  await host.send(profile(port));
  assert.equal(host.instance.connected, true);
  let data = host.messages.filter((message) => message.remoteEntries !== undefined).at(-1);
  assert.equal(data.connected, true);
  assert.deepEqual(data.remoteEntries.map((entry) => [entry.name, entry.kind]), [
    ['docs', 'directory'], ['welcome.txt', 'file']
  ]);

  await host.send({ type: 'navigate', pane: 'remote', path: '/docs' });
  data = host.messages.filter((message) => message.remotePath === '/docs' && message.remoteEntries !== undefined).at(-1);
  assert.deepEqual(data.remoteEntries.map((entry) => entry.path), ['/docs/readme.txt']);

  await host.send({ type: 'open-file', pane: 'remote', path: '/docs/readme.txt' });
  assert.equal(openedText, 'read-only nested file');
  assert.equal(host.instance.connected, true);
  assert.ok(server.commands.some(({ command, argument }) => command === 'RETR' && argument === '/docs/readme.txt'));

  await host.send({ type: 'disconnect' });
  assert.equal(host.instance.connected, false);
  assertNoWriteCommands(server);
});

test('a rejected FTP login reports an error and the same panel can retry successfully', async (t) => {
  const server = new ReadOnlyFtpServer();
  const port = await server.listen();
  t.after(() => server.close());
  const host = await createHost(t, port);

  await host.send(profile(port, 'wrong-password'));
  assert.equal(host.instance.connected, false);
  assert.ok(host.messages.some((message) => message.type === 'error' && message.operation === 'connect' && /530|Login/i.test(message.error)));

  await host.send(profile(port));
  assert.equal(host.instance.connected, true);
  assert.ok(host.messages.some((message) => message.remoteEntries?.some((entry) => entry.name === 'welcome.txt')));
  assertNoWriteCommands(server);
});

test('a denied FTP folder listing leaves the connection usable for the next refresh', async (t) => {
  const server = new ReadOnlyFtpServer({ failListingPaths: ['/blocked'] });
  const port = await server.listen();
  t.after(() => server.close());
  const host = await createHost(t, port);

  await host.send(profile(port));
  await host.send({ type: 'navigate', pane: 'remote', path: '/blocked' });
  assert.ok(host.messages.some((message) => message.type === 'error' && message.operation === 'navigate' && /550|Listing unavailable/i.test(message.error)));
  assert.equal(host.instance.connected, true);
  assert.equal(host.instance.remotePath, '/');

  await host.send({ type: 'refresh', pane: 'remote' });
  const latest = host.messages.filter((message) => message.remoteEntries !== undefined).at(-1);
  assert.equal(latest.connected, true);
  assert.deepEqual(latest.remoteEntries.map((entry) => entry.name), ['docs', 'welcome.txt']);
  assertNoWriteCommands(server);
});

test('FTP rename preserves file contents and refreshes the remote pane', async (t) => {
  const content = Buffer.from([0, 1, 255]);
  const { host, server } = await createWritableFixture(t, { files: { '/old.bin': content } });
  host.setNameResponse('new.bin');
  await host.send({ type: 'rename', pane: 'remote', path: '/old.bin' });
  const dialog = host.messages.find((message) => message.type === 'show-message' && (message.title === 'Rename' || message.title === 'New folder'));
  assert.equal(dialog.name, 'old.bin');
  assert.equal(dialog.confirmLabel, 'Rename');
  assert.equal(dialog.cancelLabel, 'Cancel');
  assert.equal(host.folderCalls.length, 0);
  assert.equal(server.files.has('/old.bin'), false);
  assert.deepEqual(server.files.get('/new.bin'), content);
  const listing = host.messages.filter((message) => message.remoteEntries).at(-1);
  assert.ok(listing.remoteEntries.some((entry) => entry.path === '/new.bin'));
});

test('FTP mkdir creates the requested directory and a denied mkdir reports an error', async (t) => {
  const { server, host } = await createWritableFixture(t, { denyMkdirPaths: ['/denied'] });
  host.setNameResponse('created');
  await host.send({ type: 'create-folder', pane: 'remote' });
  assert.equal(server.directories.has('/created'), true);
  assert.ok(server.commands.some(({ command, argument }) => command === 'MKD' && argument === '/created'));
  assert.ok(host.messages.some((message) => message.transfer === 'Created folder created.'));

  const before = host.messages.length;
  await host.send({ type: 'create-folder', pane: 'remote' });
  assert.ok(host.messages.slice(before).some((message) => message.operation === 'create-folder' && /already exists/i.test(message.error)));
  assert.ok(!host.messages.slice(before).some((message) => message.transfer === 'Created folder created.'));

  host.setNameResponse('denied');
  await host.send({ type: 'create-folder', pane: 'remote' });
  assert.equal(server.directories.has('/denied'), false);
  assert.ok(host.messages.some((message) => message.type === 'error' && message.operation === 'create-folder' && /550|Directory creation denied/i.test(message.error)));
});

for (const nested of [false, true]) {
  test(`FTP deletes a confirmed ${nested ? 'nested tree' : 'empty folder'} when CDUP is unsupported`, async (t) => {
    const directories = nested ? ['/remove', '/remove/sub', '/sibling'] : ['/remove', '/sibling'];
    const files = nested ? { '/remove/sub/file.txt': Buffer.from('remove'), '/sibling/keep.txt': Buffer.from('keep') } : { '/sibling/keep.txt': Buffer.from('keep') };
    const { host, server } = await createWritableFixture(t, { directories, files });
    host.setWarningResponse('Delete');
    await host.send({ type: 'delete', pane: 'remote', paths: ['/remove'] });
    assert.ok(host.messages.some((message) => message.type === 'show-message' && message.confirmLabel === 'Delete'));
    assert.equal(server.directories.has('/remove'), false);
    assert.equal(server.directories.has('/remove/sub'), false);
    assert.equal(server.files.has('/remove/sub/file.txt'), false);
    assert.equal(server.directories.has('/sibling'), true);
    assert.equal(server.files.get('/sibling/keep.txt').toString(), 'keep');
    const listing = host.messages.filter((message) => message.remoteEntries).at(-1);
    assert.ok(!listing.remoteEntries.some((entry) => entry.path === '/remove'));
    assert.ok(listing.remoteEntries.some((entry) => entry.path === '/sibling'));
    await host.send({ type: 'refresh', pane: 'remote' });
    assert.equal(host.instance.connected, true);
    assert.ok(host.messages.filter((message) => message.remoteEntries).at(-1).remoteEntries.some((entry) => entry.path === '/sibling'));
  });
}

test('manual FTP download reconnects after the real control connection drops', async (t) => {
  const { host, server } = await createWritableFixture(t, { files: { '/resume.txt': Buffer.from('resume') }, directories: [] });
  const download = host.instance.client.downloadTo.bind(host.instance.client);
  let dropped = false;
  host.instance.client.downloadTo = async (...args) => {
    if (!dropped) {
      dropped = true;
      const sockets = [...server.sockets];
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    return download(...args);
  };
  await host.send({ type: 'copy', source: 'remote', path: '/resume.txt' });
  assert.deepEqual(host.messages.filter((m) => m.type === 'error'), []);
  assert.equal(await fs.readFile(path.join(host.panel.workspaceRoot, 'resume.txt'), 'utf8'), 'resume');
  assert.ok(host.messages.some((m) => m.progress?.recovery));
  assert.ok(server.commands.filter((item) => item.command === 'USER').length >= 2);
});

for (const protocol of ['ftp', 'ftps']) {
  test(`manual ${protocol.toUpperCase()} download recovers from a real mid-transfer disconnect`, async (t) => {
    let tlsOptions;
    if (protocol === 'ftps') {
      const cert = await fs.readFile(path.join(__dirname, 'ftp/loopback-cert.pem'));
      const key = await fs.readFile(path.join(__dirname, 'ftp/loopback-key.pem'));
      tlsOptions = { cert, key };
    }
    const bytes = Buffer.alloc(65536, 0x5a);
    const server = new ReadOnlyFtpServer({ writable: true, files: { '/resume.bin': bytes }, directories: [], tlsOptions, interruptDownload: true });
    const port = await server.listen();
    t.after(() => server.close());
    const host = await createHost(t, port);
    if (tlsOptions) {
      // Trust this fixture only for the test client, including reconnects.
      trustFixtureForTransport(host.instance.client, tlsOptions.cert);
    }
    const connection = profile(port);
    connection.profile.protocol = protocol;
    await host.send(connection);
    assert.equal(host.instance.connected, true);
    await host.send({ type: 'copy', source: 'remote', path: '/resume.bin' });
    assert.deepEqual(host.messages.filter((m) => m.type === 'error'), []);
    assert.deepEqual(await fs.readFile(path.join(host.panel.workspaceRoot, 'resume.bin')), bytes);
    assert.ok(host.messages.some((m) => m.progress?.recovery));
    assert.ok(server.commands.filter((item) => item.command === 'RETR').length >= 2);
    await assertNoLocalStaging(host.panel.workspaceRoot);
  });
}

test('FTPS upload resumes after a mid-transfer control TLS error with a fresh client and restored listing', async (t) => {
  const cert = await fs.readFile(path.join(__dirname, 'ftp/loopback-cert.pem'));
  const key = await fs.readFile(path.join(__dirname, 'ftp/loopback-key.pem'));
  const server = new ReadOnlyFtpServer({ writable: true, directories: ['/uploads'], files: { '/uploads/existing.txt': Buffer.from('keep') }, tlsOptions: { cert, key }, interruptUploadNumber: 2 });
  const port = await server.listen();
  t.after(() => server.close());
  const host = await createHost(t, port);
  const transport = host.instance.client;
  trustFixtureForTransport(transport, cert);
  const connection = profile(port);
  connection.profile.protocol = 'ftps';
  await host.send(connection);
  assert.equal(host.instance.connected, true);
  await host.send({ type: 'navigate', pane: 'remote', path: '/uploads' });
  const originalClient = transport.client;
  const controlErrors = [];
  originalClient.ftp.socket.on('error', (error) => controlErrors.push({ code: error.code, message: error.message }));
  const first = Buffer.from('completed first file');
  const second = Buffer.alloc(1024 * 1024, 0x5a);
  const firstPath = path.join(host.panel.workspaceRoot, 'first.txt');
  const treePath = path.join(host.panel.workspaceRoot, 'wp-includes');
  const secondPath = path.join(treePath, 'css', 'dist', 'nux', 'style-rtl.min.css');
  await fs.writeFile(firstPath, first);
  await fs.mkdir(path.dirname(secondPath), { recursive: true });
  await fs.writeFile(secondPath, second);
  const transferErrors = [];
  const upload = transport.uploadFrom.bind(transport);
  transport.uploadFrom = async (...args) => {
    try { return await upload(...args); }
    catch (error) { transferErrors.push({ code: error.code, message: error.message }); throw error; }
  };
  let observedAtRetry;
  server.onUploadStart = (number, _target, cwd) => {
    if (number === 3) observedAtRetry = { client: transport.client, messages: [...host.messages], first: server.files.get('/uploads/first.txt'), cwd, commands: [...server.commands] };
  };
  await host.send({ type: 'copy', source: 'local', paths: [firstPath, treePath] });
  assert.ok([...controlErrors, ...transferErrors].some(({ code, message }) => /WRONG_VERSION_NUMBER|BAD_RECORD_TYPE|bad record type|wrong version number/i.test(`${code} ${message}`)), `Expected a TLS record error, received ${JSON.stringify({ controlErrors, transferErrors })}`);
  assert.deepEqual(host.messages.filter((m) => m.type === 'error'), []);
  assert.ok(host.messages.some((m) => /STOR/.test(m.progress?.recovery?.message ?? '') && /Reconnecting in/.test(m.progress.recovery.message)), 'recovery countdown must identify STOR');
  assert.ok(server.interruptedUploadBytes > 0 && server.interruptedUploadBytes < second.length);
  assert.ok(observedAtRetry, 'upload must be retried after interruption');
  assert.notEqual(observedAtRetry.client, originalClient);
  const stores = server.commands.filter(item => item.command === 'STOR');
  assert.equal(stores.length, 3);
  assert.notEqual(stores[1].argument, stores[2].argument, 'retry must start with a fresh temporary file');
  assert.equal(server.commands.some(item => ['REST', 'APPE'].includes(item.command)), false);
  assert.deepEqual(observedAtRetry.first, first);
  assert.equal(observedAtRetry.cwd, '/uploads/wp-includes/css/dist/nux');
  const logins = observedAtRetry.commands.map((item, index) => item.command === 'USER' ? index : -1).filter((index) => index >= 0);
  const afterReconnect = observedAtRetry.commands.slice(logins[1]);
  assert.ok(afterReconnect.some((item) => item.command === 'MLSD' && item.cwd === '/uploads'), 'reconnect must list the restored pane directory');
  assert.ok(afterReconnect.some((item) => item.command === 'CWD' && path.posix.resolve(item.cwd, item.argument) === '/uploads/wp-includes/css/dist/nux'), 'reconnect must enter the nested upload parent');
  assert.ok(observedAtRetry.messages.some((m) => m.type === 'data' && m.connected === true && m.remotePath === '/uploads' && Array.isArray(m.remoteEntries) && m.remoteEntries.some((entry) => entry.name === 'first.txt')));
  assert.deepEqual(server.files.get('/uploads/first.txt'), first);
  assert.deepEqual(server.files.get('/uploads/wp-includes/css/dist/nux/style-rtl.min.css'), second);
  assert.deepEqual(server.files.get('/uploads/existing.txt'), Buffer.from('keep'));
  assert.equal((await transport.client.pwd()), '/uploads');
  assertNoRemoteStaging(server);
});

test('FTPS lost upload completion reply verifies staged bytes without reuploading', async (t) => {
  const cert = await fs.readFile(path.join(__dirname, 'ftp/loopback-cert.pem'));
  const key = await fs.readFile(path.join(__dirname, 'ftp/loopback-key.pem'));
  const server = new ReadOnlyFtpServer({ writable: true, directories: ['/uploads'], files: {}, tlsOptions: { cert, key }, loseUploadReplyNumber: 1 });
  const port = await server.listen();
  t.after(() => server.close());
  const host = await createHost(t, port);
  trustFixtureForTransport(host.instance.client, cert);
  const connection = profile(port);
  connection.profile.protocol = 'ftps';
  await host.send(connection);
  await host.send({ type: 'navigate', pane: 'remote', path: '/uploads' });
  const bytes = Buffer.alloc(65536, 0x6b);
  const local = path.join(host.panel.workspaceRoot, 'complete.bin');
  await fs.writeFile(local, bytes);
  await host.send({ type: 'copy', source: 'local', path: local });
  assert.deepEqual(host.messages.filter((m) => m.type === 'error'), []);
  assert.ok(host.messages.some((m) => m.progress?.recovery));
  assert.equal(server.commands.filter((item) => item.command === 'STOR').length, 1);
  assert.ok(server.commands.some((item) => item.command === 'RETR' && item.argument.includes('.uploading')));
  assert.deepEqual(server.files.get('/uploads/complete.bin'), bytes);
  assertNoRemoteStaging(server);
});

for (const source of ['local', 'remote']) {
  test(`Skip identical checks SIZE for missing MLSD sizes when copying from ${source}`, async (t) => {
    const { host, server } = await createWritableFixture(t, {
      files: { '/unknown.bin': Buffer.from('contents') }, directories: [], omitListingSize: true
    });
    const target = path.join(host.panel.workspaceRoot, 'unknown.bin');
    await fs.writeFile(target, Buffer.alloc(0));
    host.setWarningResponse('Skip identical');
    await host.send({ type: 'copy', source, path: source === 'local' ? target : '/unknown.bin' });
    assert.deepEqual(host.messages.filter(message => message.type === 'error'), []);
    assert.ok(server.commands.some(({command, argument}) => command === 'SIZE' && argument === '/unknown.bin'));
    const expected = source === 'local' ? Buffer.alloc(0) : Buffer.from('contents');
    assert.deepEqual(await fs.readFile(target), expected);
    assert.deepEqual(server.files.get('/unknown.bin'), expected);
    await assertNoLocalStaging(host.panel.workspaceRoot);
    assertNoRemoteStaging(server);
  });
}

test('agent download transfers exact bytes through a real FTP client', async (t) => {
  const content = Buffer.from([0, 1, 2, 254, 255]);
  const { host } = await createWritableFixture(t, { files: { '/agent.bin': content } });
  const root = await fs.realpath(host.panel.workspaceRoot);
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  host.instance.showMessageDialog = async () => true;
  const result = await host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: ['/agent.bin'], destination: root } });
  assert.deepEqual(result.paths, [path.join(root, 'agent.bin')]);
  assert.deepEqual(await fs.readFile(result.paths[0]), content);
});

test('single-file upload and download preserve exact bytes and report completed progress', async (t) => {
  const content = Buffer.from([0x00, 0x41, 0xff, 0x0a, 0x42]);
  const { server, host } = await createWritableFixture(t, { files: { '/download.bin': content } });
  const localUpload = path.join(host.panel.workspaceRoot, 'upload.bin');
  await fs.writeFile(localUpload, content);

  await host.send({ type: 'copy', source: 'local', paths: [localUpload] });
  assert.deepEqual(server.files.get('/upload.bin'), content);
  let progress = copyProgress(host);
  assert.equal(progress[0].direction, 'upload');
  assert.equal(progress[0].total, content.length);
  assert.equal(progress.filter(Boolean).at(-1).copiedItems, 1);
  assert.equal(progress.filter(Boolean).at(-1).verifiedItems, 1);
  assert.equal(progress.at(-1), null);

  const downloadProgressStart = copyProgress(host).length;
  await host.send({ type: 'copy', source: 'remote', paths: ['/download.bin'] });
  assert.deepEqual(await fs.readFile(path.join(host.panel.workspaceRoot, 'download.bin')), content);
  progress = copyProgress(host).slice(downloadProgressStart);
  assert.equal(progress[0].direction, 'download');
  assert.equal(progress[0].total, content.length);
  assert.equal(progress.filter(Boolean).at(-1).copiedItems, 1);
  assert.equal(progress.filter(Boolean).at(-1).verifiedItems, 1);
  assert.equal(progress.at(-1), null);
  assertNoRemoteStaging(server);
  await assertNoLocalStaging(host.panel.workspaceRoot);
});

test('mixed recursive upload preserves nested files, empty folders, zero-byte files, and item totals', async (t) => {
  const { server, host } = await createWritableFixture(t);
  const root = path.join(host.panel.workspaceRoot, 'bundle');
  await fs.mkdir(path.join(root, 'deep'), { recursive: true });
  await fs.mkdir(path.join(root, 'empty'), { recursive: true });
  const topBytes = Buffer.from('top-level');
  await fs.writeFile(path.join(root, 'top.txt'), topBytes);
  await fs.writeFile(path.join(root, 'deep', 'zero.bin'), Buffer.alloc(0));

  await host.send({ type: 'copy', source: 'local', paths: [root] });

  assert.equal(server.directories.has('/bundle'), true);
  assert.equal(server.directories.has('/bundle/deep'), true);
  assert.equal(server.directories.has('/bundle/empty'), true);
  assert.deepEqual([...server.directories].sort(), ['/', '/bundle', '/bundle/deep', '/bundle/empty', '/docs']);
  assert.deepEqual(server.files.get('/bundle/top.txt'), topBytes);
  assert.deepEqual(server.files.get('/bundle/deep/zero.bin'), Buffer.alloc(0));
  assert.deepEqual([...server.files.keys()].filter((file) => file.startsWith('/bundle/')).sort(), [
    '/bundle/deep/zero.bin', '/bundle/top.txt'
  ]);
  assert.equal(server.files.has('/bundle/empty/placeholder'), false);
  const completed = copyProgress(host).filter(Boolean).at(-1);
  assert.equal(completed.total, topBytes.length);
  assert.ok(copyProgress(host).some(p => p?.copiedItems === 3 && p.totalItems === 5 && p.transferred === 0));
  assert.equal(completed.totalItems, 5);
  assert.equal(completed.copiedItems, 5);
  assert.equal(completed.verifiedItems, 5);
  assert.equal(copyProgress(host).at(-1), null);
  assertNoRemoteStaging(server);
});

test('mixed recursive download preserves nested files, empty folders, zero-byte files, and item totals', async (t) => {
  const files = {
    '/bundle/top.txt': Buffer.from('remote top'),
    '/bundle/deep/zero.bin': Buffer.alloc(0)
  };
  const directories = ['/bundle', '/bundle/deep', '/bundle/empty'];
  const { server, host } = await createWritableFixture(t, { files, directories });

  await host.send({ type: 'copy', source: 'remote', paths: ['/bundle'] });

  const root = path.join(host.panel.workspaceRoot, 'bundle');
  assert.deepEqual((await fs.readdir(host.panel.workspaceRoot)).sort(), ['bundle']);
  assert.deepEqual((await fs.readdir(root)).sort(), ['deep', 'empty', 'top.txt']);
  assert.deepEqual((await fs.readdir(path.join(root, 'deep'))).sort(), ['zero.bin']);
  assert.deepEqual(await fs.readFile(path.join(root, 'top.txt')), files['/bundle/top.txt']);
  assert.deepEqual(await fs.readFile(path.join(root, 'deep', 'zero.bin')), Buffer.alloc(0));
  assert.equal((await fs.stat(path.join(root, 'empty'))).isDirectory(), true);
  const completed = copyProgress(host).filter(Boolean).at(-1);
  assert.equal(completed.total, Buffer.byteLength('remote top'));
  assert.equal(completed.totalItems, 5);
  assert.equal(completed.copiedItems, 5);
  assert.equal(completed.verifiedItems, 5);
  assert.equal(copyProgress(host).at(-1), null);
  await assertNoLocalStaging(host.panel.workspaceRoot);
  assertNoRemoteStaging(server);
});

test('accepted FTP replacement atomically swaps bytes and removes staging and backup files', async (t) => {
  const original = Buffer.from('old remote bytes');
  const replacement = Buffer.from([0, 2, 0xff, 3]);
  const { server, host } = await createWritableFixture(t, { files: { '/report.bin': original } });
  const local = path.join(host.panel.workspaceRoot, 'report.bin');
  await fs.writeFile(local, replacement);
  host.setWarningResponse('Replace all');

  await host.send({ type: 'copy', source: 'local', paths: [local] });

  assert.deepEqual(server.files.get('/report.bin'), replacement);
  assert.equal(host.warningCalls.length, 1);
  assert.equal(host.warningCalls[0][1].modal, true);
  assert.match(host.warningCalls[0][0], /1 existing file/);
  assertNoRemoteStaging(server);
  const completed = copyProgress(host).filter(Boolean).at(-1);
  assert.equal(completed.total, replacement.length);
  assert.equal(completed.totalItems, 1);
  assert.equal(completed.copiedItems, 1);
  assert.equal(completed.verifiedItems, 1);
  assert.ok(host.messages.some((message) => message.transfer === 'Copied 1 item to FTP.'));
});

test('cancelled FTP replacement leaves original remote bytes unchanged and uploads no staging file', async (t) => {
  const original = Buffer.from('preserve remote bytes');
  const { server, host } = await createWritableFixture(t, { files: { '/report.bin': original } });
  const local = path.join(host.panel.workspaceRoot, 'report.bin');
  await fs.writeFile(local, Buffer.from('replacement bytes'));

  await host.send({ type: 'copy', source: 'local', paths: [local] });

  assert.deepEqual(server.files.get('/report.bin'), original);
  assert.equal(server.commands.some(({ command }) => command === 'STOR'), false);
  assertNoRemoteStaging(server);
  assert.equal(copyProgress(host).some(Boolean), false);
  assert.equal(copyProgress(host).at(-1), null);
  assert.ok(host.messages.some((message) => message.transfer === 'Copy cancelled.'));
});

test('accepted local replacement atomically downloads exact bytes without leaving a part file', async (t) => {
  const remote = Buffer.from('new local bytes');
  const { host } = await createWritableFixture(t, { files: { '/report.bin': remote } });
  const local = path.join(host.panel.workspaceRoot, 'report.bin');
  await fs.writeFile(local, Buffer.from('old local bytes'));
  host.setWarningResponse('Replace all');

  await host.send({ type: 'copy', source: 'remote', paths: ['/report.bin'] });

  assert.deepEqual(await fs.readFile(local), remote);
  assert.match(host.warningCalls[0][0], /1 existing file/);
  await assertNoLocalStaging(host.panel.workspaceRoot);
  const completed = copyProgress(host).filter(Boolean).at(-1);
  assert.equal(completed.total, remote.length);
  assert.equal(completed.totalItems, 1);
  assert.equal(completed.copiedItems, 1);
  assert.equal(completed.verifiedItems, 1);
  assert.equal(copyProgress(host).at(-1), null);
});

test('cancelled local replacement preserves original bytes and creates no part file', async (t) => {
  const original = Buffer.from('original local bytes');
  const { server, host } = await createWritableFixture(t, { files: { '/report.bin': Buffer.from('remote replacement') } });
  const local = path.join(host.panel.workspaceRoot, 'report.bin');
  await fs.writeFile(local, original);

  await host.send({ type: 'copy', source: 'remote', paths: ['/report.bin'] });

  assert.deepEqual(await fs.readFile(local), original);
  assert.equal(server.commands.some(({ command, argument }) => command === 'RETR' && argument === '/report.bin'), false);
  await assertNoLocalStaging(host.panel.workspaceRoot);
  assert.equal(copyProgress(host).some(Boolean), false);
  assert.ok(host.messages.some((message) => message.transfer === 'Copy cancelled.'));
});

test('upload and download size mismatches report copy errors and clean all staging files', async (t) => {
  const { server, host } = await createWritableFixture(t, {
    files: { '/report.bin': Buffer.from('preserved') }, defaultSizeAdjustment: 1
  });
  const local = path.join(host.panel.workspaceRoot, 'report.bin');
  await fs.writeFile(local, Buffer.from('new payload'));
  host.setWarningResponse('Replace all');

  await host.send({ type: 'copy', source: 'local', paths: [local] });
  assert.deepEqual(server.files.get('/report.bin'), Buffer.from('preserved'));
  assert.ok(host.messages.some((message) => message.type === 'error' && /Upload validation failed/.test(message.error)));
  assertNoRemoteStaging(server);

  host.setWarningResponse('Replace all');
  const localTarget = path.join(host.panel.workspaceRoot, 'report.bin');
  await host.send({ type: 'copy', source: 'remote', paths: ['/report.bin'] });
  assert.deepEqual(await fs.readFile(localTarget), Buffer.from('new payload'));
  assert.ok(host.messages.some((message) => message.type === 'error' && /Download validation failed/.test(message.error)));
  await assertNoLocalStaging(host.panel.workspaceRoot);
  assert.equal(copyProgress(host).at(-1), null);
});
