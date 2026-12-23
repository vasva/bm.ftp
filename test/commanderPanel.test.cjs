const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const originalLoad = Module._load;
const clients = [];
let contentProvider;
let workspaceRoot;
let nextWarning = 'Replace all';
let warningCalls;
let localDeleteCalls;
let deleteFailurePath;
let localDeleteGate;
let localDeleteStarted;
let warningStarted;
let openDocumentContent;
let secretsGate;
let secretsStarted;
let nameAnswer;
let nameStarted;
let nativeInputCalls;
let recoveryAction;
let clipboardText;

class FakeClient {
  constructor() {
    const previous = clients.at(-1);
    this.isClosed = true;
    this.accessCount = 0;
    this.activeLists = 0;
    this.maxActiveLists = 0;
    this.entries = new Map([['/', []]]);
    this.remoteFiles = new Map();
    this.sizeAdjustment = 0;
    this.progressHandler = undefined;
    this.operations = [];
    this.noopFailure = false;
    this.noopCalls = 0;
    this.noopGate = undefined;
    this.noopStarted = undefined;
    this.accessGate = undefined;
    this.accessStarted = undefined;
    this.accessFailure = false;
    this.listGate = undefined;
    this.downloadFailure = false;
    this.uploadFailure = false;
    if (previous) {
      this.entries = previous.entries;
      this.remoteFiles = previous.remoteFiles;
      this.operations = previous.operations;
      for (const method of ['list', 'uploadFrom', 'downloadTo', 'size', 'rename', 'remove']) {
        if (Object.hasOwn(previous, method)) this[method] = previous[method];
      }
    }
    clients.push(this);
  }

  get closed() { return this.isClosed; }
  close() { this.isClosed = true; this.operations.push('close'); }
  async sendIgnoringError(command) {
    this.operations.push(command);
    if (command === 'NOOP') {
      this.noopCalls += 1;
      this.noopStarted?.();
      if (this.noopGate) await this.noopGate;
      if (this.noopFailure) {
        this.isClosed = true;
        throw new Error('simulated connection loss');
      }
    }
    return { code: 200 };
  }

  async access(options) {
    this.accessCount += 1;
    this.operations.push(`access:${options.protocol ?? (options.secure ? 'ftps' : 'ftp')}`);
    this.accessStarted?.();
    if (this.accessGate) await this.accessGate;
    if (this.accessFailure) throw new Error('simulated login failure');
    this.isClosed = false;
  }

  async list(directory) {
    this.activeLists += 1;
    this.maxActiveLists = Math.max(this.maxActiveLists, this.activeLists);
    this.operations.push(`list:${directory}`);
    try {
      if (this.listGate) await this.listGate;
      return this.entries.get(directory) ?? [];
    } finally {
      this.activeLists -= 1;
    }
  }

  async uploadFrom(localPath, remotePath) {
    this.operations.push(`upload:${remotePath}`);
    this.remoteFiles.set(remotePath, 'partial');
    if (this.uploadFailure) throw new Error('simulated interrupted upload');
    const content = await fs.readFile(localPath, 'utf8');
    this.remoteFiles.set(remotePath, content);
    this.progressHandler?.({ name: remotePath, type: 'upload', bytes: Math.floor(Buffer.byteLength(content) / 2), bytesOverall: 0 });
    this.progressHandler?.({ name: remotePath, type: 'upload', bytes: Buffer.byteLength(content), bytesOverall: Buffer.byteLength(content) });
  }

  async downloadTo(destination, remotePath) {
    this.operations.push(`download:${remotePath}`);
    const value = this.remoteFiles.get(remotePath) ?? 'remote content';
    if (typeof destination === 'string') {
      await fs.writeFile(destination, this.downloadFailure ? 'partial' : value);
      this.progressHandler?.({ name: remotePath, type: 'download', bytes: Buffer.byteLength(value) / 2, bytesOverall: 0 });
      this.progressHandler?.({ name: remotePath, type: 'download', bytes: Buffer.byteLength(value), bytesOverall: Buffer.byteLength(value) });
      if (this.downloadFailure) throw new Error('simulated interrupted download');
    } else {
      destination.end(value);
    }
  }

  async rename(from, to) {
    if (!this.remoteFiles.has(from)) throw new Error(`Missing remote path ${from}`);
    this.remoteFiles.set(to, this.remoteFiles.get(from));
    this.remoteFiles.delete(from);
    const sourceParent = path.posix.dirname(from);
    const sourceName = path.posix.basename(from);
    this.entries.set(sourceParent, (this.entries.get(sourceParent) ?? []).filter((entry) => entry.name !== sourceName));
    const parent = path.posix.dirname(to);
    const name = path.posix.basename(to);
    const entries = this.entries.get(parent) ?? [];
    this.entries.set(parent, [...entries.filter((entry) => entry.name !== name), { name, size: Buffer.byteLength(this.remoteFiles.get(to)), isFile: true, isDirectory: false, isSymbolicLink: false }]);
  }

  async remove(remotePath) {
    this.operations.push(`remove:${remotePath}`);
    if (deleteFailurePath === remotePath) throw new Error('simulated delete failure');
    this.remoteFiles.delete(remotePath);
    const parent = path.posix.dirname(remotePath);
    const name = path.posix.basename(remotePath);
    this.entries.set(parent, (this.entries.get(parent) ?? []).filter((entry) => entry.name !== name));
  }
  trackProgress(handler) { this.progressHandler = handler; }
  async size(remotePath) {
    const content = this.remoteFiles.get(remotePath);
    return (content === undefined ? 0 : Buffer.byteLength(content)) + this.sizeAdjustment;
  }
  async removeEmptyDir(remotePath) {
    this.operations.push(`removeEmptyDir:${remotePath}`);
    if (deleteFailurePath === remotePath) throw new Error('simulated delete failure');
    if (this.entries.get(remotePath)?.length) throw new Error('Directory is not empty');
    this.entries.delete(remotePath);
    const parent = path.posix.dirname(remotePath);
    const name = path.posix.basename(remotePath);
    this.entries.set(parent, (this.entries.get(parent) ?? []).filter((entry) => entry.name !== name));
  }
  async ensureDir(directory) {
    let current = '/';
    for (const segment of directory.split('/').filter(Boolean)) {
      const next = path.posix.join(current, segment);
      if (!this.entries.has(next)) {
        this.entries.set(next, []);
        const parentEntries = this.entries.get(current) ?? [];
        if (!parentEntries.some((entry) => entry.name === segment)) {
          this.entries.set(current, [...parentEntries, { name: segment, size: 0, isFile: false, isDirectory: true, isSymbolicLink: false }]);
        }
      }
      current = next;
    }
  }
  async cd() {}
}

