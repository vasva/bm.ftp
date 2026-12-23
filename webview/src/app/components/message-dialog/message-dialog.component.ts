import { AfterViewInit, Component, ElementRef, EventEmitter, Input, OnDestroy, Output, ViewChild } from '@angular/core';

export type MessageDialogSeverity = 'info' | 'warning' | 'error';
export interface MessageDialogTableRow { originalName: string; newName: string; }

@Component({
  selector: 'bm-message-dialog',
  standalone: true,
  templateUrl: './message-dialog.component.html',
  styleUrls: ['./message-dialog.component.css', '../dialog-buttons.css']
})
export class MessageDialogComponent implements AfterViewInit, OnDestroy {
  @Input() title = 'Message';
  @Input() message = '';
  @Input() hint = '';
  @Input() severity: MessageDialogSeverity = 'info';
  @Input() cancelLabel = '';
  @Input() skipLabel = '';
  @Input() confirmLabel = 'OK';
  @Input() confirmTone: 'primary' | 'danger' = 'primary';
  @Input() tableRows: MessageDialogTableRow[] = [];
  @Input() originalName?: string;
  @Output() confirmed = new EventEmitter<string | undefined>();
  @Output() cancelled = new EventEmitter<void>();
  @Output() skipped = new EventEmitter<void>();
  @ViewChild('nameInput') private nameInput?: ElementRef<HTMLInputElement>;
  @ViewChild('cancelButton') private cancelButton?: ElementRef<HTMLButtonElement>;
  @ViewChild('skipButton') private skipButton?: ElementRef<HTMLButtonElement>;
  @ViewChild('confirmButton') private confirmButton?: ElementRef<HTMLButtonElement>;
  private previousFocus: HTMLElement | undefined;
  newName = '';

  get canConfirm(): boolean {
    if (this.originalName === undefined) return true;
    const name = this.newName.trim();
    return !!name && this.newName !== this.originalName && name !== '.' && name !== '..'
      && !/[\\/\x00-\x1f\x7f]/.test(this.newName);
  }

  ngOnChanges(): void {
    this.newName = this.originalName ?? '';
  }

  confirm(): void {
    if (this.canConfirm) this.confirmed.emit(this.originalName === undefined ? undefined : this.newName);
  }

  ngAfterViewInit(): void {
    this.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    if (this.nameInput) {
      this.nameInput.nativeElement.focus();
      this.nameInput.nativeElement.select();
    } else {
      (this.cancelButton ?? this.confirmButton)?.nativeElement.focus();
    }
  }

  ngOnDestroy(): void {
    if (this.previousFocus?.isConnected) this.previousFocus.focus();
  }

  handleKeydown(event: KeyboardEvent): void {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === 'Enter' && event.target === this.nameInput?.nativeElement) {
      event.preventDefault();
      this.confirm();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (this.cancelLabel) this.cancelled.emit();
      else this.confirmed.emit();
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      const controls = [this.nameInput?.nativeElement, this.cancelButton?.nativeElement, this.skipButton?.nativeElement, this.confirmButton?.nativeElement]
        .filter((control): control is HTMLInputElement | HTMLButtonElement => !!control && !control.disabled);
      const index = controls.findIndex((control) => control === document.activeElement);
      controls[(index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
    }
  }
}
