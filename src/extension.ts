import * as vscode from 'vscode';
import { planManualIsolated, startManualIsolated } from './manual-startup';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { CommandApprovals } from './command-approval';
import { WorkerComposer } from './composer';
import { promises as fs } from 'node:fs';
import { mcpInstructions } from './api';
import { checkConnection } from './connection';
import { defaults } from './engine';
import { exportTranscript } from './exporter';
import { applyEditorChange, openText } from './editor';
import { WorkerPanel, PanelMessage } from './panel';
import { eligibleModels, parseModelSettings, poolAllows } from './model-settings';
import { ModelsTree } from './models-view';
import { manualBoardDelete } from './board-delete-actions';
import type { BoardDeleteKind, BoardDeletePorts, BoardDeleteTarget } from './board-delete-actions';
import {
  groupWorkerTargets, manualWorkerDelete, workerDeleteChoices, workerDeleteScopeFromNode,
  workerDeleteTargetFromNode, workerDeleteTargetsFromArgs, workerDeleteTargetsFromSessions,
  workerGroupChoices, workerGroupKey
} from './worker-delete-actions';
import type { WorkerDeleteScope, WorkerDeleteSummary, WorkerDeleteTarget } from './worker-delete-actions';
import { TaskBoardTree } from './task-board-view';
import { prepareRuntime, register, repairRegistration } from './registration';
import { WorkerBroker, unpack } from './runtime';
import { readResourceConfig, readUserBoolean } from './resource-governor';
import { readRunnerHostConfig } from './isolated-view-host';
import type { RunnerHostConfig } from './isolated-view-host';
import { Mutex } from './storage';
import { ChangeContent, failure, Message, Model, ModelPolicy, Session, SessionHeader, WorkerError } from './types';
import { VscodeProvider } from './vscode-provider';
import { UserModelSettingsCache } from './user-model-settings';