const vscodeMock = {
  EventEmitter: class {
    listeners = [];
    event = (listener) => { this.listeners.push(listener); return { dispose() {} }; };
    fire() { for (const listener of this.listeners) listener(); }
    dispose() { this.listeners = []; }
  },
  ViewColumn: { One: 1 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  Uri: {
    joinPath(base, ...parts) { return { fsPath: path.join(base.fsPath, ...parts) }; },
    from(value) { return { ...value }; },
    file(fsPath) { return { fsPath, scheme: 'file' }; }
  },
  Disposable: {
    from(...items) { return { dispose() { for (const item of items) item?.dispose?.(); } }; }
  },
  window: {
    activeTextEditor: undefined,
    createStatusBarItem() { return { show() {}, hide() {}, dispose() {} }; },
    onDidChangeActiveTextEditor() { return { dispose() {} }; },
    async showInputBox() { nativeInputCalls++; },
    async showTextDocument(document) { return document; }
  },
  workspace: {
    get workspaceFolders() { return workspaceRoot ? [{ uri: { fsPath: workspaceRoot } }] : []; },
    getWorkspaceFolder(uri) {
      if (!workspaceRoot) return undefined;
      const relative = path.relative(workspaceRoot, uri.fsPath);
      return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
        ? { uri: { fsPath: workspaceRoot } }
        : undefined;
    },
    fs: {
      async rename(from, to, options) {
        if (!options.overwrite) {
          try { await fs.lstat(to.fsPath); throw new Error('Destination exists'); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        await fs.rename(from.fsPath, to.fsPath);
      },
      async delete(uri, options) {
        localDeleteCalls.push({ path: uri.fsPath, options });
        localDeleteStarted?.(uri.fsPath);
        if (localDeleteGate) await localDeleteGate;
        if (deleteFailurePath === uri.fsPath) throw new Error('simulated delete failure');
        await fs.rm(uri.fsPath, { recursive: options?.recursive ?? false, force: false });
      }
    },
    registerTextDocumentContentProvider(_scheme, provider) { contentProvider = provider; return { dispose() {} }; },
    onDidCloseTextDocument() { return { dispose() {} }; },
    async openTextDocument(uri) {
      if (uri.scheme === 'bm-ftp-readonly') {
        openDocumentContent = await contentProvider.provideTextDocumentContent(uri);
        return { uri, getText: () => openDocumentContent };
      }
      return { uri };
    }
  },
  env: { clipboard: { async writeText(value) { clipboardText = value; } } }
};

Module._load = function(request, parent, isMain) {
  if (request === 'vscode') return vscodeMock;
  if (request === 'basic-ftp') return { Client: FakeClient };
  return originalLoad.call(this, request, parent, isMain);
};
const { CommanderPanel } = require('../out/commanderPanel.js');
const { LAST_PROFILE_KEY, SAVED_PROFILES_KEY } = require('../out/savedConnections.js');
const { getPasswordKey } = require('../out/core.js');
Module._load = originalLoad;

async function createPanel(t, initialState = {}) {
  clients.length = 0;
  contentProvider = undefined;
  openDocumentContent = undefined;
  nextWarning = 'Replace all';
  warningCalls = [];
  localDeleteCalls = [];
  deleteFailurePath = undefined;
  localDeleteGate = undefined;
  localDeleteStarted = undefined;
  warningStarted = undefined;
  secretsGate = undefined;
  secretsStarted = undefined;
  nameAnswer = undefined;
  nameStarted = undefined;
  nativeInputCalls = 0;
  recoveryAction = undefined;
  clipboardText = undefined;
  workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-ftp-host-'));
  t.after(() => fs.rm(workspaceRoot, { recursive: true, force: true }));
  const messages = [];
  const globalState = new Map(Object.entries(initialState));
  const storedSecrets = new Map();
  let receive;
  let dispose;
  const panel = {
    webview: {
      html: '', cspSource: 'vscode-webview:',
      asWebviewUri(uri) { return uri; },
      onDidReceiveMessage(listener) { receive = listener; this.receive = listener; return { dispose() {} }; },
      async postMessage(message) {
        messages.push(message);
        if (message.type === 'copy-progress' && message.progress?.recovery?.retryLabel && recoveryAction) {
          const { requestId } = message.progress.recovery;
          queueMicrotask(() => receive({ type: 'copy-recovery', requestId, action: recoveryAction }));
        }
        if (message.type === 'show-message') {
          if (message.title === 'Rename' || message.title === 'New folder') {
            nameStarted?.();
            Promise.resolve(nameAnswer).then((name) => receive({ type: 'message-dialog-result', requestId: message.requestId, confirmed: name !== undefined, name }));
            return true;
          }
          if (message.severity === 'warning') {
            warningCalls.push([message.message, { modal: true }, message.confirmLabel]);
            warningStarted?.();
          }
          const respond = (answer) => receive({ type: 'message-dialog-result', requestId: message.requestId, confirmed: answer === message.confirmLabel || (!!message.skipLabel && answer === message.skipLabel), skipIdentical: !!message.skipLabel && answer === message.skipLabel });
          if (nextWarning && typeof nextWarning.then === 'function') nextWarning.then(respond);
          else queueMicrotask(() => respond(nextWarning));
        }
        return true;
      }
    },
    visible: true,
    onDidChangeViewState(listener) { this.viewChanged = listener; return { dispose() {} }; },
    onDidDispose(listener) { dispose = listener; return { dispose() {} }; },
    reveal() {}
  };
  const context = {
    extensionUri: { fsPath: workspaceRoot },
    extensionPath: path.resolve(__dirname, '..'),
    globalStorageUri: { fsPath: path.join(workspaceRoot, 'global-storage') },
    subscriptions: [],
    globalState: { get(key) { return globalState.get(key); }, async update(key, value) { if (value === undefined) globalState.delete(key); else globalState.set(key, value); } },
    secrets: {
      async get(key) { secretsStarted?.(); if (secretsGate) await secretsGate; return storedSecrets.get(key) ?? 'test-password'; },
      async store(key, value) { storedSecrets.set(key, value); },
      async delete(key) { storedSecrets.delete(key); }
    }
  };
  CommanderPanel.registerReadonlyDocuments();
  const instance = new CommanderPanel(panel, context);
  t.after(() => dispose?.());
  async function send(message) {
    receive(message);
    await instance.operationQueue.enqueue(async () => undefined);
    await new Promise((resolve) => setImmediate(resolve));
  }
  receive({ type: 'ready' });
  await instance.operationQueue.enqueue(async () => undefined);
  return { instance, context, client: clients.at(-1), messages, send, warningCalls, localDeleteCalls, globalState, storedSecrets,
    setWarning: (answer) => { nextWarning = answer; }, setRecoveryAction: (action) => { recoveryAction = action; }, dispose: () => dispose?.() };
}

test('a failed connection does not save its profile and a successful retry saves it once', async (t) => {
  const host = await createPanel(t);
  const profile = { host: 'ftp.example', port: 21, username: 'tester', protocol: 'ftps' };
  await host.send({ type: 'ready' });
  host.client.accessFailure = true;
  await host.send({ type: 'connect', profile, password: 'secret' });
  assert.equal(host.globalState.has(SAVED_PROFILES_KEY), false);
  assert.equal(host.messages.some((message) => message.type === 'error' && message.operation === 'connect'), true);
  assert.equal(host.messages.at(-1).profile, undefined);

  host.client.accessFailure = false;
  await host.send({ type: 'connect', profile, password: 'secret' });
  assert.deepEqual(host.globalState.get(SAVED_PROFILES_KEY), [profile]);
  assert.equal(host.storedSecrets.get(getPasswordKey(profile)), 'secret');
  await host.send({ type: 'connect', profile: { ...profile, host: 'FTP.EXAMPLE' }, password: 'secret' });
  assert.equal(host.globalState.get(SAVED_PROFILES_KEY).length, 1);
  await host.send({ type: 'connect', profile: { ...profile, port: 2121 }, password: 'secret' });
  assert.equal(host.globalState.get(SAVED_PROFILES_KEY).length, 2);
});

test('legacy profile migrates once and an explicitly empty saved list stays empty', async (t) => {
  const legacy = { host: 'legacy.example', port: 21, username: 'old', protocol: 'ftps' };
  const migrated = await createPanel(t, { [LAST_PROFILE_KEY]: legacy });
  await migrated.send({ type: 'ready' });
  assert.deepEqual(migrated.globalState.get(SAVED_PROFILES_KEY), [legacy]);
  assert.deepEqual(migrated.messages.find((message) => message.savedProfiles)?.savedProfiles, [legacy]);

  const forgotten = await createPanel(t, { [LAST_PROFILE_KEY]: legacy, [SAVED_PROFILES_KEY]: [] });
  await forgotten.send({ type: 'ready' });
  assert.deepEqual(forgotten.messages.find((message) => message.savedProfiles)?.savedProfiles, []);
  assert.equal(forgotten.messages.find((message) => message.savedProfiles)?.profile, undefined);
});

test('forgetting a saved connection removes only its profile and password', async (t) => {
  const host = await createPanel(t);
  const profile = { host: 'ftp.example', port: 21, username: 'tester', protocol: 'ftps' };
  const another = { ...profile, port: 2121 };
  await host.send({ type: 'connect', profile, password: 'first' });
  await host.send({ type: 'connect', profile: another, password: 'second' });
  await host.send({ type: 'forget-connection', profile });
  assert.deepEqual(host.globalState.get(SAVED_PROFILES_KEY), [another]);
  assert.equal(host.storedSecrets.has(getPasswordKey(profile)), false);
  assert.equal(host.storedSecrets.get(getPasswordKey(another)), 'second');
  assert.equal(host.globalState.get(LAST_PROFILE_KEY).port, 2121);
});

test('host serializes FTP listing requests from overlapping webview messages', async (t) => {
  const host = await createPanel(t);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  let releaseList;
  const gate = new Promise((resolve) => { releaseList = resolve; });
  host.client.listGate = gate;
  host.send({ type: 'refresh' });
  while (host.client.activeLists === 0) await new Promise((resolve) => setImmediate(resolve));
  host.send({ type: 'navigate', pane: 'remote', path: '/next' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.client.maxActiveLists, 1);
  releaseList();
  await new Promise((resolve) => setTimeout(resolve, 10));
  host.client.listGate = undefined;
  await host.instance.operationQueue.enqueue(async () => undefined);
  assert.equal(host.client.maxActiveLists, 1);
});

test('pane refresh only sends the requested local or FTP listing', async (t) => {
  const host = await createPanel(t);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });

  host.messages.length = 0;
  await host.send({ type: 'refresh', pane: 'local' });
  assert.equal(host.messages.some((message) => message.localEntries !== undefined), true);
  assert.equal(host.messages.some((message) => message.remoteEntries !== undefined), false);
  assert.equal(host.client.operations.filter((operation) => operation.startsWith('list:')).length, 1);

  host.messages.length = 0;
  const previousRemoteListings = host.client.operations.filter((operation) => operation.startsWith('list:')).length;
  await host.send({ type: 'refresh', pane: 'remote' });
  assert.equal(host.messages.some((message) => message.remoteEntries !== undefined), true);
  assert.equal(host.messages.some((message) => message.localEntries !== undefined), false);
  assert.equal(host.client.operations.filter((operation) => operation.startsWith('list:')).length, previousRemoteListings + 1);
});

test('connection monitor sends serialized keepalives and marks a failed FTP session offline', async (t) => {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  let timer;
  global.setInterval = (callback, delay) => {
    assert.equal(delay, 60_000);
    timer = { callback, active: true };
    return timer;
  };
  global.clearInterval = (value) => {
    if (value === timer) timer.active = false;
    else originalClearInterval(value);
  };
  t.after(() => {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
  });

  const host = await createPanel(t);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  assert.equal(timer.active, true);
  let releaseNoop;
  let markNoopStarted;
  const noopStarted = new Promise((resolve) => { markNoopStarted = resolve; });
  host.client.noopStarted = markNoopStarted;
  host.client.noopGate = new Promise((resolve) => { releaseNoop = resolve; });
  timer.callback();
  await noopStarted;
  timer.callback();
  assert.equal(host.client.noopCalls, 1);
  releaseNoop();
  await host.instance.operationQueue.enqueue(async () => undefined);
  assert.equal(host.client.noopCalls, 1);
  assert.equal(host.instance.connected, true);
  host.client.noopStarted = undefined;
  host.client.noopGate = undefined;

  host.client.noopFailure = true;
  timer.callback();
  await host.instance.operationQueue.enqueue(async () => undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.instance.connected, false);
  assert.equal(timer.active, false);
  assert.equal(host.messages.at(-1).connected, false);
  assert.match(host.messages.at(-1).transfer, /connection lost/i);
});

test('disposing a panel prevents a pending connect from reopening its FTP client', async (t) => {
  const host = await createPanel(t);
  let resolveAccess;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  host.client.accessStarted = markStarted;
  host.client.accessGate = new Promise((resolve) => { resolveAccess = resolve; });
  host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  await started;
  host.dispose();
  host.send({ type: 'connect', profile: { host: 'other.example', username: 'u' }, password: 'p' });
  resolveAccess();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(host.client.accessCount, 1);
  assert.equal(host.client.closed, true);
  assert.equal(host.instance.connected, false);
});

test('disposing while SecretStorage is pending prevents a later connection attempt', async (t) => {
  const host = await createPanel(t);
  let resolveSecrets;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  secretsStarted = markStarted;
  secretsGate = new Promise((resolve) => { resolveSecrets = resolve; });
  host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' } });
  await started;
  host.dispose();
  resolveSecrets();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(host.client.accessCount, 0);
  assert.equal(host.client.closed, true);
});

test('disposing while the folder prompt is open prevents folder creation', async (t) => {
  const host = await createPanel(t);
  let resolvePrompt;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  nameStarted = markStarted;
  nameAnswer = new Promise((resolve) => { resolvePrompt = resolve; });
  host.send({ type: 'create-folder', pane: 'local' });
  await started;
  host.dispose();
  resolvePrompt('created-after-close');
  await new Promise((resolve) => setTimeout(resolve, 10));
  await assert.rejects(fs.access(path.join(workspaceRoot, 'created-after-close')), { code: 'ENOENT' });
});

test('new folder dialog creates a local folder and handles cancellation and invalid names', async (t) => {
  const host = await createPanel(t);
  for (const name of [undefined, '../escape', 'bad\nname', '']) {
    nameAnswer = name;
    await host.send({ type: 'create-folder', pane: 'local' });
  }
  assert.deepEqual(await fs.readdir(workspaceRoot), []);
  const dialog = host.messages.find((message) => message.type === 'show-message' && message.title === 'New folder');
  assert.equal(dialog.message, 'Folder name');
  assert.equal(dialog.name, '');
  assert.equal(dialog.hint, workspaceRoot);
  assert.equal(dialog.confirmLabel, 'Create');
  assert.equal(dialog.cancelLabel, 'Cancel');
  assert.equal(nativeInputCalls, 0);
  nameAnswer = 'created';
  await host.send({ type: 'create-folder', pane: 'local' });
  assert.equal((await fs.stat(path.join(workspaceRoot, 'created'))).isDirectory(), true);
});

test('rename handles local files and folders, invalid names, cancellation and conflicts', async (t) => {
  const host = await createPanel(t);
  const source = path.join(workspaceRoot, 'old.txt');
  await fs.writeFile(source, 'original');
  await fs.writeFile(path.join(workspaceRoot, 'taken'), 'keep');
  for (const name of [undefined, 'old.txt', '../escape', 'bad\nname', 'taken']) {
    nameAnswer = name;
    await host.send({ type: 'rename', pane: 'local', path: source });
    assert.equal(await fs.readFile(source, 'utf8'), 'original');
  }
  const dialog = host.messages.find((message) => message.type === 'show-message' && message.title === 'Rename');
  assert.equal(dialog.name, 'old.txt');
  assert.equal(dialog.confirmLabel, 'Rename');
  assert.equal(dialog.cancelLabel, 'Cancel');
  assert.equal(nativeInputCalls, 0);
  nameAnswer = 'new.txt';
  await host.send({ type: 'rename', pane: 'local', path: source });
  assert.equal(await fs.readFile(path.join(workspaceRoot, 'new.txt'), 'utf8'), 'original');
  assert.deepEqual(host.messages.at(-1), { type: 'renamed', pane: 'local', path: path.join(workspaceRoot, 'new.txt') });
  await fs.mkdir(path.join(workspaceRoot, 'folder'));
  nameAnswer = 'renamed-folder';
  await host.send({ type: 'rename', pane: 'local', path: path.join(workspaceRoot, 'folder') });
  assert.equal((await fs.stat(path.join(workspaceRoot, 'renamed-folder'))).isDirectory(), true);
});

test('rename handles remote files and rejects existing destinations and changed sessions', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'old', size: 1, isFile: true, isDirectory: false }, { name: 'taken', size: 1, isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/old', 'a');
  host.client.remoteFiles.set('/taken', 'b');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  nameAnswer = 'taken';
  await host.send({ type: 'rename', pane: 'remote', path: '/old' });
  assert.equal(host.client.remoteFiles.get('/taken'), 'b');
  let resolvePrompt, markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  nameStarted = markStarted;
  nameAnswer = new Promise((resolve) => { resolvePrompt = resolve; });
  const pending = host.send({ type: 'rename', pane: 'remote', path: '/old' });
  await started;
  host.instance.connectionRevision++;
  resolvePrompt('new');
  await pending;
  assert.equal(host.client.remoteFiles.get('/old'), 'a');
  nameStarted = undefined;
  nameAnswer = 'new';
  await host.send({ type: 'rename', pane: 'remote', path: '/old' });
  assert.equal(host.client.remoteFiles.get('/new'), 'a');
  assert.deepEqual(host.messages.at(-1), { type: 'renamed', pane: 'remote', path: '/new' });
});

test('remote view fetches read-only content without deadlocking the serialized host', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'readme.txt', size: 14, isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/readme.txt', 'remote content');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  await host.send({ type: 'open-file', pane: 'remote', path: '/readme.txt' });
  assert.equal(openDocumentContent, 'remote content');
  assert.equal(host.client.closed, false);
  assert.equal(host.instance.connected, true);
});

test('failed replacement download keeps the original local file intact', async (t) => {
  const host = await createPanel(t);
  const target = path.join(workspaceRoot, 'report.txt');
  await fs.writeFile(target, 'original local content');
  host.client.entries.set('/', [{ name: 'report.txt', size: 7, isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/report.txt', 'replacement');
  host.client.downloadFailure = true;
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  await host.send({ type: 'copy', source: 'remote', path: '/report.txt' });
  assert.equal(await fs.readFile(target, 'utf8'), 'original local content');
  assert.deepEqual((await fs.readdir(workspaceRoot)).sort(), ['report.txt']);
});

test('host rejects stale local paths and copies selected remote directories', async (t) => {
  const host = await createPanel(t);
  await fs.writeFile(path.join(workspaceRoot, 'local.txt'), 'local');
  host.client.entries.set('/', [{ name: 'folder', size: 0, isFile: false, isDirectory: true }]);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  await host.send({ type: 'copy', source: 'local', path: path.join(os.tmpdir(), 'stale.txt') });
  await host.send({ type: 'copy', source: 'remote', path: '/folder' });
  assert.equal(host.client.operations.some((operation) => operation.startsWith('upload:')), false);
  assert.equal(host.client.operations.some((operation) => operation.startsWith('download:')), false);
  assert.equal((await fs.stat(path.join(workspaceRoot, 'folder'))).isDirectory(), true);
  assert.ok(host.messages.some((message) => message.type === 'error'));
});

test('copies absolute and workspace-relative local paths to the clipboard', async (t) => {
  const host = await createPanel(t);
  const target = path.join(workspaceRoot, 'folder name.txt');
  await fs.writeFile(target, 'content');

  await host.send({ type: 'copy-path', pane: 'local', path: target });
  assert.equal(clipboardText, target);

  await host.send({ type: 'copy-path', pane: 'local', path: target, relative: true });
  assert.equal(clipboardText, `${path.sep}folder name.txt`);
  assert.ok(host.messages.some((message) => message.transfer === 'Path copied.'));
  assert.ok(host.messages.some((message) => message.transfer === 'Relative path copied.'));
});

test('FTP Copy Path writes the full credential-free FTPS URL and rejects relative paths', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'folder name.txt', size: 3, isFile: true, isDirectory: false }]);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', port: 2121, username: 'user', protocol: 'ftps' }, password: 'secret' });

  await host.send({ type: 'copy-path', pane: 'remote', path: '/folder name.txt' });
  assert.equal(clipboardText, 'ftps://ftp.example:2121/folder%20name.txt');

  await host.send({ type: 'copy-path', pane: 'remote', path: '/folder name.txt', relative: true });
  assert.ok(host.messages.some((message) => message.type === 'error' && message.operation === 'copy-path'));
  assert.equal(clipboardText, 'ftps://ftp.example:2121/folder%20name.txt');
});

test('FTP Copy Path preserves literal escapes and encodes special characters and IPv6 hosts', async (t) => {
  const host = await createPanel(t);
  const name = 'literal%20 name#? café.txt';
  host.client.entries.set('/', [{ name, size: 3, isFile: true, isDirectory: false }]);
  await host.send({ type: 'connect', profile: { host: '::1', port: 2121, username: 'user', protocol: 'ftps' }, password: 'secret' });

  await host.send({ type: 'copy-path', pane: 'remote', path: `/${name}` });
  assert.equal(clipboardText, 'ftps://[::1]:2121/literal%2520%20name%23%3F%20caf%C3%A9.txt');
  assert.equal(decodeURIComponent(new URL(clipboardText).pathname), `/${name}`);
});

async function requireCaseInsensitiveWorkspace(t) {
  const probe = path.join(workspaceRoot, 'BmFtpProbe');
  await fs.writeFile(probe, '');
  const insensitive = await fs.stat(path.join(workspaceRoot, 'bmftpprobe')).then(() => true, () => false);
  await fs.unlink(probe);
  if (!insensitive) t.skip('The test workspace is case-sensitive.');
  return insensitive;
}

test('FTP downloads warn, preserve and report filesystem-equivalent names', async (t) => {
  const host = await createPanel(t);
  if (!(await requireCaseInsensitiveWorkspace(t))) return;
  const entries = ['Résumé.txt', 'Re\u0301sume\u0301.txt'].map((name) => ({ name, size: 1, isFile: true, isDirectory: false }));
  host.client.entries.set('/', entries);
  host.client.remoteFiles.set('/Résumé.txt', 'a');
  host.client.remoteFiles.set('/Re\u0301sume\u0301.txt', 'b');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  nextWarning = 'Continue';

  await host.send({ type: 'copy', source: 'remote', paths: ['/Résumé.txt', '/Re\u0301sume\u0301.txt'] });

  assert.equal(host.client.operations.filter((operation) => operation.startsWith('download:')).length, 2);
  assert.ok(warningCalls.some((call) => /cannot preserve all selected names/i.test(call[0])));
  const result = host.messages.find((message) => message.type === 'copy-renamed');
  assert.match(result.message, /destination filesystem cannot distinguish/i);
  assert.equal(result.renamedItems.length, 1);
  assert.ok(result.renamedItems[0].originalName);
  assert.ok(result.renamedItems[0].newName);
  assert.notEqual(result.renamedItems[0].originalName, result.renamedItems[0].newName);
  const files = await fs.readdir(workspaceRoot);
  assert.equal(files.length, 2);
  assert.deepEqual((await Promise.all(files.map((name) => fs.readFile(path.join(workspaceRoot, name), 'utf8')))).sort(), ['a', 'b']);
});

test('FTP download cancels when renamed names are declined', async (t) => {
  const host = await createPanel(t);
  if (!(await requireCaseInsensitiveWorkspace(t))) return;
  host.client.entries.set('/', ['A.txt', 'a.txt'].map((name) => ({ name, size: 1, isFile: true, isDirectory: false })));
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  nextWarning = undefined;
  await host.send({ type: 'copy', source: 'remote', paths: ['/A.txt', '/a.txt'] });
  assert.equal(host.client.operations.some((operation) => operation.startsWith('download:')), false);
  assert.ok(host.messages.some((message) => message.transfer === 'Copy cancelled.'));
  const prompt = host.messages.findIndex((message) => message.type === 'show-message' && message.title === 'Some file names will change');
  assert.ok(host.messages.some((message) => message.type === 'copy-preparation' && message.preparation?.phase === 'Planning destination names'));
  assert.equal(host.messages[prompt - 1].type, 'copy-preparation');
  assert.equal(host.messages[prompt - 1].preparation, null);
  assert.equal(host.messages.filter((message) => message.type === 'copy-preparation').at(-1).preparation, null);
  assert.deepEqual(await fs.readdir(workspaceRoot), []);
});

