import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { unpack, type WorkerBroker } from './runtime';
import type { BoardTask, Team } from './task-board-types';
import type { Session } from './types';

type Choice = { label: string; detail?: string };
export interface StartupUi {
  flags: { board: boolean; views: boolean; resources: boolean };
  pick<T extends Choice>(items: T[], title: string): Promise<T | undefined>;
  input(title: string, prompt: string): Promise<string | undefined>;
  unavailable(message: string): Promise<void>;
  dirtyEditors: number;
}
type Broker = Pick<WorkerBroker, 'invoke' | 'boardStatus'>;
export interface ManualIsolatedPlan {
  team?: { id: string; coordinatorOwnerId: string };
  task?: BoardTask;
  teamName?: string;
  acceptance: string[];
  snapshotId?: string;
  selectedUntracked?: string[];
  lane: 'work' | 'validation' | 'integration';
  prompt: string;
}
/** A manual isolated start cannot consume a producer artifact; refuse with the governed route instead. */
const artifactDependencyRefusal = (task: BoardTask, taskId: string): Error => new Error(
  'Task ' + taskId + ' depends on the artifact of another task, and this manual start would not receive that file content. '
  + 'Accepting or readying the producer does not put its files into a snapshot: acceptance and readiness only record that the task was decided. '
  + 'Start a coordinator subagent_integration begin that names this task as its consumer; that begin composes the exact derivedSnapshotId seed from the producer submission, and reports it in its view. '
  + 'Then start this task through the governed MCP path on that exact derivedSnapshotId; no snapshot can be chosen here by hand. '
  + 'The task has ' + task.dependencies.filter(dependency => dependency.kind === 'artifact').length + ' artifact dependency edge(s) and ' + task.dependencies.filter(dependency => dependency.kind === 'contract').length + ' contract edge(s).'
);

/** Collect choices without creating records, captures or workers on cancellation. */
export async function planManualIsolated(broker: Broker, root: string, prompt: string, ui: StartupUi): Promise<ManualIsolatedPlan | undefined> {
  if (!ui.flags.board || !ui.flags.views || !ui.flags.resources) {
    await ui.unavailable('Isolated startup requires codexSubagent.taskBoard.enabled, codexSubagent.isolatedViews.enabled and codexSubagent.resources.enabled in User Settings. Shell commands additionally need isolatedViews.runners.enabled and command approval.');
    return undefined;
  }
  const canonical = (value: string): string => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const board = (await broker.boardStatus()).find(row => canonical(row.workspaceRoot) === canonical(root));
  const teamChoice = await ui.pick([
    { label: 'Create a manual team', team: undefined as ManualIsolatedPlan['team'] },
    ...(board?.teams ?? []).map(team => ({ label: team.namePreview, detail: team.coordinatorOwnerId + ' · ' + team.id, team }))
  ], 'Isolated worker: team');
  if (!teamChoice) {
    return undefined;
  }
  const team = teamChoice.team;
  const teamName = team ? undefined : await ui.input('New team name', 'Name this group of isolated tasks.');
  if (!team && !teamName?.trim()) {
    return undefined;
  }
  let task: BoardTask | undefined;
  if (team) {
    const tasks: BoardTask[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page: { tasks: BoardTask[]; nextOffset: number | null } = unpack(await broker.invoke(root, 'subagent_task_list', { ownerId: team.coordinatorOwnerId, teamId: team.id, offset, limit: 20 }));
      tasks.push(...page.tasks); offset = page.nextOffset;
    }
    const selected = await ui.pick([
      { label: 'Create a ready task', task: undefined as BoardTask | undefined },
      ...tasks.filter(task => task.state === 'ready' && !task.assigneeWorkerId && (task as BoardTask & { readiness?: { ready: boolean } }).readiness?.ready !== false)
        .map(task => ({ label: task.title, detail: task.description, task }))
    ], 'Isolated worker: ready, unassigned task');
    if (!selected) {
      return undefined;
    }
    task = selected.task;
  }
  // A selected ready task whose producer files must arrive through integration cannot be
  // started here: only the coordinator begin composes the exact derived seed.
  if (task?.dependencies?.some(dependency => dependency.kind === 'artifact')) {
    await ui.unavailable(artifactDependencyRefusal(task, task.id).message);
    return undefined;
  }
  const criterion = task ? undefined : await ui.input('Acceptance criteria', 'Describe the observable result required to accept this task.');
  if (!task && !criterion?.trim()) {
    return undefined;
  }
  const snapshots: { id: string; createdAt: string }[] = [];
  if (team) {
    let offset: number | null = 0;
    while (offset !== null) {
      const page: { items: { id: string; createdAt: string }[]; nextOffset: number | null } = unpack(await broker.invoke(root, 'subagent_view_status', { ownerId: team.coordinatorOwnerId, teamId: team.id, kind: 'snapshots', offset, limit: 20 }));
      snapshots.push(...page.items); offset = page.nextOffset;
    }
  }
  const capture = await ui.pick([
    { label: 'Capture tracked files and current editor content', detail: 'New untracked files are excluded. ' + ui.dirtyEditors + ' dirty editor(s); publication requires matching saved bytes and closed touched editors.', id: undefined as string | undefined, selection: [] as string[] | undefined },
    { label: 'Capture tracked and non-ignored untracked files', detail: 'Includes new files within the snapshot limits. Exclude generated artifacts before using this option.', id: undefined as string | undefined, selection: undefined as string[] | undefined },
    ...snapshots.map(snapshot => ({ label: 'Use snapshot ' + snapshot.id.slice(0, 16), detail: snapshot.createdAt + ' · ' + snapshot.id, id: snapshot.id, selection: undefined as string[] | undefined }))
  ], 'Isolated worker: immutable starting snapshot');
  if (!capture) {
    return undefined;
  }
  const lane = await ui.pick([
    { label: 'Implementation', detail: 'Work lane; preserves command capacity for validation and integration.', lane: 'work' as const },
    { label: 'Validation', detail: 'Validate an agreed input without implementation edits.', lane: 'validation' as const },
    { label: 'Integration', detail: 'Resolve or repair a composed integration seed.', lane: 'integration' as const }
  ], 'Isolated worker: lane');
  if (!lane) {
    return undefined;
  }
  return { team, teamName: teamName?.trim(), task, acceptance: task?.acceptanceCriteria ?? [criterion!.trim()],
    snapshotId: capture.id, selectedUntracked: capture.selection, lane: lane.lane, prompt };
}

