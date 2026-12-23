import { AfterViewInit, Component, ElementRef, EventEmitter, Input, OnChanges, OnDestroy, Output, ViewChild } from '@angular/core';
import { MessageDialogComponent } from '../message-dialog/message-dialog.component';

export interface CopyProgress {
  transferId?: string;
  stopping?: boolean;
  direction: 'upload' | 'download';
  name: string;
  total: number;
  transferred: number;
  verified: number;
  totalItems: number;
  copiedItems: number;
  verifiedItems: number;
  phase: 'transfer' | 'verify';
  recovery?: { requestId: string; message: string; retryLabel?: string };
}

@Component({
  selector: 'bm-copy-progress',
  standalone: true,
  imports: [MessageDialogComponent],
  templateUrl: './copy-progress.component.html',
  styleUrls: ['./copy-progress.component.css', '../dialog-buttons.css']
})
export class CopyProgressComponent implements AfterViewInit, OnChanges, OnDestroy {
  @Input({ required: true }) progress!: CopyProgress;
  @Output() recoveryAction = new EventEmitter<'retry' | 'cancel'>();
  @ViewChild('dialog') private dialog?: ElementRef<HTMLElement>;
  @ViewChild('cancelButton') private cancelButton?: ElementRef<HTMLButtonElement>;
  @ViewChild('retryButton') private retryButton?: ElementRef<HTMLButtonElement>;
  confirmingStop = false;
  private previousFocus: HTMLElement | undefined;
  private recoveryId?: string;

  ngOnChanges(): void {
    const id = this.progress?.recovery?.requestId;
    if (!this.confirmingStop && id && id !== this.recoveryId) queueMicrotask(() => this.cancelButton?.nativeElement.focus());
    if (!this.confirmingStop && !id && this.recoveryId) queueMicrotask(() => this.dialog?.nativeElement.focus());
    this.recoveryId = id;
  }

  ngAfterViewInit(): void {
    this.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    this.dialog?.nativeElement.focus();
  }

  ngOnDestroy(): void {
    if (this.previousFocus?.isConnected) this.previousFocus.focus();
  }

  handleKeydown(event: KeyboardEvent): void {
    if (!this.confirmingStop && !this.progress.stopping) {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === 'Escape') { event.preventDefault(); this.confirmingStop = true; }
      if (event.key === 'Tab') {
        event.preventDefault();
        const controls = [this.cancelButton?.nativeElement, this.retryButton?.nativeElement].filter((control): control is HTMLButtonElement => !!control);
        const index = controls.indexOf(document.activeElement as HTMLButtonElement);
        controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
      }
      return;
    }
    event.stopPropagation();
  }

  formatSize(size: number): string {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  }

  progressPercent(value: number, total: number): number {
    if (total === 0) return 100;
    return Math.min(100, Math.round((value / total) * 100));
  }

  overallProgressPercent(progress: CopyProgress): number {
    if (progress.total === 0) {
      if (progress.totalItems === 0) return 100;
      return Math.round((progress.copiedItems + progress.verifiedItems) / (progress.totalItems * 2) * 100);
    }
    return Math.round((Math.min(progress.transferred, progress.total) + Math.min(progress.verified, progress.total)) / (progress.total * 2) * 100);
  }
}