test('partial download reports only renamed items that completed', async (t) => {
  const host = await createPanel(t);
  if (!(await requireCaseInsensitiveWorkspace(t))) return;
  const names = ['A.txt', 'a.txt', 'z.txt'];
  host.client.entries.set('/', names.map((name) => ({ name, size: 1, isFile: true, isDirectory: false })));
  for (const name of names) host.client.remoteFiles.set(`/${name}`, name[0]);
  const download = host.client.downloadTo.bind(host.client);
  host.client.downloadTo = async (destination, remotePath) => {
    if (remotePath === '/z.txt') throw new Error('simulated failure');
    return download(destination, remotePath);
  };
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  nextWarning = 'Continue';
  await host.send({ type: 'copy', source: 'remote', paths: names.map((name) => `/${name}`) });
  const error = host.messages.find((message) => message.type === 'error' && message.operation === 'copy');
  assert.match(error.error, /Copy stopped after 2 of 3 items/);
  assert.match(error.error, /a\.txt → a \(1\)\.txt/);
  assert.doesNotMatch(error.error, /z\.txt →/);
  assert.equal(host.messages.some((message) => message.type === 'copy-renamed'), false);
});

test('agent downloads require approval, preserve existing files, and return canonical local paths', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  host.client.entries.set('/', [{ name: 'folder', size: 0, isDirectory: true, isFile: false }]);
  host.client.entries.set('/folder', [{ name: 'a.txt', size: 4, isDirectory: false, isFile: true }]);
  host.client.remoteFiles.set('/folder/a.txt', 'text');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  const request = (paths, destination = root, signal, onProgress) => host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths, destination }, signal, onProgress });
  const dialogs = [];
  host.instance.showMessageDialog = async (options) => { dialogs.push(options); return false; };
  assert.equal((await request(['/folder'])).cancelled, true);
  assert.equal(host.client.operations.some((operation) => operation.startsWith('download:')), false);
  await assert.rejects(request(['/folder'], path.dirname(root)), /outside the granted local root/i);
  await assert.rejects(request(['/../folder']), /outside the granted remote root/i);
  const outsideLink = path.join(root, 'link');
  await fs.symlink(os.tmpdir(), outsideLink, 'dir');
  await assert.rejects(request(['/folder'], outsideLink), /symbolic link/i);
  host.instance.showMessageDialog = async (options) => { dialogs.push(options); return true; };
  const progressUpdates = [];
  const result = await request(['/folder'], root, undefined, (progress) => progressUpdates.push(progress));
  assert.equal(await fs.readFile(path.join(root, 'folder', 'a.txt'), 'utf8'), 'text');
  assert.deepEqual(result.paths, [path.join(root, 'folder'), path.join(root, 'folder', 'a.txt')]);
  assert.deepEqual(dialogs.at(-1).tableRows, [
    { originalName: '/folder/', newName: path.join(root, 'folder/') },
    { originalName: '/folder/a.txt', newName: path.join(root, 'folder', 'a.txt') }
  ]);
  for (const phase of ['Scanning files', 'Planning destination names', 'Checking destination']) {
    assert.ok(host.messages.some((message) => message.type === 'copy-preparation' && message.preparation?.phase === phase));
  }
  const progress = host.messages.filter((message) => message.type === 'copy-progress').map((message) => message.progress);
  assert.ok(progress.some((item) => item?.direction === 'download' && item.phase === 'verify' && item.verified === 4));
  assert.equal(progress.at(-1), null);
  const completion = host.messages.find((message) => message.type === 'copy-renamed');
  assert.match(completion.message, /Copied 2 items/);
  assert.deepEqual(completion.renamedItems, []);
  for (const phase of ['awaiting-confirmation', 'scanning', 'planning', 'checking-destination', 'downloading', 'verifying', 'complete']) {
    assert.ok(progressUpdates.some((progress) => progress.phase === phase), `missing MCP progress phase: ${phase}`);
  }
  host.instance.showMessageDialog = async (options) => options.title === 'Prepare agent download?';
  assert.equal((await request(['/folder'])).cancelled, true);
  assert.equal(await fs.readFile(path.join(root, 'folder', 'a.txt'), 'utf8'), 'text');
  host.instance.revokeAgentAccess();
  await assert.rejects(request(['/folder']), /revoked/i);
});

test('agent download refuses remote symlinks and failed size validation', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  host.client.entries.set('/', [
    { name: 'link', size: 0, isDirectory: false, isFile: true, isSymbolicLink: true },
    { name: 'short.txt', size: 10, isDirectory: false, isFile: true }
  ]);
  host.client.remoteFiles.set('/short.txt', 'short');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  host.instance.showMessageDialog = async () => true;
  const request = (remotePath) => host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: [remotePath], destination: root } });
  await assert.rejects(request('/link'), /symbolic link/i);
  await assert.rejects(request('/short.txt'), /validation failed/i);
  assert.deepEqual((await fs.readdir(root)).filter((name) => name.startsWith('.bmftp-') || name === 'short.txt'), []);
});

test('agent download asks to replace existing files and allows cancellation or confirmed replacement', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  await fs.mkdir(path.join(root, 'site'));
  await fs.writeFile(path.join(root, 'site', 'index.php'), 'old');
  host.client.entries.set('/', [{ name: 'site', size: 0, isDirectory: true, isFile: false }]);
  host.client.entries.set('/site', [{ name: 'index.php', size: 3, isDirectory: false, isFile: true }]);
  host.client.remoteFiles.set('/site/index.php', 'new');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  const dialogs = [];
  host.instance.showMessageDialog = async (options) => { dialogs.push(options); return options.title !== 'Replace existing files?'; };
  const request = () => host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: ['/site'], destination: root } });
  assert.equal((await request()).cancelled, true);
  assert.equal(await fs.readFile(path.join(root, 'site', 'index.php'), 'utf8'), 'old');
  assert.match(dialogs.at(-1).message, /index\.php/);
  assert.equal(dialogs.at(-1).cancelLabel, 'Cancel');
  assert.equal(dialogs.at(-1).confirmLabel, 'Replace');
  host.instance.showMessageDialog = async (options) => { dialogs.push(options); return true; };
  const result = await request();
  assert.equal(await fs.readFile(path.join(root, 'site', 'index.php'), 'utf8'), 'new');
  assert.equal(result.completedCount, 2);
  assert.equal(result.totalCount, 2);
  assert.equal(result.pathsTruncated, false);
  host.instance.showMessageDialog = async (options) => {
    if (options.title === 'Confirm agent download') await fs.writeFile(path.join(root, 'site', 'index.php'), 'changed after confirmation');
    return true;
  };
  await assert.rejects(request(), /Destination changed after confirmation/);
  assert.equal(await fs.readFile(path.join(root, 'site', 'index.php'), 'utf8'), 'changed after confirmation');
});

test('agent download reports partial failure to the panel and caller after replacement', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  await fs.mkdir(path.join(root, 'site'));
  await fs.writeFile(path.join(root, 'site', 'a.txt'), 'old');
  host.client.entries.set('/', [{ name: 'site', size: 0, isDirectory: true, isFile: false }]);
  host.client.entries.set('/site', ['a.txt', 'b.txt'].map((name) => ({ name, size: 3, isDirectory: false, isFile: true })));
  host.client.remoteFiles.set('/site/a.txt', 'new');
  const download = host.client.downloadTo.bind(host.client);
  host.client.downloadTo = async (stream, remotePath) => { if (remotePath.endsWith('/b.txt')) throw new Error('simulated transfer failure'); return download(stream, remotePath); };
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  host.instance.showMessageDialog = async () => true;
  await assert.rejects(host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: ['/site'], destination: root } }), (error) => {
    assert.match(error.message, /simulated transfer failure/);
    assert.match(error.message, /Completed 2 paths of 3; 1 remaining/);
    assert.ok(error.message.includes(path.join(root, 'site', 'a.txt')));
    return true;
  });
  assert.equal(await fs.readFile(path.join(root, 'site', 'a.txt'), 'utf8'), 'new');
  const shown = host.messages.find((message) => message.type === 'error' && message.operation === 'copy');
  assert.match(shown.error, /Completed 2 paths of 3; 1 remaining/);
  assert.equal(host.messages.filter((message) => message.type === 'copy-progress').at(-1).progress, null);
});

test('background agent copy survives caller disconnect and reports completion', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  host.client.entries.set('/', [{ name: 'a.txt', size: 3, isDirectory: false, isFile: true }]);
  host.client.remoteFiles.set('/a.txt', 'new');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  let confirm;
  host.instance.showMessageDialog = async () => new Promise((resolve) => { confirm = resolve; });
  const caller = new AbortController();
  const start = await host.instance.handleAgentRequest({ method: 'start_copy_to_local', params: { sessionId, paths: ['/a.txt'], destination: root }, signal: caller.signal });
  assert.equal(start.status, 'queued');
  caller.abort();
  while (!confirm) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await host.instance.handleAgentRequest({ method: 'get_copy_status', params: { sessionId, jobId: start.jobId } })).status, 'running');
  host.instance.showMessageDialog = async () => true;
  confirm(true);
  let status;
  do { await new Promise((resolve) => setImmediate(resolve)); status = await host.instance.handleAgentRequest({ method: 'get_copy_status', params: { sessionId, jobId: start.jobId } }); } while (status.status === 'queued' || status.status === 'running');
  assert.equal(status.status, 'completed');
  assert.equal(status.result.completedCount, 1);
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'new');
});

test('background agent copy cancellation retains partial details and surfaces error', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  host.client.entries.set('/', ['a.txt', 'b.txt'].map((name) => ({ name, size: 1, isDirectory: false, isFile: true })));
  host.client.remoteFiles.set('/a.txt', 'a');
  const download = host.client.downloadTo.bind(host.client);
  let release;
  host.client.downloadTo = async (stream, remotePath) => {
    if (remotePath === '/b.txt') return new Promise((resolve, reject) => { release = () => reject(new Error('transfer aborted')); });
    return download(stream, remotePath);
  };
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  host.instance.showMessageDialog = async () => true;
  const start = await host.instance.handleAgentRequest({ method: 'start_copy_to_local', params: { sessionId, paths: ['/a.txt', '/b.txt'], destination: root } });
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  const cancellation = await host.instance.handleAgentRequest({ method: 'cancel_copy', params: { sessionId, jobId: start.jobId } });
  assert.equal(cancellation.cancellationRequested, true);
  release();
  let status;
  do { await new Promise((resolve) => setImmediate(resolve)); status = await host.instance.handleAgentRequest({ method: 'get_copy_status', params: { sessionId, jobId: start.jobId } }); } while (status.status === 'queued' || status.status === 'running');
  assert.equal(status.status, 'cancelled');
  assert.match(status.error, /Completed 1 paths of 2; 1 remaining/);
  assert.ok(status.error.includes(path.join(root, 'a.txt')));
  assert.ok(host.messages.some((message) => message.type === 'error' && /Completed 1 paths of 2/.test(message.error)));
});

test('agent downloads a folder with more than 1000 entries and bounds its response', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  host.client.entries.set('/', [{ name: 'large', size: 0, isDirectory: true, isFile: false }]);
  const entries = Array.from({ length: 1001 }, (_, i) => ({ name: `f${i}.txt`, size: 1, isDirectory: false, isFile: true }));
  host.client.entries.set('/large', entries);
  for (const entry of entries) host.client.remoteFiles.set(`/large/${entry.name}`, 'x');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  const dialogs = [];
  host.instance.showMessageDialog = async (options) => { dialogs.push(options); return dialogs.length !== 2; };
  const declined = await host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: ['/large'], destination: root } });
  assert.equal(declined.cancelled, true);
  assert.deepEqual(await fs.readdir(root), []);
  dialogs.length = 0;
  host.instance.showMessageDialog = async (options) => { dialogs.push(options); return true; };
  const result = await host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: ['/large'], destination: root } });
  assert.equal(dialogs.length, 2);
  assert.match(dialogs[1].message, /1002 items/);
  assert.equal(dialogs[1].tableRows.length, 1002);
  assert.deepEqual(dialogs[1].tableRows[0], { originalName: '/large/', newName: path.join(root, 'large/') });
  assert.deepEqual(dialogs[1].tableRows.at(-1), { originalName: '/large/f1000.txt', newName: path.join(root, 'large', 'f1000.txt') });
  assert.equal(result.completedCount, 1002);
  assert.equal(result.paths.length, 100);
  assert.equal(result.pathsTruncated, true);
  assert.equal((await fs.readdir(path.join(root, 'large'))).length, 1001);
  assert.equal(await fs.readFile(path.join(root, 'large', 'f1000.txt'), 'utf8'), 'x');
});

test('agent download cancellation during scanning prevents confirmation and copying', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  host.client.entries.set('/', [{ name: 'large', size: 0, isDirectory: true, isFile: false }]);
  host.client.entries.set('/large', [{ name: 'a.txt', size: 1, isDirectory: false, isFile: true }]);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  const abort = new AbortController();
  let dialogs = 0;
  host.instance.showMessageDialog = async () => { dialogs++; return true; };
  const list = host.client.list.bind(host.client);
  host.client.list = async (remotePath) => { const result = await list(remotePath); if (remotePath === '/large') abort.abort(); return result; };
  await assert.rejects(host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: ['/large'], destination: root }, signal: abort.signal }), /cancelled/i);
  assert.equal(dialogs, 1);
  assert.equal(host.messages.filter((message) => message.type === 'copy-preparation').at(-1).preparation, null);
  assert.equal(host.messages.some((message) => message.type === 'copy-renamed'), false);
  assert.deepEqual(await fs.readdir(root), []);
});

test('agent download accepts more than 100 selected paths', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  const entries = Array.from({ length: 101 }, (_, i) => ({ name: `d${i}`, size: 0, isDirectory: true, isFile: false }));
  host.client.entries.set('/', entries);
  for (const entry of entries) host.client.entries.set(`/${entry.name}`, []);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  const dialogs = [];
  host.instance.showMessageDialog = async (options) => { dialogs.push(options); return dialogs.length === 1; };
  const result = await host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: entries.map((entry) => `/${entry.name}`), destination: root } });
  assert.equal(result.cancelled, true);
  assert.match(dialogs[0].message, /Sources \(101\)/);
  assert.match(dialogs[1].message, /101 items/);
  assert.equal(dialogs[1].tableRows.length, 101);
  assert.deepEqual(await fs.readdir(root), []);
});

test('agent scan checks symbolic links after more than 100000 items', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  host.client.entries.set('/', [{ name: 'large', size: 0, isDirectory: true, isFile: false }]);
  const entries = Array.from({ length: 100000 }, (_, i) => ({ name: `f${i}`, size: 1, isDirectory: false, isFile: true }));
  entries.push({ name: 'link', size: 0, isDirectory: false, isFile: true, isSymbolicLink: true });
  host.client.entries.set('/large', entries);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  host.instance.showMessageDialog = async () => true;
  await assert.rejects(host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: ['/large'], destination: root } }), /symbolic link/i);
  assert.deepEqual(await fs.readdir(root), []);
});

test('agent download cancellation aborts an active transfer and cleans the staging file', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  host.client.entries.set('/', [{ name: 'a.txt', size: 4, isDirectory: false, isFile: true }]);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  host.instance.showMessageDialog = async () => true;
  const abort = new AbortController();
  host.client.downloadTo = async (stream) => { stream.write('part'); abort.abort(); throw new Error('transfer aborted'); };
  await assert.rejects(host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: ['/a.txt'], destination: root }, signal: abort.signal }), /aborted|cancelled/i);
  assert.equal(host.client.closed, true);
  assert.equal(host.messages.filter((message) => message.type === 'copy-progress').at(-1).progress, null);
  assert.equal(host.messages.some((message) => message.type === 'copy-renamed'), false);
  assert.deepEqual((await fs.readdir(root)).filter((name) => name.startsWith('.bmftp-') || name === 'a.txt'), []);
});

