///
/// Rugix management extension for ThingsBoard
///

import { Component, Inject } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { CHANNEL_NAME } from '../models/rugix-parse';

export interface RugixChannelDialogData {
  /** Names of the existing channels. */
  existing: string[];
  /** Edge OS versions that can be chosen as target (firmware updates of the Updates view). */
  versions: string[];
}

export interface RugixChannelDialogResult {
  name: string;
  version: string;
}

/** Add a release channel: name and optional Edge OS target version. */
@Component({
  selector: 'tb-rugix-channel-dialog',
  templateUrl: './rugix-channel-dialog.component.html',
  styleUrls: ['./rugix-dialogs.scss'],
  standalone: false
})
export class RugixChannelDialogComponent {
  name = '';
  version = '';

  constructor(@Inject(MAT_DIALOG_DATA) public data: RugixChannelDialogData,
              private dialogRef: MatDialogRef<RugixChannelDialogComponent, RugixChannelDialogResult>) {
  }

  get key(): string {
    return this.name.trim().toLowerCase();
  }

  /** `''` when the name is acceptable. */
  get nameError(): string {
    if (!this.key) { return 'Enter a name'; }
    if (!CHANNEL_NAME.test(this.key)) { return 'Use lower-case letters, digits, . _ -'; }
    return this.data.existing.includes(this.key) ? 'Channel exists' : '';
  }

  add(): void {
    if (!this.nameError) {
      this.dialogRef.close({name: this.key, version: this.version});
    }
  }

  cancel(): void {
    this.dialogRef.close();
  }
}
