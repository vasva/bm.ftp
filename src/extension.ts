import * as vscode from 'vscode';
import { refreshConfiguredCodexRuntime } from './codexAgentAccess';
import { CommanderPanel } from './commanderPanel';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const command = vscode.commands.registerCommand('bmFtp.open', () => {
    CommanderPanel.createOrShow(context);
  });

  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  statusBarItem.text = '$(folder) FTP Commander';
  statusBarItem.tooltip = 'Open bm.ftp FTP Commander';
  statusBarItem.command = 'bmFtp.open';
  statusBarItem.show();

  const enableAgentAccess = vscode.commands.registerCommand('bmFtp.enableAgentAccess', async () => {
    try {
      await CommanderPanel.enableAgentAccess(context);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not enable agent access.';
      CommanderPanel.showMessage(context, { title: 'Could not enable agent access', message, severity: 'error' });
    }
  });
  const revokeAgentAccess = vscode.commands.registerCommand('bmFtp.revokeAgentAccess', () => {
    CommanderPanel.revokeAgentAccess();
    CommanderPanel.showMessage(context, { title: 'Agent access revoked', message: 'FTP and local agent access revoked.', severity: 'info' });
  });
  const copyCodexConfiguration = vscode.commands.registerCommand('bmFtp.copyCodexConfiguration', async () => {
    try {
      await CommanderPanel.copyCodexConfiguration(context);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not prepare the Codex MCP configuration.';
      CommanderPanel.showMessage(context, { title: 'Could not prepare Codex configuration', message, severity: 'error' });
    }
  });
  const agentProvider = vscode.lm.registerMcpServerDefinitionProvider('bm.ftp.agents', {
    onDidChangeMcpServerDefinitions: CommanderPanel.agentAccessChanged.event,
    provideMcpServerDefinitions: () => CommanderPanel.getAgentServerDefinition()
  });

  context.subscriptions.push(command, enableAgentAccess, revokeAgentAccess, copyCodexConfiguration, statusBarItem, agentProvider, CommanderPanel.registerReadonlyDocuments());
  try {
    await refreshConfiguredCodexRuntime(context.globalStorageUri.fsPath, context.extensionPath);
  } catch (error) {
    void vscode.window.showWarningMessage(`Could not update the bm.ftp Codex MCP configuration: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function deactivate(): void {
  CommanderPanel.close();
}