test('agent download completion includes renamed paths', async (t) => {
  const host = await createPanel(t);
  if (!(await requireCaseInsensitiveWorkspace(t))) return;
  const root = await fs.realpath(workspaceRoot);
  const entries = ['A.txt', 'a.txt'].map((name) => ({ name, size: 1, isDirectory: false, isFile: true }));
  host.client.entries.set('/', entries);
  for (const entry of entries) host.client.remoteFiles.set(`/${entry.name}`, 'x');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  host.instance.showMessageDialog = async () => true;
  await host.instance.handleAgentRequest({ method: 'download_to_local', params: { sessionId, paths: ['/A.txt', '/a.txt'], destination: root } });
  const completion = host.messages.find((message) => message.type === 'copy-renamed');
  assert.match(completion.message, /names were changed/);
  assert.equal(completion.renamedItems.length, 1);
  assert.notEqual(completion.renamedItems[0].originalName, completion.renamedItems[0].newName);
});

test('host MCP access enforces granted-root, session, sensitive-file, binary, and revocation policies', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'safe', size: 0, isFile: false, isDirectory: true }]);
  host.client.entries.set('/safe', [
    { name: 'notes.txt', size: 4, isFile: true, isDirectory: false },
    { name: '.env', size: 5, isFile: true, isDirectory: false },
    { name: 'binary.bin', size: 2, isFile: true, isDirectory: false },
    { name: 'bad-encoding.txt', size: 1, isFile: true, isDirectory: false }
  ]);
  host.client.remoteFiles.set('/safe/notes.txt', 'text');
  host.client.remoteFiles.set('/safe/.env', 'token');
  host.client.remoteFiles.set('/safe/binary.bin', Buffer.from([0, 1]));
  host.client.remoteFiles.set('/safe/bad-encoding.txt', Buffer.from([0xff]));
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/safe', await fs.realpath(workspaceRoot), sessionId);
  const request = (method, params = {}) => host.instance.handleAgentRequest({ method, params });

  assert.equal((await request('get_session')).allowedRoot, '/safe');
  const listing = await request('list_directory', { sessionId, path: '/' });
  assert.deepEqual(listing.entries.map((entry) => entry.path), ['/.env', '/bad-encoding.txt', '/binary.bin', '/notes.txt']);
  assert.equal((await request('read_file', { sessionId, path: '/notes.txt' })).text, 'text');
  await assert.rejects(request('list_directory', { sessionId, path: '/../private' }), /outside the granted remote root/i);
  await assert.rejects(request('list_directory', { sessionId: 'stale-session', path: '/' }), /session changed/i);
  await assert.rejects(request('read_file', { sessionId, path: '/.env' }), /blocked/i);
  await assert.rejects(request('read_file', { sessionId, path: '/binary.bin' }), /binary files/i);
  await assert.rejects(request('read_file', { sessionId, path: '/bad-encoding.txt' }), /valid utf-8/i);

  host.instance.revokeAgentAccess();
  await assert.rejects(request('list_directory', { sessionId, path: '/' }), /revoked/i);
});

test('agent rename confirms local changes and rejects unsafe requests', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  await fs.mkdir(path.join(root, 'nested'));
  const source = path.join(root, 'nested', 'old.txt');
  await fs.writeFile(source, 'content');
  await fs.writeFile(path.join(root, 'nested', 'taken.txt'), 'keep');
  await fs.writeFile(path.join(root, 'nested', '.env'), 'secret');
  await fs.symlink(source, path.join(root, 'nested', 'link'));
  host.instance.agentBridge = { dispose() {} };
  host.instance.agentSessionId = 'rename-test';
  host.instance.localAgentRoot = root;
  host.instance.localAgentGrantId = 'grant';
  const session = await host.instance.handleAgentRequest({ method: 'get_session', params: {} });
  assert.ok(session.capabilities.includes('rename'));
  let confirmed = true;
  const dialogs = [];
  host.instance.showMessageDialog = async (options) => { dialogs.push(options); return confirmed; };
  const rename = (file, newName, sessionId = 'rename-test') => host.instance.handleAgentRequest({ method: 'rename', params: { sessionId, pane: 'local', path: file, newName } });

  await assert.rejects(rename(path.join(root, '..', 'outside'), 'new'));
  await assert.rejects(rename(source, '../escape'));
  await assert.rejects(rename(path.join(root, 'nested', 'link'), 'new'));
  await assert.rejects(rename(path.join(root, 'nested', '.env'), 'new'));
  await assert.rejects(rename(source, '.env'));
  await assert.rejects(rename(source, 'taken.txt'));
  assert.equal(await fs.readFile(path.join(root, 'nested', 'taken.txt'), 'utf8'), 'keep');
  confirmed = false;
  await assert.rejects(rename(source, 'new.txt'));
  assert.equal(await fs.readFile(source, 'utf8'), 'content');
  confirmed = true;
  const result = await rename(source, 'new.txt');
  assert.deepEqual(result, { pane: 'local', path: path.join(root, 'nested', 'new.txt') });
  assert.equal(await fs.readFile(result.path, 'utf8'), 'content');
  assert.ok(dialogs.length >= 2);
  let release, started;
  const promptStarted = new Promise((resolve) => { started = resolve; });
  host.instance.showMessageDialog = () => { started(); return new Promise((resolve) => { release = resolve; }); };
  const pending = rename(result.path, 'again.txt');
  await promptStarted;
  host.instance.revokeAgentAccess();
  release(true);
  await assert.rejects(pending);
  assert.equal(await fs.readFile(result.path, 'utf8'), 'content');
});

test('agent rename confines remote changes to the granted root and requires confirmation', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'safe', size: 0, isFile: false, isDirectory: true }]);
  host.client.entries.set('/safe', [
    { name: 'old.txt', size: 4, isFile: true, isDirectory: false },
    { name: 'taken.txt', size: 4, isFile: true, isDirectory: false },
    { name: '.env', size: 6, isFile: true, isDirectory: false },
    { name: 'link', size: 0, isFile: true, isDirectory: false, isSymbolicLink: true }
  ]);
  host.client.remoteFiles.set('/safe/old.txt', 'text');
  host.client.remoteFiles.set('/safe/taken.txt', 'keep');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/safe', await fs.realpath(workspaceRoot), sessionId);
  let confirmed = true;
  let dialogs = 0;
  host.instance.showMessageDialog = async () => { dialogs++; return confirmed; };
  const rename = (file, newName) => host.instance.handleAgentRequest({ method: 'rename', params: { sessionId, pane: 'remote', path: file, newName } });
  await assert.rejects(rename('/../outside', 'new'));
  await assert.rejects(rename('/old.txt', '../escape'));
  await assert.rejects(rename('/link', 'new'));
  await assert.rejects(rename('/.env', 'new'));
  await assert.rejects(rename('/old.txt', '.env'));
  await assert.rejects(rename('/old.txt', 'taken.txt'));
  assert.equal(host.client.remoteFiles.get('/safe/taken.txt'), 'keep');
  confirmed = false;
  await assert.rejects(rename('/old.txt', 'new.txt'));
  assert.equal(host.client.remoteFiles.get('/safe/old.txt'), 'text');
  confirmed = true;
  const result = await rename('/old.txt', 'new.txt');
  assert.deepEqual(result, { pane: 'remote', path: '/new.txt' });
  assert.equal(host.client.remoteFiles.get('/safe/new.txt'), 'text');
  assert.ok(dialogs >= 2);
  host.instance.remoteAccessGranted = false;
  await assert.rejects(rename('/new.txt', 'again.txt'));
});

test('granting MCP access opens the panel if none is open', async (t) => {
  const host = await createPanel(t);
  CommanderPanel.current = undefined;
  let created = 0;
  vscodeMock.window.createWebviewPanel = () => {
    created++;
    queueMicrotask(() => host.instance.panel.webview.receive({ type: 'ready' }));
    return host.instance.panel;
  };
  t.after(() => { CommanderPanel.close(); delete vscodeMock.window.createWebviewPanel; });
  host.setWarning('Grant agent access');
  await CommanderPanel.enableAgentAccess(host.context);
  assert.equal(created, 1);
  const session = await CommanderPanel.current.handleAgentRequest({ method: 'get_session', params: {} });
  assert.equal(session.mcpAvailable, true);
  assert.equal(session.remoteConnected, false);
  assert.ok(session.capabilities.includes('list_local_directory'));
});

test('offline MCP grant authorizes both roots and FTP works after connecting', async (t) => {
  const host = await createPanel(t);
  host.instance.localPath = await fs.realpath(workspaceRoot);
  CommanderPanel.current = host.instance;
  host.setWarning('Grant agent access');
  await fs.writeFile(path.join(workspaceRoot, 'local.txt'), 'local text');
  await CommanderPanel.enableAgentAccess(host.context);
  const sessionId = host.instance.agentSessionId;
  const request = (method, params = {}) => host.instance.handleAgentRequest({ method, params: { sessionId, ...params } });
  let session = await request('get_session');
  assert.equal(session.mcpAvailable, true);
  assert.equal(session.remoteConnected, false);
  assert.equal(session.remoteAccessGranted, true);
  assert.ok(session.capabilities.includes('list_local_directory'));
  assert.equal(session.capabilities.includes('list_directory'), true);
  assert.equal(host.messages.some((message) => message.type === 'show-message' && message.title === 'Agent access granted'), false);
  assert.equal(host.messages.filter((message) => message.type === 'agent-access').at(-1).agentAccessActive, true);
  assert.match(host.warningCalls.at(-1)[0], /remote root '\/' on any server connected later/);
  assert.ok((await request('list_local_directory')).entries.some((entry) => entry.name === 'local.txt'));
  assert.equal((await request('read_local_file', { path: path.join(host.instance.localPath, 'local.txt') })).text, 'local text');
  await assert.rejects(request('list_directory', { path: '/' }), /disconnected/i);
  const bridge = host.instance.agentBridge;
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  session = await request('get_session');
  assert.equal(session.remoteConnected, true);
  assert.equal(session.remoteAccessGranted, true);
  assert.equal(host.instance.agentBridge, bridge);
  assert.deepEqual((await request('list_directory', { path: '/' })).entries, []);
  assert.ok((await request('list_local_directory')).entries.some((entry) => entry.name === 'local.txt'));
  await CommanderPanel.enableAgentAccess(host.context);
  assert.equal((await request('get_session')).remoteAccessGranted, true);
  assert.equal(host.messages.some((message) => message.type === 'show-message' && message.title === 'Agent access granted'), false);
  assert.equal(host.messages.filter((message) => message.type === 'agent-access').at(-1).agentAccessActive, true);
  assert.deepEqual((await request('list_directory', { path: '/' })).entries, []);
});

test('FTP disconnect and connection loss preserve both MCP grants', async (t) => {
  const host = await createPanel(t);
  host.instance.localPath = await fs.realpath(workspaceRoot);
  CommanderPanel.current = host.instance;
  host.setWarning('Grant agent access');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  await CommanderPanel.enableAgentAccess(host.context);
  const sessionId = host.instance.agentSessionId;
  const request = (method, params = {}) => host.instance.handleAgentRequest({ method, params: { sessionId, ...params } });
  const bridge = host.instance.agentBridge;
  assert.equal((await request('get_session')).remoteAccessGranted, true);
  await host.send({ type: 'disconnect' });
  assert.equal(host.instance.agentBridge, bridge);
  assert.equal((await request('get_session')).remoteConnected, false);
  assert.equal((await request('get_session')).remoteAccessGranted, true);
  await assert.rejects(request('list_remote_directory'), /disconnected/i);
  await request('list_local_directory');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  assert.deepEqual((await request('list_directory', { path: '/' })).entries, []);
  const currentBridge = host.instance.agentBridge;
  host.instance.markConnectionLost();
  assert.equal(host.instance.agentBridge, currentBridge);
  assert.equal((await request('get_session')).remoteConnected, false);
  assert.equal((await request('get_session')).remoteAccessGranted, true);
  await request('list_local_directory');
  CommanderPanel.revokeAgentAccess();
  await assert.rejects(request('get_session'), /revoked/i);
});

test('local MCP listing and basename selection respect root, entry type and UI acknowledgement', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  await fs.mkdir(path.join(root, 'pane'));
  const pane = path.join(root, 'pane');
  await fs.writeFile(path.join(pane, 'report.txt'), 'no punctuation here');
  await fs.writeFile(path.join(pane, 'plain'), 'content has a dot.');
  await fs.mkdir(path.join(pane, 'folder.name'));
  await fs.symlink(os.tmpdir(), path.join(pane, 'outside.link'), 'dir');
  host.instance.connected = true;
  host.instance.agentBridge = { dispose() {} };
  host.instance.agentSessionId = 'local-test';
  host.instance.localAgentRoot = root;
  host.instance.localAgentGrantId = 'grant';
  host.instance.localPath = pane;
  const request = (method, params = {}) => host.instance.handleAgentRequest({ method, params: { sessionId: 'local-test', ...params } });
  const listing = await request('list_local_directory');
  assert.deepEqual(listing.entries, [
    { name: 'folder.name', path: path.join('pane', 'folder.name'), type: 'directory' },
    { name: 'plain', path: path.join('pane', 'plain'), type: 'file' },
    { name: 'report.txt', path: path.join('pane', 'report.txt'), type: 'file' }
  ]);
  await assert.rejects(request('list_local_directory', { path: path.dirname(root) }), /outside the granted local root/i);
  await assert.rejects(request('list_local_directory', { path: path.join(pane, 'outside.link') }), /symbolic links/i);
  await assert.rejects(request('select_local_files', { path: path.dirname(root), nameContains: '.' }), /outside the granted local root/i);
  await assert.rejects(request('select_local_files', { names: ['../report.txt'] }), /basenames/i);
  const select = async (params, keep = () => true) => {
    const before = host.messages.length;
    const pending = request('select_local_files', params);
    let message;
    for (let i = 0; i < 100 && !message; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      message = host.messages.slice(before).find((item) => item.type === 'agent-ui');
    }
    assert.ok(message, 'selection was sent to the UI');
    await host.send({ type: 'agent-ui-result', requestId: message.requestId, success: true, selectedPaths: message.paths.filter(keep) });
    return { message, result: await pending };
  };
  const files = await select({ nameContains: '.' });
  assert.deepEqual(files.message.paths, [path.join(pane, 'report.txt')]);
  assert.deepEqual(files.result.selectedPaths, [path.join('pane', 'report.txt')]);
  assert.equal(files.result.count, 1);
  const withDirectories = await select({ nameContains: '.', includeDirectories: true });
  assert.deepEqual(withDirectories.result.selectedPaths, [path.join('pane', 'folder.name'), path.join('pane', 'report.txt')]);
  assert.equal(withDirectories.result.count, 2);
  const exact = await select({ names: ['report.txt', 'plain'] }, (item) => item.endsWith('plain'));
  assert.deepEqual(exact.result.selectedPaths, [path.join('pane', 'plain')]);
  assert.equal(exact.result.count, 1);
  assert.deepEqual(exact.result.unmatchedNames, ['report.txt']);
});

