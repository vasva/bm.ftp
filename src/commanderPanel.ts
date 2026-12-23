import * as vscode from 'vscode';
import { createHash, randomBytes } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as posix from 'node:path/posix';
import { PassThrough, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { RemoteEntry, RemoteTransport } from './remoteTransport';
import { FtpTransport } from './ftpTransport';
import { SftpTransport } from './sftpTransport';
import { AgentBridge, AgentProgress, AgentRequest } from './agentBridge';
import { ensurePrivateDirectory, getCodexRuntimePaths, installCodexLauncher, installCodexServerEntry, isCodexConfigured, publishCodexGrant, removeCodexGrant } from './codexAgentAccess';
import { isSafeRemoteName, isSensitiveAgentFilename, resolveGrantedRemotePath, toGrantedRemotePath } from './mcpPolicy';
import { ConnectionProfile, FileEntry, OperationQueue, downloadAtomically, getPasswordKey, normalizeRemotePath, readLocalEntries, replaceRemoteFile, sortEntries, validateFolderName, validateProfile } from './core';
import { LAST_PROFILE_KEY, SAVED_PROFILES_KEY, addSavedProfile, profileIdentity, readSavedProfiles, removeSavedProfile } from './savedConnections';
import { CopyCancelled, CopyRecovery, ReconnectError, RecoveryStatus } from './copyRecovery';
import { planLocalCopyNames } from './localCopyNames';

const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;

type Pane = 'local' | 'remote';

interface PanelMessage {
  type: string;
  pane?: Pane;
  path?: string;
  paths?: string[];
  name?: string;
  source?: Pane;
  password?: string;
  relative?: boolean;
  profile?: Partial<ConnectionProfile>;
  requestId?: string;
  success?: boolean;
  error?: string;
  selectedPaths?: string[];
  confirmed?: boolean;
  skipIdentical?: boolean;
  action?: 'cancel' | 'retry';
  title?: string;
  message?: string;
  hint?: string;
  severity?: MessageDialogSeverity;
  skipLabel?: string;
  cancelLabel?: string;
  confirmLabel?: string;
  confirmTone?: 'primary' | 'danger';
  tableRows?: { originalName: string; newName: string }[];
  renamedItems?: { originalName: string; newName: string }[];
}

type MessageDialogSeverity = 'info' | 'warning' | 'error';

interface MessageDialogOptions {
  name?: string;
  title: string;
  message: string;
  hint?: string;
  severity?: MessageDialogSeverity;
  skipLabel?: string;
  cancelLabel?: string;
  confirmLabel?: string;
  confirmTone?: 'primary' | 'danger';
  tableRows?: { originalName: string; newName: string }[];
}

interface CopyProgress {
  transferId: string;
  stopping?: boolean;
  recovery?: RecoveryStatus;
  direction: 'upload' | 'download';
  name: string;
  total: number;
  transferred: number;
  verified: number;
  totalItems: number;
  copiedItems: number;
  verifiedItems: number;
  phase: 'transfer' | 'verify';
}

interface CopyItem {
  relativePath: string;
  originalPath?: string;
  sourcePath: string;
  kind: FileEntry['kind'];
  size: number;
}

interface AgentCopyJob {
  id: string;
  sessionId: string;
  status: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
  progress?: AgentProgress;
  result?: unknown;
  error?: string;
  abort: AbortController;
}

export class CommanderPanel {
  private static current: CommanderPanel | undefined;
  private static readonlyDocuments = new Map<string, { panel: CommanderPanel; path: string; content?: string }>();
  static readonly agentAccessChanged = new vscode.EventEmitter<void>();

  static registerReadonlyDocuments(): vscode.Disposable {
    const readonlyStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 10);
    readonlyStatus.text = '$(lock) Remote · Read-only';
    readonlyStatus.tooltip = 'This is a read-only copy opened from a remote server. Changes cannot be saved to the server.';
    const updateReadonlyStatus = (editor: vscode.TextEditor | undefined): void => {
      if (editor?.document.uri.scheme === 'bm-ftp-readonly') readonlyStatus.show();
      else readonlyStatus.hide();
    };
    updateReadonlyStatus(vscode.window.activeTextEditor);
    const editorListener = vscode.window.onDidChangeActiveTextEditor(updateReadonlyStatus);
    const provider = vscode.workspace.registerTextDocumentContentProvider('bm-ftp-readonly', {
      provideTextDocumentContent: async (uri) => {
        const document = CommanderPanel.readonlyDocuments.get(uri.authority);
        if (!document) throw new Error('The remote document is no longer available.');
        if (document.content === undefined) document.content = await document.panel.readRemoteFile(document.path);
        return document.content;
      }
    });
    const closeListener = vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.scheme === 'bm-ftp-readonly') CommanderPanel.readonlyDocuments.delete(document.uri.authority);
    });
    return vscode.Disposable.from(provider, closeListener, editorListener, readonlyStatus);
  }

  static createOrShow(context: vscode.ExtensionContext): void {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
    if (CommanderPanel.current) {
      CommanderPanel.current.panel.reveal(column);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'bmFtpCommander',
      'bm.ftp Commander',
      column,
      { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media', 'webview', 'browser')] }
    );
    CommanderPanel.current = new CommanderPanel(panel, context);
  }

  static close(): void {
    CommanderPanel.current?.shutdown();
    CommanderPanel.current = undefined;
  }

  static showMessage(context: vscode.ExtensionContext, options: MessageDialogOptions): void {
    CommanderPanel.createOrShow(context);
    void CommanderPanel.current?.showMessageDialog(options);
  }

  static async enableAgentAccess(context: vscode.ExtensionContext): Promise<void> {
    CommanderPanel.createOrShow(context);
    const panel = CommanderPanel.current;
    if (!panel) throw new Error('Open bm.ftp first.');
    if (panel.agentGrantPending) return;
    panel.agentGrantPending = true;
    panel.postAgentAccessState();
    try {
      const sessionId = panel.agentSessionId;
      const remoteConnected = panel.connected;
      const connectionRevision = panel.connectionRevision;
      const accessRevision = panel.agentAccessRevision;
      const localRoot = await fs.realpath(path.parse(os.homedir()).root);
      if (!panel.isGrantSessionCurrent(sessionId, connectionRevision) || panel.agentAccessRevision !== accessRevision) throw new Error('Agent access or the remote session changed while access was being granted. Try again.');
      const confirmed = await panel.showMessageDialog({
        title: 'Allow AI agent access?',
        message: `Allow the agent to list, search, and read text files under local filesystem root '${localRoot}' and remote root '/'${remoteConnected ? ' on the connected server' : ' on any server connected later'}? Local and remote text contents may be sent to the AI model. The agent can navigate the local pane, change selections, request downloads into the local root and request local or remote renames. Each download and rename requires your confirmation. It cannot upload or delete files through this access. Access remains authorized across server connections until revoked or bm.ftp closes.`,
        severity: 'warning', cancelLabel: 'Cancel', confirmLabel: 'Grant agent access'
      });
      if (!confirmed) return;
      if (!panel.isGrantSessionCurrent(sessionId, connectionRevision) || panel.agentAccessRevision !== accessRevision) throw new Error('Agent access or the remote session changed while access was being granted. Try again.');
      if (panel.agentBridge && panel.localAgentRoot) {
        if (panel.localAgentRoot !== localRoot) throw new Error('The granted local root changed. Revoke access and grant it again.');
        panel.agentRoot = '/';
        panel.remoteAccessGranted = true;
        CommanderPanel.agentAccessChanged.fire();
        panel.postAgentAccessState();
        return;
      }
      await panel.grantAgentAccess('/', localRoot, sessionId, true, connectionRevision);
    } finally {
      panel.agentGrantPending = false;
      panel.postAgentAccessState();
    }
  }

  static getAgentServerDefinition(): vscode.McpStdioServerDefinition[] {
    return CommanderPanel.current?.getAgentServerDefinition() ?? [];
  }

  static revokeAgentAccess(): void {
    CommanderPanel.current?.revokeAgentAccess();
  }

  static async copyCodexConfiguration(context: vscode.ExtensionContext): Promise<void> {
    if (process.platform === 'win32') throw new Error('Direct Codex MCP registration is currently supported on macOS and Linux only; Windows ACL validation is still required.');
    const paths = getCodexRuntimePaths(context.globalStorageUri.fsPath);
    const source = path.join(context.extensionPath, 'mcp', 'codex-launcher.mjs');
    await installCodexLauncher(source, paths.runtime, paths.launcher);
    await ensurePrivateDirectory(paths.grants);
    await installCodexServerEntry(paths.serverEntry, path.join(context.extensionPath, 'mcp', 'server.mjs'));
    const quote = (value: string): string => JSON.stringify(value);
    const snippet = `[mcp_servers.bm_ftp]\ncommand = "node"\nargs = [${quote(paths.launcher)}, "--registry", ${quote(paths.grants)}]\nstartup_timeout_sec = 10\ntool_timeout_sec = 7200`;
    await vscode.env.clipboard.writeText(snippet);
    CommanderPanel.showMessage(context, {
      title: 'Codex configuration copied',
      message: 'One-time Codex MCP configuration copied. Add it to Codex config.toml and reload Codex MCP servers. Future remote sessions can be granted from bm.ftp without restarting Codex.',
      severity: 'info'
    });
  }

  private client: RemoteTransport = new FtpTransport('ftps');
  private localPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
  private remotePath = '/';
  private connected = false;
  private remoteAccessGranted = false;
  private connectionRevision = 0;
  private disposed = false;
  private copyProgress: CopyProgress | undefined;
  private profile: ConnectionProfile | undefined;
  private savedProfiles: ConnectionProfile[] = [];
  private profilesLoaded = false;
  private recovery?: CopyRecovery;
  private transferring = false;
  private activeUploadDirectory?: string;
  private readonly operationQueue = new OperationQueue();
  private agentBridge: AgentBridge | undefined;
  private agentGrantPending = false;
  private agentAccessRevision = 0;
  private agentRoot = '/';
  private localAgentRoot: string | undefined;
  private localAgentGrantId = '';
  private localRevision = 0;
  private remoteRevision = 0;
  private readonly agentUiRequests = new Map<string, (message: PanelMessage) => void>();
  private readonly messageDialogRequests = new Map<string, (confirmed: boolean, name?: string, skipIdentical?: boolean) => void>();
  private readonly pendingMessageDialogs: PanelMessage[] = [];
  private readonly agentCopyJobs = new Map<string, AgentCopyJob>();
  private webviewReady = false;
  private agentSessionId = randomBytes(16).toString('hex');
  private codexGrantFile: string | undefined;
  private connectionMonitor: NodeJS.Timeout | undefined;
  private connectionCheckPending = false;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext
  ) {
    this.panel.webview.html = this.getHtml();
    this.panel.webview.onDidReceiveMessage((message: PanelMessage) => {
      if (message.type === 'cancel-copy') {
        if (this.copyProgress && message.requestId === this.copyProgress.transferId && !this.copyProgress.stopping) {
          this.updateCopyProgress({ stopping: true });
          if (this.copyProgress.recovery) this.recovery?.cancel();
          if (this.transferring) this.markConnectionLost();
        }
        return;
      }
      if (message.type === 'copy-recovery') {
        if (message.requestId && (message.action === 'cancel' || message.action === 'retry')) {
          this.recovery?.respond(message.requestId, message.action);
        }
        return;
      }
      if (message.type === 'message-dialog-result') {
        if (!message.requestId) return;
        const resolve = this.messageDialogRequests.get(message.requestId);
        if (resolve) {
          this.messageDialogRequests.delete(message.requestId);
          resolve(message.confirmed === true, message.name, message.skipIdentical === true);
        }
        return;
      }
      // Acknowledgements and webview restarts must not wait behind a transfer or a modal.
      if (message.type === 'agent-ui-result') {
        if (message.requestId) this.agentUiRequests.get(message.requestId)?.(message);
        return;
      }
      if (message.type === 'ready') {
        if (this.webviewReady) this.cancelDialogs();
        this.webviewReady = true;
        if (this.copyProgress) this.post({ type: 'copy-progress', progress: this.copyProgress });
        else this.recovery?.redisplay();
        for (const dialog of this.pendingMessageDialogs.splice(0)) void this.deliverDialog(dialog);
      }
      void this.enqueue(() => this.handleMessage(message));
    }, undefined, context.subscriptions);
    this.panel.onDidChangeViewState?.(() => {
      if (!this.panel.visible) {
        this.webviewReady = false;
        this.cancelDialogs();
      }
    }, undefined, context.subscriptions);
    this.panel.onDidDispose(() => {
      this.shutdown();
      CommanderPanel.current = undefined;
    }, undefined, context.subscriptions);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    return this.operationQueue.enqueue(operation);
  }

  private cancelDialogs(): void {
    for (const resolve of this.messageDialogRequests.values()) resolve(false);
    this.messageDialogRequests.clear();
    this.pendingMessageDialogs.length = 0;
  }

  private async deliverDialog(message: PanelMessage): Promise<void> {
    const id = message.requestId!;
    try {
      if (await this.panel.webview.postMessage(message)) return;
    } catch {
      // The panel may have been destroyed before delivery.
    }
    this.messageDialogRequests.get(id)?.(false);
    this.messageDialogRequests.delete(id);
  }

  private shutdown(): void {
    this.disposed = true;
    this.recovery?.cancel();
    this.cancelDialogs();
    this.stopConnectionMonitor();
    this.revokeAgentAccess();
    this.operationQueue.close();
    this.client.close();
    this.connected = false;
  }

  private getHtml(): string {
    const root = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'webview', 'browser');
    const indexPath = path.join(root.fsPath, 'index.html');
    let html: string;
    try {
      html = fsSync.readFileSync(indexPath, 'utf8');
    } catch {
      return '<!doctype html><html><body><p>Angular webview has not been built. Run <code>npm run build</code>.</p></body></html>';
    }

    const nonce = getNonce();
    const toWebviewUri = (assetPath: string): string => {
      const asset = vscode.Uri.joinPath(root, assetPath.replace(/^\.\//, ''));
      return this.panel.webview.asWebviewUri(asset).toString();
    };
    html = html.replace(/<script([^>]*?)src="([^"]+)"([^>]*)>/g, (_match, before: string, src: string, after: string) =>
      `<script nonce="${nonce}"${before}src="${toWebviewUri(src)}"${after}>`
    );
    html = html.replace(/<link([^>]*?)href="([^"]+\.css)"([^>]*)>/g, (_match, before: string, href: string, after: string) =>
      `<link${before}href="${toWebviewUri(href)}"${after}>`
    );
    const csp = this.panel.webview.cspSource;
    html = html.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${csp} data:; style-src ${csp} 'unsafe-inline' https://fonts.googleapis.com; script-src 'nonce-${nonce}' ${csp}; font-src ${csp} https://fonts.gstatic.com;">`);
    return html;
  }

  private async handleMessage(message: PanelMessage): Promise<void> {
    if (this.disposed) return;
    try {
      switch (message.type) {
        case 'ready':
          await this.sendInitialState();
          break;
        case 'toggle-agent-access':
          if (this.agentGrantPending) break;
          try {
            if (this.agentBridge && !(this.connected && !this.remoteAccessGranted)) this.revokeAgentAccess();
            else await CommanderPanel.enableAgentAccess(this.context);
          } finally {
            this.postAgentAccessState();
          }
          break;
        case 'connect':
          await this.connect(message.profile ?? {}, message.password ?? '');
          break;
        case 'disconnect':
          this.stopConnectionMonitor();
          this.advanceConnectionRevision();
          this.client.close();
          this.connected = false;
          await this.refresh();
          break;
        case 'forget-connection':
          await this.forgetConnection(message.profile);
          break;
        case 'refresh':
          if (message.pane) await this.refreshPane(message.pane);
          else await this.refresh();
          break;
        case 'navigate':
          await this.navigate(message.pane, message.path);
          break;
        case 'parent':
          await this.navigateParent(message.pane);
          break;
        case 'copy':
          await this.copy(message.source, message.paths ?? (message.path ? [message.path] : []));
          break;
        case 'delete':
          await this.deleteEntries(message.pane, message.paths ?? []);
          break;
        case 'create-folder':
          await this.createFolder(message.pane);
          break;
        case 'rename':
          await this.renameEntry(message.pane, message.path);
          break;
        case 'open-file':
          await this.openFile(message.pane, message.path);
          break;
        case 'copy-path':
          await this.copyPath(message.pane, message.path, message.relative === true);
          break;
      }
    } catch (error) {
      if (this.disposed) return;
      this.post({ type: 'error', operation: message.type, error: errorMessage(error) });
      await this.sendListings(undefined, message.type !== 'connect').catch(() => undefined);
    }
  }

  private async sendInitialState(): Promise<void> {
    await this.loadSavedProfiles();
    const last = readSavedProfiles([this.context.globalState.get<ConnectionProfile>(LAST_PROFILE_KEY)])[0];
    const profile = this.savedProfiles.find((saved) => last && profileIdentity(saved) === profileIdentity(last)) ?? this.savedProfiles.at(-1);
    if (!this.connected) this.profile = profile;
    const logoUri = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'webview', 'browser', 'assets', 'westbohemia-logo-animated-transparent-128.png');
    const logoUrl = this.panel.webview.asWebviewUri(logoUri).toString();
    this.post({ type: 'data', localPath: this.localPath, remotePath: this.remotePath, profile, savedProfiles: this.savedProfiles, connected: this.connected, logoUrl });
    this.postAgentAccessState();
    await this.refresh();
  }

  private async loadSavedProfiles(): Promise<void> {
    if (this.profilesLoaded) return;
    const stored = this.context.globalState.get<unknown>(SAVED_PROFILES_KEY);
    if (stored !== undefined) {
      this.savedProfiles = readSavedProfiles(stored);
    } else {
      this.savedProfiles = readSavedProfiles([this.context.globalState.get<unknown>(LAST_PROFILE_KEY)]);
      if (this.savedProfiles.length) await this.context.globalState.update(SAVED_PROFILES_KEY, this.savedProfiles);
    }
    this.profilesLoaded = true;
  }

  private async connect(rawProfile: Partial<ConnectionProfile>, suppliedPassword: string): Promise<void> {
    const profile = validateProfile(rawProfile);
    const passwordKey = getPasswordKey(profile);
    const password = suppliedPassword || await this.context.secrets.get(passwordKey) || '';
    if (this.disposed) return;
    if (!password) throw new Error('Enter the server password.');

    this.stopConnectionMonitor();
    this.advanceConnectionRevision();
    this.client.close();
    this.connected = false;
    if (profile.protocol === 'sftp') {
      let transport: SftpTransport;
      transport = new SftpTransport(this.context.secrets, (message, changed) => this.confirmSftpHostKey(message, changed), () => {
        if (this.client === transport) this.markConnectionLost();
      });
      this.client = transport;
    } else if (!(this.client instanceof FtpTransport)) {
      this.client = new FtpTransport(profile.protocol);
    }
    this.remotePath = await this.client.connect(profile, password);
    if (this.disposed) {
      this.client.close();
      return;
    }

    await this.loadSavedProfiles();
    const savedProfiles = addSavedProfile(this.savedProfiles, profile);
    if (savedProfiles !== this.savedProfiles) {
      await this.context.globalState.update(SAVED_PROFILES_KEY, savedProfiles);
      this.savedProfiles = savedProfiles;
    }
    this.activateConnection(profile);
    await this.context.globalState.update(LAST_PROFILE_KEY, profile);
    await this.context.secrets.store(passwordKey, password);
    this.post({ type: 'data', savedProfiles: this.savedProfiles });
    await this.refresh('Connected.');
  }

  private activateConnection(profile: ConnectionProfile): void {
    this.profile = profile;
    this.connectionRevision++;
    this.connected = true;
    this.startConnectionMonitor();
  }

  private async reconnectForCopy(profile: ConnectionProfile, directory: string, cancelled: () => boolean): Promise<void> {
    const password = await this.context.secrets.get(getPasswordKey(profile));
    if (!password) throw new Error('Saved password missing. Connect again.');
    if (cancelled()) throw new CopyCancelled();

    let stage = 'Sign-in failed';
    try {
      await this.client.connect(profile, password, true);
      if (cancelled()) throw new CopyCancelled();
      // A successful login alone does not establish that the data connection works.
      if (this.client instanceof FtpTransport) {
        stage = `CWD failed for '${directory}'`;
        await this.client.changeDirectory(directory);
        if (cancelled()) throw new CopyCancelled();
      }
      stage = 'Folder refresh failed';
      const remoteEntries = mapRemoteEntries(await this.client.list(directory), directory);
      if (cancelled()) throw new CopyCancelled();
      const destination = this.activeUploadDirectory;
      if (this.client instanceof FtpTransport && destination && destination !== directory) {
        stage = `CWD failed for '${destination}'`;
        await this.client.changeDirectory(destination);
        if (cancelled()) throw new CopyCancelled();
      }
      if (this.client.closed) throw Object.assign(new Error('Connection closed during folder refresh.'), { code: 'ECONNRESET' });
      this.remotePath = directory;
      this.activateConnection(profile);
      this.post({ type: 'data', connected: true, profile, remotePath: directory, remoteEntries, transfer: 'Connection restored.' });
    } catch (error) {
      this.client.close();
      if (error instanceof CopyCancelled) throw error;
      throw new ReconnectError(stage, error);
    }
  }

  private async forgetConnection(rawProfile: Partial<ConnectionProfile> | undefined): Promise<void> {
    await this.loadSavedProfiles();
    const requested = validateProfile(rawProfile ?? {});
    const identity = profileIdentity(requested);
    const saved = this.savedProfiles.find((profile) => profileIdentity(profile) === identity);
    if (!saved) throw new Error('This saved connection no longer exists.');
    if (this.disposed) return;
    const latest = readSavedProfiles(this.context.globalState.get<unknown>(SAVED_PROFILES_KEY));
    if (!latest.some((profile) => profileIdentity(profile) === identity)) throw new Error('This saved connection changed while confirmation was open.');
    const remaining = removeSavedProfile(latest, saved);
    await this.context.secrets.delete(getPasswordKey(saved));
    await this.context.globalState.update(SAVED_PROFILES_KEY, remaining);
    this.savedProfiles = remaining;
    const last = readSavedProfiles([this.context.globalState.get<unknown>(LAST_PROFILE_KEY)])[0];
    if (last && profileIdentity(last) === identity) await this.context.globalState.update(LAST_PROFILE_KEY, remaining.at(-1));
    this.post({ type: 'data', savedProfiles: remaining });
  }

  private async confirmSftpHostKey(message: string, changed: boolean): Promise<'trust' | 'replace' | undefined> {
    if (this.recovery) throw new Error('SFTP host key requires confirmation. Connect again manually.');
    const action = changed ? 'Replace trusted key and connect' : 'Trust key and connect';
    const confirmed = await this.showMessageDialog({
      title: changed ? 'SSH host key changed' : 'Trust SSH host key?',
      message: changed ? `${message}\n\nVerify the new key before replacing the saved trust record.` : message,
      severity: 'warning', cancelLabel: 'Cancel', confirmLabel: action,
      confirmTone: changed ? 'danger' : 'primary'
    });
    if (confirmed) return changed ? 'replace' : 'trust';
    return undefined;
  }

  private async navigate(pane: Pane | undefined, requestedPath: string | undefined): Promise<void> {
    if (!pane || !requestedPath) return;
    if (pane === 'local') {
      this.localRevision++;
      const targetPath = path.resolve(requestedPath);
      await fs.readdir(targetPath);
      if (this.disposed) return;
      this.localPath = targetPath;
    } else {
      this.requireConnection();
      this.remoteRevision++;
      const targetPath = normalizeRemotePath(requestedPath);
      await this.client.list(targetPath);
      if (this.disposed) return;
      this.remotePath = targetPath;
    }
    await this.refresh();
  }

  private async navigateParent(pane: Pane | undefined): Promise<void> {
    if (pane === 'local') return this.navigate('local', path.dirname(this.localPath));
    if (pane === 'remote') return this.navigate('remote', posix.dirname(this.remotePath) || '/');
  }

  private async copy(source: Pane | undefined, selectedPaths: string[]): Promise<void> {
    const profile = this.profile;
    const directory = this.remotePath;
    const recovery = new CopyRecovery(
      () => {
        if (this.connected) this.markConnectionLost();
        else this.client.close();
      },
      async cancelled => {
        if (!profile) throw new Error('Connection profile missing. Connect again.');
        await this.reconnectForCopy(profile, directory, cancelled);
      },
      status => {
        if (this.copyProgress?.stopping && status) this.recovery?.cancel();
        else if (this.copyProgress) this.updateCopyProgress({ recovery: status });
        else {
          this.post({ type: 'copy-preparation', preparation: null });
          this.post({ type: 'copy-progress', progress: status ? {
            direction: source === 'local' ? 'upload' : 'download', name: 'Preparing copy', total: 0,
            transferred: 0, verified: 0, totalItems: 0, copiedItems: 0, verifiedItems: 0, phase: 'transfer', recovery: status
          } : null });
        }
      },
      () => this.client instanceof FtpTransport ? this.client.lastCommand : undefined
    );
    this.recovery = recovery;
    const cleanupFailures = new Set<string>();
    const initialRevision = this.connectionRevision;
    try {
      await this.copyItems(source, selectedPaths, recovery, cleanupFailures);
    } catch (error) {
      if (error instanceof CopyCancelled) {
        const progress = this.copyProgress;
        return this.reportTransfer(progress
          ? `Copy cancelled. ${progress.copiedItems} completed, ${progress.totalItems - progress.copiedItems} remaining.`
          : 'Copy cancelled.');
      }
      if (this.copyProgress && this.copyProgress.copiedItems > 0) {
        throw new Error(`Copy stopped after ${this.copyProgress.copiedItems} of ${this.copyProgress.totalItems} items: ${errorMessage(error)}`);
      }
      throw error;
    } finally {
      if (this.activeUploadDirectory && this.activeUploadDirectory !== directory && this.connected &&
          initialRevision !== this.connectionRevision && this.client instanceof FtpTransport) {
        await this.client.changeDirectory(directory).catch(() => this.markConnectionLost());
      }
      this.activeUploadDirectory = undefined;
      this.recovery = undefined;
      this.post({ type: 'copy-preparation', preparation: null });
      this.copyProgress = undefined;
      this.post({ type: 'copy-progress', progress: null });
      if (cleanupFailures.size) {
        await this.showMessageDialog({
          title: 'Check temporary upload files', severity: 'warning',
          message: `Could not confirm removal of these temporary files. Check the following paths on the server:\n\n${[...cleanupFailures].join('\n')}`
        });
      }
    }
  }

  private async copyItems(source: Pane | undefined, requestedPaths: string[], recovery: CopyRecovery, cleanupFailures: Set<string>): Promise<void> {
    if (!source || !requestedPaths.length) return;
    this.requireConnection();
    const localRoot = path.resolve(this.localPath);
    const paths = [...new Set(requestedPaths)];
    this.postPreparation('Scanning files', '', 0);
    let items = source === 'local'
      ? await this.scanLocalSelection(paths)
      : await recovery.run(() => this.scanRemoteSelection(paths));
    if (this.disposed) return;
    if (source === 'remote') {
      this.postPreparation('Planning destination names', '', 0, items.length);
      const names = await planLocalCopyNames(localRoot, items, (item, completed) => this.postPreparation('Planning destination names', item.relativePath, completed, items.length));
      if (this.disposed) return;
      items = items.map((item) => ({ ...item, originalPath: item.relativePath, relativePath: names.get(item.relativePath)! }));
      const renamed = items.filter((item) => item.originalPath !== item.relativePath);
      if (renamed.length) {
        this.post({ type: 'copy-preparation', preparation: null });
        const confirmed = await this.showMessageDialog({
          title: 'Some file names will change',
          message: `The destination filesystem cannot preserve all selected names. ${renamed.length} item${renamed.length === 1 ? '' : 's'} will have a different relative path. Continue?`,
          severity: 'warning', cancelLabel: 'Cancel', confirmLabel: 'Continue'
        });
        if (this.disposed) return;
        if (!confirmed) return this.reportTransfer('Copy cancelled.');
      }
    }
    const localConflicts = new Map<string, LocalFileStat>();
    const inspect = (phase: string) => recovery.run(() => this.checkCopyDestinations(source, items, localRoot, localConflicts, phase));
    const conflicts = await inspect('Checking destination');
    if (this.disposed) return;
    let skipIdentical = false;
    const files = items.filter(item => item.kind === 'file');
    if (conflicts.size) {
      const matches = files.filter(item => conflicts.get(item.relativePath) === item.size);
      const names = [...conflicts.keys()].slice(0, 8);
      if (conflicts.size > names.length) names.push(`… and ${conflicts.size - names.length} more`);
      this.post({ type: 'copy-preparation', preparation: null });
      const result = await this.requestDialog({
        title: 'Existing files found',
        message: `${conflicts.size} existing file${conflicts.size === 1 ? '' : 's'} in the ${source === 'local' ? 'remote' : 'local'} folder.\n` +
          `Matching name and size: ${matches.length} · Different size: ${conflicts.size - matches.length} · New: ${files.length - conflicts.size}\n\n` +
          `Skip identical skips files with the same name and byte size and replaces files of a different size. File contents are not compared. Existing folders will be merged.\n\n${names.join('\n')}`,
        severity: 'warning', cancelLabel: 'Cancel', skipLabel: 'Skip identical', confirmLabel: 'Replace all', confirmTone: 'danger'
      });
      if (this.disposed) return;
      if (!result.confirmed) return this.reportTransfer('Copy cancelled.');
      skipIdentical = result.skipIdentical === true;
    }
    const recheckedConflicts = await inspect('Rechecking destination');
    if (this.disposed) return;
    for (const [name, size] of recheckedConflicts) {
      if (!conflicts.has(name)) throw new Error('A destination file appeared while confirmation was open. Review the folder and copy again.');
      if (size !== conflicts.get(name)) throw new Error(`The destination '${name}' changed during confirmation. Review the folder and copy again.`);
    }
    const originalCount = items.length;
    if (skipIdentical) items = items.filter(item => item.kind !== 'file' || recheckedConflicts.get(item.relativePath) !== item.size);
    const skipped = originalCount - items.length;
    const total = items.reduce((sum, item) => sum + item.size, 0);

    const direction = source === 'local' ? 'upload' : 'download';
    const existingDirectories = new Set<string>();
    if (source === 'remote') {
      const destinationDirectories = items.filter((candidate) => candidate.kind === 'directory');
      let checkedDirectories = 0;
      for (const item of destinationDirectories) {
        if (this.disposed) return;
        this.postPreparation('Checking destination folders', item.relativePath, checkedDirectories++, destinationDirectories.length);
        try {
          const stat = await fs.lstat(path.resolve(localRoot, ...item.relativePath.split('/')));
          if (item.originalPath && item.originalPath !== item.relativePath) throw new Error(`The renamed destination '${item.relativePath}' appeared while preparing the copy. Copy again.`);
          if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`The local destination '${item.relativePath}' is not a safe folder.`);
          existingDirectories.add(item.relativePath);
        } catch (error) { if (!isMissingPath(error)) throw error; }
      }
    }
    if (this.disposed) return;
    this.post({ type: 'copy-preparation', preparation: null });
    this.beginCopyProgress(direction, `${paths.length} selected item${paths.length === 1 ? '' : 's'}`, total, originalCount, skipped);
    let completedTransferred = 0;
    const directories = items.filter((item) => item.kind === 'directory').sort((a, b) => a.relativePath.split('/').length - b.relativePath.split('/').length);
    const completed: CopyItem[] = [];
    try {
      for (const item of directories) {
        if (this.disposed) return;
        if (this.copyProgress?.stopping) throw new CopyCancelled();
        this.updateCopyProgress({ name: item.relativePath, phase: 'transfer' });
        if (source === 'local') {
          const target = posix.join(this.remotePath, ...item.relativePath.split('/'));
          await recovery.run(() => this.client.ensureDir(target, this.remotePath));
        } else {
          const target = path.resolve(localRoot, ...item.relativePath.split('/'));
          if (existingDirectories.has(item.relativePath)) {
            const stat = await fs.lstat(target);
            if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`The local destination '${item.relativePath}' is not a safe folder.`);
          } else await fs.mkdir(target);
        }
        this.updateCopyProgress({ copiedItems: (this.copyProgress?.copiedItems ?? 0) + 1, verifiedItems: (this.copyProgress?.verifiedItems ?? 0) + 1 });
        completed.push(item);
      }

      for (const item of items.filter((candidate) => candidate.kind === 'file')) {
        if (this.disposed) return;
        if (this.copyProgress?.stopping) throw new CopyCancelled();
        this.updateCopyProgress({ name: item.relativePath, phase: 'transfer' });
        if (source === 'local') {
          const target = posix.join(this.remotePath, ...item.relativePath.split('/'));
          const previousSize = recheckedConflicts.get(item.relativePath);
          const uploadRevision = this.connectionRevision;
          this.activeUploadDirectory = posix.dirname(target);
          let stagedRevision = uploadRevision;
          await replaceRemoteFile(
            (stagingPath, restart) => recovery.run(async retry => {
              if (retry) {
                const stat = await fs.lstat(item.sourcePath);
                if (!stat.isFile() || stat.size !== item.size) throw new Error(`Source '${item.relativePath}' changed during recovery.`);
                const entries = await this.client.list(posix.dirname(target));
                const partial = entries.find(entry => entry.name === posix.basename(stagingPath));
                if (partial && (!partial.isFile || partial.isSymbolicLink)) {
                  cleanupFailures.add(stagingPath);
                  throw new Error(`Unsafe temporary file '${stagingPath}'.`);
                }
                await this.assertUploadTarget(entries, target, previousSize);
                this.updateCopyProgress({ transferred: completedTransferred, phase: 'transfer' });
                // A server can finish STOR and lose the control connection before the 226 reply.
                if (partial && await this.copyFileSize(partial, stagingPath) === item.size) {
                  this.updateCopyProgress({ phase: 'verify' });
                  if (await this.recoveredUploadMatches(item, stagingPath)) {
                    await this.assertUploadTarget(await this.client.list(posix.dirname(target)), target, previousSize);
                    stagedRevision = this.connectionRevision;
                    this.updateCopyProgress({ transferred: completedTransferred + item.size });
                    return;
                  }
                }
                // Retry from byte zero under a new name, even if the old upload is still locked.
                stagingPath = restart();
                this.updateCopyProgress({ phase: 'transfer' });
              }
              await this.runTrackedTransfer('upload', total, item.size, completedTransferred, () => this.client.uploadFrom(item.sourcePath, stagingPath));
              this.updateCopyProgress({ phase: 'verify' });
              const uploadedSize = await this.client.size(stagingPath);
              if (uploadedSize !== item.size) throw new Error(`Upload validation failed for '${item.relativePath}': expected ${item.size} bytes, received ${uploadedSize}.`);
              await this.assertUploadTarget(await this.client.list(posix.dirname(target)), target, previousSize);
              stagedRevision = this.connectionRevision;
            }),
            target,
            previousSize !== undefined,
            (from, to, step) => step === 'restore'
              ? this.restoreOriginal(recovery, from, to, previousSize)
              : this.renameDuringCopy(recovery, from, to, step === 'publish' ? item.size : previousSize, step === 'publish' ? { item, stagedRevision } : undefined),
            async remotePath => {
              if (remotePath.endsWith('.uploading')) {
                if (cleanupFailures.has(remotePath)) return;
                try {
                  await this.client.remove(remotePath);
                } catch {
                  const entries = this.client.closed ? undefined : await this.client.list(posix.dirname(remotePath)).catch(() => undefined);
                  if (!entries || entries.some(entry => entry.name === posix.basename(remotePath))) cleanupFailures.add(remotePath);
                }
                return;
              }
              await recovery.run(async retry => {
                if (retry) {
                  const entries = await this.client.list(posix.dirname(target));
                  await this.assertUploadTarget(entries, target, item.size);
                  if (!entries.some(entry => entry.name === posix.basename(remotePath))) return;
                  await this.assertUploadTarget(entries, remotePath, previousSize);
                  await this.verifyRecoveredUpload(item, target);
                }
                await this.client.remove(remotePath);
              });
            }
          );
          const nested = this.activeUploadDirectory !== this.remotePath;
          this.activeUploadDirectory = undefined;
          if (nested && uploadRevision !== this.connectionRevision && this.client instanceof FtpTransport) {
            const ftp = this.client;
            await recovery.run(async retry => {
              // Reconnect already restores the panel directory when no upload is active.
              if (!retry) await ftp.changeDirectory(this.remotePath);
            });
          }
        } else {
          const target = path.resolve(localRoot, ...item.relativePath.split('/'));
          const conflict = localConflicts.get(target);
          await recovery.run(async retry => {
            if (retry) {
              const entries = await this.client.list(posix.dirname(item.sourcePath));
              const current = entries.find(entry => entry.name === posix.basename(item.sourcePath));
              if (!current?.isFile || current.isSymbolicLink || await this.copyFileSize(current, item.sourcePath) !== item.size) throw new Error(`Source '${item.relativePath}' changed during recovery.`);
              for (let parent = path.dirname(target); parent !== localRoot; parent = path.dirname(parent)) {
                if (!(await fs.lstat(parent)).isDirectory()) throw new Error(`Unsafe destination folder '${parent}'.`);
              }
              if (conflict) assertUnchangedFile(target, conflict, await fs.lstat(target));
              this.updateCopyProgress({ transferred: completedTransferred, phase: 'transfer' });
            }
            await downloadAtomically(target, async stagingPath => {
              await this.runTrackedTransfer('download', total, item.size, completedTransferred, () => this.client.downloadTo(stagingPath, item.sourcePath));
              this.updateCopyProgress({ phase: 'verify' });
              const downloadedSize = (await fs.stat(stagingPath)).size;
              if (downloadedSize !== item.size) throw new Error(`Download validation failed for '${item.relativePath}': expected ${item.size} bytes, received ${downloadedSize}.`);
              if (conflict) assertUnchangedFile(target, conflict, await fs.lstat(target));
            }, Boolean(conflict));
          });
        }
        completedTransferred += item.size;
        this.updateCopyProgress({
          verified: completedTransferred,
          copiedItems: (this.copyProgress?.copiedItems ?? 0) + 1,
          verifiedItems: (this.copyProgress?.verifiedItems ?? 0) + 1
        });
        completed.push(item);
      }
    } catch (error) {
      const changed = completed.filter((item) => item.originalPath && item.originalPath !== item.relativePath);
      if (error instanceof CopyCancelled) throw error;
      if (changed.length) throw new Error(`${errorMessage(error)}\n\nCompleted items renamed because of destination filesystem limitations:\n${changed.map((item) => `${item.originalPath} → ${item.relativePath}`).join('\n')}`);
      throw error;
    }

    const remoteLabel = source === 'local' ? `to ${this.client.protocol.toUpperCase()}` : 'to the local folder';
    const count = files.length - skipped;
    if (skipIdentical) await this.reportTransfer(`Copied ${count} file${count === 1 ? '' : 's'} ${remoteLabel}. Skipped ${skipped} identical file${skipped === 1 ? '' : 's'}.`);
    else await this.reportTransfer(`Copied ${items.length} item${items.length === 1 ? '' : 's'} ${remoteLabel}.`);
    const changed = completed.filter((item) => item.originalPath && item.originalPath !== item.relativePath);
    if (changed.length) this.post({
      type: 'copy-renamed',
      message: 'Some names were changed because the destination filesystem cannot distinguish the original names.',
      renamedItems: changed.map((item) => ({ originalName: item.originalPath!, newName: item.relativePath }))
    });
  }

  private async copyFileSize(entry: RemoteEntry, remotePath: string): Promise<number> {
    // basic-ftp also reports zero when an MLSD entry omits its size.
    const ambiguousZero = entry.size === 0 && this.client.protocol !== 'sftp';
    const size = !ambiguousZero && Number.isSafeInteger(entry.size) && entry.size >= 0
      ? entry.size : await this.client.size(remotePath);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Could not determine the size of remote file '${remotePath}'.`);
    return size;
  }

  private async assertUploadTarget(entries: RemoteEntry[], target: string, previousSize?: number): Promise<void> {
    const current = entries.find(entry => entry.name === posix.basename(target));
    if (!current && previousSize === undefined) return;
    if (previousSize === undefined || !current?.isFile || current.isSymbolicLink || await this.copyFileSize(current, target) !== previousSize) {
      throw new Error(`The destination '${target}' changed during upload. Review the folder and copy again.`);
    }
  }

  private async restoreOriginal(recovery: CopyRecovery, backup: string, target: string, size?: number): Promise<void> {
    await recovery.restore(async () => {
      const entries = await this.client.list(posix.dirname(target));
      const original = entries.find(entry => entry.name === posix.basename(backup));
      const current = entries.find(entry => entry.name === posix.basename(target));
      if (!original && current) {
        // The backup rename never happened, or a previous restore lost its reply.
        await this.assertUploadTarget(entries, target, size);
        return;
      }
      if (current) throw new Error('The destination already exists. The backup was left untouched.');
      await this.assertUploadTarget(entries, backup, size);
      await this.client.rename(backup, target);
    }, () => this.disposed);
  }

  private async renameDuringCopy(
    recovery: CopyRecovery, from: string, to: string, size: number | undefined,
    upload?: { item: CopyItem; stagedRevision: number }
  ): Promise<void> {
    await recovery.run(async retry => {
      // A reconnect during the backup step also invalidates the previous staging check.
      if (retry || (upload && upload.stagedRevision !== this.connectionRevision)) {
        const entries = await this.client.list(posix.dirname(from));
        const source = entries.find(entry => entry.name === posix.basename(from));
        const target = entries.find(entry => entry.name === posix.basename(to));
        if (Boolean(source) === Boolean(target) || (!retry && target)) throw new Error(`Cannot safely resume rename from '${from}' to '${to}'. Review both paths.`);
        const existing = source ? from : to;
        await this.assertUploadTarget(entries, existing, size);
        if (upload) await this.verifyRecoveredUpload(upload.item, existing);
        if (!source) return;
        if (upload) {
          // A different file could appear while the staged bytes were being checked.
          await this.assertUploadTarget(await this.client.list(posix.dirname(to)), to);
        }
      }
      await this.client.rename(from, to);
    });
  }

  private async verifyRecoveredUpload(item: CopyItem, remotePath: string): Promise<void> {
    if (!await this.recoveredUploadMatches(item, remotePath)) {
      throw new Error(`Cannot confirm upload of '${item.relativePath}'. The remote content differs from the source.`);
    }
  }

  // Only on recovery. Ordinary Skip identical never reads file data.
  private async recoveredUploadMatches(item: CopyItem, remotePath: string): Promise<boolean> {
    const local = createHash('sha256');
    const remote = createHash('sha256');
    const stat = await fs.lstat(item.sourcePath);
    if (!stat.isFile() || stat.size !== item.size) throw new Error(`Source '${item.relativePath}' changed during recovery.`);
    for await (const chunk of fsSync.createReadStream(item.sourcePath)) local.update(chunk);
    let received = 0;
    const sink = new Writable({
      write(chunk, _encoding, done) {
        received += chunk.length;
        remote.update(chunk);
        done();
      }
    });
    try {
      await Promise.all([finished(sink), this.client.downloadTo(sink, remotePath)]);
    } finally {
      sink.destroy();
    }
    return received === item.size && local.digest().equals(remote.digest());
  }

  private postPreparation(phase: string, name: string, count: number, total?: number): void {
    if (!this.disposed) this.post({ type: 'copy-preparation', preparation: { phase, name, count, total } });
  }

  private beginCopyProgress(direction: CopyProgress['direction'], name: string, total: number, totalItems: number, skipped = 0): void {
    this.copyProgress = { transferId: randomBytes(16).toString('hex'), direction, name, total, transferred: 0, verified: 0, totalItems, copiedItems: skipped, verifiedItems: skipped, phase: 'transfer' };
    this.post({ type: 'copy-progress', progress: this.copyProgress });
  }

  private updateCopyProgress(update: Partial<CopyProgress>): void {
    if (!this.copyProgress) return;
    this.copyProgress = { ...this.copyProgress, ...update };
    this.post({ type: 'copy-progress', progress: this.copyProgress });
  }

  private async runTrackedTransfer<T>(direction: CopyProgress['direction'], total: number, fileSize: number, completedBytes: number, transfer: () => Promise<T>, onProgress?: (transferred: number) => void): Promise<T> {
    if (this.copyProgress?.stopping) throw new CopyCancelled();
    let latestBytes = 0;
    this.client.trackProgress((info) => {
      if (info.type !== direction) return;
      latestBytes = Math.max(latestBytes, info.bytes);
      const transferred = Math.min(total, completedBytes + Math.min(latestBytes, fileSize));
      this.updateCopyProgress({ transferred });
      onProgress?.(transferred);
    });
    try {
      this.transferring = true;
      const result = await transfer();
      this.updateCopyProgress({ transferred: Math.min(total, completedBytes + fileSize) });
      onProgress?.(Math.min(total, completedBytes + fileSize));
      return result;
    } finally {
      this.transferring = false;
      this.client.trackProgress();
      if (this.copyProgress?.stopping) {
        // Restore the session for staging cleanup, without retrying the cancelled file.
        if (this.recovery && this.profile && !this.connected && !this.disposed) {
          await this.reconnectForCopy(this.profile, this.remotePath, () => this.disposed).catch(() => undefined);
        }
        throw new CopyCancelled();
      }
    }
  }

  private async scanLocalSelection(requestedPaths: string[]): Promise<CopyItem[]> {
    const directory = path.resolve(this.localPath);
    const selected = [...new Set(requestedPaths.map((selectedPath) => path.resolve(selectedPath)))];
    const items: CopyItem[] = [];
    const visit = async (sourcePath: string, relativePath: string): Promise<void> => {
      if (this.disposed) return;
      this.postPreparation('Scanning files', relativePath, items.length);
      const name = posix.basename(relativePath);
      validateCopyName(name);
      const stat = await fs.lstat(sourcePath);
      if (stat.isSymbolicLink()) throw new Error(`Cannot recursively copy symbolic link '${relativePath}'.`);
      if (stat.isDirectory()) {
        items.push({ sourcePath, relativePath, kind: 'directory', size: 0 });
        this.postPreparation('Scanning files', relativePath, items.length);
        const children = await fs.readdir(sourcePath);
        for (const child of children) await visit(path.join(sourcePath, child), posix.join(relativePath, child));
      } else if (stat.isFile()) {
        items.push({ sourcePath, relativePath, kind: 'file', size: stat.size });
        this.postPreparation('Scanning files', relativePath, items.length);
      } else {
        throw new Error(`Cannot copy unsupported local item '${relativePath}'.`);
      }
    };

    for (const selectedPath of selected) {
      if (path.dirname(selectedPath) !== directory) throw new Error('Select items from the current local folder.');
      await visit(selectedPath, path.basename(selectedPath));
    }
    return items;
  }

  private async scanRemoteSelection(requestedPaths: string[]): Promise<CopyItem[]> {
    const directory = normalizeRemotePath(this.remotePath);
    const selected = [...new Set(requestedPaths.map((selectedPath) => normalizeRemotePath(selectedPath)))];
    const roots = await this.client.list(directory);
    const items: CopyItem[] = [];
    const visit = async (sourcePath: string, relativePath: string, entry: RemoteEntry): Promise<void> => {
      if (this.disposed) return;
      this.postPreparation('Scanning files', relativePath, items.length);
      validateCopyName(entry.name);
      if (entry.isSymbolicLink) throw new Error(`Cannot recursively copy remote symbolic link '${relativePath}'.`);
      if (entry.isDirectory) {
        items.push({ sourcePath, relativePath, kind: 'directory', size: 0 });
        this.postPreparation('Scanning files', relativePath, items.length);
        for (const child of await this.client.list(sourcePath)) {
          if (child.name === '.' || child.name === '..') continue;
          await visit(posix.join(sourcePath, child.name), posix.join(relativePath, child.name), child);
        }
      } else if (entry.isFile) {
        const size = await this.copyFileSize(entry, sourcePath);
        items.push({ sourcePath, relativePath, kind: 'file', size });
        this.postPreparation('Scanning files', relativePath, items.length);
      } else {
        throw new Error(`Cannot copy unsupported remote item '${relativePath}'.`);
      }
    };

    for (const selectedPath of selected) {
      if (posix.dirname(selectedPath) !== directory) throw new Error('Select items from the current remote folder.');
      const entry = roots.find((candidate) => candidate.name === posix.basename(selectedPath));
      if (!entry) throw new Error(`Remote item '${posix.basename(selectedPath)}' no longer exists.`);
      await visit(selectedPath, entry.name, entry);
    }
    return items;
  }

  private async checkCopyDestinations(source: Pane, items: CopyItem[], localRoot: string, localConflicts: Map<string, LocalFileStat>, phase = 'Checking destination'): Promise<Map<string, number>> {
    let checked = 0;
    const progress = (item: CopyItem): void => this.postPreparation(phase, item.relativePath, ++checked, items.length);
    if (source === 'remote') {
      const conflicts = new Map<string, number>();
      for (const item of items) {
        if (this.disposed) return conflicts;
        progress(item);
        const target = path.resolve(localRoot, ...item.relativePath.split('/'));
        const relative = path.relative(localRoot, target);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('A selected item would escape the local destination folder.');
        let stat: Awaited<ReturnType<typeof fs.lstat>>;
        try {
          stat = await fs.lstat(target);
        } catch (error) {
          if (isMissingPath(error)) {
            localConflicts.delete(target);
            continue;
          }
          throw error;
        }
        if (item.originalPath && item.originalPath !== item.relativePath) throw new Error(`The renamed destination '${item.relativePath}' appeared while preparing the copy. Copy again.`);
        if (stat.isSymbolicLink()) throw new Error(`The local destination '${item.relativePath}' is a symbolic link.`);
        if (item.kind === 'directory' && !stat.isDirectory()) throw new Error(`The local destination '${item.relativePath}' is a file, not a folder.`);
        if (item.kind === 'file' && stat.isDirectory()) throw new Error(`The local destination '${item.relativePath}' is a folder, not a file.`);
        if (item.kind === 'file') {
          if (!stat.isFile()) throw new Error(`The destination '${target}' is not a regular file.`);
          const previous = localConflicts.get(target);
          if (previous) assertUnchangedFile(target, previous, stat);
          else localConflicts.set(target, stat);
          conflicts.set(item.relativePath, Number(stat.size));
        }
      }
      return conflicts;
    }

    const root = normalizeRemotePath(this.remotePath);
    const cache = new Map<string, RemoteEntry[]>();
    cache.set(root, await this.client.list(root));
    const directories = items.filter((item) => item.kind === 'directory').sort((a, b) => a.relativePath.split('/').length - b.relativePath.split('/').length);
    for (const item of directories) {
      if (this.disposed) return new Map();
      progress(item);
      const target = posix.join(root, ...item.relativePath.split('/'));
      const parent = posix.dirname(target);
      const entry = cache.get(parent)?.find((candidate) => candidate.name === posix.basename(target));
      if (entry) {
        if (entry.isSymbolicLink) throw new Error(`The remote destination '${item.relativePath}' is a symbolic link.`);
        if (!entry.isDirectory) throw new Error(`The remote destination '${item.relativePath}' is a file, not a folder.`);
        cache.set(target, await this.client.list(target));
      } else {
        cache.set(target, []);
      }
    }

    const conflicts = new Map<string, number>();
    for (const item of items.filter((candidate) => candidate.kind === 'file')) {
      if (this.disposed) return conflicts;
      progress(item);
      const target = posix.join(root, ...item.relativePath.split('/'));
      const entry = cache.get(posix.dirname(target))?.find((candidate) => candidate.name === posix.basename(target));
      if (!entry) continue;
      if (entry.isSymbolicLink) throw new Error(`The remote destination '${item.relativePath}' is a symbolic link.`);
      if (!entry.isFile) throw new Error(`The remote destination '${item.relativePath}' is a folder, not a file.`);
      conflicts.set(item.relativePath, await this.copyFileSize(entry, target));
    }
    return conflicts;
  }

  private async renameEntry(pane: Pane | undefined, requestedPath: string | undefined): Promise<void> {
    if ((pane !== 'local' && pane !== 'remote') || !requestedPath) throw new Error('Select a file or folder to rename.');
    if (pane === 'remote') this.requireConnection();
    const directory = pane === 'local' ? path.resolve(this.localPath) : normalizeRemotePath(this.remotePath);
    const revision = pane === 'local' ? this.localRevision : this.remoteRevision;
    const connectionRevision = this.connectionRevision;
    const client = this.client;
    const check = (): void => {
      if (this.disposed || (pane === 'local'
        ? this.localRevision !== revision || path.resolve(this.localPath) !== directory
        : this.remoteRevision !== revision || normalizeRemotePath(this.remotePath) !== directory || !this.connected || this.connectionRevision !== connectionRevision || this.client !== client)) {
        throw new Error('The pane or connection changed while renaming. Try again.');
      }
    };
    const [target] = await this.getSelectedTargets(pane, [requestedPath]);
    check();
    const { confirmed, name } = await this.requestDialog({
      title: 'Rename', message: 'New name', name: target.name, cancelLabel: 'Cancel', confirmLabel: 'Rename'
    });
    if (this.disposed || !confirmed || typeof name !== 'string' || name === target.name) return;
    check();
    const error = validateRename(pane, name);
    if (error) throw new Error(error);
    const destination = pane === 'local' ? path.join(directory, name) : posix.join(directory, name);
    if (pane === 'local') {
      const [current] = await this.getSelectedTargets(pane, [target.path]);
      check();
      if (current.kind !== target.kind) throw new Error('The selected item changed while renaming. Try again.');
    } else {
      const entries = await client.list(directory);
      check();
      const current = entries.find((entry) => entry.name === target.name);
      if (!current || (current.isDirectory && !current.isSymbolicLink ? 'directory' : 'file') !== target.kind) throw new Error('The selected item changed while renaming. Try again.');
      if (entries.some((entry) => entry.name === name)) throw new Error('An item with that name already exists.');
    }
    await this.applyRename(pane, target.path, destination);
  }

  private async applyRename(pane: Pane, source: string, destination: string): Promise<void> {
    if (pane === 'local') await vscode.workspace.fs.rename(vscode.Uri.file(source), vscode.Uri.file(destination), { overwrite: false });
    else await this.client.rename(source, destination);
    const visible = pane === 'local' ? path.dirname(source) === this.localPath : posix.dirname(source) === this.remotePath;
    if (visible) {
      await this.refreshPane(pane);
      this.post({ type: 'renamed', pane, path: destination });
    }
  }

  private async createFolder(pane: Pane | undefined): Promise<void> {
    if (!pane) return;
    if (pane === 'remote') this.requireConnection();
    const directory = pane === 'local' ? this.localPath : this.remotePath;
    const connectionRevision = this.connectionRevision;
    const { confirmed, name } = await this.requestDialog({
      title: 'New folder', message: 'Folder name', name: '', hint: directory, cancelLabel: 'Cancel', confirmLabel: 'Create'
    });
    if (this.disposed || !confirmed || typeof name !== 'string') return;
    if (pane === 'local' ? this.localPath !== directory : this.remotePath !== directory || this.connectionRevision !== connectionRevision) {
      throw new Error('The pane or connection changed. Try again.');
    }
    const error = validateFolderName(name);
    if (error) throw new Error(error);
    const folderName = name.trim();

    if (pane === 'local') {
      await fs.mkdir(path.join(this.localPath, folderName));
    } else {
      const target = posix.join(this.remotePath, folderName);
      await this.client.createDir(target);
    }
    await this.reportTransfer(`Created folder ${folderName}.`);
  }

  private async deleteEntries(pane: Pane | undefined, requestedPaths: string[]): Promise<void> {
    if (!pane) throw new Error('Choose a file panel before deleting.');
    if (pane === 'remote') this.requireConnection();

    const targets = await this.getSelectedTargets(pane, requestedPaths);
    if (this.disposed) return;
    const names = targets.slice(0, 8).map((target) => target.kind === 'directory' ? `${target.name}/` : target.name);
    if (targets.length > names.length) names.push(`… and ${targets.length - names.length} more`);
    const location = pane === 'local' ? this.localPath : this.remotePath;
    const protocol = this.client.protocol.toUpperCase();
    const folderNote = targets.some((target) => target.kind === 'directory')
      ? pane === 'local'
        ? 'Selected folders and their contents will be moved to the system Trash when supported.'
        : `Selected ${protocol} folders and all their contents will be permanently deleted.`
      : pane === 'local'
        ? 'Selected files will be moved to the system Trash when supported.'
        : `Selected ${protocol} files will be permanently deleted.`;
    const confirmation = await this.showMessageDialog({
      title: 'Delete selected items?',
      message: `Delete ${targets.length} selected item${targets.length === 1 ? '' : 's'} from ${pane === 'local' ? 'local' : protocol} folder ${location}?\n\n${names.join('\n')}\n\n${folderNote}`,
      severity: 'warning', cancelLabel: 'Cancel', confirmLabel: 'Delete', confirmTone: 'danger'
    });
    if (this.disposed) return;
    if (!confirmation) return this.reportTransfer('Deletion cancelled.');

    this.post({ type: 'delete-started' });
    const confirmedTargets = await this.getSelectedTargets(pane, requestedPaths);
    if (this.disposed) return;
    if (confirmedTargets.some((target, index) => target.path !== targets[index]?.path || target.kind !== targets[index]?.kind)) {
      throw new Error('The selected items changed while confirmation was open. Refresh the folder and try again.');
    }

    let deleted = 0;
    for (const target of confirmedTargets) {
      if (this.disposed) return;
      try {
        if (pane === 'local') {
          await vscode.workspace.fs.delete(vscode.Uri.file(target.path), { recursive: target.kind === 'directory', useTrash: true });
        } else if (target.kind === 'directory') {
          await this.client.removeDir(target.path);
        } else {
          await this.client.remove(target.path);
        }
        deleted += 1;
      } catch (error) {
        throw new Error(`${deleted ? `Deleted ${deleted} of ${confirmedTargets.length} selected items; ` : ''}failed to delete '${target.name}': ${errorMessage(error)}`);
      }
    }

    const transfer = `Deleted ${deleted} item${deleted === 1 ? '' : 's'} from ${pane === 'local' ? 'local' : protocol} folder.`;
    if (pane === 'local') return this.reportTransfer(transfer);

    let remoteEntries: FileEntry[];
    try {
      remoteEntries = mapRemoteEntries(await this.client.list(location), location);
    } catch (error) {
      if (this.client.closed) this.markConnectionLost();
      return this.post({ type: 'error', operation: 'delete',
        error: `Could not verify deletion in '${location}': ${errorMessage(error)}. Check the folder before retrying.` });
    }
    const listed = new Set(remoteEntries.map((entry) => entry.path));
    const remaining = confirmedTargets.filter((target) => listed.has(target.path));
    if (remaining.length) {
      const paths = remaining.slice(0, 8).map((target) => target.path).join('\n');
      return this.post({ type: 'error', operation: 'delete', remotePath: location, remoteEntries,
        error: `The server still lists ${remaining.length} of ${confirmedTargets.length} selected items after deletion:\n${paths}\n\nSome contents may already have been deleted. Refresh the folder before retrying.` });
    }
    this.post({ type: 'data', remotePath: location, remoteEntries, connected: this.connected, transfer });
  }

  private async getSelectedTargets(pane: Pane, requestedPaths: string[]): Promise<Array<{ name: string; path: string; kind: FileEntry['kind'] }>> {
    if (!requestedPaths.length) throw new Error('Select at least one file or folder to delete.');
    const directory = pane === 'local' ? path.resolve(this.localPath) : normalizeRemotePath(this.remotePath);
    const paths = [...new Set(requestedPaths.map((requestedPath) => {
      if (typeof requestedPath !== 'string' || !requestedPath) throw new Error('The selection contains an invalid path.');
      const target = pane === 'local' ? path.resolve(requestedPath) : normalizeRemotePath(requestedPath);
      const parent = pane === 'local' ? path.dirname(target) : posix.dirname(target);
      if (target === directory || parent !== directory) throw new Error('Select only items directly inside the current folder.');
      return target;
    }))];

    if (pane === 'local') {
      const entries = await readLocalEntries(directory);
      const targets: Array<{ name: string; path: string; kind: FileEntry['kind'] }> = [];
      for (const target of paths) {
        const entry = entries.find((candidate) => candidate.path === target);
        if (!entry) throw new Error('A selected local item no longer exists. Refresh the folder and try again.');
        const stat = await fs.lstat(target);
        const kind = stat.isSymbolicLink() ? 'file' : stat.isDirectory() ? 'directory' : 'file';
        targets.push({ name: entry.name, path: target, kind });
      }
      return targets;
    }

    this.requireConnection();
    const entries = await this.client.list(directory);
    const targets: Array<{ name: string; path: string; kind: FileEntry['kind'] }> = [];
    for (const target of paths) {
      const entry = entries.find((candidate) => candidate.name !== '.' && candidate.name !== '..' && posix.join(directory, candidate.name) === target);
      if (!entry) throw new Error('A selected remote item no longer exists. Refresh the folder and try again.');
      targets.push({ name: entry.name, path: target, kind: entry.isDirectory && !entry.isSymbolicLink ? 'directory' : 'file' });
    }
    return targets;
  }

  private async openFile(pane: Pane | undefined, selectedPath: string | undefined): Promise<void> {
    if (!pane || !selectedPath) return;
    if (pane === 'local') {
      const filePath = path.resolve(selectedPath);
      if (path.dirname(filePath) !== this.localPath) throw new Error('Select a file in the current local folder.');
      if (!(await readLocalEntries(this.localPath)).some((entry) => entry.path === filePath && entry.kind === 'file')) {
        throw new Error('Select a file to open.');
      }
      if (!(await fs.stat(filePath)).isFile()) throw new Error('Select a file to open.');
      if (this.disposed) return;
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      await vscode.window.showTextDocument(document, { preview: true });
      return;
    }

    this.requireConnection();
    const remotePath = normalizeRemotePath(selectedPath);
    if (posix.dirname(remotePath) !== normalizeRemotePath(this.remotePath)) throw new Error('Select a file in the current remote folder.');
    const remoteEntry = (await this.client.list(this.remotePath)).find((entry) => posix.join(this.remotePath, entry.name) === remotePath);
    if (!remoteEntry?.isFile) throw new Error('Select a remote file to open.');
    if (remoteEntry.size > MAX_PREVIEW_BYTES) throw new Error('Remote preview is limited to 5 MiB. Copy the file to open it locally.');
    if (this.disposed) return;
    const token = randomBytes(16).toString('hex');
    CommanderPanel.readonlyDocuments.set(token, { panel: this, path: remotePath, content: await this.readRemoteFile(remotePath) });
    const uri = vscode.Uri.from({
      scheme: 'bm-ftp-readonly',
      authority: token,
      path: `/🔒 ${posix.basename(remotePath)}`
    });
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document, { preview: true });
    } catch (error) {
      CommanderPanel.readonlyDocuments.delete(token);
      throw error;
    }
  }

  private async copyPath(pane: Pane | undefined, selectedPath: string | undefined, relative: boolean): Promise<void> {
    if (!pane || !selectedPath) throw new Error('Select a file or folder first.');

    let clipboardPath: string;
    if (pane === 'local') {
      const target = path.resolve(selectedPath);
      if (path.dirname(target) !== this.localPath) throw new Error('The selected local item is no longer in the open folder. Refresh and try again.');
      const entry = (await readLocalEntries(this.localPath)).find((candidate) => candidate.path === target);
      if (!entry) throw new Error('The selected local item no longer exists. Refresh and try again.');

      if (relative) {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(target));
        if (!workspaceFolder) throw new Error('Relative paths are available only for items inside an open VS Code workspace folder.');
        const relativePath = path.relative(workspaceFolder.uri.fsPath, target) || '.';
        clipboardPath = relativePath === '.' ? relativePath : `${path.sep}${relativePath}`;
      } else {
        clipboardPath = target;
      }
    } else {
      if (relative) throw new Error('Relative paths are available only for local items inside an open VS Code workspace folder.');
      this.requireConnection();
      const target = normalizeRemotePath(selectedPath);
      if (posix.dirname(target) !== normalizeRemotePath(this.remotePath)) throw new Error('The selected remote item is no longer in the open folder. Refresh and try again.');
      const entry = (await this.client.list(this.remotePath)).find((candidate) => posix.join(this.remotePath, candidate.name) === target);
      if (!entry || !this.profile) throw new Error('The selected remote item no longer exists. Refresh and try again.');

      const host = this.profile.host.includes(':') && !this.profile.host.startsWith('[')
        ? `[${this.profile.host}]`
        : this.profile.host;
      const url = new URL(`${this.profile.protocol}://${host}`);
      url.username = '';
      url.password = '';
      url.port = String(this.profile.port);
      url.pathname = target.split('/').map((segment) => encodeURIComponent(segment)).join('/');
      clipboardPath = url.toString();
    }

    await vscode.env.clipboard.writeText(clipboardPath);
    this.post({ type: 'data', transfer: relative ? 'Relative path copied.' : 'Path copied.' });
  }

  private async readRemoteFile(remotePath: string): Promise<string> {
    this.requireConnection();
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    let bytes = 0;
    const limitError = new Error('Remote preview is limited to 5 MiB. Copy the file to open it locally.');
    stream.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_PREVIEW_BYTES) stream.destroy(limitError);
      else chunks.push(chunk);
    });
    const completed = finished(stream);
    try {
      await Promise.all([this.client.downloadTo(stream, remotePath), completed]);
    } catch (error) {
      stream.destroy();
      if (this.client.closed) this.markConnectionLost();
      throw bytes > MAX_PREVIEW_BYTES ? limitError : error;
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  private isGrantSessionCurrent(sessionId: string, connectionRevision: number): boolean {
    return CommanderPanel.current === this && !this.disposed && this.agentSessionId === sessionId && this.connectionRevision === connectionRevision;
  }

  private async grantAgentAccess(root: string, localRoot: string, expectedSessionId: string, grantRemote = true, expectedRevision = this.connectionRevision): Promise<void> {
    if (!this.isGrantSessionCurrent(expectedSessionId, expectedRevision)) throw new Error('The remote session changed while access was being granted. Try again.');
    this.revokeAgentAccess();
    this.agentRoot = root;
    this.remoteAccessGranted = grantRemote;
    this.localAgentRoot = localRoot;
    this.localAgentGrantId = randomBytes(16).toString('hex');
    const bridge = new AgentBridge((request) => this.handleAgentRequest(request));
    this.agentBridge = bridge;
    try { await bridge.start(); }
    catch (error) {
      bridge.dispose();
      if (this.agentBridge === bridge) this.revokeAgentAccess();
      throw error;
    }
    if (!this.isGrantSessionCurrent(expectedSessionId, expectedRevision) || this.agentBridge !== bridge) {
      bridge.dispose();
      if (this.agentBridge === bridge) this.revokeAgentAccess();
      throw new Error('The remote session changed while access was being granted. Try again.');
    }
    if (process.platform !== 'win32') {
      const runtimePaths = getCodexRuntimePaths(this.context.globalStorageUri.fsPath);
      if (await isCodexConfigured(runtimePaths.runtime)) {
        try {
          const record = await publishCodexGrant(runtimePaths.grants, bridge, expectedSessionId);
          if (!this.isGrantSessionCurrent(expectedSessionId, expectedRevision) || this.agentBridge !== bridge) {
            await removeCodexGrant(record);
            bridge.dispose();
            if (this.agentBridge === bridge) this.revokeAgentAccess();
            throw new Error('The remote session changed while access was being granted. Try again.');
          }
          this.codexGrantFile = record;
        } catch (error) {
          if (!this.isGrantSessionCurrent(expectedSessionId, expectedRevision) || this.agentBridge !== bridge) throw error;
          void this.showMessageDialog({
            title: 'Codex was not notified',
            message: `Agent access is active in bm.ftp, but Codex could not be notified: ${errorMessage(error)}`,
            severity: 'warning'
          });
        }
      }
    }
    CommanderPanel.agentAccessChanged.fire();
    this.postAgentAccessState();
  }

  private advanceConnectionRevision(): void {
    this.connectionRevision++;
    this.postAgentAccessState();
  }

  private revokeAgentAccess(): void {
    for (const job of this.agentCopyJobs.values()) job.abort.abort();
    this.agentCopyJobs.clear();
    this.agentAccessRevision++;
    this.remoteAccessGranted = false;
    this.localAgentRoot = undefined;
    this.localAgentGrantId = '';
    void removeCodexGrant(this.codexGrantFile).catch(() => undefined);
    this.codexGrantFile = undefined;
    this.agentBridge?.dispose();
    this.agentBridge = undefined;
    CommanderPanel.agentAccessChanged.fire();
    this.postAgentAccessState();
  }

  private postAgentAccessState(): void {
    if (!this.disposed) this.post({ type: 'agent-access', agentAccessActive: Boolean(this.agentBridge && this.localAgentRoot), agentRemoteAccess: Boolean(this.agentBridge && this.localAgentRoot && this.remoteAccessGranted), agentAccessPending: this.agentGrantPending });
  }

  private getAgentServerDefinition(): vscode.McpStdioServerDefinition[] {
    if (!this.agentBridge) return [];
    const entry = path.join(this.context.extensionPath, 'mcp', 'server.mjs');
    return [new vscode.McpStdioServerDefinition(
      'bm.ftp', process.execPath, ['--ms-enable-electron-run-as-node', entry],
      { BM_FTP_AGENT_ENDPOINT: this.agentBridge.endpoint, BM_FTP_AGENT_TOKEN: this.agentBridge.token },
      '0.2.0'
    )];
  }

  private async handleAgentRequest(request: AgentRequest): Promise<unknown> {
    if (!this.agentBridge) throw new Error('Agent access has been revoked.');
    const bridge = this.agentBridge;
    const params = request.params;
    if (request.method === 'get_session') {
      return { sessionId: this.agentSessionId, mcpAvailable: true, connected: true, remoteConnected: this.connected, remoteAccessGranted: this.remoteAccessGranted, protocol: this.connected ? this.profile?.protocol : undefined, allowedRoot: this.agentRoot, localRoot: this.localAgentRoot, capabilities: [...(this.localAgentRoot || this.remoteAccessGranted ? ['rename'] : []), ...(this.remoteAccessGranted ? ['list_directory', 'list_remote_directory', 'select_remote_files', 'search_files', 'read_file', ...(this.localAgentRoot ? ['download_to_local', 'copy_to_local', 'get_copy_status', 'cancel_copy'] : [])] : []), ...(this.localAgentRoot ? ['get_local_pane', 'list_local_directory', 'select_local_files', 'find_local_directories', 'navigate_local', 'search_local_text_and_select', 'read_local_file'] : [])], limits: { maxDirectoryEntries: 1000, maxSearchDepth: 8, maxSearchDirectories: 2000, maxSearchResults: 1000, maxReadBytes: 1048576, maxReadLines: 400 } };
    }
    if (params.sessionId !== this.agentSessionId) {
      const message = 'The remote session changed. Initialize the agent connection again.';
      if (request.method === 'download_to_local') {
        const detail = `${message}\nCompleted 0 paths; remaining count is unknown.`;
        this.post({ type: 'error', operation: 'copy', error: detail });
        throw new Error(detail);
      }
      throw new Error(message);
    }
    if (request.method === 'get_copy_status' || request.method === 'cancel_copy') {
      this.requireAgentGrant(bridge, params.sessionId);
      const job = typeof params.jobId === 'string' ? this.agentCopyJobs.get(params.jobId) : undefined;
      if (!job || job.sessionId !== params.sessionId) throw new Error('Copy job not found for this session.');
      if (request.method === 'cancel_copy' && (job.status === 'queued' || job.status === 'running')) job.abort.abort();
      return { jobId: job.id, status: job.status, progress: job.progress, result: job.result, error: job.error, cancellationRequested: job.abort.signal.aborted };
    }
    if (request.method === 'start_copy_to_local') {
      this.requireRemoteAgentGrant(bridge, params.sessionId, this.connectionRevision);
      if (Array.from(this.agentCopyJobs.values()).some((job) => job.status === 'queued' || job.status === 'running')) throw new Error('An agent copy is already in progress.');
      if (!Array.isArray(params.paths) || !params.paths.length || params.paths.some((p) => typeof p !== 'string' || !p) || typeof params.destination !== 'string' || !params.destination) throw new Error('Provide exact remote paths and a local destination.');
      for (const [id, previous] of this.agentCopyJobs) if (previous.status !== 'queued' && previous.status !== 'running') this.agentCopyJobs.delete(id);
      const job: AgentCopyJob = { id: randomBytes(16).toString('hex'), sessionId: this.agentSessionId, status: 'queued', abort: new AbortController() };
      this.agentCopyJobs.set(job.id, job);
      setImmediate(() => {
        job.status = 'running';
        void this.handleAgentRequest({ method: 'download_to_local', params, signal: job.abort.signal, onProgress: (progress) => { job.progress = progress; } })
          .then((result) => { job.result = result; job.status = (result as { cancelled?: boolean }).cancelled ? 'cancelled' : 'completed'; })
          .catch((error) => { job.error = errorMessage(error); job.status = job.abort.signal.aborted ? 'cancelled' : 'failed'; });
      });
      return { jobId: job.id, status: job.status };
    }
    if (request.method.startsWith('local_') || ['get_local_pane', 'list_local_directory', 'select_local_files', 'find_local_directories', 'navigate_local', 'search_local_text_and_select', 'read_local_file'].includes(request.method)) {
      return this.handleLocalAgentRequest(request.method, params, bridge);
    }
    const connectionRevision = this.connectionRevision;
    if (request.method === 'rename') {
      return this.enqueue(() => this.renameAgentEntry(request, bridge, connectionRevision));
    }
    if (request.method === 'download_to_local') {
      return this.enqueue(async () => {
        try {
          this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
          return await this.downloadAgentSelection(params, bridge, connectionRevision, request.signal, request.onProgress);
        }
        catch (error) {
          const message = errorMessage(error);
          const detail = /\nCompleted \d+ paths/.test(message) ? message : `${message}\nCompleted 0 paths; remaining count is unknown.`;
          this.post({ type: 'error', operation: 'copy', error: detail });
          throw new Error(detail);
        }
        finally {
          this.post({ type: 'copy-preparation', preparation: null });
          this.copyProgress = undefined;
          this.post({ type: 'copy-progress', progress: null });
        }
      });
    }
    this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
    if (request.method === 'list_remote_directory' || request.method === 'select_remote_files') {
      return this.handleRemotePaneAgentRequest(request.method, params, bridge, connectionRevision);
    }
    if (request.method === 'list_directory') {
      return this.enqueue(async () => {
        this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
        const target = this.resolveAgentPath(String(params.path ?? '/'));
        await this.assertAgentDirectoryPath(target, bridge, params.sessionId, connectionRevision);
        const entries = mapRemoteEntries(await this.client.list(target), target).filter((entry) => isSafeRemoteName(entry.name));
        this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
        const limit = boundedInteger(params.limit, 200, 1, 1000);
        return { path: String(params.path ?? '/'), entries: entries.slice(0, limit).map(({ name, path: entryPath, kind, size, modifiedTime }) => ({ name, path: this.toAgentPath(entryPath), kind, size, modifiedTime })), truncated: entries.length > limit };
      });
    }
    if (request.method === 'search_files') {
      return this.enqueue(() => this.searchAgentFiles(params, bridge, connectionRevision));
    }
    if (request.method === 'read_file') {
      return this.enqueue(() => this.readAgentFile(params, bridge, connectionRevision));
    }
    throw new Error('Unknown agent operation.');
  }

  private resolveAgentPath(requested: string): string {
    return resolveGrantedRemotePath(this.agentRoot, requested);
  }

  private async renameAgentEntry({ params, signal }: AgentRequest, bridge: AgentBridge, revision: number): Promise<{ pane: Pane; path: string }> {
    const { pane, path: requested, newName, sessionId } = params;
    if ((pane !== 'local' && pane !== 'remote') || typeof requested !== 'string' || !requested || typeof newName !== 'string' || newName.length > 255) {
      throw new Error('Provide a pane, source path and new name.');
    }
    const error = validateRename(pane, newName);
    if (error) throw new Error(error);
    const root = pane === 'local' ? this.localAgentRoot : this.agentRoot;
    if (!root) throw new Error('Agent access has not been granted.');
    const grantId = this.localAgentGrantId;
    const check = (): void => {
      if (signal?.aborted) throw new Error('Rename cancelled.');
      if (pane === 'remote') {
        this.requireRemoteAgentGrant(bridge, sessionId, revision);
        if (this.agentRoot !== root) throw new Error('The remote root changed.');
      } else {
        this.requireAgentGrant(bridge, sessionId);
        if (this.localAgentRoot !== root || this.localAgentGrantId !== grantId) throw new Error('Local agent access changed.');
      }
    };
    check();
    const paths = pane === 'local' ? path : posix;
    const source = pane === 'local' ? await this.resolveLocalAgentPath(root, requested) : this.resolveAgentPath(requested);
    const directory = paths.dirname(source);
    const name = paths.basename(source);
    if (source === root || name === newName || !isSafeRemoteName(name)) throw new Error('Choose an item below the granted root and a different name.');
    if (isSensitiveAgentFilename(name) || isSensitiveAgentFilename(newName)) throw new Error('Sensitive file is blocked.');
    const destination = paths.join(directory, newName);
    const inspect = async (): Promise<FileEntry['kind']> => {
      check();
      const current = pane === 'local' ? this.localPath : this.remotePath;
      if (current === source || current.startsWith(source + paths.sep)) throw new Error('Navigate out of this folder before renaming it.');
      if (pane === 'local') {
        if (await this.resolveLocalAgentPath(root, source) !== source) throw new Error('The local path changed.');
        const stat = await fs.lstat(source);
        if (!stat.isFile() && !stat.isDirectory()) throw new Error('Choose a regular file or folder.');
        if ((await fs.readdir(directory)).includes(newName)) throw new Error('An item with that name already exists.');
        return stat.isDirectory() ? 'directory' : 'file';
      }
      await this.assertAgentDirectoryPath(directory, bridge, sessionId, revision);
      const entries = await this.client.list(directory);
      const entry = entries.find((item) => item.name === name);
      if (!entry || entry.isSymbolicLink || !(entry.isFile || entry.isDirectory)) throw new Error('Choose a regular remote file or folder.');
      if (entries.some((item) => item.name === newName)) throw new Error('An item with that name already exists.');
      return entry.isDirectory ? 'directory' : 'file';
    };
    const kind = await inspect();
    check();
    const confirmed = await this.showMessageDialog({
      title: 'Allow agent rename?', message: `Rename this ${pane} ${kind} in ${directory}?`,
      tableRows: [{ originalName: name, newName }], severity: 'warning', cancelLabel: 'Cancel', confirmLabel: 'Rename'
    }, signal);
    if (!confirmed) throw new Error('Rename cancelled.');
    if (await inspect() !== kind) throw new Error('The selected item changed while renaming.');
    check();
    await this.applyRename(pane, source, destination);
    return { pane, path: pane === 'remote' ? this.toAgentPath(destination) : destination };
  }

  private async downloadAgentSelection(params: Record<string, unknown>, bridge: AgentBridge, revision: number, signal?: AbortSignal, onProgress?: (progress: AgentProgress) => void): Promise<unknown> {
    const localRoot = this.localAgentRoot;
    const grantId = this.localAgentGrantId;
    if (!localRoot) throw new Error('Local agent access has not been granted.');
    const check = (): void => {
      if (signal?.aborted) throw new Error('Download cancelled.');
      this.requireRemoteAgentGrant(bridge, params.sessionId, revision);
      if (this.localAgentRoot !== localRoot || this.localAgentGrantId !== grantId) throw new Error('Local agent access has changed or been revoked.');
    };
    const reportProgress = (progress: AgentProgress): void => {
      try { onProgress?.(progress); } catch { /* Progress is advisory and must not interrupt the transfer. */ }
    };
    if (!Array.isArray(params.paths) || !params.paths.length || params.paths.some((p) => typeof p !== 'string' || !p)) throw new Error('Provide exact remote paths.');
    if ((params.paths as string[]).some((p) => p.split('/').includes('..'))) throw new Error('Path traversal is outside the granted remote root.');
    if (typeof params.destination !== 'string' || !params.destination) throw new Error('Provide a local destination.');
    const sources = [...new Set((params.paths as string[]).map((p) => this.resolveAgentPath(p)))];
    if (sources.some((p) => p === this.agentRoot)) throw new Error('Select files or folders below the remote root.');
    const destination = await this.resolveLocalAgentPath(localRoot, params.destination);
    if (!(await fs.stat(destination)).isDirectory()) throw new Error('The local destination must be a folder.');
    const preview = (values: string[], count: number): string => `${values.map((value) => value.length > 500 ? `${value.slice(0, 500)}…` : value).join('\n')}${count > values.length ? `\n… and ${count - values.length} more` : ''}`;
    check();
    reportProgress({ phase: 'awaiting-confirmation', message: 'Waiting for confirmation to prepare the remote copy.' });
    const accepted = await this.showMessageDialog({ title: 'Prepare agent download?', message: `Prepare this download from the connected server? This may create temporary files to check destination names. You will review the resulting paths before the download starts.\n\nSources (${sources.length}):\n${preview(sources.slice(0, 20).map((p) => this.toAgentPath(p)), sources.length)}\n\nLocal destination:\n${destination}`, severity: 'warning', cancelLabel: 'Cancel', confirmLabel: 'Prepare download' }, signal);
    check();
    if (!accepted) return { cancelled: true, paths: [] };
    const items: CopyItem[] = [];
    this.postPreparation('Scanning files', '', 0);
    reportProgress({ phase: 'scanning', completed: 0, message: 'Scanning remote files and folders.' });
    const visit = async (sourcePath: string, relativePath: string, entry: RemoteEntry): Promise<void> => {
      check();
      if (items.length % 100 === 0) {
        this.postPreparation('Scanning files', relativePath, items.length);
        reportProgress({ phase: 'scanning', currentItem: relativePath, completed: items.length, message: `Scanned ${items.length} remote items.` });
      }
      validateCopyName(entry.name);
      if (entry.isSymbolicLink) throw new Error(`Cannot download symbolic link '${sourcePath}'.`);
      if (entry.isDirectory) {
        items.push({ sourcePath, relativePath, kind: 'directory', size: 0 });
        for (const child of await this.client.list(sourcePath)) {
          if (child.name !== '.' && child.name !== '..') await visit(posix.join(sourcePath, child.name), posix.join(relativePath, child.name), child);
        }
      } else if (entry.isFile) {
        const size = Number.isFinite(entry.size) && entry.size >= 0 ? entry.size : await this.client.size(sourcePath);
        if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Cannot determine the size of '${sourcePath}'.`);
        items.push({ sourcePath, relativePath, kind: 'file', size });
      } else throw new Error(`Unsupported remote item '${sourcePath}'.`);
    };
    for (const source of sources) {
      await this.assertAgentDirectoryPath(posix.dirname(source), bridge, params.sessionId, revision);
      const entry = (await this.client.list(posix.dirname(source))).find((e) => e.name === posix.basename(source));
      if (!entry) throw new Error(`Remote item '${this.toAgentPath(source)}' was not found.`);
      await visit(source, entry.name, entry);
    }
    reportProgress({ phase: 'scanning', completed: items.length, total: items.length, message: `Scanned ${items.length} remote items.` });
    if (new Set(items.map((item) => item.relativePath)).size !== items.length) throw new Error('Selected sources have overlapping destination names.');
    check();
    await this.resolveLocalAgentPath(localRoot, destination);
    this.postPreparation('Planning destination names', '', 0, items.length);
    const names = await planLocalCopyNames(destination, items, (item, count) => {
      if (count % 100 === 0 || count === items.length) {
        this.postPreparation('Planning destination names', item.relativePath, count, items.length);
        reportProgress({ phase: 'planning', currentItem: item.relativePath, completed: count, total: items.length, message: `Planned names for ${count} of ${items.length} items.` });
      }
    }, check);
    check();
    const planned = items.map((item) => ({ ...item, originalPath: item.relativePath, relativePath: names.get(item.relativePath)! }));
    const targetFor = (item: CopyItem): string => path.join(destination, ...item.relativePath.split('/'));
    const verifyParent = async (target: string): Promise<void> => {
      check();
      await this.resolveLocalAgentPath(localRoot, path.dirname(target));
      check();
    };
    const conflicts = new Map<string, Awaited<ReturnType<typeof fs.lstat>>>();
    this.postPreparation('Checking destination', '', 0, planned.length);
    let checked = 0;
    for (const item of planned) {
      check();
      const target = targetFor(item);
      try {
        const stat = await fs.lstat(target);
        if (stat.isSymbolicLink()) throw new Error(`Destination is a symbolic link and is unsafe: '${target}'.`);
        if (item.kind === 'directory') {
          if (!stat.isDirectory()) throw new Error(`Destination is not a folder: '${target}'.`);
          await this.resolveLocalAgentPath(localRoot, target);
        } else {
          if (!stat.isFile()) throw new Error(`Destination is not a regular file: '${target}'.`);
          conflicts.set(item.relativePath, stat);
        }
      } catch (error) { if (!isMissingPath(error)) throw error; }
      checked++;
      if (checked % 100 === 0 || checked === planned.length) {
        this.postPreparation('Checking destination', item.relativePath, checked, planned.length);
        reportProgress({ phase: 'checking-destination', currentItem: item.relativePath, completed: checked, total: planned.length, message: `Checked ${checked} of ${planned.length} destination items.` });
      }
    }
    if (conflicts.size) {
      this.post({ type: 'copy-preparation', preparation: null });
      reportProgress({ phase: 'awaiting-confirmation', completed: planned.length, total: planned.length, message: 'Waiting for a decision about existing destination files.' });
      const conflictPaths = [...conflicts.keys()].map((relativePath) => path.join(destination, ...relativePath.split('/')));
      const replace = await this.showMessageDialog({ title: 'Replace existing files?', message: `Replace ${conflicts.size} existing file${conflicts.size === 1 ? '' : 's'} in the local folder?\n\n${preview(conflictPaths.slice(0, 20), conflictPaths.length)}\n\nExisting folders will be merged.`, severity: 'warning', cancelLabel: 'Cancel', confirmLabel: 'Replace', confirmTone: 'danger' }, signal);
      check();
      if (!replace) return { cancelled: true, paths: [], completedCount: 0, pathsTruncated: false };
    }
    const renamedCount = planned.filter((item) => item.relativePath !== item.originalPath).length;
    const tableRows = planned.map((item) => {
      const directorySuffix = item.kind === 'directory' ? '/' : '';
      return {
        originalName: `${this.toAgentPath(item.sourcePath)}${directorySuffix}`,
        newName: `${targetFor(item)}${directorySuffix}`
      };
    });
    this.post({ type: 'copy-preparation', preparation: null });
    reportProgress({ phase: 'awaiting-confirmation', completed: planned.length, total: planned.length, message: 'Waiting for confirmation to start the copy.' });
    const confirmed = await this.showMessageDialog({
      title: 'Confirm agent download',
      message: `Download ${planned.length} items? ${conflicts.size ? `${conflicts.size} existing file${conflicts.size === 1 ? '' : 's'} will be replaced.` : 'Existing files will not be overwritten.'} The table shows each original remote path and its local destination${renamedCount ? `, including ${renamedCount} adjusted name${renamedCount === 1 ? '' : 's'}` : ''}.`,
      severity: 'warning', cancelLabel: 'Cancel', confirmLabel: 'Download', tableRows
    }, signal);
    check();
    if (!confirmed) return { cancelled: true, paths: [] };
    const total = planned.reduce((sum, item) => sum + (item.kind === 'file' ? item.size : 0), 0);
    this.beginCopyProgress('download', `${sources.length} selected item${sources.length === 1 ? '' : 's'}`, total, planned.length);
    let transferred = 0;
    let verified = 0;
    let lastProgressNotification = 0;
    const reportTransferProgress = (item: CopyItem, bytesTransferred: number, force = false): void => {
      const now = Date.now();
      if (!force && bytesTransferred < total && now - lastProgressNotification < 500) return;
      lastProgressNotification = now;
      reportProgress({
        phase: 'downloading', currentItem: item.relativePath, completed: completedCount, total: planned.length,
        transferred: bytesTransferred, totalBytes: total,
        message: `Downloading ${item.relativePath}; ${completedCount} of ${planned.length} items completed.`
      });
    };
    reportProgress({ phase: 'downloading', completed: 0, total: planned.length, transferred: 0, totalBytes: total, message: `Downloading ${planned.length} items.` });
    const completed: string[] = [];
    let completedCount = 0;
    const recordCompleted = (target: string): void => { completedCount++; if (completed.length < 100) completed.push(target); };
    let transferring = false;
    const cancelTransfer = (): void => { if (transferring) this.markConnectionLost(); };
    signal?.addEventListener('abort', cancelTransfer);
    try {
      for (const item of planned.filter((i) => i.kind === 'directory').sort((a, b) => a.relativePath.split('/').length - b.relativePath.split('/').length)) {
        if (this.copyProgress?.stopping) throw new CopyCancelled();
        this.updateCopyProgress({ name: item.relativePath, phase: 'transfer' });
        const target = targetFor(item);
        await verifyParent(target);
        try { await fs.mkdir(target); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          await this.resolveLocalAgentPath(localRoot, target);
          if (!(await fs.lstat(target)).isDirectory()) throw new Error(`Destination is not a folder: '${target}'.`);
        }
        recordCompleted(await this.resolveLocalAgentPath(localRoot, target));
        this.updateCopyProgress({ copiedItems: completedCount, verifiedItems: completedCount });
        if (completedCount % 100 === 0 || completedCount === planned.length) {
          reportProgress({ phase: 'downloading', currentItem: item.relativePath, completed: completedCount, total: planned.length, transferred, totalBytes: total, message: `Created ${completedCount} of ${planned.length} items.` });
        }
      }
      for (const item of planned.filter((i) => i.kind === 'file')) {
        const conflict = conflicts.get(item.relativePath);
        if (this.copyProgress?.stopping) throw new CopyCancelled();
        this.updateCopyProgress({ name: item.relativePath, phase: 'transfer' });
        const target = targetFor(item);
        await this.assertAgentDirectoryPath(posix.dirname(item.sourcePath), bridge, params.sessionId, revision);
        const current = (await this.client.list(posix.dirname(item.sourcePath))).find((entry) => entry.name === posix.basename(item.sourcePath));
        if (!current || !current.isFile || current.isSymbolicLink || current.size !== item.size) throw new Error(`Remote file changed while preparing '${item.sourcePath}'.`);
        await verifyParent(target);
        const staging = path.join(path.dirname(target), `.bmftp-${randomBytes(12).toString('hex')}.part`);
        const handle = await fs.open(staging, 'wx', 0o600);
        const stream = handle.createWriteStream();
        try {
          check();
          transferring = true;
          try {
            await this.runTrackedTransfer('download', total, item.size, transferred, async () => { await this.client.downloadTo(stream, item.sourcePath); await finished(stream); }, (bytesTransferred) => reportTransferProgress(item, bytesTransferred));
          } finally { transferring = false; }
          transferred += item.size;
          this.updateCopyProgress({ transferred, phase: 'verify' });
          reportProgress({ phase: 'verifying', currentItem: item.relativePath, completed: completedCount, total: planned.length, transferred, totalBytes: total, message: `Verifying ${item.relativePath}.` });
          check();
          if ((await fs.stat(staging)).size !== item.size) throw new Error(`Download validation failed for '${item.sourcePath}'.`);
          await verifyParent(target);
          if (conflict) {
            assertUnchangedFile(target, conflict, await fs.lstat(target));
            check();
            await fs.rename(staging, target);
          } else await fs.link(staging, target);
          recordCompleted(target);
          await this.resolveLocalAgentPath(localRoot, target);
          verified += item.size;
          this.updateCopyProgress({ verified, copiedItems: completedCount, verifiedItems: completedCount });
          reportTransferProgress(item, transferred, true);
        } finally {
          stream.destroy();
          await handle.close().catch(() => undefined);
          await fs.rm(staging, { force: true });
        }
      }
      this.copyProgress = undefined;
      this.post({ type: 'copy-progress', progress: null });
      const changed = planned.filter((item) => item.originalPath !== item.relativePath);
      this.post({ type: 'copy-renamed', message: `Copied ${completedCount} item${completedCount === 1 ? '' : 's'} to the local folder.${changed.length ? ' Some names were changed because the destination filesystem cannot distinguish the original names.' : ''}`, renamedItems: changed.map((item) => ({ originalName: item.originalPath!, newName: item.relativePath })) });
      reportProgress({ phase: 'complete', completed: completedCount, total: planned.length, transferred, totalBytes: total, message: `Copy complete: ${completedCount} items.` });
      return { cancelled: false, paths: completed, completedCount, totalCount: planned.length, pathsTruncated: completedCount > completed.length };
    } catch (error) {
      if (error instanceof CopyCancelled) {
        this.post({ type: 'data', transfer: `Copy cancelled. ${completedCount} completed, ${planned.length - completedCount} remaining.` });
        return { cancelled: true, paths: completed, completedCount, totalCount: planned.length, pathsTruncated: completedCount > completed.length };
      }
      throw new Error(`${errorMessage(error)}\nCompleted ${completedCount} paths of ${planned.length}; ${planned.length - completedCount} remaining${completedCount > completed.length ? ' (first 100 completed paths shown)' : ''}.${completed.length ? `\n${completed.join('\n')}` : ''}`);
    } finally { signal?.removeEventListener('abort', cancelTransfer); }
  }

  private async handleRemotePaneAgentRequest(method: string, params: Record<string, unknown>, bridge: AgentBridge, connectionRevision: number): Promise<unknown> {
    const currentPath = this.remotePath;
    const revision = this.remoteRevision;
    const target = this.resolveAgentPath(typeof params.path === 'string' ? params.path : this.toAgentPath(currentPath));
    if (method === 'select_remote_files' && target !== currentPath) throw new Error('Selection is only allowed in the current remote folder.');
    const entries = await this.enqueue(async () => {
      this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
      await this.assertAgentDirectoryPath(target, bridge, params.sessionId, connectionRevision);
      const listing = await this.client.list(target);
      this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
      return listing.filter((entry) => isSafeRemoteName(entry.name) && !entry.isSymbolicLink && (entry.isFile || entry.isDirectory)).sort((a, b) => a.name.localeCompare(b.name));
    });
    if (method === 'list_remote_directory') {
      return { path: this.toAgentPath(target), entries: entries.slice(0, 1000).map((entry) => ({ name: entry.name, path: this.toAgentPath(posix.join(target, entry.name)), type: entry.isDirectory ? 'directory' : 'file' })), truncated: entries.length > 1000 };
    }
    const names = params.names;
    const filter = params.nameContains;
    if ((Array.isArray(names)) === (typeof filter === 'string')) throw new Error('Provide either names or nameContains.');
    if (Array.isArray(names) && (names.length === 0 || names.length > 1000 || names.some((name) => typeof name !== 'string' || !name || name.length > 255 || !isSafeRemoteName(name)))) throw new Error('Names must be basenames without path separators.');
    if (typeof filter === 'string' && (!filter || filter.length > 255 || /[\\/\0-\x1f\x7f]/.test(filter))) throw new Error('nameContains must be a basename substring without path separators.');
    const requestedNames = Array.isArray(names) ? new Set(names as string[]) : undefined;
    const matching = entries.filter((entry) => (entry.isFile || params.includeDirectories === true) && (requestedNames ? requestedNames.has(entry.name) : entry.name.toLocaleLowerCase().includes((filter as string).toLocaleLowerCase())));
    const paths = matching.slice(0, 1000).map((entry) => posix.join(target, entry.name));
    this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
    if (this.remoteRevision !== revision || this.remotePath !== currentPath) throw new Error('The remote pane changed; retry.');
    const result = await this.requestAgentUi({ action: 'select', pane: 'remote', expectedPath: currentPath, paths, includeDirectories: params.includeDirectories === true });
    this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
    if (this.remoteRevision !== revision || this.remotePath !== currentPath) throw new Error('The remote pane changed during selection; retry.');
    const allowed = new Set(paths);
    const selected = [...new Set((result.selectedPaths ?? []).filter((selectedPath) => allowed.has(selectedPath)))];
    const selectedPaths = selected.map((selectedPath) => this.toAgentPath(selectedPath));
    return { path: this.toAgentPath(target), selectedPaths, count: selectedPaths.length, truncated: matching.length > paths.length, ...(requestedNames ? { unmatchedNames: [...requestedNames].filter((name) => !selected.some((selectedPath) => posix.basename(selectedPath) === name)) } : {}) };
  }

  private async handleLocalAgentRequest(method: string, params: Record<string, unknown>, bridge: AgentBridge): Promise<unknown> {
    const root = this.localAgentRoot;
    if (!root) throw new Error('Local agent access has not been granted.');
    const grantId = this.localAgentGrantId;
    const deadline = Date.now() + 25000;
    const check = (): void => {
      this.requireAgentGrant(bridge, params.sessionId);
      if (this.localAgentRoot !== root || this.localAgentGrantId !== grantId) throw new Error('Local agent access has changed or been revoked.');
      if (Date.now() > deadline) throw new Error('Local agent operation timed out.');
    };
    check();
    if (method === 'get_local_pane') {
      const target = await this.resolveLocalAgentPath(root, this.localPath);
      check();
      return { path: target, revision: this.localRevision, root };
    }
    if (method === 'list_local_directory' || method === 'select_local_files') {
      const revision = this.localRevision;
      const currentPath = this.localPath;
      const target = await this.resolveLocalAgentPath(root, typeof params.path === 'string' ? params.path : currentPath);
      if (method === 'select_local_files') {
        const current = await this.resolveLocalAgentPath(root, currentPath);
        if (target !== current) throw new Error('Selection is only allowed in the current local folder.');
      }
      const entries = (await fs.readdir(target, { withFileTypes: true }))
        .filter((entry) => !entry.isSymbolicLink() && (entry.isFile() || entry.isDirectory()))
        .sort((a, b) => a.name.localeCompare(b.name));
      check();
      if (method === 'list_local_directory') {
        return { path: path.relative(root, target) || '.', entries: entries.slice(0, 1000).map((entry) => ({ name: entry.name, path: path.relative(root, path.join(target, entry.name)), type: entry.isDirectory() ? 'directory' : 'file' })), truncated: entries.length > 1000 };
      }
      const names = params.names;
      const filter = params.nameContains;
      if ((Array.isArray(names)) === (typeof filter === 'string')) throw new Error('Provide either names or nameContains.');
      if (Array.isArray(names) && (names.length === 0 || names.length > 1000 || names.some((name) => typeof name !== 'string' || !name || name.length > 255 || name === '.' || name === '..' || /[\\/\0\r\n]/.test(name)))) throw new Error('Names must be basenames without path separators.');
      if (typeof filter === 'string' && (!filter || filter.length > 255 || /[\\/\0\r\n]/.test(filter))) throw new Error('nameContains must be a basename substring without path separators.');
      const requestedNames = Array.isArray(names) ? new Set(names as string[]) : undefined;
      const matching = entries.filter((entry) => (entry.isFile() || params.includeDirectories === true) && (requestedNames ? requestedNames.has(entry.name) : entry.name.toLocaleLowerCase().includes((filter as string).toLocaleLowerCase())));
      const paths = matching.slice(0, 1000).map((entry) => path.join(target, entry.name));
      if (this.localRevision !== revision || this.localPath !== currentPath) throw new Error('The local pane changed; retry.');
      const result = await this.requestAgentUi({ action: 'select', expectedPath: currentPath, paths, includeDirectories: params.includeDirectories === true });
      check();
      if (this.localRevision !== revision || this.localPath !== currentPath) throw new Error('The local pane changed during selection; retry.');
      const allowed = new Set(paths);
      const selected = [...new Set((result.selectedPaths ?? []).filter((selectedPath) => allowed.has(selectedPath)))];
      const selectedPaths = selected.map((selectedPath) => path.relative(root, selectedPath));
      return { path: path.relative(root, target) || '.', selectedPaths, count: selectedPaths.length, truncated: matching.length > paths.length, ...(requestedNames ? { unmatchedNames: [...requestedNames].filter((name) => !selected.some((selectedPath) => path.basename(selectedPath) === name)) } : {}) };
    }
    if (method === 'find_local_directories') {
      const query = String(params.nameQuery ?? '').trim().toLocaleLowerCase();
      if (!query) throw new Error('Enter a directory name to search.');
      const maxDepth = boundedInteger(params.maxDepth, 5, 0, 8);
      const maxResults = boundedInteger(params.maxResults, 100, 1, 200);
      const pending = [{ directory: root, depth: 0 }];
      const matches: string[] = [];
      let visited = 0, skipped = 0, truncated = false;
      while (pending.length && visited < 500 && matches.length < maxResults) {
        check();
        const item = pending.shift()!;
        let entries: fsSync.Dirent[];
        try {
          await this.resolveLocalAgentPath(root, item.directory);
          entries = await fs.readdir(item.directory, { withFileTypes: true });
        } catch { skipped++; continue; }
        visited++;
        for (const entry of entries) {
          if (item.depth >= maxDepth) break;
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          const target = path.join(item.directory, entry.name);
          if (entry.name.toLocaleLowerCase().includes(query)) matches.push(target);
          pending.push({ directory: target, depth: item.depth + 1 });
          if (matches.length >= maxResults || pending.length >= 2000) { truncated = true; break; }
        }
      }
      check();
      return { matches, visitedDirectories: visited, skipped, truncated: truncated || pending.length > 0 };
    }
    if (method === 'navigate_local') {
      if (this.recovery) throw new Error('Wait for the copy to finish before changing the local folder.');
      const revision = this.localRevision;
      const oldPath = this.localPath;
      const target = await this.resolveLocalAgentPath(root, String(params.path ?? ''));
      const entries = this.addWorkspaceRelativePaths(await readLocalEntries(target));
      check();
      if (this.localRevision !== revision || this.localPath !== oldPath) throw new Error('The local pane changed; retry.');
      const result = await this.requestAgentUi({ action: 'navigate', expectedPath: oldPath, path: target, entries });
      check();
      if (this.localRevision !== revision || this.localPath !== oldPath) throw new Error('The local pane changed; retry.');
      this.localPath = target;
      this.localRevision++;
      return { path: target, revision: this.localRevision, selectedPaths: result.selectedPaths ?? [] };
    }
    if (method === 'search_local_text_and_select') {
      const revision = this.localRevision;
      const current = await this.resolveLocalAgentPath(root, this.localPath);
      const query = String(params.text ?? '');
      if (!query.trim() || query.length > 500) throw new Error('Enter a search text of up to 500 characters.');
      const sensitive = params.caseSensitive === true;
      const needle = sensitive ? query : query.toLocaleLowerCase();
      const entries = await fs.readdir(current, { withFileTypes: true });
      const matches: string[] = [];
      let checked = 0, skipped = 0, truncated = false;
      for (const entry of entries) {
        check();
        if (!entry.isFile() || entry.isSymbolicLink() || isSensitiveAgentFilename(entry.name)) { if (entry.isFile() || entry.isSymbolicLink()) skipped++; continue; }
        if (checked >= 500 || matches.length >= 200) { truncated = true; break; }
        checked++;
        const target = path.join(current, entry.name);
        try {
          const text = await this.readLocalAgentText(root, target);
          if ((sensitive ? text : text.toLocaleLowerCase()).includes(needle)) matches.push(target);
        } catch { skipped++; }
      }
      check();
      if (this.localRevision !== revision || this.localPath !== current) throw new Error('The local pane changed during the search; retry.');
      const result = await this.requestAgentUi({ action: 'select', expectedPath: current, paths: matches });
      check();
      if (this.localRevision !== revision || this.localPath !== current) throw new Error('The local pane changed during selection; retry.');
      return { path: current, selectedPaths: result.selectedPaths ?? [], matchedCount: matches.length, checked, skipped, truncated };
    }
    if (method === 'read_local_file') {
      const target = await this.resolveLocalAgentPath(root, String(params.path ?? ''));
      const content = await this.readLocalAgentText(root, target);
      check();
      const lines = content.split(/\r?\n/);
      const startLine = boundedInteger(params.startLine, 1, 1, Number.MAX_SAFE_INTEGER);
      const maxLines = boundedInteger(params.maxLines, 200, 1, 400);
      const output = lines.slice(startLine - 1, startLine - 1 + maxLines).join('\n');
      const text = safeUtf8Prefix(output, 64 * 1024);
      return { path: target, text, startLine, truncated: startLine - 1 + maxLines < lines.length || text.length < output.length, encoding: 'utf-8' };
    }
    throw new Error('Unknown local agent operation.');
  }

  private async resolveLocalAgentPath(root: string, requested: string): Promise<string> {
    if (!requested || requested.includes('\0')) throw new Error('Enter a valid local path.');
    if ((await fs.lstat(root)).isSymbolicLink() || await fs.realpath(root) !== root) throw new Error('The granted local root changed. Grant access again.');
    const target = path.resolve(root, requested);
    const relative = path.relative(root, target);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Path is outside the granted local root.');
    let current = root;
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Symbolic links are not available through local agent access.');
    }
    const real = await fs.realpath(target);
    const realRelative = path.relative(root, real);
    if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) throw new Error('Path is outside the granted local root.');
    return real;
  }

  private async readLocalAgentText(root: string, requested: string): Promise<string> {
    if (isSensitiveAgentFilename(path.basename(requested))) throw new Error('Sensitive file is blocked.');
    const target = await this.resolveLocalAgentPath(root, requested);
    const handle = await fs.open(target, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Only text files up to 1 MiB can be read.');
      const buffer = Buffer.alloc(1024 * 1024 + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (!result.bytesRead) break;
        bytesRead += result.bytesRead;
      }
      if (bytesRead > 1024 * 1024) throw new Error('File exceeded the read limit.');
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) throw new Error('Binary file.');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally { await handle.close(); }
  }

  private async requestAgentUi(message: object): Promise<PanelMessage> {
    const requestId = randomBytes(16).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.agentUiRequests.delete(requestId); reject(new Error('The local pane did not acknowledge the request.')); }, 5000);
      this.agentUiRequests.set(requestId, (result) => {
        clearTimeout(timer);
        this.agentUiRequests.delete(requestId);
        if (!result.success) reject(new Error(result.error || 'The local pane rejected the request.'));
        else resolve(result);
      });
      this.post({ type: 'agent-ui', requestId, expiresAt: Date.now() + 4500, ...message });
    });
  }

  private toAgentPath(remotePath: string): string {
    return toGrantedRemotePath(this.agentRoot, remotePath);
  }

  private async searchAgentFiles(params: Record<string, unknown>, bridge: AgentBridge, connectionRevision: number): Promise<unknown> {
    const root = this.resolveAgentPath(String(params.path ?? '/'));
    await this.assertAgentDirectoryPath(root, bridge, params.sessionId, connectionRevision);
    const query = String(params.nameQuery ?? '').toLocaleLowerCase();
    if (!query.trim()) throw new Error('Enter a file or folder name to search for.');
    const recursive = params.recursive !== false;
    const maxDepth = boundedInteger(params.maxDepth, 8, 0, 16);
    const maxResults = boundedInteger(params.maxResults, 100, 1, 1000);
    const pending: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
    const matches: Array<{ name: string; path: string; kind: string; size: number }> = [];
    const visited = new Set<string>();
    let truncated = false;
    while (pending.length && visited.size < 2000 && matches.length < maxResults) {
      this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
      const current = pending.shift()!;
      if (visited.has(current.path)) continue;
      visited.add(current.path);
      const entries = (await this.client.list(current.path)).filter((entry) => isSafeRemoteName(entry.name));
      this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
      for (const entry of entries) {
        const entryPath = posix.join(current.path, entry.name);
        const kind = entry.isDirectory ? 'directory' : 'file';
        if (entry.name.toLocaleLowerCase().includes(query)) matches.push({ name: entry.name, path: this.toAgentPath(entryPath), kind, size: entry.size });
        if (recursive && entry.isDirectory && !entry.isSymbolicLink && current.depth < maxDepth) pending.push({ path: entryPath, depth: current.depth + 1 });
        if (matches.length >= maxResults) break;
      }
    }
    if (pending.length || visited.size >= 2000 || matches.length >= maxResults) truncated = true;
    return { matches, truncated, visitedDirectories: visited.size };
  }

  private async readAgentFile(params: Record<string, unknown>, bridge: AgentBridge, connectionRevision: number): Promise<unknown> {
    this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
    const target = this.resolveAgentPath(String(params.path ?? ''));
    const name = posix.basename(target);
    if (isSensitiveAgentFilename(name)) {
      throw new Error('This file is blocked because its name may identify credentials or a private key.');
    }
    await this.assertAgentDirectoryPath(posix.dirname(target), bridge, params.sessionId, connectionRevision);
    const listing = await this.client.list(posix.dirname(target));
    this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
    const file = listing.find((entry) => entry.name === name && !entry.isDirectory && !entry.isSymbolicLink);
    if (!file) throw new Error('The requested remote file was not found.');
    const maxBytes = 1024 * 1024;
    if (file.size > maxBytes) throw new Error('File is larger than the 1 MiB read limit. Use the approved download workflow for larger files.');
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    let size = 0;
    let oversized = false;
    stream.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        oversized = true;
        stream.destroy(new Error('Remote file exceeded the agent read limit.'));
        return;
      }
      chunks.push(buffer);
    });
    try { await this.client.downloadTo(stream, target); }
    catch (error) {
      if (oversized) {
        this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
        this.connected = false;
        this.stopConnectionMonitor();
        this.client.close();
        this.advanceConnectionRevision();
        this.post({ type: 'data', remotePath: this.remotePath, remoteEntries: [], connected: false, transfer: 'Server connection closed after an oversized agent read.' });
        throw new Error('File exceeded the 1 MiB read limit. The server connection closed to stop the transfer; reconnect before continuing.');
      }
      throw error;
    }
    this.requireRemoteAgentGrant(bridge, params.sessionId, connectionRevision);
    const bytes = Buffer.concat(chunks);
    if (bytes.includes(0)) throw new Error('Binary files cannot be read through the agent interface.');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error('The file is not valid UTF-8 text.'); }
    const lines = text.split(/\r?\n/);
    const startLine = boundedInteger(params.startLine, 1, 1, Number.MAX_SAFE_INTEGER);
    const maxLines = boundedInteger(params.maxLines, 200, 1, 400);
    const selected = lines.slice(startLine - 1, startLine - 1 + maxLines);
    const fullText = selected.join('\n');
    const output = safeUtf8Prefix(fullText, 64 * 1024);
    return { path: String(params.path), text: output, startLine, endLine: Math.max(startLine - 1, startLine + selected.length - 1), truncated: startLine - 1 + selected.length < lines.length || output.length < fullText.length, encoding: 'utf-8', size: bytes.length, modifiedTime: file.modifiedAt?.getTime() };
  }

  private requireAgentGrant(bridge: AgentBridge, sessionId: unknown): void {
    if (this.agentBridge !== bridge || sessionId !== this.agentSessionId || this.disposed) {
      throw new Error('Agent access has been revoked or the session changed.');
    }
  }

  private requireRemoteAgentGrant(bridge: AgentBridge, sessionId: unknown, connectionRevision: number): void {
    this.requireAgentGrant(bridge, sessionId);
    if (this.connectionRevision !== connectionRevision) throw new Error('The remote connection changed during the request.');
    if (!this.connected) throw new Error('Remote access is unavailable because the server is disconnected.');
    if (!this.remoteAccessGranted) throw new Error('Remote agent access is not granted for this connection.');
  }

  private async assertAgentDirectoryPath(directory: string, bridge: AgentBridge, sessionId: unknown, connectionRevision: number): Promise<void> {
    let current = '/';
    for (const segment of directory.split('/').filter(Boolean)) {
      this.requireRemoteAgentGrant(bridge, sessionId, connectionRevision);
      const entry = (await this.client.list(current)).find((candidate) => candidate.name === segment);
      this.requireRemoteAgentGrant(bridge, sessionId, connectionRevision);
      if (!entry || !entry.isDirectory || entry.isSymbolicLink) throw new Error('The remote path is missing, is not a folder, or crosses a symbolic link.');
      current = posix.join(current, segment);
    }
  }

  private async reportTransfer(transfer: string): Promise<void> {
    this.post({ type: 'data', transfer });
    await this.refresh(transfer);
  }

  private async showMessageDialog(options: MessageDialogOptions, signal?: AbortSignal): Promise<boolean> {
    return (await this.requestDialog(options, signal)).confirmed;
  }

  private requestDialog(options: MessageDialogOptions, signal?: AbortSignal): Promise<{ confirmed: boolean; name?: string; skipIdentical?: boolean }> {
    if (this.disposed || this.panel.visible === false) return Promise.resolve({ confirmed: false });
    const requestId = randomBytes(16).toString('hex');
    const message: PanelMessage = {
      type: 'show-message', requestId, title: options.title, message: options.message,
      hint: options.hint, severity: options.severity ?? 'info', cancelLabel: options.cancelLabel ?? '',
      confirmLabel: options.confirmLabel ?? 'OK', confirmTone: options.confirmTone ?? 'primary',
      tableRows: options.tableRows, name: options.name, skipLabel: options.skipLabel
    };
    return new Promise((resolve) => {
      const abort = (): void => {
        this.messageDialogRequests.delete(requestId);
        const pending = this.pendingMessageDialogs.findIndex((item) => item.requestId === requestId);
        if (pending >= 0) this.pendingMessageDialogs.splice(pending, 1);
        else this.post({ type: 'dismiss-message', requestId });
        resolve({ confirmed: false });
      };
      if (signal?.aborted) { resolve({ confirmed: false }); return; }
      signal?.addEventListener('abort', abort, { once: true });
      this.messageDialogRequests.set(requestId, (confirmed, name, skipIdentical) => {
        signal?.removeEventListener('abort', abort);
        resolve({ confirmed, name, skipIdentical });
      });
      if (this.webviewReady) void this.deliverDialog(message);
      else this.pendingMessageDialogs.push(message);
    });
  }

  private async refresh(transfer?: string): Promise<void> {
    await this.sendListings(transfer);
  }

  private async refreshPane(pane: Pane): Promise<void> {
    if (this.disposed) return;
    if (pane === 'local') {
      try {
        const localEntries = this.addWorkspaceRelativePaths(await readLocalEntries(this.localPath));
        this.post({ type: 'data', localPath: this.localPath, localEntries });
      } catch (error) {
        this.post({ type: 'error', operation: 'local-listing', error: `Local folder: ${errorMessage(error)}` });
      }
      return;
    }

    let remoteEntries: FileEntry[] = [];
    if (this.connected) {
      try {
        remoteEntries = mapRemoteEntries(await this.client.list(this.remotePath), this.remotePath);
      } catch (error) {
        if (this.client.closed) this.markConnectionLost();
        this.post({ type: 'error', operation: 'remote-listing', error: `Remote folder: ${errorMessage(error)}` });
      }
    }
    this.post({
      type: 'data', remotePath: this.remotePath,
      remoteEntries, ...(this.connected ? { profile: this.profile } : {}), connected: this.connected
    });
  }

  private async sendListings(transfer?: string, includeProfile = true): Promise<void> {
    if (this.disposed) return;
    try {
      const localEntries = this.addWorkspaceRelativePaths(await readLocalEntries(this.localPath));
      this.post({ type: 'data', localPath: this.localPath, localEntries });
    } catch (error) {
      this.post({ type: 'error', operation: 'local-listing', error: `Local folder: ${errorMessage(error)}` });
    }

    let remoteEntries: FileEntry[] = [];
    if (this.connected) {
      try {
        remoteEntries = mapRemoteEntries(await this.client.list(this.remotePath), this.remotePath);
      } catch (error) {
        if (this.client.closed) this.markConnectionLost();
        this.post({ type: 'error', operation: 'remote-listing', error: `Remote folder: ${errorMessage(error)}` });
      }
    }

    this.post({
      type: 'data', remotePath: this.remotePath,
      remoteEntries, ...(includeProfile && this.connected ? { profile: this.profile } : {}), connected: this.connected, transfer
    });
  }

  private requireConnection(): void {
    if (!this.connected) throw new Error('Connect to a server first.');
  }

  private startConnectionMonitor(): void {
    this.stopConnectionMonitor();
    this.connectionMonitor = setInterval(() => {
      if (this.connectionCheckPending || !this.connected || this.disposed) return;
      this.connectionCheckPending = true;
      void this.enqueue(async () => {
        try {
          await this.checkConnection();
        } finally {
          this.connectionCheckPending = false;
        }
      }).catch(() => { this.connectionCheckPending = false; });
    }, 60_000);
  }

  private stopConnectionMonitor(): void {
    if (this.connectionMonitor) clearInterval(this.connectionMonitor);
    this.connectionMonitor = undefined;
  }

  private async checkConnection(): Promise<void> {
    if (this.disposed || !this.connected) return;
    if (this.client.closed) {
      this.markConnectionLost();
      return;
    }
    try {
      await this.client.checkHealth();
      if (this.client.closed) this.markConnectionLost();
    } catch {
      this.markConnectionLost();
    }
  }

  private markConnectionLost(): void {
    if (!this.connected) return;
    this.stopConnectionMonitor();
    this.connected = false;
    this.client.close();
    this.advanceConnectionRevision();
    this.post({
      type: 'data', remotePath: this.remotePath, remoteEntries: [],
      connected: false, transfer: this.recovery ? 'Connection lost.' : `${this.client.protocol.toUpperCase()} connection lost. Click Connect to reconnect.`
    });
  }

  private addWorkspaceRelativePaths(entries: FileEntry[]): FileEntry[] {
    return entries.map((entry) => {
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(entry.path));
      return folder
        ? { ...entry, relativePath: path.relative(folder.uri.fsPath, entry.path) || '.' }
        : entry;
    });
  }

  private post(message: object): void {
    if (!this.disposed) void this.panel.webview.postMessage(message);
  }
}

function mapRemoteEntries(entries: RemoteEntry[], directory: string): FileEntry[] {
  return entries
    .filter((entry) => entry.name !== '.' && entry.name !== '..')
    .map((entry) => ({
      name: entry.name,
      path: posix.join(directory, entry.name),
      kind: entry.isDirectory ? 'directory' as const : 'file' as const,
      size: entry.size,
      modified: entry.modifiedAt?.toLocaleDateString(),
      modifiedTime: entry.modifiedAt?.getTime()
    }))
    .sort(sortEntries);
}

type LocalFileStat = Awaited<ReturnType<typeof fs.lstat>>;

function assertUnchangedFile(target: string, before: LocalFileStat, current: LocalFileStat): void {
  if (!current.isFile() || current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size
    || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs) {
    throw new Error(`Destination changed after confirmation: '${target}'.`);
  }
}

function validateRename(pane: Pane, value: string): string | undefined {
  if (!value.trim() || !isSafeRemoteName(value)) return 'Enter a single valid file or folder name.';
  if (pane === 'local' && process.platform === 'win32' && (/[<>:"|?*]|[. ]$/.test(value) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value))) {
    return 'Enter a valid Windows file or folder name.';
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unknown remote server error occurred.';
}

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`Value must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function safeUtf8Prefix(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return value;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let end = maxBytes; end >= Math.max(0, maxBytes - 3); end -= 1) {
    try { return decoder.decode(bytes.subarray(0, end)); }
    catch { /* Trim a partial trailing code point. */ }
  }
  return '';
}

function validateCopyName(name: string): void {
  if (!name || name === '.' || name === '..' || /[\\/:\0-\x1f\x7f]/.test(name)) {
    throw new Error(`The item name '${name}' cannot be copied safely between the panels.`);
  }
}

function isMissingPath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function getNonce(): string {
  return randomBytes(16).toString('hex');
}
