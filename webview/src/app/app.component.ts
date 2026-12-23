import { ChangeDetectorRef, Component, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { CommanderFooterComponent } from './components/commander-footer/commander-footer.component';
import { ConnectionBarComponent } from './components/connection-bar/connection-bar.component';
import { formatForgetConnectionMessage, sameConnectionProfile } from './connection-profile';
import type { ConnectionProfile } from './connection-profile';
import { CopyPreparationComponent } from './components/copy-preparation/copy-preparation.component';
import type { CopyPreparation } from './components/copy-preparation/copy-preparation.component';
import { CopyProgressComponent } from './components/copy-progress/copy-progress.component';
import type { CopyProgress } from './components/copy-progress/copy-progress.component';
import { MessageDialogComponent } from './components/message-dialog/message-dialog.component';
import type { MessageDialogSeverity } from './components/message-dialog/message-dialog.component';
import type { MessageDialogTableRow } from './components/message-dialog/message-dialog.component';
import type { FileEntry, SortColumn, SortState } from './components/file-view/file-view.component';
import { FilePaneComponent } from './components/file-pane/file-pane.component';
import { hasVisibleFileSelection, shouldHandleSelectAll, toggleAllSelection } from './selection';
import { CopyService } from './services/copy.service';
import { FileListService } from './services/file-list.service';
import { Pane, SelectionService } from './services/selection.service';
import { WebviewBridgeService } from './services/webview-bridge.service';
import { blockBackgroundKeydown } from './modal-keyboard';

interface HostMessage {
  type: string;
  operation?: string;
  localPath?: string;
  remotePath?: string;
  localEntries?: FileEntry[];
  remoteEntries?: FileEntry[];
  profile?: Partial<ConnectionProfile>;
  savedProfiles?: ConnectionProfile[];
  logoUrl?: string;
  connected?: boolean;
  error?: string;
  transfer?: string;
  message?: string;
  title?: string;
  hint?: string;
  severity?: MessageDialogSeverity;
  cancelLabel?: string;
  skipLabel?: string;
  confirmLabel?: string;
  confirmTone?: 'primary' | 'danger';
  name?: string;
  tableRows?: MessageDialogTableRow[];
  renamedItems?: MessageDialogTableRow[];
  confirmed?: boolean;
  progress?: CopyProgress | null;
  preparation?: CopyPreparation | null;
  requestId?: string;
  expiresAt?: number;
  action?: 'navigate' | 'select';
  expectedPath?: string;
  path?: string;
  paths?: string[];
  entries?: FileEntry[];
  includeDirectories?: boolean;
  pane?: Pane;
  agentAccessActive?: boolean;
  agentRemoteAccess?: boolean;
  agentAccessPending?: boolean;
}

interface MessageDialogState {
  title: string;
  message: string;
  hint: string;
  severity: MessageDialogSeverity;
  cancelLabel: string;
  skipLabel?: string;
  confirmLabel: string;
  confirmTone: 'primary' | 'danger';
  name?: string;
  tableRows?: MessageDialogTableRow[];
  requestId?: string;
}

@Component({
  selector: 'bm-root',
  standalone: true,
  imports: [CommanderFooterComponent, ConnectionBarComponent, CopyPreparationComponent, CopyProgressComponent, MessageDialogComponent, FilePaneComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css'
})
export class AppComponent implements OnInit, OnDestroy {
  constructor(
    private readonly changeDetector: ChangeDetectorRef,
    private readonly selection: SelectionService,
    private readonly copy: CopyService,
    private readonly fileList: FileListService,
    private readonly bridge: WebviewBridgeService
  ) {}

  @ViewChild('localPane') private localPane?: FilePaneComponent;
  @ViewChild('remotePane') private remotePane?: FilePaneComponent;
  private removeMessageListener?: () => void;
  private readonly handleKeydown = (event: KeyboardEvent) => {
    if (this.modalOpen && event.target instanceof HTMLElement && event.target.closest('bm-message-dialog, bm-copy-progress')) return;
    if (blockBackgroundKeydown(this.modalOpen, event)) return;
    const editableTarget = isEditableTarget(event.target);
    const focusedPane = event.target instanceof HTMLElement
      ? event.target.closest('bm-file-pane')?.getAttribute('pane')
      : null;
    const pane = focusedPane === 'local' || focusedPane === 'remote' ? focusedPane : null;
    if (shouldHandleSelectAll(event.key, event, editableTarget, pane, this.activePane)) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      const nextSelection = toggleAllSelection(this.filteredEntries(this.activePane), this.selection.get(this.activePane));
      this.selection.set(this.activePane, nextSelection.paths, nextSelection.anchorPath);
      this.changeDetector.detectChanges();
      return;
    }
    if (!editableTarget) {
      if (event.key === 'F6' && this.canRename(this.activePane) && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.renameSelected();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        (this.activePane === 'local' ? this.localPane : this.remotePane)?.focusSearch();
      }
    }
    if (event.key === 'Tab' && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLSelectElement) && !(event.target instanceof HTMLButtonElement)) {
      this.activePane = this.activePane === 'local' ? 'remote' : 'local';
      event.preventDefault();
      this.changeDetector.detectChanges();
    }
  };

  profile: ConnectionProfile = { host: '', port: 21, username: '', protocol: 'ftps' };
  savedProfiles: ConnectionProfile[] = [];
  logoUrl = '';
  password = '';
  localPath = '';
  remotePath = '/';
  localEntries: FileEntry[] = [];
  remoteEntries: FileEntry[] = [];
  localSort: SortState = { column: 'name', direction: 'ascending' };
  remoteSort: SortState = { column: 'name', direction: 'ascending' };
  localSearch = '';
  remoteSearch = '';
  localLoading = true;
  remoteLoading = false;
  get localSelection(): string[] { return this.selection.get('local'); }
  get remoteSelection(): string[] { return this.selection.get('remote'); }
  activePane: Pane = 'local';
  connected = false;
  agentAccessActive = false;
  agentRemoteAccess = false;
  agentAccessPending = false;
  busy = false;
  connecting = false;
  private hasAttemptedConnection = false;
  private initialProfileReceived = false;
  private profileEdited = false;
  status = 'Choose a server to connect.';
  error = '';
  messageDialog: MessageDialogState | null = null;
  copyProgress: CopyProgress | null = null;
  copyPreparation: CopyPreparation | null = null;
  forgetConfirmationProfile: ConnectionProfile | null = null;
  forgetRequestPending = false;
  private readonly queuedMessageDialogs: MessageDialogState[] = [];

  get modalOpen(): boolean {
    return Boolean(this.copyPreparation || this.copyProgress || this.forgetConfirmationProfile || this.messageDialog);
  }

  get filteredLocalEntries(): FileEntry[] {
    return this.fileList.filterAndSort(this.localEntries, this.localSearch, this.localSort);
  }

  get filteredRemoteEntries(): FileEntry[] {
    return this.fileList.filterAndSort(this.remoteEntries, this.remoteSearch, this.remoteSort);
  }

  toggleSort(pane: Pane, column: SortColumn): void {
    const current = pane === 'local' ? this.localSort : this.remoteSort;
    const next = this.fileList.toggleSort(current, column);
    if (pane === 'local') this.localSort = next;
    else this.remoteSort = next;
  }

  ngOnInit(): void {
    this.removeMessageListener = this.bridge.listen<HostMessage>((message) => this.receive(message));
    window.addEventListener('keydown', this.handleKeydown, true);
    this.bridge.postMessage({ type: 'ready' });
  }

  ngOnDestroy(): void {
    this.removeMessageListener?.();
    window.removeEventListener('keydown', this.handleKeydown, true);
  }

  updateProfile(profile: ConnectionProfile): void {
    const changed = profile.host !== this.profile.host || profile.port !== this.profile.port
      || profile.username !== this.profile.username || profile.protocol !== this.profile.protocol;
    if (changed && (this.hasAttemptedConnection || this.profile.host !== profile.host || this.savedProfiles.some((saved) => sameConnectionProfile(saved, this.profile)))) this.password = '';
    if (changed) this.profileEdited = true;
    this.profile = profile;
  }

  selectSavedProfile(profile: ConnectionProfile): void {
    this.profile = profile;
    this.password = '';
    this.profileEdited = true;
  }

  forgetSavedProfile(profile: ConnectionProfile): void {
    this.forgetConfirmationProfile = profile;
  }

  cancelForgetSavedProfile(): void {
    this.forgetConfirmationProfile = null;
  }

  confirmForgetSavedProfile(): void {
    const profile = this.forgetConfirmationProfile;
    if (!profile || this.forgetRequestPending) return;
    this.forgetConfirmationProfile = null;
    this.forgetRequestPending = true;
    if (sameConnectionProfile(profile, this.profile)) this.password = '';
    this.bridge.postMessage({ type: 'forget-connection', profile });
  }

  forgetConfirmationMessage(profile: ConnectionProfile): string {
    return formatForgetConnectionMessage(profile);
  }

  closeMessageDialog(confirmed: boolean, name?: string, skipIdentical = false): void {
    const dialog = this.messageDialog;
    this.messageDialog = this.queuedMessageDialogs.shift() ?? null;
    if (dialog?.requestId) this.bridge.postMessage({ type: 'message-dialog-result', requestId: dialog.requestId, confirmed, ...(name !== undefined ? { name } : {}), ...(skipIdentical ? { skipIdentical: true } : {}) });
  }

  copyRecovery(action: 'retry' | 'cancel'): void {
    if (action === 'cancel' && this.copyProgress?.transferId) {
      this.bridge.postMessage({ type: 'cancel-copy', requestId: this.copyProgress.transferId });
      return;
    }
    const requestId = this.copyProgress?.recovery?.requestId;
    if (requestId) this.bridge.postMessage({ type: 'copy-recovery', requestId, action });
  }

  private enqueueMessageDialog(dialog: MessageDialogState): void {
    if (this.messageDialog) this.queuedMessageDialogs.push(dialog);
    else this.messageDialog = dialog;
  }

  connect(): void {
    if (this.connecting) return;
    this.error = '';
    this.busy = true;
    this.connecting = true;
    this.hasAttemptedConnection = true;
    this.remoteLoading = true;
    this.status = 'Connecting…';
    this.bridge.postMessage({ type: 'connect', profile: this.profile, password: this.password });
  }

  disconnect(): void {
    this.error = '';
    this.bridge.postMessage({ type: 'disconnect' });
  }

  refresh(pane: Pane): void {
    this.error = '';
    this.setLoading(pane);
    this.bridge.postMessage({ type: 'refresh', pane });
  }

  navigate(pane: Pane, path: string): void {
    this.error = '';
    this.activePane = pane;
    this.setSelection(pane, [], '');
    this.setLoading(pane);
    this.bridge.postMessage({ type: 'navigate', pane, path });
  }

  parent(pane: Pane): void {
    this.error = '';
    this.activePane = pane;
    this.setSelection(pane, [], '');
    this.setLoading(pane);
    this.bridge.postMessage({ type: 'parent', pane });
  }

  canOpen(pane: Pane): boolean {
    const selection = this.getSelection(pane);
    if (selection.length !== 1) return false;
    const selected = selection[0];
    return this.hasVisibleFileSelection(pane, selected);
  }

  canCopy(pane: Pane): boolean {
    return this.copy.canCopy(this.connected, this.busy, this.getSelection(pane), this.filteredEntries(pane).map((entry) => entry.path));
  }

  canRename(pane: Pane): boolean {
    const loading = pane === 'local' ? this.localLoading : this.remoteLoading;
    return !loading && this.getSelection(pane).length === 1 && this.canModifySelection(pane);
  }

  canModifySelection(pane: Pane): boolean {
    if (this.busy || (pane === 'remote' && !this.connected)) return false;
    const selectedPaths = this.getSelection(pane);
    const visiblePaths = new Set(this.filteredEntries(pane).map((entry) => entry.path));
    return selectedPaths.length > 0 && selectedPaths.every((path) => visiblePaths.has(path));
  }

  updateSearch(pane: Pane, value: string): void {
    if (pane === 'local') this.localSearch = value;
    else this.remoteSearch = value;
    this.reconcilePaneSelection(pane);
  }

  openSelected(pane: Pane): void {
    const selected = this.getSelection(pane)[0];
    if (!this.canOpen(pane)) return;
    this.error = '';
    this.activePane = pane;
    this.bridge.postMessage({ type: 'open-file', pane, path: selected });
  }

  createFolder(pane: Pane): void {
    if (pane === 'remote' && !this.connected) return;
    this.error = '';
    this.activePane = pane;
    this.bridge.postMessage({ type: 'create-folder', pane });
  }

  handleFileAction(pane: Pane, entry: FileEntry, open: boolean): void {
    if (!open) return;
    this.error = '';
    this.activePane = pane;
    if (entry.kind === 'directory') this.navigate(pane, entry.path);
    else this.bridge.postMessage({ type: 'open-file', pane, path: entry.path });
  }

  copySelected(): void {
    const source = this.activePane;
    const selected = [...this.getSelection(source)];
    const request = this.copy.createRequest(source, selected);
    if (!request || !this.canCopy(source)) return;
    this.error = '';
    this.busy = true;
    this.status = `Copying ${selected.length} item${selected.length === 1 ? '' : 's'}…`;
    this.bridge.postMessage(request);
  }

  renameSelected(): void {
    const pane = this.activePane;
    if (!this.canRename(pane)) return;
    this.error = '';
    this.bridge.postMessage({ type: 'rename', pane, path: this.getSelection(pane)[0] });
  }

  deleteSelected(): void {
    const pane = this.activePane;
    if (!this.canModifySelection(pane)) return;
    const paths = [...this.getSelection(pane)];
    this.error = '';
    this.busy = true;
    this.status = 'Waiting for delete confirmation…';
    this.bridge.postMessage({ type: 'delete', pane, paths });
  }

  copyPath(pane: Pane, path: string, relative: boolean): void {
    this.error = '';
    this.bridge.postMessage({ type: 'copy-path', pane, path, relative });
  }

  toggleAgentAccess(): void {
    if (this.agentAccessPending) return;
    this.agentAccessPending = true;
    this.bridge.postMessage({ type: 'toggle-agent-access' });
  }

  private receive(message: HostMessage): void {
    if (message.type === 'agent-ui') {
      const response = { type: 'agent-ui-result', requestId: message.requestId, success: false, error: '', selectedPaths: [] as string[] };
      const pane = message.pane ?? 'local';
      const currentPath = pane === 'local' ? this.localPath : this.remotePath;
      const loading = pane === 'local' ? this.localLoading : this.remoteLoading;
      if (!message.requestId || !message.expiresAt || Date.now() > message.expiresAt || currentPath !== message.expectedPath || loading || (message.action === 'navigate' && (this.busy || this.connecting || this.modalOpen))) {
        response.error = `The ${pane} pane changed or the request expired.`;
      } else if (pane === 'local' && message.action === 'navigate' && message.path && message.entries) {
        this.localPath = message.path;
        this.localEntries = message.entries;
        this.localSearch = '';
        this.setSelection('local', [], '');
        this.activePane = 'local';
        response.success = true;
      } else if (message.action === 'select' && message.paths) {
        const requested = new Set(message.paths);
        const entries = pane === 'local' ? this.localEntries : this.remoteEntries;
        const selected = entries.filter((entry) => (entry.kind === 'file' || message.includeDirectories === true) && requested.has(entry.path)).map((entry) => entry.path);
        if (pane === 'local') this.localSearch = '';
        else this.remoteSearch = '';
        this.setSelection(pane, selected, selected.at(-1) ?? '');
        this.activePane = pane;
        response.selectedPaths = selected;
        response.success = true;
      } else response.error = 'Invalid local pane request.';
      this.changeDetector.detectChanges();
      this.bridge.postMessage(response);
      return;
    }
    if (message.agentAccessActive !== undefined) this.agentAccessActive = message.agentAccessActive;
    if (message.agentRemoteAccess !== undefined) this.agentRemoteAccess = message.agentRemoteAccess;
    if (message.agentAccessPending !== undefined) this.agentAccessPending = message.agentAccessPending;
    if (message.preparation !== undefined) this.copyPreparation = message.preparation;
    if (message.progress !== undefined) this.copyProgress = message.progress;
    if (message.savedProfiles !== undefined) {
      this.savedProfiles = message.savedProfiles;
      this.forgetRequestPending = false;
    }
    if (message.logoUrl !== undefined) this.logoUrl = message.logoUrl;
    if (message.localPath !== undefined) this.localPath = message.localPath;
    if (message.remotePath !== undefined) this.remotePath = message.remotePath;
    if (message.localEntries !== undefined) {
      this.localEntries = message.localEntries;
      this.localLoading = false;
      this.reconcilePaneSelection('local');
    }
    if (message.remoteEntries !== undefined) {
      this.remoteEntries = message.remoteEntries;
      this.remoteLoading = false;
      this.reconcilePaneSelection('remote');
    }
    if (message.type === 'delete-started') this.status = 'Deleting selected items…';
    if (message.type === 'renamed' && message.pane && message.path) {
      const { pane, path } = message;
      const entries = pane === 'local' ? this.localEntries : this.remoteEntries;
      if (entries.some((entry) => entry.path === path)) {
        if (!this.filteredEntries(pane).some((entry) => entry.path === path)) this.updateSearch(pane, '');
        this.setSelection(pane, [path], path);
      }
    }
    if (message.profile && (message.connected === true || (!this.initialProfileReceived && !this.profileEdited))) {
      const profile = {
        host: message.profile.host ?? this.profile.host,
        port: message.profile.port ?? this.profile.port,
        username: message.profile.username ?? this.profile.username,
        protocol: message.profile.protocol ?? this.profile.protocol
      };
      if (!sameConnectionProfile(profile, this.profile)) this.password = '';
      this.profile = profile;
    }
    if (message.type === 'data' && message.localPath !== undefined && message.remotePath !== undefined) this.initialProfileReceived = true;
    if (message.connected !== undefined) this.connected = message.connected;
    if (message.connected === true || (message.error && message.operation === 'connect')) this.connecting = false;
    if (message.type === 'show-message') {
      this.enqueueMessageDialog({
        name: message.name,
        title: message.title ?? 'Message',
        message: message.message ?? '',
        hint: message.hint ?? '',
        severity: message.severity ?? 'info',
        cancelLabel: message.cancelLabel ?? '',
        skipLabel: message.skipLabel,
        confirmLabel: message.confirmLabel ?? 'OK',
        confirmTone: message.confirmTone ?? 'primary',
        tableRows: message.tableRows ?? [],
        requestId: message.requestId
      });
    }
    if (message.type === 'dismiss-message' && message.requestId) {
      const index = this.queuedMessageDialogs.findIndex((dialog) => dialog.requestId === message.requestId);
      if (index >= 0) this.queuedMessageDialogs.splice(index, 1);
      if (this.messageDialog?.requestId === message.requestId) this.messageDialog = this.queuedMessageDialogs.shift() ?? null;
    }
    if (message.type === 'copy-renamed' && (message.message || message.renamedItems?.length)) {
      this.enqueueMessageDialog({
        title: 'Copy complete', message: message.message ?? '', hint: '', severity: 'info',
        cancelLabel: '', confirmLabel: 'OK', confirmTone: 'primary', tableRows: message.renamedItems ?? []
      });
    }
    if (message.error) {
      if (message.operation === 'forget-connection') this.forgetRequestPending = false;
      this.error = message.error;
      this.enqueueMessageDialog({
        title: errorTitleFor(message.operation), message: message.error, hint: errorHintFor(message.operation),
        severity: 'error', cancelLabel: '', confirmLabel: 'OK', confirmTone: 'primary'
      });
      this.copyPreparation = null;
      this.copyProgress = null;
    }
    if (message.error) {
      this.localLoading = false;
      this.remoteLoading = false;
    }
    if (this.error) this.status = 'Connection or file operation failed.';
    else if (message.transfer) this.status = message.transfer;
    else if (message.connected !== undefined) this.status = this.connected ? 'Connected.' : 'Choose a server to connect.';
    if (message.connected !== undefined || message.error || message.transfer) this.busy = false;
    this.changeDetector.detectChanges();
  }

  private filteredEntries(pane: Pane): FileEntry[] {
    return pane === 'local' ? this.filteredLocalEntries : this.filteredRemoteEntries;
  }

  private getSelection(pane: Pane): string[] {
    return this.selection.get(pane);
  }

  private reconcilePaneSelection(pane: Pane): void {
    this.selection.reconcile(pane, this.filteredEntries(pane));
  }

  private hasVisibleFileSelection(pane: Pane, selectedPath: string): boolean {
    if (!selectedPath) return false;
    const entries = pane === 'local' ? this.localEntries : this.remoteEntries;
    const query = pane === 'local' ? this.localSearch : this.remoteSearch;
    return hasVisibleFileSelection(entries, selectedPath, query);
  }

  private setSelection(pane: Pane, selected: string[], anchorPath: string): void {
    this.selection.set(pane, selected, anchorPath);
  }

  private setLoading(pane: Pane): void {
    if (pane === 'local') this.localLoading = true;
    else this.remoteLoading = true;
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [contenteditable="true"]') !== null);
}

function errorTitleFor(operation?: string): string {
  switch (operation) {
    case 'connect': return 'Server connection failed';
    case 'forget-connection': return 'Could not forget saved connection';
    case 'copy': return 'Copy failed';
    case 'rename': return 'Rename failed';
    case 'delete': return 'Delete failed';
    case 'create-folder': return 'Could not create folder';
    case 'open-file': return 'Could not open file';
    case 'copy-path': return 'Could not copy path';
    case 'navigate':
    case 'parent': return 'Could not open folder';
    case 'local-listing': return 'Could not read the local folder';
    case 'remote-listing': return 'Could not read the remote folder';
    case 'refresh': return 'Could not refresh the folder';
    default: return 'Operation failed';
  }
}

function errorHintFor(operation?: string): string {
  switch (operation) {
    case 'connect': return 'Check the server address, port, username, password, and selected protocol.';
    case 'navigate':
    case 'parent':
    case 'local-listing': return 'Check that the folder exists and that you have permission to access it.';
    case 'remote-listing':
    case 'refresh': return 'Check your connection and the folder permissions, then try again.';
    case 'copy': return 'If this was a multi-item copy, earlier items may already have completed. Check the destination before retrying.';
    default: return '';
  }
}