test('local MCP pane, bounded reads, directory search and navigation stay within the grant', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  const nested = path.join(root, 'parent', 'target-folder');
  await fs.mkdir(nested, { recursive: true });
  const source = path.join(root, 'parent', 'notes.txt');
  await fs.writeFile(source, 'first line\nsecond line\nthird line');
  await fs.writeFile(path.join(root, '.env'), 'secret');
  host.instance.agentBridge = { dispose() {} };
  host.instance.agentSessionId = 'local-operations-test';
  host.instance.localAgentRoot = root;
  host.instance.localAgentGrantId = 'grant';
  host.instance.localPath = root;
  const request = (method, params = {}) => host.instance.handleAgentRequest({ method, params: { sessionId: 'local-operations-test', ...params } });

  assert.deepEqual(await request('get_local_pane'), { path: root, revision: 0, root });
  const bounded = await request('read_local_file', { path: path.join('parent', 'notes.txt'), startLine: 2, maxLines: 1 });
  assert.deepEqual(bounded, { path: source, text: 'second line', startLine: 2, truncated: true, encoding: 'utf-8' });
  await assert.rejects(request('read_local_file', { path: path.join(root, '.env') }), /sensitive file is blocked/i);
  await assert.rejects(request('read_local_file', { path: path.resolve(root, '../outside.txt') }), /outside the granted local root/i);

  const found = await request('find_local_directories', { nameQuery: 'TARGET', maxDepth: 3 });
  assert.deepEqual(found.matches, [nested]);

  const before = host.messages.length;
  const pending = request('navigate_local', { path: nested });
  let message;
  for (let i = 0; i < 100 && !message; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    message = host.messages.slice(before).find((item) => item.type === 'agent-ui');
  }
  assert.ok(message, 'navigation was sent to the UI');
  assert.equal(message.action, 'navigate');
  assert.equal(message.path, nested);
  await host.send({ type: 'agent-ui-result', requestId: message.requestId, success: true, selectedPaths: [] });
  assert.deepEqual(await pending, { path: nested, revision: 1, selectedPaths: [] });
  assert.equal(host.instance.localPath, nested);
  await assert.rejects(request('navigate_local', { path: path.resolve(root, '../outside') }), /outside the granted local root/i);
  assert.equal(await fs.readFile(source, 'utf8'), 'first line\nsecond line\nthird line');
});

test('local MCP content search selects matching visible files and skips sensitive or binary files', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  const pane = path.join(root, 'pane');
  await fs.mkdir(pane);
  const matching = path.join(pane, 'matching.txt');
  await fs.writeFile(matching, 'The Magic phrase is here.');
  await fs.writeFile(path.join(pane, 'other.txt'), 'nothing to see');
  await fs.writeFile(path.join(pane, '.env'), 'Magic phrase secret');
  await fs.writeFile(path.join(pane, 'binary.bin'), Buffer.from('Magic phrase\0hidden'));
  host.instance.agentBridge = { dispose() {} };
  host.instance.agentSessionId = 'local-search-test';
  host.instance.localAgentRoot = root;
  host.instance.localAgentGrantId = 'grant';
  host.instance.localPath = pane;
  const request = (method, params = {}) => host.instance.handleAgentRequest({ method, params: { sessionId: 'local-search-test', ...params } });

  const before = host.messages.length;
  const pending = request('search_local_text_and_select', { text: 'magic phrase' });
  void pending.catch(() => undefined);
  let message;
  for (let i = 0; i < 100 && !message; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    message = host.messages.slice(before).find((item) => item.type === 'agent-ui');
  }
  assert.ok(message, 'matching files were sent to the UI for selection');
  assert.equal(message.action, 'select');
  assert.deepEqual(message.paths, [matching]);
  await host.send({ type: 'agent-ui-result', requestId: message.requestId, success: true, selectedPaths: message.paths });
  const result = await pending;
  assert.deepEqual(result.selectedPaths, [matching]);
  assert.equal(result.matchedCount, 1);
  assert.equal(result.skipped, 2);
  await assert.rejects(request('search_local_text_and_select', { text: '   ' }), /enter a search text/i);
});

test('remote MCP listing and basename selection respect root, entry type and UI acknowledgement', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'safe', size: 0, isFile: false, isDirectory: true }]);
  host.client.entries.set('/safe', [{ name: 'pane', size: 0, isFile: false, isDirectory: true }, { name: 'other', size: 0, isFile: false, isDirectory: true }]);
  host.client.entries.set('/safe/pane', [
    { name: 'folder.name', size: 0, isFile: false, isDirectory: true },
    { name: 'plain', size: 18, isFile: true, isDirectory: false },
    { name: 'report.txt', size: 19, isFile: true, isDirectory: false },
    { name: 'outside.link', size: 0, isFile: false, isDirectory: true, isSymbolicLink: true }
  ]);
  host.client.remoteFiles.set('/safe/pane/plain', 'content has a dot.');
  host.client.remoteFiles.set('/safe/pane/report.txt', 'no punctuation here');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/safe', await fs.realpath(workspaceRoot), sessionId);
  host.instance.remotePath = '/safe/pane';
  const request = (method, params = {}) => host.instance.handleAgentRequest({ method, params: { sessionId, ...params } });
  const listing = await request('list_remote_directory');
  assert.deepEqual(listing.entries, [
    { name: 'folder.name', path: '/pane/folder.name', type: 'directory' },
    { name: 'plain', path: '/pane/plain', type: 'file' },
    { name: 'report.txt', path: '/pane/report.txt', type: 'file' }
  ]);
  await assert.rejects(request('list_remote_directory', { path: '/../private' }), /outside the granted remote root/i);
  await assert.rejects(request('select_remote_files', { path: '/../private', nameContains: '.' }), /outside the granted remote root/i);
  await assert.rejects(request('select_remote_files', { path: '/other', nameContains: '.' }), /current remote folder/i);
  await assert.rejects(request('select_remote_files', { names: ['../report.txt'] }), /basenames/i);
  const select = async (params, keep = () => true, beforeAck = () => {}) => {
    const before = host.messages.length;
    const pending = request('select_remote_files', params);
    void pending.catch(() => undefined);
    let message;
    for (let i = 0; i < 100 && !message; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      message = host.messages.slice(before).find((item) => item.type === 'agent-ui');
    }
    assert.ok(message, 'selection was sent to the UI');
    assert.equal(message.pane, 'remote');
    beforeAck();
    await host.send({ type: 'agent-ui-result', requestId: message.requestId, success: true, selectedPaths: [...message.paths.filter(keep), '/outside/file.txt'] });
    return { message, result: await pending };
  };
  const files = await select({ nameContains: '.' });
  assert.deepEqual(files.message.paths, ['/safe/pane/report.txt']);
  assert.deepEqual(files.result.selectedPaths, ['/pane/report.txt']);
  assert.equal(files.result.count, 1);
  const withDirectories = await select({ nameContains: '.', includeDirectories: true });
  assert.deepEqual(withDirectories.result.selectedPaths, ['/pane/folder.name', '/pane/report.txt']);
  assert.equal(withDirectories.result.count, 2);
  const exact = await select({ names: ['report.txt', 'plain'] }, (item) => item.endsWith('/plain'));
  assert.deepEqual(exact.result.selectedPaths, ['/pane/plain']);
  assert.equal(exact.result.count, 1);
  assert.deepEqual(exact.result.unmatchedNames, ['report.txt']);
  await assert.rejects(select({ nameContains: '.' }, () => true, () => { host.instance.remoteRevision++; }), /remote pane changed/i);
  await assert.rejects(select({ nameContains: '.' }, () => true, () => { host.instance.connectionRevision++; }), /remote connection changed/i);
  assert.equal(host.client.operations.some((operation) => operation.startsWith('download:')), false);
});

test('remote MCP rejects an in-flight listing when the FTP connection changes', async (t) => {
  const host = await createPanel(t);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', await fs.realpath(workspaceRoot), sessionId);
  let release;
  host.client.listGate = new Promise((resolve) => { release = resolve; });
  const pending = host.instance.handleAgentRequest({ method: 'list_remote_directory', params: { sessionId } });
  for (let i = 0; i < 100 && !host.client.activeLists; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(host.client.activeLists, 1);
  host.instance.connectionRevision++;
  release();
  await assert.rejects(pending, /remote connection changed/i);
});

test('copy preparation reports phases and closes before transfer', async (t) => {
  const host = await createPanel(t);
  const source = path.join(workspaceRoot, 'report.txt');
  await fs.writeFile(source, 'content');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  await host.send({ type: 'copy', source: 'local', path: source });

  const updates = host.messages.filter((message) => message.type === 'copy-preparation');
  assert.ok(updates.some(({ preparation }) => preparation?.phase === 'Scanning files' && preparation.name === 'report.txt' && preparation.count === 1));
  assert.ok(updates.some(({ preparation }) => preparation?.phase === 'Checking destination' && preparation.count === 1 && preparation.total === 1));
  assert.equal(updates.at(-1).preparation, null);
  const firstTransfer = host.messages.findIndex((message) => message.type === 'copy-progress' && message.progress);
  assert.equal(host.messages[firstTransfer - 1].type, 'copy-preparation');
  assert.equal(host.messages[firstTransfer - 1].preparation, null);
});

test('copy preparation closes on scan failure', async (t) => {
  const host = await createPanel(t);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  await host.send({ type: 'copy', source: 'local', path: path.join(workspaceRoot, 'missing.txt') });
  const updates = host.messages.filter((message) => message.type === 'copy-preparation');
  assert.ok(updates.some(({ preparation }) => preparation?.phase === 'Scanning files'));
  assert.equal(updates.at(-1).preparation, null);
  assert.ok(host.messages.some((message) => message.type === 'error' && message.operation === 'copy'));
  assert.equal(host.messages.some((message) => message.type === 'copy-progress' && message.progress), false);
});

test('cancel-copy interrupts an active upload, cleans staging and leaves completed files alone', async (t) => {
  const host = await createPanel(t);
  const paths = ['first.txt', 'second.txt', 'third.txt'].map(name => path.join(workspaceRoot, name));
  for (const file of paths) await fs.writeFile(file, 'data');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  const upload = host.client.uploadFrom.bind(host.client);
  host.instance.client.connect = async () => { host.client.isClosed = false; return '/'; };
  host.client.uploadFrom = async (local, remote) => {
    await upload(local, remote);
    if (local !== paths[1]) return;
    void host.send({ type: 'cancel-copy', requestId: 'stale' });
    assert.equal(host.client.closed, false);
    void host.send({ type: 'cancel-copy', requestId: host.instance.copyProgress.transferId });
    assert.equal(host.client.closed, true);
    throw new Error('transfer interrupted');
  };
  await host.send({ type: 'copy', source: 'local', paths });
  assert.equal(host.client.remoteFiles.get('/first.txt'), 'data');
  assert.equal(host.client.remoteFiles.has('/second.txt'), false);
  assert.equal(host.client.remoteFiles.has('/third.txt'), false);
  assert.equal([...host.client.remoteFiles.keys()].some(name => name.endsWith('.uploading')), false);
  assert.ok(host.messages.some(m => m.transfer === 'Copy cancelled. 1 completed, 2 remaining.'));
  assert.equal(host.messages.some(m => m.type === 'error'), false);
});

test('local-to-FTP copy reports transfer and validation progress before completing', async (t) => {
  const host = await createPanel(t);
  const source = path.join(workspaceRoot, 'report.txt');
  const content = 'hello transfer';
  await fs.writeFile(source, content);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });

  await host.send({ type: 'copy', source: 'local', path: source });

  const progress = host.messages.filter((message) => message.type === 'copy-progress').map((message) => message.progress);
  assert.equal(host.client.remoteFiles.get('/report.txt'), content);
  assert.equal(progress[0].direction, 'upload');
  assert.equal(progress[0].total, Buffer.byteLength(content));
  assert.ok(progress.some((item) => item.phase === 'transfer' && item.transferred > 0));
  assert.ok(progress.some((item) => item.phase === 'verify' && item.verified === Buffer.byteLength(content)));
  assert.equal(progress.at(-1), null);
});

