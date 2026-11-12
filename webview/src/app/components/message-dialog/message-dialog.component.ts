import { AfterViewInit, Component, ElementRef, EventEmitter, Input, OnDestroy, Output, ViewChild } from '@angular/core';

export type MessageDialogSeverity = 'info' | 'warning' | 'error';
export interface MessageDialogTableRow { originalName: string; newName: string; }

@Component({
  selector: 'bm-message-dialog',
  standalone: true,
  templateUrl: './message-dialog.component.html',
  styleUrl: './message-dialog.component.css'
})
export class MessageDialogComponent implements AfterViewInit, OnDestroy {
  @Input() title = 'Message';
  @Input() message = '';
  @Input() hint = '';
  @Input() severity: MessageDialogSeverity = 'info';
  @Input() cancelLabel = '';
  @Input() confirmLabel = 'OK';
  @Input() confirmTone: 'primary' | 'danger' = 'primary';
  @Input() tableRows: MessageDialogTableRow[] = [];
  @Output() confirmed = new EventEmitter<void>();
  @Output() cancelled = new EventEmitter<void>();
  @ViewChild('cancelButton') private cancelButton?: ElementRef<HTMLButtonElement>;
  @ViewChild('confirmButton') private confirmButton?: ElementRef<HTMLButtonElement>;
  private previousFocus: HTMLElement | undefined;

  ngAfterViewInit(): void {
    this.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    (this.cancelButton ?? this.confirmButton)?.nativeElement.focus();
  }

  ngOnDestroy(): void {
    if (this.previousFocus?.isConnected) this.previousFocus.focus();
  }

  handleKeydown(event: KeyboardEvent): void {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      if (this.cancelLabel) this.cancelled.emit();
      else this.confirmed.emit();
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      const cancel = this.cancelButton?.nativeElement;
      const confirm = this.confirmButton?.nativeElement;
      if (!cancel) {
        confirm?.focus();
      } else if (event.shiftKey ? document.activeElement === cancel : document.activeElement === confirm) {
        confirm?.focus();
      } else {
        cancel.focus();
      }
    }
  }
}