let cleanup: (() => Promise<void>) | undefined;
interface WorkerNode { kind: 'worker'; session: SessionHeader }
interface GroupNode { kind: 'group'; id: string; label: string; workspaceRoot: string; ownerId?: string; ownerLabel?: string; workers: WorkerNode[] }
type TreeNode = WorkerNode | GroupNode;
class WorkerTree implements vscode.TreeDataProvider<TreeNode> {
  private readonly change = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.change.event;
  sessions: SessionHeader[] = [];
  refresh(sessions: SessionHeader[]): void {
    // Keep rows in creation order as workers update, newest first.
    sessions = [...sessions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)
      || (a.workspaceRoot || '').localeCompare(b.workspaceRoot || '') || a.id.localeCompare(b.id));
    // Refresh for status/title changes or structural changes to the tree.
    // Activity, model and permission updates do not redraw worker rows.
    const changed = sessions.length !== this.sessions.length || sessions.some((session, index) => {
      const previous = this.sessions[index];
      return session.id !== previous.id || session.workspaceRoot !== previous.workspaceRoot
        || session.ownerId !== previous.ownerId || session.ownerLabel !== previous.ownerLabel
        || session.title !== previous.title || session.state !== previous.state;
    });
    this.sessions = sessions;
    if (changed) {
      this.change.fire();
    }
  }
  getTreeItem(node: TreeNode): vscode.TreeItem {
    if (node.kind === 'group') {
      const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded); item.id = node.id; item.contextValue = 'workerGroup'; item.iconPath = new vscode.ThemeIcon('comment-discussion'); return item;
    }
    const s = node.session;
    const item = new vscode.TreeItem(s.title);
    item.id = `${s.workspaceRoot}:${s.id}`;
    item.description = `${s.state} · ${s.model.name}`;
    item.tooltip = `${s.activity || s.state}\n${s.workspaceRoot || ''}\n${s.permission}`;
    item.contextValue = ['queued', 'running'].includes(s.state) ? 'workerRunning' : s.state === 'completed' ? 'workerCompleted' : 'workerResumable';
    item.iconPath = new vscode.ThemeIcon(s.state === 'running' ? 'sync~spin' : s.state === 'completed' ? 'pass' : s.state === 'queued' ? 'clock' : 'warning');
    item.command = { command: 'codexSubagent.openWorker', title: 'Open Worker', arguments: [node] };
    return item;
  }
  getChildren(node?: TreeNode): TreeNode[] {
    if (node) {
      return node.kind === 'group' ? node.workers : [];
    }
    const groups = new Map<string, GroupNode>();
    for (const s of this.sessions) {
      // Explicit metadata, not the compound row id: an ownerless group and a
      // real owner whose id is 'ungrouped' stay distinct.
      const workspaceRoot = s.workspaceRoot || '';
      const ownerId = s.ownerId || undefined;
      const id = workerGroupKey(workspaceRoot, ownerId);
      if (!groups.has(id)) {
        groups.set(id, {
          kind: 'group', id,
          label: `${s.ownerLabel || ownerId || 'Ungrouped'} · ${path.basename(workspaceRoot || 'workspace')}`,
          workspaceRoot,
          ...(ownerId ? { ownerId } : {}),
          ...(s.ownerLabel ? { ownerLabel: s.ownerLabel } : {}),
          workers: []
        });
      }
      groups.get(id)!.workers.push({ kind: 'worker', session: s });
    }
    return [...groups.values()];
  }
  dispose(): void {
    this.change.dispose();
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<{ invoke: (name: string, args: unknown) => Promise<unknown> }> {
  const log = vscode.window.createOutputChannel('Codex Subagent');
  const tree = new WorkerTree();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  status.command = 'codexSubagent.workers.focus'; status.text = '$(hubot) Workers'; status.show();
  const settings = new UserModelSettingsCache(context);
  context.subscriptions.push(settings);
  await settings.reload();
  const provider = new VscodeProvider(context, settings);
  const models = new ModelsTree(settings, (ids, before, token) => provider.moveModels(ids, before, token));
  // Re-read the User-level pool, drive the welcome context key, and refresh.
  const syncModels = (): void => {
    models.refresh();
    void vscode.commands.executeCommand('setContext', 'codexSubagent.modelsEmpty', models.pool.empty);
  };
  syncModels();
  // Retain the Workers view handle: a Command Palette call passes no tree
  // arguments, so only the live view knows its current selection.
  const workersView = vscode.window.createTreeView('codexSubagent.workers', { treeDataProvider: tree, canSelectMany: true });
  context.subscriptions.push(log, tree, models, status,
    workersView,
    vscode.window.createTreeView('codexSubagent.models', { treeDataProvider: models, dragAndDropController: models, canSelectMany: true }));
  // Task board: read-only records, driven only by the User-level setting.
  // Every feature flag below is inspect().globalValue with the DOCUMENTED
  // DEFAULT as its fallback: the effective value could come from a repository,
  // and a checkout must never enable or disable these features for the user.
  // An absent User setting therefore uses package.json's default (enabled);
  // only an explicit User `false` opts out, and any read exception fails closed.
  const trusted = (key: string, fallback: boolean): boolean => {
    try {
      return readUserBoolean(k => vscode.workspace.getConfiguration('codexSubagent').inspect(k), key, fallback);
    } catch {
      return false;
    }
  };
  const boardTree = new TaskBoardTree();
  const boardEnabled = (): boolean => trusted('taskBoard.enabled', true);
  /**
   * Durable team mail is a narrower gate: the machine-level
   * taskBoard.messaging.enabled flag, honored only from User Settings and only
   * while the board itself is enabled. The runtime re-reads it on every call, so
   * toggling it needs no host restart and never interrupts a worker.
   */
  const messagingEnabled = (): boolean =>
    boardEnabled() && trusted('taskBoard.messaging.enabled', true);
  const isolatedViewsEnabled = (): boolean => trusted('isolatedViews.enabled', true);
  const integrationEnabled = (): boolean => trusted('isolatedViews.integration.enabled', true);
  const resourcesEnabled = (): boolean => trusted('resources.enabled', true);
  // Physical runners: User level only, exactly like the flags above. The shared
  // reader inspects globalValue exclusively, so a repository value can never
  // enable execution or widen the slot/queue bounds of a checkout.
  const runnerHostConfig = (): RunnerHostConfig => {
    try {
      return readRunnerHostConfig(key => vscode.workspace.getConfiguration('codexSubagent').inspect(key));
    } catch {
      return { enabled: false, capacity: 2, maxQueue: 32 };
    }
  };
  const syncBoardContext = (): void => {
    void vscode.commands.executeCommand('setContext', 'codexSubagent.taskBoardEnabled', boardEnabled());
  };
  // Board rows are bounded host summaries. Failures stay in the log and clear the
  // view; they never touch the workers tree or its status bar item.
  const refreshBoard = async (): Promise<void> => {
    if (!broker || !alive || !boardEnabled()) {
      boardTree.refresh([]);
      return;
    }
    try {
      boardTree.refresh(await broker.boardStatus());
    } catch (error) {
      log.appendLine(`Task board: ${failure(error).message}`);
      boardTree.refresh([]);
    }
  };
  syncBoardContext();
  context.subscriptions.push(boardTree, vscode.window.registerTreeDataProvider('codexSubagent.taskBoard', boardTree));
  const approvals = new CommandApprovals();
  context.subscriptions.push(approvals);
  const registry = path.join(context.globalStorageUri.fsPath, 'bridges');
  const configPath = (): string => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
  let relay = context.asAbsolutePath('dist/relay.js');
  let broker: WorkerBroker | undefined;
  let startupError = '';
  let refreshing = false;
  let alive = true;
  const activatedAt = Date.now();
  const lifecycle = new Mutex();
  const panels = new Map<string, { panel: WorkerPanel; root: string; id: string }>();
  const composers = new Map<string, WorkerComposer>();
  const previous = new Map<string, string>();
  const snapshots = new Map<string, string>();
  const report = (error: unknown): void => {
    const problem = failure(error); log.appendLine(`${new Date().toISOString()} ${problem.code}: ${problem.message}`);
    void vscode.window.showErrorMessage(`Codex Subagent: ${problem.message}`);
  };
  const command = (name: string, action: (...args: unknown[]) => Promise<unknown>): void => {
    context.subscriptions.push(vscode.commands.registerCommand(`codexSubagent.${name}`, async (...args: unknown[]) => {
      try {
        return await action(...args);
      } catch (error) {
        report(error); return undefined;
      }
    }));
  };
  const roots = (): string[] => (vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath);
  const requireBroker = (): WorkerBroker => {
    if (!broker || startupError) {
      throw new WorkerError('workspace_unavailable', startupError || 'Open a trusted filesystem workspace, then run Retry Worker Host.');
    }
    return broker;
  };
  // Only user-level (global) settings are honored for pool routing/permissions.
  const modelPool = (): Record<string, ModelPolicy> => parseModelSettings(settings.read());
  const configuredPool = (): Record<string, ModelPolicy> => {
    try {
      return modelPool();
    } catch {
      return {};
    }
  };
  const configuredPoolAllows = (field: 'allowWrite' | 'allowShell'): boolean => poolAllows(configuredPool(), field);
  const refresh = async (): Promise<void> => {
    if (!broker || refreshing || !alive) {
      if (!broker || !alive) {
        boardTree.refresh([]);
      }
      return;
    }
    refreshing = true;
    try {
      const sessions = await broker.list();
      tree.refresh(sessions);
      // Strict settings read once per refresh: a malformed pool must surface as
      // guidance in every panel instead of stale or invalid model choices.
      let pool: Record<string, ModelPolicy> | undefined;
      let poolError = '';
      try {
        pool = modelPool();
      } catch (error) {
        poolError = failure(error).message;
      }
      const active = sessions.filter(s => ['running', 'queued'].includes(s.state)).length;
      status.text = `$(hubot) Workers${active ? `: ${active}` : ''}`;
      status.tooltip = `${sessions.length} saved workers · ${active} active`;
      for (const s of sessions) {
        const key = `${s.workspaceRoot}:${s.id}`;
        const old = previous.get(key);
        const signature = `${s.state}:${s.lastTurnId}:${s.lastAttempt}`;
        previous.set(key, signature);
        if (((old && old !== signature) || (!old && Date.parse(s.createdAt) >= activatedAt)) && ['completed', 'failed'].includes(s.state) && vscode.workspace.getConfiguration('codexSubagent').get('notifyOnCompletion', true)) {
          const notify = s.state === 'failed' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
          void notify(`Worker “${s.title}” ${s.state}.`, 'Open Worker').then(choice => {
            if (choice) {
              void vscode.commands.executeCommand('codexSubagent.openWorker', { kind: 'worker', session: s });
            }
          });
        }
      }
      for (const entry of panels.values()) {
        try {
          const s = await broker.session(entry.root, entry.id);
          let models: Model[] = [];
          let message = '';
          try {
            models = unpack<{ models: Model[] }>(await broker.invoke(entry.root, 'subagent_health', {})).models;
          } catch (error) {
            message = failure(error).code === 'outside_workspace' || (error as NodeJS.ErrnoException).code === 'ENOENT'
              ? 'This folder is not open. Restore it to continue work; saved history remains available.' : failure(error).message;
          }
          // Filter in this window: the webview dropdown must mirror the exact
          // pool/permission policy currently saved, not a stale list.
          let choices: ReturnType<typeof eligibleModels> = { models: [] };
          if (poolError) {
            choices = { models: [], guidance: poolError };
          } else if (!message) {
            choices = eligibleModels({ permission: s.permission, available: models, pool, previous: s.model.id });
          }
          entry.panel.update(s, choices.models, choices.guidance);
          if (message) {
            entry.panel.error(message);
          }
        } catch (error) {
          entry.panel.error(failure(error).message);
        }
      }
      // Isolated from worker refresh: a board failure never changes worker status.
      await refreshBoard();
    } catch (error) {
      status.text = '$(warning) Workers'; status.tooltip = failure(error).message; log.appendLine(`Host refresh: ${failure(error).message}`);
    } finally {
      refreshing = false;
    }
  };
  const configure = async (): Promise<void> => lifecycle.run(async () => {
    const old = broker; broker = undefined; if (old) {
      await old.close();
    }
    startupError = '';
    if (!alive) {
      return;
    }
    if (!vscode.workspace.isTrusted || !roots().length || roots().length !== vscode.workspace.workspaceFolders?.length) {
      startupError = 'Open a trusted filesystem workspace to run workers. Setup, logs and diagnostics remain available.';
      status.tooltip = startupError; tree.refresh([]); boardTree.refresh([]); return;
    }
    try {
      const realRoots = await Promise.all(roots().map(root => fs.realpath(root)));
      const identity = vscode.workspace.workspaceFile ? `workspace:${vscode.workspace.workspaceFile.toString()}` : `folder:${realRoots[0]}`;
      const next = new WorkerBroker({
        storage: context.globalStorageUri.fsPath, registry, roots: realRoots, identity, provider,
        taskBoardEnabled: boardEnabled,
        messagingEnabled,
        isolatedViewsEnabled,
        integrationEnabled,
        runners: runnerHostConfig,
        resourcesEnabled,
        resources: () => readResourceConfig(key => vscode.workspace.getConfiguration('codexSubagent').inspect(key)),
        openDocuments: () => vscode.workspace.textDocuments.filter(document => document.isDirty
          && (document.uri.scheme === 'file' || (document.isUntitled && path.isAbsolute(document.uri.fsPath))))
          .map(document => ({ path: document.uri.fsPath, text: document.getText(), version: document.version })),
        publicationDocuments: () => vscode.workspace.textDocuments.filter(document =>
          document.uri.scheme === 'file' || (document.isUntitled && path.isAbsolute(document.uri.fsPath)))
          .map(document => ({ path: document.uri.fsPath, text: '', version: document.version })),
        settings: () => ({
          ...defaults,
          models: modelPool()
        }),
        files: {
          // No global write/shell switches remain. FileTools receives tools when
          // at least one configured model policy allows them; engine wrappers and
          // per-session live checks make the exact model policy authoritative.
          canWrite: () => configuredPoolAllows('allowWrite'),
          allowShell: () => configuredPoolAllows('allowShell'),
          readOpenText: file => openText(file)?.getText(), applyChange: applyEditorChange,
          approveCommand: async (text, cwd, signal, workspaceRoot, context) => approvals.request(text, cwd, signal, workspaceRoot, context)
        }, onChange: () => {
          void refresh();
        }, onError: message => report(new WorkerError('checkpoint_failed', message))
      });
      try {
        await next.start();
      } catch (error) {
        await next.close(); throw error;
      }
      broker = next;
      log.appendLine(`Host ready for ${realRoots.join(', ')}. Other windows share the existing owner; registered Git worktrees are isolated automatically.`);
      await refresh();
    } catch (error) {
      startupError = failure(error).message; status.text = '$(warning) Workers'; status.tooltip = startupError; log.appendLine(startupError);
      boardTree.refresh([]);
    }
  });
  const selected = async (arg?: unknown): Promise<Session | undefined> => {
    const current = requireBroker();
    if (arg && typeof arg === 'object' && 'kind' in arg && arg.kind === 'worker') {
      const header = (arg as WorkerNode).session; return current.session(header.workspaceRoot || roots()[0], header.id);
    }
    const all = await current.list();
    const choice = await vscode.window.showQuickPick(all.map(s => ({ label: s.title, description: `${s.state} · ${s.ownerLabel || s.ownerId || 'Ungrouped'}`, detail: s.workspaceRoot, session: s })), { title: 'Choose a worker' });
    return choice ? current.session(choice.session.workspaceRoot || roots()[0], choice.session.id) : undefined;
  };
  const control = async (session: Session, name: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const result = unpack(await requireBroker().invoke(session.workspaceRoot || roots()[0], name, { id: session.id, ownerId: session.ownerId, ...args }));
    await refresh(); return result;
  };
  const exportSession = async (s: Session): Promise<void> => {
    const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(roots()[0], `${s.id}-transcript.json`)), filters: { JSON: ['json'] } });
    if (!target) {
      return;
    }
    if (target.scheme !== 'file') {
      throw new WorkerError('unsupported_location', 'Choose a filesystem location for the transcript export.');
    }
    if (!s.storeDirectory) {
      throw new WorkerError('export_unavailable', 'Reopen the worker before exporting its archives.');
    }
    await exportTranscript(s, s.storeDirectory, target.fsPath);
  };
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('codex-worker-diff', { provideTextDocumentContent: uri => snapshots.get(uri.toString()) || '' }));
  context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(document => {
    if (document.uri.scheme === 'codex-worker-diff') {
      snapshots.delete(document.uri.toString());
    }
  }));
  const diff = async (s: Session, changeId: string): Promise<void> => {
    const c = unpack<ChangeContent>(await requireBroker().invoke(s.workspaceRoot || roots()[0], 'ui_change', { id: s.id, changeId }));
    const before = vscode.Uri.parse(`codex-worker-diff:/${randomUUID()}/${encodeURIComponent(path.basename(c.path))}?before`);
    const after = vscode.Uri.parse(`codex-worker-diff:/${randomUUID()}/${encodeURIComponent(path.basename(c.target || c.path))}?after`);
    snapshots.set(before.toString(), c.before || ''); snapshots.set(after.toString(), c.after || '');
    await vscode.commands.executeCommand('vscode.diff', before, after, `Worker change: ${path.basename(c.path)}`);
  };

  // Full board records open through a custom read-only scheme: the document
  // cannot be saved back, so nothing implies editing board data.
  const boardRecords = new Map<string, string>();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider('codex-task-board-record', {
      provideTextDocumentContent: uri => boardRecords.get(uri.toString()) || ''
    }),
    vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.scheme === 'codex-task-board-record') {
        boardRecords.delete(document.uri.toString());
      }
    })
  );
  const openRecord = async (target: { workspaceRoot: string; teamId: string; taskId: string }): Promise<void> => {
    const current = requireBroker();
    const rows = await current.boardStatus();
    const canonical = rows.find(row => row.workspaceRoot === target.workspaceRoot)
      || rows.find(row => path.resolve(row.workspaceRoot) === path.resolve(target.workspaceRoot));
    const team = canonical?.teams.find(entry => entry.id === target.teamId);
    if (!canonical || !team) {
      throw new WorkerError('not_found', 'That board record is no longer on this workspace board. Refresh the Task Board and try again.');
    }
    // The coordinator identity comes from the board record itself; UI arguments
    // never supply an actor.
    const ownerId = team.coordinatorOwnerId;
    const teamRecord = unpack(await current.invoke(canonical.workspaceRoot, 'subagent_team_get', { ownerId, id: target.teamId }));
    const taskRecord = unpack(await current.invoke(canonical.workspaceRoot, 'subagent_task_get', { ownerId, id: target.taskId }));
    const uri = vscode.Uri.parse(`codex-task-board-record:/${randomUUID()}/task-${target.taskId}.json`);
    boardRecords.set(uri.toString(), JSON.stringify({ workspaceRoot: canonical.workspaceRoot, team: teamRecord, task: taskRecord }, null, 2));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
  };
  command('openBoardRecord', async (...args: unknown[]) => {
    if (!boardEnabled()) {
      throw new WorkerError('feature_disabled', 'The task board is disabled; enable codexSubagent.taskBoard.enabled in User Settings.');
    }
    const [arg] = args;
    const requested = arg && typeof arg === 'object' ? arg as { workspaceRoot?: unknown; teamId?: unknown; taskId?: unknown } : undefined;
    const workspaceRoot = typeof requested?.workspaceRoot === 'string' ? requested.workspaceRoot : undefined;
    const teamId = typeof requested?.teamId === 'string' ? requested.teamId : undefined;
    const taskId = typeof requested?.taskId === 'string' ? requested.taskId : undefined;
    if (workspaceRoot && teamId && taskId) {
      await openRecord({ workspaceRoot, teamId, taskId });
      return;
    }
    // Palette calls carry no ids: offer the tasks the host already summarized.
    const choices = (await requireBroker().boardStatus())
      .filter(row => !workspaceRoot || row.workspaceRoot === workspaceRoot)
      .flatMap(row => row.tasks
        .filter(task => !teamId || task.teamId === teamId)
        .map(task => ({ label: task.titlePreview, description: `${task.state} · rev ${task.revision}`, detail: row.workspaceRoot, workspaceRoot: row.workspaceRoot, teamId: task.teamId, taskId: task.id })));
    if (!choices.length) {
      void vscode.window.showInformationMessage('No task board records are available. Enable codexSubagent.taskBoard.enabled and create a team and task first.');
      return;
    }
    const choice = await vscode.window.showQuickPick(choices, { title: 'Open a task board record' });
    if (choice) {
      await openRecord(choice);
    }
  });

  /**
   * Manual hard deletion of one board record. The helper resolves the node
   * against a fresh board status, prepares read-only, asks for an explicit modal
   * confirmation, and sends exactly one strict delete with the host-returned
   * request id and revision. No actor is ever supplied by this UI, and refresh
   * touches the board only.
   */
  const boardDeletePorts = (kind: BoardDeleteKind): BoardDeletePorts => ({
    boardStatus: () => requireBroker().boardStatus(),
    prepare: async (workspaceRoot, input) => unpack(await requireBroker().invoke(workspaceRoot, 'ui_board_delete_prepare', input)),
    invoke: async (workspaceRoot, name, args) => unpack(await requireBroker().invoke(workspaceRoot, name, args)),
    confirm: async (message, detail) => await vscode.window.showWarningMessage(message, { modal: true, detail }, 'Delete') === 'Delete',
    pick: async choices => vscode.window.showQuickPick(choices, {
      title: kind === 'task' ? 'Delete a task record' : 'Delete a team record',
      placeHolder: 'Only the board record is removed; no worker, artifact or retained resource is deleted.'
    }),
    info: message => {
      void vscode.window.showInformationMessage(message);
    },
    refresh: refreshBoard,
    seed: () => randomUUID()
  });
  const boardDeleteTarget = (arg: unknown): BoardDeleteTarget | undefined => {
    if (!arg || typeof arg !== 'object') {
      return undefined;
    }
    const value = (arg as { target?: unknown }).target;
    if (!value || typeof value !== 'object') {
      return undefined;
    }
    const candidate = value as { workspaceRoot?: unknown; teamId?: unknown; taskId?: unknown };
    if (typeof candidate.workspaceRoot !== 'string' || typeof candidate.teamId !== 'string'
      || (candidate.taskId !== undefined && typeof candidate.taskId !== 'string')) {
      return undefined;
    }
    return {
      workspaceRoot: candidate.workspaceRoot, teamId: candidate.teamId,
      ...(candidate.taskId !== undefined ? { taskId: candidate.taskId } : {})
    };
  };
  const deleteBoard = async (kind: BoardDeleteKind, arg: unknown): Promise<void> => {
    if (!boardEnabled()) {
      throw new WorkerError('feature_disabled', 'The task board is disabled; enable codexSubagent.taskBoard.enabled in User Settings.');
    }
    await manualBoardDelete(boardDeletePorts(kind), { kind, target: boardDeleteTarget(arg) });
  };
  command('deleteTask', async (...args: unknown[]) => deleteBoard('task', args[0]));
  command('deleteTeam', async (...args: unknown[]) => deleteBoard('team', args[0]));

  // Commands are registered before any host startup or model-provider access.
  command('showLog', async () => log.show());
  command('refresh', refresh);
  command('refreshBoard', refreshBoard);
  command('retryHost', configure);
  command('enableModel', async () => {
    await provider.enable(); broker?.settingsChanged(); await refresh();
  });
  command('disableModel', async () => {
    // provider.enabled() returns every configured models-setting key, even IDs
    // currently unavailable in VS Code, so disabling removes just that entry.
    const id = await vscode.window.showQuickPick(provider.enabled(), { title: 'Disable a worker model (removes it from codexSubagent.models)' }); if (id) {
      await provider.disable(id);
      broker?.settingsChanged();
      await refresh();
    }
  });
  command('openModelSettings', async () => {
    // Only the User-level pool is honored, so open User settings explicitly.
    // In a remote window this extension runs remotely (extensionKind
    // workspace), so the relevant user settings are the remote ones:
    // openRemoteSettings targets the remote user profile, openGlobalSettings
    // the local one; both parse query options (unlike openSettings, which
    // ignores a target option).
    const action = vscode.env.remoteName ? 'workbench.action.openRemoteSettings' : 'workbench.action.openGlobalSettings';
    await vscode.commands.executeCommand(action, { query: '@id:codexSubagent.models' });
  });
  command('configureModel', async (...args: unknown[]) => {
    const [arg] = args;
    // Offer only configured model IDs (provider.enabled()), including IDs
    // currently unavailable in VS Code; an unconfigured model has no options
    // entry and enabling it is a separate command.
    const ids = provider.enabled();
    if (!ids.length) {
      void vscode.window.showInformationMessage('No worker model is configured. Run Codex Subagent: Enable Model first; model options live at codexSubagent.models.<model-id>.modelOptions.');
      return;
    }
    // A context menu passes the tree's model node, a tree click passes its ID;
    // otherwise offer a quick pick. A cancelled pick returns quietly.
    const preselected = typeof arg === 'string' ? arg : arg && typeof arg === 'object' && typeof (arg as { id?: unknown }).id === 'string' ? (arg as { id: string }).id : undefined;
    let id: string | undefined = preselected && ids.includes(preselected) ? preselected : undefined;
    if (!id) {
      id = await vscode.window.showQuickPick(ids, { title: 'Choose a configured model to edit its provider options' });
      if (!id) {
        return;
      }
    }
    const value = await vscode.window.showInputBox({ title: `Model options for ${id}`, value: JSON.stringify(provider.options(id)), prompt: 'JSON object of provider-specific options passed to sendRequest; do not include credentials.', validateInput: text => {
      try {
        const parsed: unknown = JSON.parse(text); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? null : 'Enter a JSON object.';
      } catch {
        return 'Enter valid JSON.';
      }
    } });
    if (value !== undefined) {
      // setModelOptions re-reads the latest user pool, so settings changed
      // while the dialog awaited are preserved and a model disabled meanwhile
      // is not resurrected.
      try {
        await provider.setModelOptions(id, JSON.parse(value) as Record<string, unknown>);
        broker?.settingsChanged();
        await refresh();
      } catch (error) {
        report(error);
      }
    }
  });
  const registerMcp = async (): Promise<void> => {
    relay = await prepareRuntime(context.globalStorageUri.fsPath, context.asAbsolutePath('dist/relay.js'));
    await register(configPath(), process.execPath, relay, registry);
    const health = await checkConnection(process.execPath, relay, registry, roots()[0]);
    log.appendLine(`MCP connection check: ${JSON.stringify(health)}`);
    const connectionTest = 'List the available `codex_subagent` MCP tools, then call `subagent_health` through MCP. Do not substitute a shell command.';
    void vscode.window.showInformationMessage(
      'MCP handshake and worker host check passed. Confirm codex_subagent is enabled under Codex chat → gear → Codex Settings → MCP Servers (that page has no tool list), then run the connection test in Codex chat. If tools are unavailable or the call fails, run Developer: Reload Window and retry.',
      'Copy Connection Test'
    ).then(async choice => {
      if (choice !== 'Copy Connection Test') {
        return;
      }
      try {
        await vscode.env.clipboard.writeText(connectionTest);
        void vscode.window.showInformationMessage('Connection test copied. Paste it in Codex chat.');
      } catch (error) {
        report(error);
      }
    });
  };
  command('register', async () => {
    requireBroker(); await registerMcp();
  });
  command('setup', async () => {
    if (!broker) {
      await configure();
    } requireBroker(); if (!(await provider.models()).length) {
      await provider.enable();
    } if (!(await provider.models()).length) {
      return;
    } await registerMcp();
  });
  command('checkConnection', async () => {
    requireBroker(); const result = await checkConnection(process.execPath, relay, registry, roots()[0]);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: JSON.stringify(result, null, 2), language: 'json' }));
  });
  command('unregister', async () => {
    await register(configPath(), process.execPath, relay, registry, true); void vscode.window.showInformationMessage('MCP unregistered. Run Developer: Reload Window to disconnect. Saved workers remain available.');
  });
  command('diagnostics', async () => {
    // Parse the strict models setting exactly once: a malformed pool must not
    // break Diagnostics; it is reported in the JSON instead.
    let pool: Record<string, ModelPolicy> | undefined;
    let poolError: string | undefined;
    try {
      pool = modelPool();
    } catch (error) {
      poolError = failure(error).message;
    }
    const enabled = Object.keys(pool || {});
    let models: unknown = [];
    try {
      models = (await vscode.lm.selectChatModels()).map(m => ({ id: m.id, name: m.name, vendor: m.vendor, enabled: enabled.includes(m.id), access: context.languageModelAccessInformation.canSendRequest(m) ?? 'unknown' }));
    } catch (error) {
      models = { error: failure(error) };
    }
    let health: unknown;
    try {
      if (broker && roots()[0]) {
        health = unpack(await broker.invoke(roots()[0], 'subagent_health', {}));
      }
    } catch (error) {
      health = { error: failure(error) };
    }
    const content = JSON.stringify({ startupError: startupError || null, workspaceRoots: roots(), storage: context.globalStorageUri.fsPath, codexConfig: configPath(), relay, poolError, enabledModels: enabled, pool: pool ?? null, models, health, instructions: mcpInstructions }, null, 2);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content, language: 'json' }));
  });
  command('newWorker', async () => {
    const current = requireBroker();
    let root = roots()[0];
    if (roots().length > 1) {
      const folder = await vscode.window.showQuickPick(roots().map(root => ({ label: path.basename(root), detail: root })), { title: 'Worker workspace folder' });
      if (!folder) {
        return;
      }
      root = folder.detail;
    }
    const mode = await vscode.window.showQuickPick([
      { label: 'Standalone worker', detail: 'Works in the live workspace using the existing worker flow.', isolated: false },
      { label: 'Isolated worker', detail: 'Shared snapshot, private edits and governed startup; requires User feature settings.', isolated: true }
    ], { title: 'New worker: workspace mode' });
    if (!mode) {
      return;
    }
    const task = await vscode.window.showInputBox({ title: 'New worker task', prompt: 'Describe the task and supply relevant paths/context.' }); if (!task?.trim()) {
      return;
    }
    const pickedPermission = await vscode.window.showQuickPick(['read-only', 'workspace-write'], { title: 'Worker permissions' }); if (!pickedPermission) {
      return;
    }
    const permission: Session['permission'] = pickedPermission === 'workspace-write' ? 'workspace-write' : 'read-only';
    const models = unpack<{ models: Model[] }>(await current.invoke(root, 'subagent_models', {})).models;
    const pool = modelPool();
    const eligible = eligibleModels({ permission, available: models, pool });
    if (!eligible.models.length) {
      void vscode.window.showWarningMessage(eligible.guidance || 'No eligible worker model is available.');
      return;
    }
    const byId = new Map(models.map(m => [m.id, m]));
    const choices: { label: string; detail: string; model?: Model }[] = [{ label: 'Automatic', detail: 'first eligible configured model with a free session (pool order is priority)' }];
    for (const entry of eligible.models) {
      choices.push({ label: entry.name, detail: entry.id + (entry.policy ? ' · ' + String(entry.policy.numSessions ?? 1) + ' active session(s)' : ''), model: byId.get(entry.id)! });
    }
    const choice = await vscode.window.showQuickPick(choices, { title: 'Worker model' }); if (!choice) {
      return;
    }
    const plan = mode.isolated ? await planManualIsolated(current, root, task, {
      flags: { board: boardEnabled(), views: isolatedViewsEnabled(), resources: resourcesEnabled() },
      pick: async (items, title) => vscode.window.showQuickPick(items, { title }),
      input: async (title, prompt) => vscode.window.showInputBox({ title, prompt }),
      unavailable: async message => {
        const selected = await vscode.window.showWarningMessage(message, 'Open User Settings');
        if (selected) {
          await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:xisui-pa.codex-subagent');
        }
      },
      dirtyEditors: vscode.workspace.textDocuments.filter(document => document.isDirty).length
    }) : undefined;
    if (mode.isolated && !plan) {
      return;
    }
    const worker = plan ? await startManualIsolated(current, root, plan, permission, choice.model?.id)
      : unpack<{ id: string }>(await current.invoke(root, 'subagent_spawn', { requestId: randomUUID(), ownerId: 'manual', ownerLabel: 'Manual tasks', task, permission, ...(choice.model ? { model: choice.model.id } : {}) }));
    const session = await current.session(root, worker.id); await vscode.commands.executeCommand('codexSubagent.openWorker', { kind: 'worker', session });
  });
  command('openWorker', async arg => {
    const s = await selected(arg); if (!s) {
      return;
    }
    const root = s.workspaceRoot || roots()[0]; const key = `${root}:${s.id}`;
    const existing = panels.get(key); if (existing) {
      existing.panel.reveal(); return;
    }
    let historyOffset = 0;
    const action = async (message: PanelMessage): Promise<void> => {
      if ((message.action === 'send' || message.action === 'resume') && !message.requestId) {
        throw new WorkerError('invalid_arguments', 'A persistent request key is required for panel messages.');
      }
      const latest = await requireBroker().session(root, s.id);
      if (message.action === 'send' && message.message) {
        await control(latest, 'subagent_send', { requestId: message.requestId, message: message.message });
      }
      if (message.action === 'cancel') {
        await control(latest, 'subagent_cancel');
      }
      if (message.action === 'resume') {
        if (latest.state === 'completed' && !message.model) {
          // A completed worker must never be resumed with its old, possibly
          // removed, model id: require the explicit eligible choice.
          throw new WorkerError('not_resumable', 'Choose an eligible model to continue a completed worker. Leave the message empty to switch the model only.');
        }
        await control(latest, 'subagent_resume', { requestId: message.requestId, model: message.model, message: message.message });
      }
      if (message.action === 'compact') {
        await vscode.commands.executeCommand('codexSubagent.compactWorker', { kind: 'worker', session: latest });
      }
      if (message.action === 'discard') {
        await control(latest, 'subagent_discard_queued');
      }
      if (message.action === 'privateDiff' && message.submissionId && message.path) {
        const change = unpack<{ path: string; before: string; after: string }>(await requireBroker().invoke(root, 'ui_private_diff', { id: latest.id, submissionId: message.submissionId, path: message.path }));
        const before = vscode.Uri.parse(`codex-worker-diff:/${randomUUID()}/${encodeURIComponent(path.basename(change.path))}?before`);
        const after = vscode.Uri.parse(`codex-worker-diff:/${randomUUID()}/${encodeURIComponent(path.basename(change.path))}?after`);
        snapshots.set(before.toString(), change.before); snapshots.set(after.toString(), change.after);
        await vscode.commands.executeCommand('vscode.diff', before, after, `Sealed worker change: ${path.basename(change.path)}`);
      }
      if (message.action === 'diff' && message.changeId) {
        await diff(latest, message.changeId);
      }
      if (message.action === 'revert' && message.changeId) {
        unpack(await requireBroker().invoke(root, 'ui_revert', { id: latest.id, changeId: message.changeId })); await refresh();
      }
      if (message.action === 'export') {
        await exportSession(latest);
      }
      if (message.action === 'history') {
        const page = unpack<{ messages: Message[] }>(await requireBroker().invoke(root, 'subagent_status', { id: latest.id, afterMessage: historyOffset, messageLimit: 20 }));
        const messages = page.messages.slice(0, Math.max(0, (latest.messageBase || 0) - historyOffset));
        historyOffset += messages.length; panel.history(messages, historyOffset);
      }
    };
    let composer = composers.get(key);
    if (!composer) {
      const storageKey = `composer:${key}`;
      composer = new WorkerComposer({ load: () => context.globalState.get(storageKey), save: async value => {
        await context.globalState.update(storageKey, value);
      } });
      composers.set(key, composer);
    }
    const panel = new WorkerPanel(s.title, action, () => panels.delete(key), composer);
    panels.set(key, { panel, root, id: s.id }); await refresh();
  });
  command('sendMessage', async arg => {
    const s = await selected(arg); if (!s) {
      return;
    } const message = await vscode.window.showInputBox({ title: 'Worker follow-up' }); if (message) {
      await control(s, 'subagent_send', { requestId: randomUUID(), message });
    }
  });
  command('cancelWorker', async arg => {
    const s = await selected(arg); if (s) {
      await control(s, 'subagent_cancel');
    }
  });
  command('resumeWorker', async arg => {
    const s = await selected(arg); if (!s) {
      return;
    }
    // Completed workers may switch model (and optionally continue with one
    // follow-up turn). They always require an explicit, currently eligible model.
    const completed = s.state === 'completed';
    if (!completed && !['failed', 'cancelled', 'interrupted'].includes(s.state)) {
      throw new WorkerError('not_resumable', 'This worker is busy. Cancel it before resuming.');
    }
    if (completed && !s.turns.length) {
      throw new WorkerError('not_resumable', 'This worker has no conversation to continue. Start a new worker instead.');
    }
    const models = unpack<{ models: Model[] }>(await requireBroker().invoke(s.workspaceRoot || roots()[0], 'subagent_models', {})).models;
    const eligible = eligibleModels({ permission: s.permission, available: models, pool: modelPool(), previous: s.model.id });
    if (!eligible.models.length) {
      void vscode.window.showWarningMessage(eligible.guidance || 'No eligible worker model is available.');
      return;
    }
    const choice = await vscode.window.showQuickPick(eligible.models.map(model => ({
      label: model.name,
      description: model.id === s.model.id ? 'current' : undefined,
      detail: model.id + (model.policy ? ' · ' + String(model.policy.numSessions ?? 1) + ' active session(s)' : ''),
      model
    })), { title: completed ? 'Model for this completed worker' : 'Resume using model', placeHolder: completed ? 'The worker keeps its history; no inference runs unless you add a message.' : undefined });
    if (!choice) {
      return;
    }
    const message = await vscode.window.showInputBox({
      title: completed ? 'Optional follow-up' : 'Recovery instructions',
      prompt: completed ? 'Leave empty to switch the model only. Any text becomes one new follow-up turn; earlier turns are preserved.' : 'Optional steering message; leave empty to continue.',
      value: ''
    }); if (message === undefined) {
      return;
    }
    await control(s, 'subagent_resume', { requestId: randomUUID(), model: choice.model.id, message: message || undefined });
  });
  command('compactWorker', async arg => {
    const s = await selected(arg); if (!s) {
      return;
    }
    const choice = await vscode.window.showQuickPick(['Summarize automatically', 'Supply a manual summary'], { title: 'Compact worker history; full archives are retained' }); if (!choice) {
      return;
    }
    let summary: string | undefined;
    if (choice === 'Supply a manual summary') {
      summary = await vscode.window.showInputBox({ title: 'Continuation summary', prompt: 'Include remaining work, decisions, paths, completed/uncertain effects and validation.' }); if (!summary) {
        return;
      }
    }
    await control(s, 'subagent_compact', { revision: s.revision, summary });
  });
  command('discardQueued', async arg => {
    const s = await selected(arg); if (s) {
      await control(s, 'subagent_discard_queued');
    }
  });
  command('exportWorker', async arg => {
    const s = await selected(arg); if (s) {
      await exportSession(s);
    }
  });
  // Manual worker deletion: one confirmation, then a fresh authoritative
  // session per confirmed target and the existing subagent_delete operation.
  // The helper never stops, resumes or creates a worker, never touches board
  // records, and refreshes the trees once at the end.
  const workerDeletePorts = {
    session: async (workspaceRoot: string, id: string) => requireBroker().session(workspaceRoot, id),
    remove: async (workspaceRoot: string, id: string, ownerId: string | undefined): Promise<void> => {
      unpack(await requireBroker().invoke(workspaceRoot, 'subagent_delete', { id, ...(ownerId ? { ownerId } : {}) }));
    },
    confirm: async (message: string, detail: string): Promise<boolean> =>
      await vscode.window.showWarningMessage(message, { modal: true, detail }, 'Delete') === 'Delete',
    info: (message: string): void => {
      void vscode.window.showInformationMessage(message);
    },
    refresh
  };
  const reportWorkerDelete = (summary: WorkerDeleteSummary): void => {
    for (const failed of summary.failed) {
      log.appendLine(`${new Date().toISOString()} Delete worker ${failed.target.id} in ${failed.target.workspaceRoot}: ${failed.code ? `${failed.code}: ` : ''}${failed.message}`);
    }
  };
  const workerTarget = (session: Session): WorkerDeleteTarget => ({
    workspaceRoot: session.workspaceRoot || roots()[0],
    id: session.id,
    ...(session.ownerId ? { ownerId: session.ownerId } : {}),
    ...(session.ownerLabel ? { ownerLabel: session.ownerLabel } : {}),
    title: session.title,
    state: session.state
  });
  const workerGroupScope = async (arg: unknown): Promise<WorkerDeleteScope | undefined> => {
    const direct = workerDeleteScopeFromNode(arg);
    if (direct) {
      return direct;
    }
    // Palette or an unusable node: offer fresh explicit groups. Never infer a
    // group from a label, a stale row id or an arbitrary first worker.
    const choices = workerGroupChoices(workerDeleteTargetsFromSessions(await requireBroker().list()));
    if (!choices.length) {
      void vscode.window.showInformationMessage('No saved worker groups are available to delete.');
      return undefined;
    }
    const choice = await vscode.window.showQuickPick(choices, {
      title: 'Delete workers in this group',
      placeHolder: 'Choose an exact workspace and owner group; nothing is deleted until you confirm.'
    });
    return choice?.scope;
  };
  command('deleteWorker', async (...args: unknown[]) => {
    const clicked = workerDeleteTargetFromNode(args[0]);
    let targets: WorkerDeleteTarget[] = clicked ? [clicked] : [];
    if (!targets.length) {
      const s = await selected(args[0]); if (!s) {
        return;
      }
      targets = [workerTarget(s)];
    }
    reportWorkerDelete(await manualWorkerDelete(workerDeletePorts, { targets }));
  });
  command('deleteSelectedWorkers', async (...args: unknown[]) => {
    // A context menu supplies the clicked node (and its selected nodes); the
    // Command Palette supplies neither, so only the live Workers view selection
    // applies. A supplied context never falls back to that selection, and group
    // or malformed rows still never expand.
    const targets = args.length
      ? workerDeleteTargetsFromArgs(args[0], args[1])
      : workerDeleteTargetsFromArgs(undefined, workersView.selection);
    if (!targets.length) {
      void vscode.window.showInformationMessage('Select one or more saved workers in the Codex Workers view. Group rows are never expanded; use Delete Workers in This Group for a parent group.');
      return;
    }
    reportWorkerDelete(await manualWorkerDelete(workerDeletePorts, { targets }));
  });
  command('deleteGroupWorkers', async (...args: unknown[]) => {
    const scope = await workerGroupScope(args[0]);
    if (!scope) {
      return;
    }
    // Fresh pre-confirmation list restricted to this exact root and owner; the
    // finite snapshot cannot grow while the confirmation is open.
    const targets = groupWorkerTargets(workerDeleteTargetsFromSessions(await requireBroker().list()), scope);
    reportWorkerDelete(await manualWorkerDelete(workerDeletePorts, {
      targets, scope,
      unavailableMessage: `No saved workers remain in ${scope.label || scope.ownerId || 'Ungrouped'} (${scope.workspaceRoot}).`
    }));
  });
  command('cleanupWorkers', async () => {
    const choices = workerDeleteChoices(workerDeleteTargetsFromSessions(await requireBroker().list()));
    if (!choices.length) {
      void vscode.window.showInformationMessage('No saved workers are available to delete.');
      return;
    }
    const picked = await vscode.window.showQuickPick(choices, {
      title: 'Delete saved workers and their archives',
      placeHolder: 'Select one or more saved workers; running or queued workers are skipped after confirmation.',
      canPickMany: true, matchOnDescription: true, matchOnDetail: true
    });
    if (!picked?.length) {
      return;
    }
    reportWorkerDelete(await manualWorkerDelete(workerDeletePorts, { targets: picked.map(choice => choice.target) }));
  });
  command('revokeShellApproval', async () => {
    const granted = approvals.getGrantedRoots();
    if (!granted.length) {
      void vscode.window.showInformationMessage('No active workspace shell approvals.');
      return;
    }
    const choice = await vscode.window.showQuickPick([
      ...granted.map(root => ({ label: path.basename(root), description: root, root })),
      { label: 'All workspaces', description: 'Revoke every active session grant', root: undefined as string | undefined }
    ], { title: 'Revoke shell approval' });
    if (!choice) {
      return;
    }
    approvals.revoke(choice.root);
    void vscode.window.showInformationMessage('Shell approval revoked. Future commands will ask for approval.');
  });
  command('savedWorkspaces', async () => {
    const current = requireBroker();
    const entries = await current.catalog();
    const choice = await vscode.window.showQuickPick(entries.map(e => ({ label: e.roots.join(', '), description: e.identity, detail: e.directory, entry: e })), { title: 'Saved worker workspaces' });
    if (choice) {
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(choice.entry.directory));
    }
  });

  context.subscriptions.push(settings.onDidChange(() => {
    syncModels();
    try {
      broker?.settingsChanged();
    } catch (error) {
      report(error);
    }
    void refresh();
  }));
  // A feature toggle change never restarts the broker or reconfigures models and
  // permissions. Resource changes republish policy; any board-related flag
  // refreshes only the board context and view, and isolating changes only the
  // next decision point reads (running workers are never interrupted).
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('codexSubagent.resources')) {
      broker?.settingsChanged();
    }
    if (!['taskBoard.enabled', 'taskBoard.messaging.enabled', 'isolatedViews.enabled', 'isolatedViews.integration.enabled', 'isolatedViews.runners.enabled']
      .some(key => event.affectsConfiguration(`codexSubagent.${key}`))) {
      return;
    }
    syncBoardContext();
    void refreshBoard();
  }));
  try {
    relay = await prepareRuntime(context.globalStorageUri.fsPath, context.asAbsolutePath('dist/relay.js'));
    await repairRegistration(configPath(), process.execPath, relay, registry);
  } catch (error) {
    log.appendLine(`Registration repair: ${failure(error).message}`);
  }
  await configure();
  context.subscriptions.push(vscode.lm.onDidChangeChatModels(() => {
    // The Models view labels its roots with VS Code model names, so a catalog
    // change must re-read them (refresh keeps the strict global-only pool).
    syncModels();
  }), vscode.workspace.onDidChangeWorkspaceFolders(() => {
    void configure().catch(report);
  }), vscode.workspace.onDidGrantWorkspaceTrust(() => {
    void configure().catch(report);
  }));
  const timer = setInterval(() => {
    void refresh();
  }, 1000);
  timer.unref();
  cleanup = async () => {
    alive = false; clearInterval(timer); await lifecycle.run(async () => {
      await broker?.close(); broker = undefined;
    }); for (const p of panels.values()) {
      p.panel.dispose();
    } cleanup = undefined;
  };
  return { invoke: async (name, args) => requireBroker().invoke(roots()[0], name, args) };
}
export async function deactivate(): Promise<void> {
  await cleanup?.();
}