test('FTP-to-local copy reports progress and validates downloaded size before replacing the file', async (t) => {
  const host = await createPanel(t);
  const content = 'remote transfer';
  host.client.entries.set('/', [{ name: 'remote.txt', size: Buffer.byteLength(content), isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/remote.txt', content);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });

  await host.send({ type: 'copy', source: 'remote', path: '/remote.txt' });

  assert.equal(await fs.readFile(path.join(workspaceRoot, 'remote.txt'), 'utf8'), content);
  const progress = host.messages.filter((message) => message.type === 'copy-progress').map((message) => message.progress);
  assert.equal(progress[0].direction, 'download');
  assert.equal(progress[0].total, Buffer.byteLength(content));
  assert.ok(progress.some((item) => item.phase === 'verify' && item.verified === Buffer.byteLength(content)));
  assert.equal(progress.at(-1), null);
});

for (const source of ['local', 'remote']) {
  test(`manual ${source} copy skips identical conflicts and replaces different content`, async (t) => {
    const host = await createPanel(t);
    await fs.writeFile(path.join(workspaceRoot, 'same.txt'), 'same');
    await fs.writeFile(path.join(workspaceRoot, 'different.txt'), 'local');
    host.client.entries.set('/', [
      { name: 'same.txt', size: 4, isFile: true, isDirectory: false },
      { name: 'different.txt', size: 6, isFile: true, isDirectory: false }
    ]);
    host.client.remoteFiles.set('/same.txt', 'same');
    host.client.remoteFiles.set('/different.txt', 'remote');
    await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
    host.setWarning('Skip identical');
    const stagedDownloads = [];
    const download = host.client.downloadTo.bind(host.client);
    host.client.downloadTo = async (target, remote) => { if (typeof target === 'string') stagedDownloads.push(remote); return download(target, remote); };
    const selected = source === 'local' ? ['same.txt', 'different.txt'].map((name) => path.join(workspaceRoot, name)) : ['/same.txt', '/different.txt'];
    await host.send({ type: 'copy', source, paths: selected });
    assert.ok(host.messages.some((m) => m.type === 'show-message' && m.skipLabel === 'Skip identical'));
    const progress = host.messages.filter(m => m.type === 'copy-progress' && m.progress).map(m => m.progress);
    assert.equal(progress[0].totalItems, 2);
    assert.equal(progress[0].copiedItems, 1);
    assert.equal(progress.at(-1).copiedItems, 2);
    assert.equal(host.messages.some((m) => m.type === 'error' && m.operation === 'copy'), false);
    if (source === 'local') {
      assert.equal(host.client.remoteFiles.get('/same.txt'), 'same');
      assert.equal(host.client.remoteFiles.get('/different.txt'), 'local');
      assert.equal(host.client.operations.filter((op) => op.startsWith('upload:')).length, 1);
    } else {
      assert.equal(await fs.readFile(path.join(workspaceRoot, 'same.txt'), 'utf8'), 'same');
      assert.equal(await fs.readFile(path.join(workspaceRoot, 'different.txt'), 'utf8'), 'remote');
      assert.deepEqual(stagedDownloads, ['/different.txt']);
    }
  });

  test(`manual ${source} copy completes when all conflicts are identical`, async (t) => {
    const host = await createPanel(t);
    await fs.writeFile(path.join(workspaceRoot, 'same.txt'), 'same');
    host.client.entries.set('/', [{ name: 'same.txt', size: 4, isFile: true, isDirectory: false }]);
    host.client.remoteFiles.set('/same.txt', 'same');
    await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
    host.setWarning('Skip identical');
    let stagedDownloads = 0;
    const download = host.client.downloadTo.bind(host.client);
    host.client.downloadTo = async (target, remote) => { if (typeof target === 'string') stagedDownloads++; return download(target, remote); };
    await host.send({ type: 'copy', source, path: source === 'local' ? path.join(workspaceRoot, 'same.txt') : '/same.txt' });
    assert.equal(host.client.operations.filter((op) => op.startsWith('upload:')).length, 0);
    assert.equal(stagedDownloads, 0);
    assert.equal(host.messages.some((m) => m.type === 'error' && m.operation === 'copy'), false);
    assert.ok(host.messages.some((m) => typeof m.transfer === 'string' && /skip/i.test(m.transfer)));
  });

  test(`manual ${source} skip uses name and size even when bytes differ`, async (t) => {
    const host = await createPanel(t);
    const local = path.join(workspaceRoot, 'same-size.txt');
    await fs.writeFile(local, 'local!');
    host.client.entries.set('/', [{ name: 'same-size.txt', size: 6, isFile: true, isDirectory: false }]);
    host.client.remoteFiles.set('/same-size.txt', 'remote');
    await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
    host.setWarning('Skip identical');
    await host.send({ type: 'copy', source, path: source === 'local' ? local : '/same-size.txt' });
    assert.equal(await fs.readFile(local, 'utf8'), 'local!');
    assert.equal(host.client.remoteFiles.get('/same-size.txt'), 'remote');
    assert.ok(host.messages.some((m) => /Skipped 1 identical file/.test(m.transfer ?? '')));
  });
}

test('manual copy queries remote file size when listing omits it', async (t) => {
  const host = await createPanel(t);
  const local = path.join(workspaceRoot, 'report.txt');
  await fs.writeFile(local, 'local');
  host.client.entries.set('/', [{ name: 'report.txt', isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/report.txt', 'remote');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  const size = host.client.size.bind(host.client);
  const sizeRequests = [];
  host.client.size = async (target) => { sizeRequests.push(target); return size(target); };
  host.setWarning('Skip identical');
  await host.send({ type: 'copy', source: 'remote', path: '/report.txt' });
  assert.ok(sizeRequests.includes('/report.txt'));
  assert.equal(await fs.readFile(local, 'utf8'), 'remote');
  assert.ok(host.messages.some((m) => /Skipped 0 identical files/.test(m.transfer ?? '')));
  assert.equal(host.messages.some((m) => m.type === 'error' && m.operation === 'copy'), false);
});

for (const action of ['retry', 'cancel']) {
  test(`manual download ${action}s after a disconnected transfer`, async (t) => {
    const host = await createPanel(t);
    host.client.entries.set('/', [{ name: 'remote.txt', size: 6, isFile: true, isDirectory: false }]);
    host.client.remoteFiles.set('/remote.txt', 'remote');
    const profile = { host: 'ftp.example', username: 'u', protocol: 'ftps' };
    await host.send({ type: 'connect', profile, password: 'stored-secret' });
    host.setRecoveryAction(action);
    let attempts = 0;
    const download = host.client.downloadTo.bind(host.client);
    host.client.downloadTo = async (target, remote) => {
      if (typeof target === 'string' && ++attempts === 1) {
        host.client.isClosed = true;
        const error = new Error('simulated socket reset'); error.code = 'ECONNRESET'; throw error;
      }
      return download(target, remote);
    };
    const reconnects = [];
    host.instance.client.connect = async (currentProfile, password) => {
      reconnects.push({ currentProfile, password }); host.client.isClosed = false; return '/';
    };
    await host.send({ type: 'copy', source: 'remote', path: '/remote.txt' });
    assert.ok(host.messages.some((m) => m.type === 'copy-progress' && m.progress?.recovery?.retryLabel));
    if (action === 'retry') {
      assert.equal(await fs.readFile(path.join(workspaceRoot, 'remote.txt'), 'utf8'), 'remote');
      assert.equal(attempts, 2);
      assert.equal(reconnects.length, 1);
      assert.equal(reconnects[0].currentProfile.host, profile.host);
      assert.equal(reconnects[0].password, 'stored-secret');
    } else {
      await assert.rejects(fs.access(path.join(workspaceRoot, 'remote.txt')), { code: 'ENOENT' });
      assert.equal(attempts, 1);
    }
    assert.equal(host.messages.filter((m) => m.type === 'copy-progress').at(-1).progress, null);
  });
}

test('manual upload recovers from a TLS control socket failure without repeating completed files', async (t) => {
  const host = await createPanel(t);
  const a = path.join(workspaceRoot, 'a.txt');
  const b = path.join(workspaceRoot, 'b.txt');
  await fs.writeFile(a, 'first');
  await fs.writeFile(b, 'second');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u', protocol: 'ftps' }, password: 'stored-secret' });
  host.setRecoveryAction('retry');
  const upload = host.client.uploadFrom.bind(host.client);
  const attempts = [];
  host.client.uploadFrom = async (local, remote) => {
    attempts.push(path.basename(local));
    if (local === b && attempts.filter((name) => name === 'b.txt').length === 1) {
      host.client.isClosed = true;
      const error = new Error('wrong version number'); error.code = 'ERR_SSL_WRONG_VERSION_NUMBER'; throw error;
    }
    return upload(local, remote);
  };
  let reconnects = 0;
  host.instance.client.connect = async (_profile, password) => {
    assert.equal(password, 'stored-secret'); reconnects++; host.client.isClosed = false; return '/';
  };
  await host.send({ type: 'copy', source: 'local', paths: [a, b] });
  assert.equal(host.client.remoteFiles.get('/a.txt'), 'first');
  assert.equal(host.client.remoteFiles.get('/b.txt'), 'second');
  assert.deepEqual(attempts, ['a.txt', 'b.txt', 'b.txt']);
  assert.equal(reconnects, 1);
  assert.equal(host.messages.some((m) => m.type === 'error' && m.operation === 'copy'), false);
});

test('manual download offers retry after reconnect attempts are exhausted', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'remote.txt', size: 6, isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/remote.txt', 'remote');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'stored-secret' });
  host.setRecoveryAction('retry');
  const download = host.client.downloadTo.bind(host.client);
  let first = true;
  host.client.downloadTo = async (target, remote) => {
    if (first && typeof target === 'string') { first = false; const error = new Error('reset'); error.code = 'ECONNRESET'; throw error; }
    return download(target, remote);
  };
  let attempts = 0;
  host.instance.client.connect = async () => {
    if (++attempts <= 5) { const error = new Error('offline'); error.code = 'ECONNREFUSED'; throw error; }
    host.client.isClosed = false; return '/';
  };
  await host.send({ type: 'copy', source: 'remote', path: '/remote.txt' });
  assert.ok(host.messages.some((m) => m.progress?.recovery?.retryLabel === 'Retry' && /5 attempts/.test(m.progress.recovery.message)));
  assert.equal(attempts, 6);
  assert.equal(await fs.readFile(path.join(workspaceRoot, 'remote.txt'), 'utf8'), 'remote');
});

for (const stage of ['Sign-in failed', 'Folder refresh failed', 'Transfer interrupted']) {
  test(`copy recovery reports ${stage} after exhaustion and restores the original folder before resuming`, async (t) => {
    const host = await createPanel(t);
    const folder = '/original';
    host.client.entries.set('/', [{ name: 'original', size: 0, isFile: false, isDirectory: true }]);
    host.client.entries.set(folder, [{ name: 'remote.txt', size: 6, isFile: true, isDirectory: false }]);
    host.client.remoteFiles.set('/original/remote.txt', 'remote');
    await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'stored-secret' });
    host.instance.remotePath = folder;
    host.setRecoveryAction('retry');
    const list = host.instance.client.list.bind(host.instance.client);
    const download = host.client.downloadTo.bind(host.client);
    let interrupted = false, connectAttempts = 0, folderFailures = 0, transferFailures = 0, folderRestored = false;
    host.instance.client.connect = async (_profile, password) => {
      assert.equal(password, 'stored-secret');
      connectAttempts++;
      if (stage === 'Sign-in failed' && connectAttempts <= 5) {
        const error = new Error('simulated sign-in failure'); error.code = 'ECONNREFUSED'; throw error;
      }
      host.client.isClosed = false;
      return '/';
    };
    host.instance.client.list = async (directory) => {
      if (interrupted && directory === folder) {
        if (stage === 'Folder refresh failed' && folderFailures++ < 5) {
          assert.equal(host.instance.connected, false);
          const error = new Error('simulated folder failure'); error.code = 'ECONNRESET'; throw error;
        }
        folderRestored = true;
      }
      return list(directory);
    };
    host.client.downloadTo = async (target, remote) => {
      if (!interrupted || (stage === 'Transfer interrupted' && transferFailures < 6)) {
        interrupted = true;
        transferFailures++;
        folderRestored = false;
        const error = new Error('simulated transfer interruption'); error.code = 'ECONNRESET'; throw error;
      }
      assert.equal(folderRestored, true);
      assert.equal(host.instance.connected, true);
      assert.ok(host.messages.some((m) => m.type === 'data' && m.connected === true && m.remotePath === folder));
      return download(target, remote);
    };
    await host.send({ type: 'copy', source: 'remote', path: '/original/remote.txt' });
    const exhausted = host.messages.find((m) => m.progress?.recovery?.retryLabel === 'Retry' && m.progress.recovery.message.includes(stage));
    assert.ok(exhausted, `missing exhausted recovery message for ${stage}`);
    assert.ok(host.messages.some((m) => m.progress?.recovery?.retryLabel === 'Retry'));
    assert.equal(await fs.readFile(path.join(workspaceRoot, 'remote.txt'), 'utf8'), 'remote');
    assert.equal(host.messages.some((m) => m.type === 'error' && m.operation === 'copy'), false);
  });
}

test('copy recovery reconnects after its actual initial countdown', async () => {
  const { CopyRecovery } = require('../out/copyRecovery.js');
  const statuses = [];
  let reconnects = 0;
  let attempts = 0;
  const recovery = new CopyRecovery(() => {}, async () => { reconnects++; }, (status) => { if (status) statuses.push(status); });
  const started = Date.now();
  const result = await recovery.run(async () => {
    if (++attempts === 1) { const error = new Error('reset'); error.code = 'ECONNRESET'; throw error; }
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(reconnects, 1);
  assert.ok(Date.now() - started >= 1800);
  assert.ok(statuses.some((status) => /Reconnecting in 2 s/.test(status.message)));
  assert.ok(statuses.some((status) => /Reconnecting in 1 s/.test(status.message)));
});

test('manual download does not retry a non-connection error', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'remote.txt', size: 6, isFile: true, isDirectory: false }]);
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  let attempts = 0;
  host.client.downloadTo = async () => { attempts++; const error = new Error('permission denied'); error.code = 'EACCES'; throw error; };
  await host.send({ type: 'copy', source: 'remote', path: '/remote.txt' });
  assert.equal(attempts, 1);
  assert.ok(host.messages.some((m) => m.type === 'error' && m.operation === 'copy' && /permission denied/.test(m.error)));
  assert.equal(host.messages.some((m) => m.progress?.recovery), false);
});

test('manual upload recognizes a committed rename when its reply is lost', async (t) => {
  const host = await createPanel(t);
  const local = path.join(workspaceRoot, 'a.txt');
  await fs.writeFile(local, 'first');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  host.setRecoveryAction('retry');
  const rename = host.client.rename.bind(host.client);
  let calls = 0;
  host.client.rename = async (from, to) => {
    calls++;
    await rename(from, to);
    const error = new Error('reply lost'); error.code = 'ECONNRESET'; throw error;
  };
  host.instance.client.connect = async () => { host.client.isClosed = false; return '/'; };
  await host.send({ type: 'copy', source: 'local', path: local });
  assert.equal(calls, 1);
  assert.equal(host.client.remoteFiles.get('/a.txt'), 'first');
  assert.equal(host.messages.some((m) => m.type === 'error' && m.operation === 'copy'), false);
});

test('upload size validation failure preserves the existing remote file', async (t) => {
  const host = await createPanel(t);
  const source = path.join(workspaceRoot, 'report.txt');
  await fs.writeFile(source, 'new content');
  host.client.entries.set('/', [{ name: 'report.txt', size: 3, isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/report.txt', 'old');
  host.client.sizeAdjustment = 1;
  nextWarning = 'Replace all';
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });

  await host.send({ type: 'copy', source: 'local', path: source });

  assert.equal(host.client.remoteFiles.get('/report.txt'), 'old');
  assert.ok(host.messages.some((message) => message.type === 'error' && /Upload validation failed/.test(message.error)));
  assert.equal(host.client.progressHandler, undefined);
});

test('download size validation failure preserves the existing local file', async (t) => {
  const host = await createPanel(t);
  const target = path.join(workspaceRoot, 'remote.txt');
  await fs.writeFile(target, 'local original');
  host.client.entries.set('/', [{ name: 'remote.txt', size: 15, isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/remote.txt', 'short');
  nextWarning = 'Replace all';
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });

  await host.send({ type: 'copy', source: 'remote', path: '/remote.txt' });

  assert.equal(await fs.readFile(target, 'utf8'), 'local original');
  assert.ok(host.messages.some((message) => message.type === 'error' && /Download validation failed/.test(message.error)));
  assert.equal(host.client.progressHandler, undefined);
});

test('multi-selection uploads files and nested folders recursively and merges destination folders', async (t) => {
  const host = await createPanel(t);
  await fs.writeFile(path.join(workspaceRoot, 'root.txt'), 'root file');
  await fs.mkdir(path.join(workspaceRoot, 'bundle', 'nested'), { recursive: true });
  await fs.writeFile(path.join(workspaceRoot, 'bundle', 'one.txt'), 'first');
  await fs.writeFile(path.join(workspaceRoot, 'bundle', 'nested', 'two.txt'), 'second');
  host.client.entries.set('/', [{ name: 'bundle', size: 0, isFile: false, isDirectory: true, isSymbolicLink: false }]);
  host.client.entries.set('/bundle', [
    { name: 'nested', size: 0, isFile: false, isDirectory: true, isSymbolicLink: false },
    { name: 'one.txt', size: 3, isFile: true, isDirectory: false, isSymbolicLink: false }
  ]);
  host.client.entries.set('/bundle/nested', []);
  host.client.remoteFiles.set('/bundle/one.txt', 'old');
  nextWarning = 'Replace all';
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });

  await host.send({ type: 'copy', source: 'local', paths: [path.join(workspaceRoot, 'root.txt'), path.join(workspaceRoot, 'bundle')] });

  assert.equal(host.client.remoteFiles.get('/root.txt'), 'root file');
  assert.equal(host.client.remoteFiles.get('/bundle/one.txt'), 'first');
  assert.equal(host.client.remoteFiles.get('/bundle/nested/two.txt'), 'second');
  assert.equal(host.client.remoteFiles.get('/bundle/one.txt'), 'first');
  assert.match(host.warningCalls[0][0], /1 existing file/);
  const progress = host.messages.filter((message) => message.type === 'copy-progress').map((message) => message.progress).filter(Boolean).at(-1);
  assert.equal(progress.totalItems, 5);
  assert.equal(progress.copiedItems, 5);
  assert.equal(progress.verifiedItems, 5);
});

test('multi-selection downloads remote folders recursively and asks once before file replacements', async (t) => {
  const host = await createPanel(t);
  await fs.mkdir(path.join(workspaceRoot, 'bundle', 'nested'), { recursive: true });
  await fs.writeFile(path.join(workspaceRoot, 'bundle', 'nested', 'one.txt'), 'local old');
  const remoteEntries = new Map([
    ['/', [
      { name: 'bundle', size: 0, isFile: false, isDirectory: true, isSymbolicLink: false },
      { name: 'top.txt', size: 3, isFile: true, isDirectory: false, isSymbolicLink: false }
    ]],
    ['/bundle', [{ name: 'nested', size: 0, isFile: false, isDirectory: true, isSymbolicLink: false }]],
    ['/bundle/nested', [
      { name: 'one.txt', size: 5, isFile: true, isDirectory: false, isSymbolicLink: false },
      { name: 'two.txt', size: 6, isFile: true, isDirectory: false, isSymbolicLink: false }
    ]]
  ]);
  for (const [directory, entries] of remoteEntries) host.client.entries.set(directory, entries);
  host.client.remoteFiles.set('/top.txt', 'top');
  host.client.remoteFiles.set('/bundle/nested/one.txt', 'first');
  host.client.remoteFiles.set('/bundle/nested/two.txt', 'second');
  nextWarning = 'Replace all';
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });

  await host.send({ type: 'copy', source: 'remote', paths: ['/bundle', '/top.txt'] });

  assert.equal(await fs.readFile(path.join(workspaceRoot, 'bundle', 'nested', 'one.txt'), 'utf8'), 'first');
  assert.equal(await fs.readFile(path.join(workspaceRoot, 'bundle', 'nested', 'two.txt'), 'utf8'), 'second');
  assert.equal(await fs.readFile(path.join(workspaceRoot, 'top.txt'), 'utf8'), 'top');
  assert.match(host.warningCalls[0][0], /1 existing file/);
  const progress = host.messages.filter((message) => message.type === 'copy-progress').map((message) => message.progress).filter(Boolean).at(-1);
  assert.equal(progress.totalItems, 5);
  assert.equal(progress.copiedItems, 5);
  assert.equal(progress.verifiedItems, 5);
});