/**
 * What this attempt actually did, in order. Every mutation stores its own exact
 * request id together with its operation, so a later read-only or guard failure can
 * never present a stale mutation request as the operation that is failing.
 */
type Performed = {
  teamId?: string;
  teamCreated?: boolean;
  /** A team-create reply was never received: the creation may or may not have committed. */
  teamCreateUnconfirmed?: boolean;
  taskId?: string;
  taskCreated?: boolean;
  /** A task-create reply was never received: the creation may or may not have committed. */
  taskCreateUnconfirmed?: boolean;
  /** Confirmed snapshot, either the exact planned one or one this attempt captured. */
  snapshotId?: string;
  /** The last mutation sent, and its exact request id: the only operation a retry may replay. */
  lastMutation?: { operation: 'team create' | 'task create' | 'snapshot capture' | 'isolated spawn'; requestId: string };
};

/**
 * Every failure after records may exist reports the exact phase, every identity that
 * actually exists or is merely UNCONFIRMED, the last mutation and its own request id,
 * and whether the effect is confirmed, absent or ambiguous. Records are retained and
 * never deleted or retried automatically: a blind retry can create a second team, task
 * or worker, and a blind delete can destroy the evidence.
 */
const phaseFailure = (phase: string, performed: Performed, detail: string, error: unknown): Error => {
  // An unconfirmed creation is NOT absent: only its reply is missing.
  const teamState = performed.teamCreated ? ' (created by this attempt)'
    : performed.teamCreateUnconfirmed ? ' (creation unconfirmed: its reply never arrived, so it may exist)'
      : performed.teamId ? ' (existing)' : ' (not created)';
  const taskState = performed.taskCreated ? ' (created by this attempt)'
    : performed.taskCreateUnconfirmed ? ' (creation unconfirmed: its reply never arrived, so it may exist)'
      : performed.taskId ? ' (existing)' : ' (not created)';
  const last = performed.lastMutation;
  const uncertainCreate = performed.teamCreateUnconfirmed || performed.taskCreateUnconfirmed;
  return new Error(
    'Manual isolated startup failed in phase "' + phase + '". '
    + 'Team ' + (performed.teamId ?? 'no confirmed id') + teamState + '; '
    + 'task ' + (performed.taskId ?? 'no confirmed id') + taskState + '; '
    + 'snapshot ' + (performed.snapshotId ?? 'no confirmed id') + '; '
    + (last
      ? 'last mutation: ' + last.operation + ' with request ' + last.requestId + '. '
      : 'last mutation: none, so no request was sent. ')
    + detail + ' '
    + 'All records are retained: inspect the Task Board, snapshots and Workers for these exact ids before doing anything else. '
    + (last
      // Exact replay is only ever advised for the exact mutation, with identical arguments.
      ? 'Retry the ' + last.operation + ' only by replaying request ' + last.requestId + ' with byte-identical arguments; never send a fresh request for that operation. '
      : '')
    + (uncertainCreate
      // A creation whose reply never arrived may have committed.
      ? 'Because a creation reply is unconfirmed, inspect the board for it first and replay that exact create request before creating anything new. '
      : '')
    + (error instanceof Error ? error.message : String(error))
  );
};

