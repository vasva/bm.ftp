import * as posix from 'node:path/posix';
import { Client } from 'basic-ftp';
import type { ConnectionProfile } from './core';
import { isSafeRemoteName } from './mcpPolicy';
import type { ProgressType, RemoteEntry, RemoteTransport } from './remoteTransport';

export class FtpTransport implements RemoteTransport {
  lastCommand?: string;
  private client = this.createClient();

  private createClient(): Client {
    const client = new Client(30_000);
    this.lastCommand = undefined;
    // Keep only the command name for the recovery dialog, never arguments or server replies.
    if (client.ftp) client.ftp.log = message => {
      const match = /^> (CWD|MLSD|LIST|PASV|EPSV|STOR|RETR|SIZE|RNFR|RNTO|MKD|DELE)(?: |$)/.exec(message);
      if (match) this.lastCommand = match[1];
    };
    return client;
  }

  private currentProtocol: 'ftp' | 'ftps';

  constructor(protocol: 'ftp' | 'ftps') { this.currentProtocol = protocol; }
  get protocol(): 'ftp' | 'ftps' { return this.currentProtocol; }
  get closed(): boolean { return this.client.closed; }
  close(): void { this.client.close(); }
  async connect(profile: ConnectionProfile, password: string, freshSession = false): Promise<string> {
    if (freshSession) {
      // Isolate late events from failed control and data sockets from the new session.
      this.client.close();
      this.client = this.createClient();
    }
    this.currentProtocol = profile.protocol === 'ftp' ? 'ftp' : 'ftps';
    await this.client.access({ host: profile.host, port: profile.port, user: profile.username, password, secure: profile.protocol === 'ftps' });
    return '/';
  }
  async changeDirectory(directory: string): Promise<void> { await this.client.cd(directory); }
  async list(directory: string): Promise<RemoteEntry[]> {
    return (await this.client.list(directory)).map(({ name, size, isFile, isDirectory, isSymbolicLink, modifiedAt }) => ({ name, size, isFile, isDirectory, isSymbolicLink, modifiedAt }));
  }
  async createDir(directory: string): Promise<void> { await this.client.send(`MKD ${directory}`); }
  async ensureDir(directory: string, restoreDirectory?: string): Promise<void> {
    await this.client.ensureDir(directory);
    if (restoreDirectory) await this.client.cd(restoreDirectory);
  }
  async uploadFrom(localPath: string, remotePath: string): Promise<void> { await this.client.uploadFrom(localPath, remotePath); }
  async downloadTo(destination: string | NodeJS.WritableStream, remotePath: string): Promise<void> { await this.client.downloadTo(destination as never, remotePath); }
  size(remotePath: string): Promise<number> { return this.client.size(remotePath); }
  rename(from: string, to: string): Promise<unknown> { return this.client.rename(from, to); }
  remove(remotePath: string): Promise<unknown> { return this.client.remove(remotePath); }
  async removeDir(remotePath: string): Promise<void> {
    if (!remotePath.startsWith('/') || remotePath.split('/').slice(1).some((part) => !part || !isSafeRemoteName(part))) {
      throw new Error('Choose a valid FTP folder below the server root.');
    }
    // Keep the working directory unchanged, including on servers without CDUP.
    for (const entry of await this.list(remotePath)) {
      if (entry.name === '.' || entry.name === '..') continue;
      if (!entry.name || !isSafeRemoteName(entry.name)) throw new Error('The FTP listing contains an invalid name.');
      const child = posix.join(remotePath, entry.name);
      if (entry.isSymbolicLink || entry.isFile) await this.remove(child);
      else if (entry.isDirectory) await this.removeDir(child);
      else throw new Error(`Cannot safely delete unsupported FTP entry '${child}'.`);
    }
    try {
      await this.client.removeEmptyDir(remotePath);
    } catch (error) {
      if ((error as { code?: number })?.code !== 550) throw error;
      // Some servers report 550 even after removing the directory. Never retry a delete.
      const parent = await this.list(posix.dirname(remotePath)).catch(() => undefined);
      if (!parent || parent.some((entry) => entry.name === posix.basename(remotePath))) throw error;
    }
  }
  trackProgress(handler?: (info: { type: ProgressType; bytes: number }) => void): void {
    this.client.trackProgress(handler ? (info) => handler({ type: info.type as ProgressType, bytes: info.bytes }) : undefined);
  }
  async checkHealth(): Promise<void> { await this.client.sendIgnoringError('NOOP'); }
}
