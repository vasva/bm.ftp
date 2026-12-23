import { randomBytes } from 'node:crypto';

export interface RecoveryStatus {
  requestId: string;
  message: string;
  retryLabel?: string;
}

export class CopyCancelled extends Error {
  constructor() { super('Copy cancelled.'); }
}

export class ReconnectError extends Error {
  constructor(stage: string, cause: unknown) {
    super(`${stage}. ${cause instanceof Error ? cause.message : 'Connection lost'}`, { cause });
  }
}

const delays = [2, 5, 10, 30, 60];

function connectionFailure(error: unknown): boolean {
  if (error instanceof ReconnectError) return connectionFailure(error.cause);
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (['6', '7', '421', '425', '426', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE',
    'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'ERR_SOCKET_CLOSED',
    'ERR_STREAM_PREMATURE_CLOSE', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_BAD_RECORD_TYPE'].includes(String(code))) return true;
  // basic-ftp wraps a previously closed socket with code "0" when the original error has no code.
  if (!(error instanceof Error) || (code != null && String(code) !== '0')) return false;
  return /WRONG_VERSION_NUMBER|BAD_RECORD_TYPE|bad record type.+\(control socket\)|timeout \((control|data) socket\)|socket closed due to transmission error/i.test(error.message)
    || /server (?:closed connection|sent FIN packet) unexpectedly|client is closed because (?:user closed client|socket closed)/i.test(error.message)
    || /(?:SSH|SFTP) connection (?:is )?closed|no response from server|timed out while waiting for handshake|connection lost before handshake/i.test(error.message);
}

// One instance per manual copy. Each successful operation resets its own retry budget.
export class CopyRecovery {
  private pending?: { id: string; respond: (action: 'retry' | 'cancel') => void };
  private cancelled = false;
  private status?: RecoveryStatus;

  constructor(
    private readonly disconnect: () => void,
    private readonly reconnect: (cancelled: () => boolean) => Promise<void>,
    private readonly render: (status?: RecoveryStatus) => void,
    private readonly lastCommand?: () => string | undefined
  ) {}

  private display(status?: RecoveryStatus): void {
    this.status = status;
    this.render(status);
  }

  redisplay(): void {
    if (this.status) this.render(this.status);
  }

  respond(id: string, action: 'retry' | 'cancel'): void {
    if (this.pending?.id === id) this.pending.respond(action);
  }

  cancel(): void {
    this.cancelled = true;
    this.pending?.respond('cancel');
  }

  async run<T>(operation: (retry: boolean) => Promise<T>): Promise<T> {
    let attempt = 0;
    let lastFailure = '';
    let command = '';
    for (;;) {
      if (this.cancelled) throw new CopyCancelled();
      try {
        if (attempt > 0) {
          if (attempt > delays.length) {
            await this.wait(undefined, `Could not resume after ${delays.length} attempts. ${lastFailure}`);
            attempt = 1;
          } else {
            await this.wait(delays[attempt - 1], `Connection lost${command} (attempt ${attempt}/${delays.length}).`);
          }
          await this.connect(attempt);
        }
        return await operation(attempt > 0);
      } catch (error) {
        if (this.cancelled) throw new CopyCancelled();
        if (!connectionFailure(error)) throw error;
        const last = this.lastCommand?.();
        command = last ? ` after ${last}` : '';
        this.disconnect();
        lastFailure = error instanceof ReconnectError ? error.message
          : `Transfer interrupted${command}. ${error instanceof Error ? error.message : 'Connection lost'}`;
        attempt++;
      }
    }
  }

  // Cancellation stops the batch, but must not strand the original under a backup name.
  async restore(operation: () => Promise<void>, disposed: () => boolean): Promise<void> {
    try {
      await this.run(operation);
    } catch (error) {
      if (!(error instanceof CopyCancelled) || disposed()) throw error;
      this.display();
      await this.reconnect(disposed);
      await operation();
    }
  }

  private wait(seconds: number | undefined, text: string): Promise<void> {
    const id = randomBytes(16).toString('hex');
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const respond = (action: 'retry' | 'cancel'): void => {
        clearTimeout(timer);
        this.pending = undefined;
        if (action === 'cancel') {
          this.cancelled = true;
          reject(new CopyCancelled());
        } else resolve();
      };
      this.pending = { id, respond };
      const tick = (): void => {
        if (seconds === 0) return respond('retry');
        if (seconds === undefined) {
          this.display({ requestId: id, message: text, retryLabel: 'Retry' });
        } else {
          timer = setTimeout(tick, 1000);
          this.display({ requestId: id, message: `${text} Reconnecting in ${seconds--} s…`, retryLabel: 'Retry now' });
        }
      };
      tick();
    });
  }

  private async connect(attempt: number): Promise<void> {
    if (this.cancelled) throw new CopyCancelled();
    const id = randomBytes(16).toString('hex');
    this.pending = { id, respond: action => {
      if (action === 'cancel') {
        this.cancelled = true;
        this.disconnect();
      }
    } };
    this.display({ requestId: id, message: `Reconnecting (attempt ${attempt}/${delays.length})…` });
    try {
      await this.reconnect(() => this.cancelled);
      if (this.cancelled) {
        this.disconnect();
        throw new CopyCancelled();
      }
      this.display();
    } finally {
      this.pending = undefined;
    }
  }
}