test('local deletion confirms a batch, moves files and folders to Trash, and removes folder contents', async (t) => {
  const host = await createPanel(t);
  const file = path.join(workspaceRoot, 'notes.txt');
  const folder = path.join(workspaceRoot, 'folder');
  await fs.writeFile(file, 'notes');
  await fs.mkdir(path.join(folder, 'nested'), { recursive: true });
  await fs.writeFile(path.join(folder, 'nested', 'data.txt'), 'data');
  nextWarning = 'Delete';

  await host.send({ type: 'delete', pane: 'local', paths: [file, folder] });

  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  await assert.rejects(fs.access(folder), { code: 'ENOENT' });
  assert.deepEqual(host.localDeleteCalls.map((call) => call.options), [
    { recursive: false, useTrash: true },
    { recursive: true, useTrash: true }
  ]);
  assert.match(host.warningCalls[0][0], /Delete 2 selected items from local folder/);
  assert.match(host.warningCalls[0][0], /notes\.txt/);
  assert.match(host.warningCalls[0][0], /folder\//);
  assert.equal(host.warningCalls[0][1].modal, true);
  assert.equal(host.warningCalls[0][2], 'Delete');
  assert.ok(host.messages.some((message) => message.transfer === 'Deleted 2 items from local folder.'));
});

test('cancelling the local delete confirmation leaves every selected item intact', async (t) => {
  const host = await createPanel(t);
  const file = path.join(workspaceRoot, 'keep.txt');
  await fs.writeFile(file, 'keep');
  nextWarning = undefined;

  await host.send({ type: 'delete', pane: 'local', paths: [file] });

  assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  assert.deepEqual(host.localDeleteCalls, []);
  assert.ok(host.messages.some((message) => message.transfer === 'Deletion cancelled.'));
});

test('local deletion validates the whole batch before prompting or deleting', async (t) => {
  const host = await createPanel(t);
  const file = path.join(workspaceRoot, 'keep.txt');
  await fs.writeFile(file, 'keep');

  await host.send({ type: 'delete', pane: 'local', paths: [file, path.join(workspaceRoot, '..', 'outside.txt')] });

  assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  assert.deepEqual(host.localDeleteCalls, []);
  assert.deepEqual(host.warningCalls, []);
  assert.ok(host.messages.some((message) => message.type === 'error' && /directly inside/.test(message.error)));
});

test('deleting a local folder symlink unlinks it without traversing its external target', async (t) => {
  const host = await createPanel(t);
  const external = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-ftp-outside-'));
  t.after(() => fs.rm(external, { recursive: true, force: true }));
  const outsideFile = path.join(external, 'keep.txt');
  const link = path.join(workspaceRoot, 'external-folder');
  await fs.writeFile(outsideFile, 'safe');
  try {
    await fs.symlink(external, link, 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('Symlinks are unavailable on this filesystem.');
    throw error;
  }
  nextWarning = 'Delete';

  await host.send({ type: 'delete', pane: 'local', paths: [link] });

  await assert.rejects(fs.lstat(link), { code: 'ENOENT' });
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'safe');
  assert.deepEqual(host.localDeleteCalls[0].options, { recursive: false, useTrash: true });
});

test('FTP deletion confirms and removes files and folders recursively', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [
    { name: 'notes.txt', size: 5, isFile: true, isDirectory: false, isSymbolicLink: false },
    { name: 'folder', size: 0, isFile: false, isDirectory: true, isSymbolicLink: false }
  ]);
  host.client.entries.set('/folder', [
    { name: 'nested.txt', size: 4, isFile: true, isDirectory: false, isSymbolicLink: false }
  ]);
  host.client.remoteFiles.set('/notes.txt', 'notes');
  host.client.remoteFiles.set('/folder/nested.txt', 'data');
  nextWarning = 'Delete';
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });

  await host.send({ type: 'delete', pane: 'remote', paths: ['/notes.txt', '/folder'] });

  assert.ok(host.client.operations.includes('remove:/notes.txt'));
  assert.ok(host.client.operations.includes('removeEmptyDir:/folder'));
  assert.equal(host.client.remoteFiles.has('/notes.txt'), false);
  assert.equal(host.client.remoteFiles.has('/folder/nested.txt'), false);
  assert.match(host.warningCalls[0][0], /FTPS folders and all their contents will be permanently deleted/);
  assert.ok(host.messages.some((message) => message.transfer === 'Deleted 2 items from FTPS folder.'));
});

test('FTP deletion reports an error when the server leaves the folder in place', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'folder', isDirectory: true }]);
  host.client.entries.set('/folder', []);
  nextWarning = 'Delete';
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  host.client.removeEmptyDir = async (target) => { host.client.operations.push(`removeEmptyDir:${target}`); };

  await host.send({ type: 'delete', pane: 'remote', paths: ['/folder'] });

  assert.ok(host.messages.some((message) => message.type === 'error' && message.operation === 'delete'));
  assert.ok(!host.messages.some((message) => /^Deleted /.test(message.transfer ?? '')));
  assert.equal(host.client.operations.filter((operation) => operation === 'removeEmptyDir:/folder').length, 1);
  assert.ok(host.client.entries.get('/').some((entry) => entry.name === 'folder'));
});

test('FTP deletion reports an error when verification of the parent listing fails', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'folder', isDirectory: true }]);
  host.client.entries.set('/folder', []);
  nextWarning = 'Delete';
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  const list = host.client.list.bind(host.client);
  const removeEmptyDir = host.client.removeEmptyDir.bind(host.client);
  let removed = false;
  host.client.removeEmptyDir = async (target) => { await removeEmptyDir(target); removed = true; };
  host.client.list = async (directory) => {
    if (removed && directory === '/') throw new Error('simulated verification failure');
    return list(directory);
  };

  await host.send({ type: 'delete', pane: 'remote', paths: ['/folder'] });

  assert.ok(host.messages.some((message) => message.type === 'error' && message.operation === 'delete'));
  assert.ok(!host.messages.some((message) => /^Deleted /.test(message.transfer ?? '')));
  assert.equal(host.client.operations.filter((operation) => operation === 'removeEmptyDir:/folder').length, 1);
});

test('FTP folder deletion rejects unsafe children and never follows nested links', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [{ name: 'folder', isDirectory: true }]);
  host.client.entries.set('/folder', [{ name: '../keep.txt', isFile: true }]);
  host.client.remoteFiles.set('/keep.txt', 'safe');
  nextWarning = 'Delete';
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  await host.send({ type: 'delete', pane: 'remote', paths: ['/folder'] });
  assert.ok(host.messages.some((message) => message.operation === 'delete' && /invalid name/.test(message.error)));
  assert.equal(host.client.remoteFiles.get('/keep.txt'), 'safe');
  host.client.entries.set('/folder', [{ name: 'link', isDirectory: true, isSymbolicLink: true }]);
  await host.send({ type: 'delete', pane: 'remote', paths: ['/folder'] });
  assert.ok(host.client.operations.includes('remove:/folder/link'));
  assert.ok(!host.client.operations.includes('list:/folder/link'));
});

test('FTP directory symlinks use file removal instead of recursive directory deletion', async (t) => {
  const host = await createPanel(t);
  host.client.entries.set('/', [
    { name: 'link', size: 0, isFile: false, isDirectory: true, isSymbolicLink: true }
  ]);
  nextWarning = 'Delete';
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });

  await host.send({ type: 'delete', pane: 'remote', paths: ['/link'] });

  assert.ok(host.client.operations.includes('remove:/link'));
  assert.equal(host.client.operations.includes('removeEmptyDir:/link'), false);
});

test('FTP deletion rejects disconnected, root, stale, and outside selections', async (t) => {
  const host = await createPanel(t);
  await host.send({ type: 'delete', pane: 'remote', paths: ['/file.txt'] });
  assert.ok(host.messages.some((message) => message.type === 'error' && /Connect to a server/.test(message.error)));
  assert.deepEqual(host.warningCalls, []);

  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  await host.send({ type: 'delete', pane: 'remote', paths: ['/'] });
  await host.send({ type: 'delete', pane: 'remote', paths: ['/parent/file.txt'] });
  assert.deepEqual(host.warningCalls, []);
  assert.equal(host.client.operations.some((operation) => operation.startsWith('remove')), false);
});

test('duplicate delete paths are confirmed and deleted once', async (t) => {
  const host = await createPanel(t);
  const file = path.join(workspaceRoot, 'once.txt');
  await fs.writeFile(file, 'one');
  nextWarning = 'Delete';

  await host.send({ type: 'delete', pane: 'local', paths: [file, file] });

  assert.equal(host.warningCalls.length, 1);
  assert.equal(host.localDeleteCalls.length, 1);
});

test('a partial local batch failure reports completed items and refreshes the listing', async (t) => {
  const host = await createPanel(t);
  const first = path.join(workspaceRoot, 'first.txt');
  const second = path.join(workspaceRoot, 'second.txt');
  await fs.writeFile(first, '1');
  await fs.writeFile(second, '2');
  deleteFailurePath = second;
  nextWarning = 'Delete';

  await host.send({ type: 'delete', pane: 'local', paths: [first, second] });

  await assert.rejects(fs.access(first), { code: 'ENOENT' });
  assert.equal(await fs.readFile(second, 'utf8'), '2');
  const error = host.messages.find((message) => message.type === 'error' && message.error.includes('Deleted 1 of 2'));
  assert.ok(error);
  const latestLocalListing = host.messages.filter((message) => message.localEntries).at(-1);
  assert.deepEqual(latestLocalListing.localEntries.map((entry) => entry.name), ['second.txt']);
});

test('disposing while delete confirmation is open prevents the deletion', async (t) => {
  const host = await createPanel(t);
  const file = path.join(workspaceRoot, 'keep.txt');
  await fs.writeFile(file, 'keep');
  let resolveWarning;
  let markPrompted;
  const prompted = new Promise((resolve) => { markPrompted = resolve; });
  nextWarning = new Promise((resolve) => { resolveWarning = resolve; });
  warningStarted = markPrompted;
  const sending = host.send({ type: 'delete', pane: 'local', paths: [file] });
  await prompted;
  host.dispose();
  resolveWarning('Delete');
  await sending;

  assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  assert.deepEqual(host.localDeleteCalls, []);
});

test('disposing after the first local delete prevents later items in the batch', async (t) => {
  const host = await createPanel(t);
  const first = path.join(workspaceRoot, 'first.txt');
  const second = path.join(workspaceRoot, 'second.txt');
  await fs.writeFile(first, 'first');
  await fs.writeFile(second, 'second');
  let releaseDelete;
  let markDeleteStarted;
  const deleteStarted = new Promise((resolve) => { markDeleteStarted = resolve; });
  localDeleteStarted = markDeleteStarted;
  localDeleteGate = new Promise((resolve) => { releaseDelete = resolve; });
  nextWarning = 'Delete';

  const sending = host.send({ type: 'delete', pane: 'local', paths: [first, second] });
  await deleteStarted;
  host.dispose();
  releaseDelete();
  await sending;

  await assert.rejects(fs.access(first), { code: 'ENOENT' });
  assert.equal(await fs.readFile(second, 'utf8'), 'second');
  assert.deepEqual(host.localDeleteCalls.map((call) => call.path), [first]);
});

test('first SFTP trust prompt offers cancellation', async (t) => {
  const host = await createPanel(t);
  host.setWarning('Cancel');
  assert.equal(await host.instance.confirmSftpHostKey('Test fingerprint', false), undefined);
  assert.equal(host.messages.at(-1).cancelLabel, 'Cancel');
});

test('lost dialogs cancel safely on hide, reload and delivery failure', { timeout: 3000 }, async (t) => {
  const host = await createPanel(t);
  const panel = host.instance.panel;
  host.setWarning(new Promise(() => {}));
  const prompt = () => host.instance.showMessageDialog({ title: 'Confirm', message: 'test' });
  const first = host.instance.enqueue(prompt);
  await new Promise((resolve) => setImmediate(resolve));
  panel.webview.receive({ type: 'ready' });
  assert.equal(await first, false);
  await host.instance.enqueue(async () => {});
  const second = prompt();
  panel.visible = false;
  panel.viewChanged();
  assert.equal(await second, false);
  assert.equal(await prompt(), false);
  panel.visible = true;
  await host.send({ type: 'ready' });
  panel.webview.postMessage = async () => false;
  assert.equal(await prompt(), false);
  panel.webview.postMessage = async () => { throw new Error('disposed'); };
  assert.equal(await prompt(), false);
  assert.equal(host.instance.messageDialogRequests.size, 0);
});

