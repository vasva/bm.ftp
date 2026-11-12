import { AfterViewInit, Component, ElementRef, Input, OnDestroy, ViewChild } from '@angular/core';
import { keepModalKeyboardFocus } from '../../modal-keyboard';

export interface CopyPreparation {
  phase: string;
  name: string;
  count: number;
  total?: number;
}

@Component({
  selector: 'bm-copy-preparation',
  standalone: true,
  templateUrl: './copy-preparation.component.html',
  styleUrl: '../copy-progress/copy-progress.component.css'
})
export class CopyPreparationComponent implements AfterViewInit, OnDestroy {
  @Input({ required: true }) preparation!: CopyPreparation;
  @ViewChild('dialog') private dialog?: ElementRef<HTMLElement>;
  private previousFocus: HTMLElement | undefined;

  ngAfterViewInit(): void {
    this.previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    this.dialog?.nativeElement.focus();
  }

  ngOnDestroy(): void {
    if (this.previousFocus?.isConnected) this.previousFocus.focus();
  }

  handleKeydown(event: KeyboardEvent): void {
    keepModalKeyboardFocus(event, () => this.dialog?.nativeElement.focus());
  }
}
