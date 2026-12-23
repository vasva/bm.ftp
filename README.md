# bm.ftp — FTP Commander

A two-pane file manager for Visual Studio Code. Browse a local folder and a remote server side by side, then transfer files or complete directory trees without leaving the editor.

![bm.ftp FTP Commander connected to an SFTP server, with local and remote file panes](docs/assets/ftp-commander-overview.png)

Project overview: [WESTBOHEMIA.COM](https://www.westbohemia.com/developer/bm.ftp.commander/)

## Features

- **FTP, explicit FTPS and SFTP over SSH.** Use plain FTP, encrypted explicit FTPS, or SFTP. FTP and FTPS default to port 21; SFTP defaults to port 22, and custom ports are supported.
- **Two-pane browsing.** View local and remote folders together. Navigate with clickable breadcrumbs, filter entries by name, and sort by columns. Folders appear before files.
- **Recursive transfers.** Copy selected files and directory trees between the local machine and server, including nested and empty directories. Transfer progress reports completed items and bytes; destination size checks help verify completion. Temporary files prevent incomplete transfers from appearing under their final names. The Commander asks before replacing an existing destination.
- **Read-only remote inspection.** Preview remote files up to 5 MiB in VS Code without writing edits back to the server. Copy larger files locally to open them.
- **Mouse and keyboard selection.** Select multiple entries with Cmd/Ctrl-click, select a range with Shift-click, and toggle entries with Space or Insert on Windows. Use Ctrl/Cmd+A in the focused active pane to select all visible entries; press it again to clear the selection.
- **Folder and file operations.** Create remote folders and delete selected files or folders after confirmation. Select one file or folder in either pane and click **Rename** or press F6 to change its name.
- **MCP access for AI agents.** Explicitly authorize local and remote roots to let an MCP client browse, search, read bounded text files, and request user-confirmed renames and remote-to-local copies.
- **Saved connection profiles.** After a successful connection, the extension remembers the host, port, username and protocol. Failed connections are not saved. Choose a profile from the popup or remove it there with a confirmation.
- **SSH host-key verification.** On a new SFTP connection, review the SSH key algorithm and SHA256 fingerprint before trusting it. A changed key stops the connection until you explicitly verify and replace the saved key.

## How connections and credentials work

The connection bar accepts a server address, port, username, password and protocol. Successful connections can be saved as reusable profiles. Profile details are stored separately from passwords; passwords and trusted SSH host keys are stored with VS Code SecretStorage. A failed connection does not create a saved profile. While connected, the connection fields are disabled.

For SFTP, the first connection to a server displays its host-key algorithm and SHA256 fingerprint. Trust is saved only after you confirm the key and authentication succeeds. If the server presents a different key later, the extension stops and asks you to verify the replacement; cancelling keeps the previously trusted key.

## MCP access

Use the **MCP** toggle in the connection bar to grant or revoke AI-agent access. Granting access authorizes the local filesystem root and remote root `/`, even when disconnected. Remote operations become available when a server is connected, and the grant remains active across reconnects until revoked or the bm.ftp panel closes. The green state means both roots are authorized.

The agent can list and search entries, navigate the local pane, select files by name, search local file contents, read bounded text files, and request remote-to-local copies. Copies and replacement of existing files require confirmation in bm.ftp. The `rename` tool takes `sessionId`, `pane` (`local` or `remote`), `path` and `newName`. Each rename requires confirmation in bm.ftp and stays in the same folder. Text read or searched through MCP may be sent to the selected AI model; review the roots in the confirmation before granting access.

For long copies, `copy_to_local` returns a job ID immediately; the agent polls `get_copy_status` for progress and the final result, and can request cancellation with `cancel_copy`. The job runs while the panel and grant remain active. Its result is kept in memory until the next agent copy or grant revocation, and is lost when the panel closes. The synchronous `download_to_local` remains subject to the MCP client's own timeout, which can include time spent waiting for confirmation. Updating bm.ftp's generated configuration does not change an existing client's timeout setting.

## Development checks

Focused checks for SFTP and SSH host-key behavior:

```sh
npm run compile:extension
node --test test/sftpHostKeys.test.cjs test/sftpProtocolIntegration.test.cjs
npm run test:e2e -- --grep SFTP
```

## License

Free and open source under the MIT License.