test('MCP acknowledgement bypasses the operation queue', { timeout: 2000 }, async (t) => {
  const host = await createPanel(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const blocked = host.instance.enqueue(() => gate);
  try {
    const reply = host.instance.requestAgentUi({ action: 'navigate' });
    const { requestId } = host.messages.at(-1);
    host.instance.panel.webview.receive({ type: 'agent-ui-result', requestId, success: true });
    assert.equal((await reply).success, true);
  } finally { release(); await blocked; }
});

test('remote preview rejects advertised and streamed sizes beyond 5 MiB', async (t) => {
  const host = await createPanel(t);
  const entry = { name: 'large.txt', size: 5 * 1024 * 1024 + 1, isFile: true };
  host.client.entries.set('/', [entry]);
  host.client.remoteFiles.set('/large.txt', Buffer.alloc(entry.size));
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  const view = { type: 'open-file', pane: 'remote', path: '/large.txt' };
  await host.send(view);
  assert.ok(!host.client.operations.includes('download:/large.txt'));
  entry.size = 0;
  await host.send(view);
  assert.ok(host.client.operations.includes('download:/large.txt'));
  assert.equal(host.messages.filter((m) => m.operation === 'open-file' && /5 MiB/.test(m.error)).length, 2);
});

test('upload preserves a destination created during transfer and cleans staging', async (t) => {
  const host = await createPanel(t);
  const source = path.join(workspaceRoot, 'report.txt');
  await fs.writeFile(source, 'ours');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  const upload = host.client.uploadFrom.bind(host.client);
  host.client.uploadFrom = async (...args) => {
    await upload(...args);
    host.client.remoteFiles.set('/report.txt', 'theirs');
    host.client.entries.set('/', [{ name: 'report.txt', isFile: true }]);
  };
  await host.send({ type: 'copy', source: 'local', path: source });
  assert.equal(host.client.remoteFiles.get('/report.txt'), 'theirs');
  assert.ok(![...host.client.remoteFiles.keys()].some((key) => key.endsWith('.uploading')));
  assert.ok(host.messages.some((m) => m.operation === 'copy' && /changed during upload/.test(m.error)));
});

for (const removed of [true, false]) {
  test('FTP 550 checks the parent without retrying when the folder ' + (removed ? 'disappeared' : 'remains'), async (t) => {
    const host = await createPanel(t);
    host.client.entries.set('/', [{ name: 'folder', isDirectory: true }]);
    host.client.entries.set('/folder', []);
    host.setWarning('Delete');
    await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
    let calls = 0;
    host.client.removeEmptyDir = async () => {
      calls++;
      if (removed) host.client.entries.set('/', []);
      throw Object.assign(new Error('550 Remove directory operation failed'), { code: 550 });
    };
    await host.send({ type: 'delete', pane: 'remote', paths: ['/folder'] });
    assert.equal(calls, 1);
    assert.equal(host.messages.some((m) => m.operation === 'delete' && /550/.test(m.error)), !removed);
    assert.equal(host.messages.some((m) => /^Deleted /.test(m.transfer ?? '')), removed);
  });
}

test('disconnected navigation does not push a previous connection into the draft', async (t) => {
  const host = await createPanel(t);
  await host.send({ type: 'connect', profile: { host: 'a.test', username: 'a' }, password: 'a' });
  await host.send({ type: 'disconnect' });
  const before = host.messages.length;
  await host.send({ type: 'navigate', pane: 'local', path: workspaceRoot });
  assert.ok(host.messages.slice(before).every((m) => !m.profile));
});

test('manual download keeps the approved folder even when MCP tries to navigate', async (t) => {
  const host = await createPanel(t);
  const root = await fs.realpath(workspaceRoot);
  const other = path.join(root, 'other');
  await fs.mkdir(other);
  await fs.writeFile(path.join(root, 'b.txt'), 'original');
  await fs.writeFile(path.join(other, 'b.txt'), 'unrelated');
  host.instance.localPath = root;
  host.client.entries.set('/', ['a.txt', 'b.txt'].map((name) => ({ name, isFile: true, size: 3 })));
  host.client.remoteFiles.set('/a.txt', 'one');
  host.client.remoteFiles.set('/b.txt', 'two');
  await host.send({ type: 'connect', profile: { host: 'a.test', username: 'a' }, password: 'a' });
  CommanderPanel.current = host.instance;
  const sessionId = host.instance.agentSessionId;
  await host.instance.grantAgentAccess('/', root, sessionId);
  const download = host.client.downloadTo.bind(host.client);
  host.client.downloadTo = async (target, source) => {
    if (source === '/a.txt') {
      await assert.rejects(host.instance.handleAgentRequest({ method: 'navigate_local', params: { sessionId, path: other } }), /copy to finish/);
      // Even a late acknowledgement from an earlier request cannot redirect the second file.
      host.instance.localPath = other;
    }
    await download(target, source);
  };
  host.setWarning('Replace all');
  await host.instance.copy('remote', ['/a.txt', '/b.txt']);
  assert.equal(await fs.readFile(path.join(root, 'b.txt'), 'utf8'), 'two');
  assert.equal(await fs.readFile(path.join(other, 'b.txt'), 'utf8'), 'unrelated');
});

test('manual replacement preserves local edits made during download and removes staging', async (t) => {
  const host = await createPanel(t);
  const target = path.join(workspaceRoot, 'report.txt');
  await fs.writeFile(target, 'original');
  host.client.entries.set('/', [{ name: 'report.txt', isFile: true, size: 3 }]);
  await host.send({ type: 'connect', profile: { host: 'a.test', username: 'a' }, password: 'a' });
  host.client.downloadTo = async (staging) => {
    await fs.writeFile(staging, 'new');
    await fs.writeFile(target, 'edited locally');
  };
  host.setWarning('Replace all');
  await assert.rejects(host.instance.copy('remote', ['/report.txt']), /Destination changed/);
  assert.equal(await fs.readFile(target, 'utf8'), 'edited locally');
  assert.deepEqual(await fs.readdir(workspaceRoot), ['report.txt']);
});

async function setupRemoteReplacement(t) {
  const host = await createPanel(t);
  const source = path.join(workspaceRoot, 'report.txt');
  await fs.writeFile(source, 'new!');
  host.client.entries.set('/', [{ name: 'report.txt', size: 4, isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/report.txt', 'old!');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'stored-secret' });
  host.setWarning('Replace all');
  const upload = host.client.uploadFrom.bind(host.client);
  host.client.uploadFrom = async (local, remote) => {
    await upload(local, remote);
    host.client.entries.set('/', [...host.client.entries.get('/').filter((entry) => entry.name !== path.posix.basename(remote)),
      { name: path.posix.basename(remote), size: Buffer.byteLength(host.client.remoteFiles.get(remote)), isFile: true, isDirectory: false }]);
  };
  return { host, source };
}

for (const stagedContent of ['new!', 'evil']) {
  test(`lost STOR response ${stagedContent === 'new!' ? 'reuses verified completed upload' : 'does not promote different bytes of the same size'}`, async (t) => {
    const { host, source } = await setupRemoteReplacement(t);
    host.setRecoveryAction('retry');
    const upload = host.client.uploadFrom.bind(host.client);
    const download = host.client.downloadTo.bind(host.client);
    let uploads = 0;
    const verifiedPaths = [];
    host.client.uploadFrom = async (local, remote) => {
      uploads++;
      await upload(local, remote);
      if (uploads === 1) {
        host.client.remoteFiles.set(remote, stagedContent);
        host.instance.client.lastCommand = 'STOR';
        host.client.isClosed = true;
        const error = new Error('STOR response lost'); error.code = 'ECONNRESET'; throw error;
      }
    };
    host.client.downloadTo = async (destination, remote) => {
      if (remote.endsWith('.uploading')) verifiedPaths.push(remote);
      return download(destination, remote);
    };
    host.instance.client.connect = async () => { host.client.isClosed = false; return '/'; };
    await host.send({ type: 'copy', source: 'local', path: source });
    assert.ok(host.messages.some((m) => /STOR/.test(m.progress?.recovery?.message ?? '')));
    assert.ok(verifiedPaths.length > 0, 'staged bytes must be read back');
    if (stagedContent === 'new!') {
      assert.equal(uploads, 1, 'a completed STOR must not be repeated');
      assert.equal(host.client.remoteFiles.get('/report.txt'), 'new!');
      assert.equal(host.messages.some((m) => m.type === 'error' && m.operation === 'copy'), false);
    } else {
      assert.equal(uploads, 2);
      assert.equal(host.client.remoteFiles.get('/report.txt'), 'new!');
      assert.equal(host.messages.some((m) => m.type === 'error'), false);
    }
  });
}

test('successful upload warns with the abandoned staging path when its removal is denied', async (t) => {
  const { host, source } = await setupRemoteReplacement(t);
  host.setRecoveryAction('retry');
  const upload = host.client.uploadFrom.bind(host.client);
  const remove = host.client.remove.bind(host.client);
  let abandoned;
  host.client.uploadFrom = async (local, remote) => {
    if (!abandoned) {
      abandoned = remote;
      host.client.remoteFiles.set(remote, 'x');
      host.client.entries.set('/', [...host.client.entries.get('/'), { name: path.posix.basename(remote), size: 1, isFile: true, isDirectory: false }]);
      host.client.isClosed = true;
      const error = new Error('transfer interrupted'); error.code = 'ECONNRESET'; throw error;
    }
    return upload(local, remote);
  };
  host.client.remove = async (remote) => {
    if (remote === abandoned) throw new Error('permission denied');
    return remove(remote);
  };
  host.instance.client.connect = async () => { host.client.isClosed = false; return '/'; };
  await host.send({ type: 'copy', source: 'local', path: source });
  assert.ok(abandoned?.endsWith('.uploading'));
  assert.equal(host.client.remoteFiles.get('/report.txt'), 'new!');
  assert.equal(host.client.remoteFiles.get(abandoned), 'x');
  assert.ok(host.messages.some((m) => (m.type === 'show-message' || m.type === 'error' || m.transfer) &&
    [m.message, m.error, m.transfer].some((text) => typeof text === 'string' && text.includes(abandoned))));
});

for (const failingStep of ['publish', 'backup']) {
  test(`cancelling after a lost ${failingStep} rename response restores the original remote file`, async (t) => {
    const { host, source } = await setupRemoteReplacement(t);
    host.setRecoveryAction('cancel');
    const rename = host.client.rename.bind(host.client);
    let injected = false;
    host.client.rename = async (from, to) => {
      const step = to.endsWith('.backup') ? 'backup' : from.endsWith('.uploading') ? 'publish' : 'restore';
      if (step === failingStep && !injected) {
        injected = true;
        if (step === 'backup') await rename(from, to);
        host.client.isClosed = true;
        const error = new Error('connection reset'); error.code = 'ECONNRESET'; throw error;
      }
      return rename(from, to);
    };
    let reconnects = 0;
    host.instance.client.connect = async (_profile, password) => {
      assert.equal(password, 'stored-secret'); reconnects++; host.client.isClosed = false; return '/';
    };
    await host.send({ type: 'copy', source: 'local', path: source });
    assert.equal(injected, true);
    assert.equal(reconnects, 1);
    assert.equal(host.client.remoteFiles.get('/report.txt'), 'old!');
    assert.equal([...host.client.remoteFiles.keys()].some((name) => name.endsWith('.backup')), false);
    assert.ok(host.messages.some((m) => /cancel/i.test(m.transfer ?? '')));
  });
}

test('a disconnect during backup invalidates the staged upload even if its size is unchanged', async (t) => {
  const { host, source } = await setupRemoteReplacement(t);
  host.setRecoveryAction('retry');
  const rename = host.client.rename.bind(host.client);
  host.client.rename = async (from, to) => {
    await rename(from, to);
    if (to.endsWith('.backup')) {
      const staging = [...host.client.remoteFiles.keys()].find(name => name.endsWith('.uploading'));
      host.client.remoteFiles.set(staging, 'edit');
      throw Object.assign(new Error('lost backup reply'), { code: 'ECONNRESET' });
    }
  };
  await host.send({ type: 'copy', source: 'local', path: source });
  assert.equal(host.client.remoteFiles.get('/report.txt'), 'old!');
  assert.ok(host.messages.some(message => message.operation === 'copy' && /content differs/.test(message.error)));
});

for (const publishedContent of ['new!', 'evil']) {
  test(`lost publish reply ${publishedContent === 'new!' ? 'accepts matching bytes' : 'retains backup for different bytes of the same size'}`, async (t) => {
    const { host, source } = await setupRemoteReplacement(t);
    host.setRecoveryAction('retry');
    const rename = host.client.rename.bind(host.client);
    let published = false;
    host.client.rename = async (from, to) => {
      await rename(from, to);
      if (from.endsWith('.uploading') && !published) {
        published = true;
        host.client.remoteFiles.set(to, publishedContent);
        host.client.isClosed = true;
        const error = new Error('reply lost'); error.code = 'ECONNRESET'; throw error;
      }
    };
    host.instance.client.connect = async () => { host.client.isClosed = false; return '/'; };
    await host.send({ type: 'copy', source: 'local', path: source });
    assert.equal(host.client.remoteFiles.get('/report.txt'), publishedContent);
    const backups = [...host.client.remoteFiles.entries()].filter(([name]) => name.endsWith('.backup'));
    if (publishedContent === 'new!') {
      assert.deepEqual(backups, []);
      assert.equal(host.messages.some((m) => m.type === 'error' && m.operation === 'copy'), false);
    } else {
      assert.equal(backups.length, 1);
      assert.equal(backups[0][1], 'old!');
      assert.ok(host.messages.some((m) => m.type === 'error' && m.operation === 'copy' && /backup|preserv|review/i.test(m.error)));
    }
  });
}

test('cancel reports the preserved backup when rollback reconnect fails', async (t) => {
  const { host, source } = await setupRemoteReplacement(t);
  host.setRecoveryAction('cancel');
  const rename = host.client.rename.bind(host.client);
  host.client.rename = async (from, to) => {
    if (from.endsWith('.uploading')) {
      host.client.isClosed = true;
      const error = new Error('connection reset'); error.code = 'ECONNRESET'; throw error;
    }
    return rename(from, to);
  };
  let reconnects = 0;
  host.instance.client.connect = async () => { reconnects++; throw new Error('server offline'); };
  await host.send({ type: 'copy', source: 'local', path: source });
  const backups = [...host.client.remoteFiles.entries()].filter(([name]) => name.endsWith('.backup'));
  assert.equal(reconnects, 1);
  assert.equal(backups.length, 1);
  assert.equal(backups[0][1], 'old!');
  assert.ok(host.messages.some((m) => m.type === 'error' && m.operation === 'copy' && m.error.includes(backups[0][0])));
  assert.ok(!host.client.operations.includes(`remove:${backups[0][0]}`));
});

test('download safely creates a destination removed during confirmation', async (t) => {
  const host = await createPanel(t);
  const target = path.join(workspaceRoot, 'report.txt');
  await fs.writeFile(target, 'old');
  host.client.entries.set('/', [{ name: 'report.txt', size: 3, isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/report.txt', 'new');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  let release, started;
  const prompted = new Promise((resolve) => { started = resolve; });
  warningStarted = started;
  host.setWarning(new Promise((resolve) => { release = resolve; }));
  const pending = host.send({ type: 'copy', source: 'remote', path: '/report.txt' });
  await prompted;
  await fs.unlink(target);
  release('Replace all');
  await pending;
  assert.equal(await fs.readFile(target, 'utf8'), 'new');
  assert.equal(host.messages.some((m) => m.type === 'error' && m.operation === 'copy'), false);
});

test('download does not replace a destination that reappears after recheck', async (t) => {
  const host = await createPanel(t);
  const target = path.join(workspaceRoot, 'report.txt');
  await fs.writeFile(target, 'old');
  host.client.entries.set('/', [{ name: 'report.txt', size: 3, isFile: true, isDirectory: false }]);
  host.client.remoteFiles.set('/report.txt', 'new');
  await host.send({ type: 'connect', profile: { host: 'ftp.example', username: 'u' }, password: 'p' });
  let release, started;
  const prompted = new Promise((resolve) => { started = resolve; });
  warningStarted = started;
  host.setWarning(new Promise((resolve) => { release = resolve; }));
  const download = host.client.downloadTo.bind(host.client);
  host.client.downloadTo = async (staging, remote) => { await fs.writeFile(target, 'unrelated'); return download(staging, remote); };
  const pending = host.send({ type: 'copy', source: 'remote', path: '/report.txt' });
  await prompted;
  await fs.unlink(target);
  release('Replace all');
  await pending;
  assert.equal(await fs.readFile(target, 'utf8'), 'unrelated');
  assert.ok(host.messages.some((m) => m.type === 'error' && m.operation === 'copy'));
});

test('nested destinations are valid under a filesystem root and cannot escape a subfolder', async (t) => {
  const host = await createPanel(t);
  const items = [{ relativePath: 'bmftp-test-' + path.basename(workspaceRoot) + '/child.txt', kind: 'file' }];
  assert.deepEqual(await host.instance.checkCopyDestinations('remote', items, path.parse(workspaceRoot).root, new Map()), new Map());
  await assert.rejects(host.instance.checkCopyDestinations('remote', [{ relativePath: '../outside', kind: 'file' }], workspaceRoot, new Map()), /escape/);
});