/** The governed host performs create-bind-start before the first model request. */
export async function startManualIsolated(broker: Broker, root: string, plan: ManualIsolatedPlan,
  permission: Session['permission'], model?: string): Promise<{ id: string }> {
  const ownerId = plan.team?.coordinatorOwnerId ?? 'manual';
  const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => unpack(await broker.invoke(root, name, { ownerId, ...args }));
  const performed: Performed = {};
  let phase = 'team';
  try {
    let team: Team;
    if (plan.team) {
      performed.teamId = plan.team.id;
      team = await call<Team>('subagent_team_get', { id: plan.team.id });
    } else {
      const requestId = randomUUID();
      performed.lastMutation = { operation: 'team create', requestId };
      performed.teamCreateUnconfirmed = true;
      team = await call<Team>('subagent_team_create', { requestId, name: plan.teamName!, description: 'Manual isolated worker tasks.' });
      performed.teamId = team.id;
      performed.teamCreated = true;
      performed.teamCreateUnconfirmed = false;
    }
    phase = 'task';
    let task: BoardTask;
    if (plan.task) {
      performed.taskId = plan.task.id;
      task = await call<BoardTask>('subagent_task_get', { id: plan.task.id });
    } else {
      const requestId = randomUUID();
      performed.lastMutation = { operation: 'task create', requestId };
      performed.taskCreateUnconfirmed = true;
      task = await call<BoardTask>('subagent_task_create', { requestId, teamId: team.id, title: plan.prompt.slice(0, 160), description: plan.prompt.slice(0, 4000), acceptanceCriteria: plan.acceptance });
      performed.taskId = task.id;
      performed.taskCreated = true;
      performed.taskCreateUnconfirmed = false;
    }
    // Freshest dependencies before any capture: a dependency added after planning must
    // refuse this route too, so an arbitrary snapshot can never bypass the guard.
    phase = 'capture';
    if (task.dependencies?.some(dependency => dependency.kind === 'artifact')) {
      throw artifactDependencyRefusal(task, task.id);
    }
    let snapshot: { id: string };
    if (plan.snapshotId) {
      // The plan already names the exact snapshot; this attempt performs no capture.
      snapshot = { id: plan.snapshotId };
      performed.snapshotId = plan.snapshotId;
    } else {
      const requestId = randomUUID();
      performed.lastMutation = { operation: 'snapshot capture', requestId };
      snapshot = await call<{ id: string }>('subagent_snapshot_create', { requestId, teamId: team.id, ...(plan.selectedUntracked === undefined ? {} : { selectedUntracked: plan.selectedUntracked }) });
      performed.snapshotId = snapshot.id;
    }
    phase = 're-read';
    const currentTeam = await call<Team>('subagent_team_get', { id: team.id });
    const currentTask = await call<BoardTask>('subagent_task_get', { id: task.id });
    if (currentTask.dependencies?.some(dependency => dependency.kind === 'artifact')) {
      throw artifactDependencyRefusal(currentTask, currentTask.id);
    }
    if (currentTask.state !== 'ready' || currentTask.assigneeWorkerId) {
      throw new Error('The selected task is no longer ready and unassigned. Review its board record before starting a worker.');
    }
    phase = 'spawn';
    const requestId = randomUUID();
    performed.lastMutation = { operation: 'isolated spawn', requestId };
    try {
      return await call('subagent_isolated_spawn', {
        requestId, ownerLabel: 'Manual isolated tasks', parentPolicy: 'keep', leaseSeconds: 120, permission, ...(model ? { model } : {}),
        title: currentTask.title,
        task: 'Task board specification: ' + currentTask.description + '\nAcceptance criteria: ' + currentTask.acceptanceCriteria.join('; ') + '\nManual instructions: ' + plan.prompt,
        setup: { teamId: team.id, taskId: task.id, snapshotId: snapshot.id, teamRevision: currentTeam.revision, taskRevision: currentTask.revision, lane: plan.lane }
      });
    } catch (error) {
      // The spawn reply is unknown, not failed: the worker may exist and be running.
      throw phaseFailure('spawn', performed,
        'The spawn reply is uncertain, so a worker may already exist for this attempt: do not retry blindly and do not delete anything; inspect the Workers and Task Board for these exact ids.', error);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Manual isolated startup failed in phase')) {
      throw error;
    }
    // Read-only, guard and capture failures: the tracked last mutation is reported as
    // exactly that, never as the current read-only operation.
    throw phaseFailure(phase, performed,
      phase === 'capture' || phase === 're-read'
        ? 'A read-only re-check or a capture has no worker: confirm from the snapshot list whether this attempt created one, and reuse the exact team and task ids above instead of creating new records.'
        : 'Nothing was spawned, and the records above are reusable: bind this start to these exact ids instead of creating new ones.',
      error);
  }
}
