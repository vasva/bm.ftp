# Changelog

## 1.1.0 — 2026-12-23

- Manual FTP, FTPS and SFTP copies now reconnect after a connection loss and continue from the interrupted item. Completed files stay in place. Choose **Retry now** during the countdown or **Retry** after five unsuccessful attempts.
- FTP and FTPS reconnects restore the panel folder and the upload destination. The recovery dialog identifies the last FTP command when available.
- Interrupted uploads restart from the beginning under a fresh temporary name. If the server received the whole file but lost the final reply, bm.ftp checks its contents before reusing it. A warning lists temporary uploads whose removal could not be confirmed.
- Added **Skip identical** alongside **Cancel** and **Replace all** for manual uploads and downloads. It skips files with the same name and byte size, replaces files of a different size and copies missing files. It does not compare contents or timestamps.
- Added an **Items processed** progress bar that counts files, folders and skipped items. Byte counters track only data scheduled for transfer.
- Added **Cancel** with a confirmation prompt during copying. Stopping a transfer keeps completed files and reports how many items remain.
- Made hover feedback consistent across dialog buttons.

## 1.0.1 — 2026-12-23

- Changed **Rename** from F2 to F6 in both panes. When Rename handles F6, the shortcut no longer propagates to VS Code.
- Added **Cancel** to the first SFTP host key prompt. Escape now rejects the key before password authentication.
- Protected recursive SFTP deletion against server root paths and invalid names in directory listings.
- Fixed downloads of folders whose names start with punctuation, including `_foo` and `-foo`.
- After an FTP or FTPS server returns 550 when removing a directory, bm.ftp checks the parent listing without retrying the deletion.
- Cancelled pending dialogs when the panel is hidden, reloaded or cannot receive the prompt, so other operations can continue.
- Fixed MCP pane acknowledgements timing out behind long transfers.
- Kept manual downloads in the folder selected at the start of the batch and blocked MCP navigation during a copy.
- Protected connection drafts from unrelated folder refreshes. Changing servers clears the previous password, and connection fields are locked during sign-in.
- Manual downloads now check for local file changes before replacing a file, even after the user has approved the replacement.
- On activation, bm.ftp refreshes the launcher and server path for existing Codex MCP installations after an extension update.
- Remote **Mkdir** now reports a name conflict when the folder already exists. Copying into an existing folder still merges its contents.
- Fixed nested downloads to the root of a local drive.
- Updated transfer, deletion and connection messages to reflect the active FTP, FTPS or SFTP protocol.
- Corrected the MCP access prompt and troubleshooting guidance to explain that downloads and renames require confirmation.
- Clarified that MCP can navigate the local pane and list remote directories without changing the remote pane.
- Added a final destination check after each upload. If an unexpected file appears during transfer, bm.ftp stops before renaming the temporary file.
- Limited remote **View** previews to 5 MiB, including when the server reports an incorrect size. Larger files can still be copied locally.
- Excluded test results and SSH library test fixtures from the VSIX package.

## 1.0.0 — 2026-12-23

- Added **Rename** and the F2 shortcut for individual files and folders in either pane. The renamed item stays selected.
- Added the MCP `rename` tool for local and remote items. Each rename requires confirmation in bm.ftp.
- Rename and Mkdir now use built-in bm.ftp dialogs with gold confirmation buttons. Press Enter to confirm or Escape to cancel.
- Fixed recursive folder deletion on FTP and FTPS servers that reject `CDUP`.
- Added a check after remote deletion. If the server still lists a selected item or the folder listing fails, bm.ftp shows an error.

## 0.1.6 — 2026-11-12

- Allow user-confirmed MCP downloads from the connected server to a granted local destination without overwriting existing files.

- Show progress while preparing a copy and checking destination names.

- Warn before downloading names the destination filesystem cannot distinguish, preserve all items with distinct names, and report renamed paths.
- Replaced system message prompts with shared, VS Code-themed Angular dialogs.

## 0.1.5 — 2026-11-11

- Added Ctrl/Cmd+A selection for all visible entries in the focused active pane; pressing it again clears the selection.

## 0.1.4 — 2026-11-11

### Added

- MCP access for local and remote panels, controlled by a visible grant/revoke toggle.
- Directory listing and name-based selection for both panels, plus local content search, panel navigation, and bounded text reads.
- Offline MCP activation with authorization for FTP root `/` on a server connected later.

### Scope

- MCP can list, search, navigate, select, and read. It cannot write, delete, upload, or download files.
- MCP reads and content searches may send file text to the selected AI model.

## 0.1.3

- Fixed Windows activation failing with a `Bad Image` error caused by a macOS native SSH binary in the extension package.
- Excluded platform-specific native Node.js modules from the VSIX. SFTP uses `ssh2`'s JavaScript implementation on both Windows and macOS.
