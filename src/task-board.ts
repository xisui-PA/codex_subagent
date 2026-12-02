import path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Session } from './types';
import { WorkerError } from './types';
import { assertRequestEpoch, completeArchiveDeletions, currentEpoch, epochRequest, MAX_RECEIPT_ARCHIVE_FILES, planArchivePublication, preflightArchivePublication, publishArchivePublication, selectPublicationReceipts, verifyArchive } from './receipt-retention';
import type { ReceiptArchive, ReceiptArchivePublication, RequestIdPolicy } from './receipt-retention';
import { atomicWrite, digest, Mutex } from './storage';
import {
  activeTaskStates,
  activeCandidateRefs,
  archivedValidations,
  sameCandidateRef,
  boardActor,
  boardDataSchema,
  emptyHistory,
  limits,
  coordinatorTaskUpdateInput,
  workerTaskUpdateInput,
  taskCreateInput,
  taskSchema,
  teamCreateInput,
  teamSchema,
  teamUpdateInput,
  deletionReceipt,
  taskDeleteInput,
  teamDeleteInput,
  taskDeletedReceipt,
  teamDeletedReceipt
} from './task-board-types';
import type {
  BoardActor,
  BoardData,
  BoardTask,
  CoordinatorTaskUpdateInput,
  Ref,
  History,
  TaskState,
  Team,
  TeamCreateInput,
  TeamUpdateInput,
  TaskDeletedReceipt,
  TeamDeletedReceipt,
  RequestRecord
} from './task-board-types';

/** Resolves a worker id to its persistent session; undefined means the worker does not exist in this workspace. */
export type WorkerResolver = (id: string) => Session | undefined;

/** One unmet dependency with the reason a derived readiness view reports it. */
export type UnmetDependency = { taskId: string; kind: 'contract' | 'artifact'; reason: string };

/** Derived read-only view for MCP reads; readiness is computed, never persisted, and mutations return the base task. */
export type TaskView = BoardTask & {
  readiness: { ready: boolean; unmetDependencies: UnmetDependency[]; blockers: string[] }
};

/** Trusted internal snapshot for the host UI: full board, cloned records, no actor, no mutation. */
export type BoardSnapshot = { workspaceRoot: string; teams: Team[]; tasks: TaskView[] };

/** Explicit lifecycle transition table; accepted/cancelled are terminal. */
const TASK_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  ready: ['in_progress', 'failed', 'cancelled'],
  in_progress: ['submitted', 'failed', 'cancelled'],
  submitted: ['validating', 'in_progress', 'failed', 'cancelled'],
  validating: ['accepted', 'in_progress', 'failed', 'cancelled'],
  failed: ['ready', 'cancelled'],
  accepted: [],
  cancelled: []
};

/** Subset of transitions a worker may perform on its own task. */
const WORKER_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  ready: ['in_progress', 'failed'],
  in_progress: ['submitted', 'failed'],
  submitted: ['failed'],
  validating: ['failed'],
  failed: [],
  accepted: [],
  cancelled: []
};

const isTerminalState = (s: TaskState): boolean => s === 'accepted' || s === 'cancelled';

/** Literal single-line preview of a stored title, so a refusal message stays bounded. */
function previewText(text: string, max = 80): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** At most eight `id ("title")` pairs plus a remainder count. */
function describeRecords(records: readonly { id: string; title: string }[]): string {
  const shown = records.slice(0, 8).map(record => `${record.id} ("${previewText(record.title)}")`);
  return records.length > shown.length
    ? `${shown.join(', ')} and ${records.length - shown.length} more`
    : shown.join(', ');
}

function requireCoordinator(actor: BoardActor): string {
  if (actor.kind !== 'coordinator') {
    throw new WorkerError('forbidden', 'Only the owning coordinator can manage teams.');
  }
  return actor.ownerId;
}

/** Canonical form: object keys sorted recursively, so the fingerprint is independent of key order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      out[key] = canonical(source[key]);
    }
    return out;
  }
  return value;
}

export class TaskBoard {
  private readonly file: string;
  private readonly root: string;
  private readonly mutex = new Mutex();
  private data?: BoardData;
  private closing = false;
  private readonly withStorageWrite: <T>(action: () => Promise<T>) => Promise<T>;

  /**
   * `withStorageWrite` fences ONLY the durable filesystem phase of a receipt
   * rollover (preflight, publication intent, every archive part and the epoch
   * commit) with the host's exclusive store write fence. Absent keeps the
   * original behavior, so an unwired board never holds a store it does not own.
   */
  constructor(readonly directory: string, workspaceRoot: string, private readonly worker: WorkerResolver, private readonly mutationGuard?: () => void, private readonly requestIdPolicy?: RequestIdPolicy, withStorageWrite?: <T>(action: () => Promise<T>) => Promise<T>) {
    this.root = path.resolve(workspaceRoot);
    this.file = path.join(directory, 'task-board.json');
    this.withStorageWrite = withStorageWrite ?? (action => action());
  }

  async open(): Promise<void> {
    if (this.data) {
      return;
    }
    let text: string;
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (await fs.lstat(path.join(this.directory, 'task-board.namespace.json')).then(() => true, () => false) || await fs.lstat(path.join(this.directory, 'board-retention')).then(() => true, () => false)) {
          throw new WorkerError('board_malformed', 'The task board is missing beside durable namespace metadata. Restore it; expired requests must not become fresh operations.');
        }
        this.data = { schema: 2, workspaceRoot: this.root, teams: [], tasks: [], requests: {} };
        return;
      }
      throw new WorkerError('board_unreadable', `Cannot read task board ${this.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    let data: BoardData;
    try {
      data = boardDataSchema.parse(JSON.parse(text));
      if (data.workspaceRoot !== this.root) {
        throw new WorkerError('board_malformed', 'The durable task board belongs to a different workspace root.');
      }
      try {
        this.validateGraph(data);
      } catch (error) {
        if (error instanceof WorkerError) {
          throw new WorkerError('board_malformed', `Task board ${this.file} is malformed and was left untouched: ${error.message}`);
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof WorkerError) {
        throw error;
      }
      throw new WorkerError('board_malformed', `Task board ${this.file} is malformed and was left untouched: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const archive of data.receiptArchives ?? []) {
      await verifyArchive(path.join(this.directory, 'board-retention'), archive);
    }
    await this.ensureNamespace();
    this.data = data;
    // Pending archive deletions are never executed here: unlink runs only
    // during an explicit scoped collection that holds the full retained set, so
    // a newly pinned archive can never be deleted by a restart.
  }

  /** Mark the board closing and drain queued/in-flight mutations before the host releases the owner lock. */
  async close(): Promise<void> {
    this.closing = true;
    await this.mutex.run(() => Promise.resolve());
  }

  private requireOpen(): BoardData {
    if (this.closing) {
      throw new WorkerError('host_stopping', 'The task board is closing; new and queued calls are rejected.');
    }
    if (!this.data) {
      throw new WorkerError('store_closed', 'Task board is not open; call open() first.');
    }
    return this.data;
  }

  /**
   * Reusable graph invariants for mutations (via commit) and durable open (mapped to board_malformed there).
   * Dangling worker refs stay inspectable: no live-worker checks, never auto-repaired.
   */
  private validateGraph(data: BoardData): void {
    const teamIds = new Set<string>();
    for (const team of data.teams) {
      if (teamIds.has(team.id)) {
        throw new WorkerError('board_malformed', `Duplicate team id ${team.id}.`);
      }
      teamIds.add(team.id);
      if (team.workspaceRoot !== data.workspaceRoot) {
        throw new WorkerError('board_malformed', `Team ${team.id} does not match the board workspace root.`);
      }
      const members = new Set<string>();
      for (const member of team.memberWorkerIds) {
        if (members.has(member)) {
          throw new WorkerError('board_malformed', `Team ${team.id} lists worker ${member} twice.`);
        }
        members.add(member);
      }
    }
    const taskIds = new Set<string>();
    for (const task of data.tasks) {
      if (taskIds.has(task.id)) {
        throw new WorkerError('board_malformed', `Duplicate task id ${task.id}.`);
      }
      taskIds.add(task.id);
      if (!teamIds.has(task.teamId)) {
        throw new WorkerError('dependency_invalid', `Task ${task.id} references unknown team ${task.teamId}.`);
      }
    }
    const activeByWorker = new Map<string, BoardTask>();
    for (const task of data.tasks) {
      if (!task.assigneeWorkerId) {
        continue;
      }
      if (!activeTaskStates.includes(task.state)) {
        continue;
      }
      const team = data.teams.find(candidate => candidate.id === task.teamId);
      if (!team?.memberWorkerIds.includes(task.assigneeWorkerId)) {
        throw new WorkerError('member_invalid', `Task ${task.id} is actively assigned to non-member worker ${task.assigneeWorkerId}.`);
      }
      const previous = activeByWorker.get(task.assigneeWorkerId);
      if (previous) {
        throw new WorkerError('assignment_conflict', `Worker ${task.assigneeWorkerId} holds active assignments on tasks ${previous.id} and ${task.id}.`);
      }
      activeByWorker.set(task.assigneeWorkerId, task);
    }
    for (const task of data.tasks) {
      const seen = new Set<string>();
      for (const dependency of task.dependencies) {
        if (dependency.taskId === task.id) {
          throw new WorkerError('dependency_invalid', `Task ${task.id} depends on itself.`);
        }
        const depKey = `${dependency.taskId}:${dependency.kind}`;
        if (seen.has(depKey)) {
          throw new WorkerError('dependency_invalid', `Task ${task.id} lists dependency ${dependency.taskId} (kind ${dependency.kind}) twice.`);
        }
        seen.add(depKey);
        const target = data.tasks.find(candidate => candidate.id === dependency.taskId);
        if (!target) {
          throw new WorkerError('dependency_invalid', `Task ${task.id} depends on missing task ${dependency.taskId}.`);
        }
        if (target.teamId !== task.teamId) {
          throw new WorkerError('dependency_invalid', `Task ${task.id} has a cross-team dependency on ${dependency.taskId}.`);
        }
      }
    }
    this.assertAcyclic(data);
    this.validateTaskRecords(data);
  }

  /** DFS over all dependency edges (contract and artifact) so cycles fail closed. */
  private assertAcyclic(data: BoardData): void {
    const state = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];
    const visit = (id: string): void => {
      const mark = state.get(id) ?? 0;
      if (mark === 2) {
        return;
      }
      if (mark === 1) {
        throw new WorkerError('dependency_cycle', `Tasks form a dependency cycle: ${[...stack, id].join(' -> ')}.`);
      }
      state.set(id, 1);
      stack.push(id);
      const task = data.tasks.find(candidate => candidate.id === id);
      for (const dependency of task?.dependencies ?? []) {
        visit(dependency.taskId);
      }
      stack.pop();
      state.set(id, 2);
    };
    for (const task of data.tasks) {
      visit(task.id);
    }
  }

  /**
   * Durable semantic invariants for every task and every recorded receipt.
   * Reuses assertValidation/assertAcceptable so the exact-candidate, reused-report
   * and latest-passed gates apply to stored state without live-worker checks.
   * Receipts are historical: each must safeParse a team or task record, but they
   * are never re-validated against the current graph or revision state.
   */
  private validateTaskRecords(data: BoardData): void {
    this.assertReferenceHistory(data);
    for (const task of data.tasks) {
      this.assertCandidateSupersessions(task);
      for (const list of [task.candidates, task.agreedContracts]) {
        const seen = new Set<string>();
        for (const ref of list) {
          const key = JSON.stringify([ref.id, ref.version]);
          if (seen.has(key)) {
            throw new WorkerError('board_malformed', `Task ${task.id} has duplicate ref ${ref.id} v${ref.version}.`);
          }
          seen.add(key);
        }
      }
      // Current verdicts and the archived audit trail are both stored history:
      // each must name a recorded exact candidate and keep reusable resultRef
      // metadata immutable. An archived verdict is never consulted for acceptance.
      for (const v of [...task.validations, ...archivedValidations(task)]) {
        this.assertValidation(data, task, v.candidateVersion, v.artifactId, v.resultRef);
      }
      if (task.state === 'accepted') {
        this.assertAcceptable(data, { ...task, state: 'validating' });
      }
    }
    for (const record of Object.values(data.requests)) {
      if (!teamSchema.safeParse(record.result).success && !taskSchema.safeParse(record.result).success
        && !deletionReceipt.safeParse(record.result).success) {
        throw new WorkerError('board_malformed', `Recorded receipt ${record.fingerprint} does not hold a team, task or deletion acknowledgment.`);
      }
    }
  }

  /**
   * Reference-identity invariant: a ref (id+version) may carry only ONE exact uri+label per
   * task and namespace (candidates / agreedContracts / report refs), checked across the current
   * task records AND every historical task receipt (the immutable request history). Rebinding
   * the same id/version to a different uri/label after removal or rework fails closed. Receipts
   * and current arrays are only read, never mutated; historical snapshots are not re-validated
   * against the current graph/revision state.
   */
  private assertReferenceHistory(data: BoardData): void {
    type RefLike = { id: string; version: number; uri: string; label?: string };
    const seen = new Map<string, RefLike>();
    const visit = (taskId: string, namespace: string, code: 'ref_conflict' | 'validation_invalid', ref: RefLike): void => {
      const key = JSON.stringify([taskId, namespace, ref.id, ref.version]);
      const prev = seen.get(key);
      if (!prev) {
        seen.set(key, { id: ref.id, version: ref.version, uri: ref.uri, label: ref.label });
        return;
      }
      if (prev.uri !== ref.uri || (prev.label ?? '') !== (ref.label ?? '')) {
        throw new WorkerError(code, `Task ${taskId} ${namespace} ${ref.id} v${ref.version} was re-recorded with a different uri/label than its durable history.`);
      }
    };
    const scanTask = (taskId: string, task: { candidates: RefLike[]; agreedContracts: RefLike[]; validations: { resultRef?: RefLike }[]; validationHistory?: { resultRef?: RefLike }[] }): void => {
      for (const ref of task.candidates) {
        visit(taskId, 'candidate', 'ref_conflict', ref);
      }
      for (const ref of task.agreedContracts) {
        visit(taskId, 'contract', 'ref_conflict', ref);
      }
      for (const v of [...task.validations, ...(task.validationHistory ?? [])]) {
        if (v.resultRef) {
          visit(taskId, 'report', 'validation_invalid', v.resultRef);
        }
      }
    };
    for (const record of Object.values(data.requests)) {
      const parsed = taskSchema.safeParse(record.result);
      if (!parsed.success) {
        continue; // team receipts keep the existing receipt-shape validation only
      }
      scanTask(parsed.data.id, parsed.data);
    }
    for (const entry of data.referenceHistory ?? []) {
      visit(entry.taskId, entry.kind, entry.kind === 'report' ? 'validation_invalid' : 'ref_conflict', entry.ref);
    }
    for (const task of data.tasks) {
      scanTask(task.id, task);
    }
  }

  private findTeam(data: BoardData, id: string): Team {
    const team = data.teams.find(candidate => candidate.id === id);
    if (!team) {
      throw new WorkerError('not_found', `Team ${id} was not found on this board.`);
    }
    return team;
  }

  private findTask(data: BoardData, id: string): BoardTask {
    const task = data.tasks.find(candidate => candidate.id === id);
    if (!task) {
      throw new WorkerError('not_found', `Task ${id} was not found on this board.`);
    }
    return task;
  }

  private authorizeRead(actor: BoardActor, team: Team): void {
    if (actor.kind === 'coordinator') {
      if (actor.ownerId !== team.coordinatorOwnerId) {
        throw new WorkerError('forbidden', `Team ${team.id} belongs to a different coordinator.`);
      }
      return;
    }
    const session = this.worker(actor.workerId);
    if (!session) {
      throw new WorkerError('not_found', `Worker ${actor.workerId} was not found in this workspace.`);
    }
    if (!team.memberWorkerIds.includes(actor.workerId)) {
      throw new WorkerError('forbidden', `Worker ${actor.workerId} is not a member of team ${team.id}.`);
    }
    if (path.resolve(session.workspaceRoot ?? '') !== this.root) {
      throw new WorkerError('forbidden', `Worker ${actor.workerId} does not share this board's workspace root.`);
    }
    if (session.ownerId !== team.coordinatorOwnerId) {
      throw new WorkerError('forbidden', `Worker ${actor.workerId} is owned by a different coordinator.`);
    }
  }

  private requireEligibleMember(team: Team, workerId: string): void {
    const session = this.worker(workerId);
    if (!session) {
      throw new WorkerError('not_found', `Worker ${workerId} was not found in this workspace.`);
    }
    if (path.resolve(session.workspaceRoot ?? '') !== this.root) {
      throw new WorkerError('member_invalid', `Worker ${workerId} does not share this board's workspace root.`);
    }
    if (session.ownerId !== team.coordinatorOwnerId) {
      throw new WorkerError('member_invalid', `Worker ${workerId} belongs to a different coordinator.`);
    }
  }

  /** Active assignment of a worker board-wide, or within one team when scoped. */
  private busyTask(data: BoardData, workerId: string, teamId?: string): BoardTask | undefined {
    return data.tasks.find(task => task.assigneeWorkerId === workerId && activeTaskStates.includes(task.state)
      && (teamId === undefined || task.teamId === teamId));
  }

  private pushHistory(history: History, actor: BoardActor, entry: { revision: number; reason: string; from?: TaskState; to?: TaskState }): void {
    history.lastSequence++;
    history.entries.push({
      seq: history.lastSequence,
      actor,
      from: entry.from,
      to: entry.to,
      revision: entry.revision,
      reason: entry.reason,
      at: new Date().toISOString()
    });
    while (history.entries.length > limits.history) {
      history.entries.shift();
      history.trimmed++;
    }
  }

  /** Validate the full durable shape and graph, atomically write, and publish in memory only after disk success. */
  private async ensureNamespace(): Promise<void> {
    const file = path.join(this.directory, 'task-board.namespace.json'); const text = JSON.stringify({ schema: 1, root: this.root });
    const existing = await fs.readFile(file, 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      } throw error;
    });
    if (existing !== undefined && existing !== text) {
      throw new WorkerError('board_malformed', 'Task board namespace identity differs from this canonical root.');
    }
    if (existing === undefined) {
      await atomicWrite(file, text);
    }
  }
  private async commit(draft: BoardData, authorize?: () => void): Promise<void> {
    // Every draft is already the current schema-2 shape, so the strict parse is
    // the single durable gate: it rejects any other version instead of promoting
    // or rewriting one.
    boardDataSchema.parse(draft);
    this.validateGraph(draft);
    this.mutationGuard?.();
    await this.ensureNamespace();
    // The caller's per-mutation authorization is re-applied immediately before
    // the rename, so a paused assignment can never be published after it was
    // revoked.
    await atomicWrite(this.file, JSON.stringify(draft), 0o600, () => {
      this.mutationGuard?.();
      authorize?.();
    });
    this.data = draft;
  }

  /**
   * Commits only the durable publication intent. The intent adds one validated
   * record to a board document that was already validated when it was adopted,
   * so the historical receipt graph is not re-validated here; the final epoch
   * mutation still goes through commit().
   */
  private async commitPublicationIntent(draft: BoardData): Promise<void> {
    boardDataSchema.parse(draft);
    this.mutationGuard?.();
    await this.ensureNamespace();
    await atomicWrite(this.file, JSON.stringify(draft), 0o600, () => this.mutationGuard?.());
    this.data = draft;
  }

  /**
   * Serialized mutation with durable idempotency. The dedupe key is a digest of the trusted actor and requestId,
   * the fingerprint covers mutation name, resource and the canonically sorted parsed input. Matching replays re-run
   * current authorization and return the ORIGINAL result; changed arguments under the same key fail.
   */
  private async mutate<R>(
    actor: BoardActor,
    name: string,
    resource: string,
    input: { requestId: string },
    authorize: (data: BoardData) => void,
    run: (draft: BoardData) => R,
    resultSchema: z.ZodType<R>,
    guard?: () => void,
    /**
     * Optional REPLAY-ONLY authorization. A hard deletion is the one mutation
     * whose live record is gone once it commits, so its exact retry must be
     * proved from the durable acknowledgment instead of the removed record.
     * It is never consulted for a fresh mutation, and it can only NARROW the
     * ordinary authorization because it runs after it.
     */
    replayAuthorize?: (data: BoardData, recorded: RequestRecord) => void
  ): Promise<R> {
    this.requireOpen();
    return this.mutex.run(async () => {
      const data = this.requireOpen();
      this.mutationGuard?.();
      const owner = actor.kind === 'coordinator' ? actor.ownerId : this.worker(actor.workerId)?.ownerId ?? actor.workerId;
      const actorId = actor.kind === 'coordinator' ? actor.ownerId : actor.workerId;
      const key = digest([actor.kind, actorId, input.requestId]);
      const fingerprint = digest([name, resource, canonical(input)]);
      const recorded = data.requests[key];
      assertRequestEpoch(data, owner, input.requestId, key, recorded !== undefined, this.requestIdPolicy);
      if (recorded) {
        authorize(data);
        if (replayAuthorize) {
          // A hard deletion's live record is gone by design: prove the exact
          // durable acknowledgment instead of the removed record. Changed
          // arguments still conflict on the fingerprint below.
          replayAuthorize(data, recorded);
        }
        if (recorded.fingerprint !== fingerprint) {
          throw new WorkerError('request_reuse_conflict', 'This requestId was already used with different arguments; choose a new requestId.');
        }
        guard?.();
        return resultSchema.parse(recorded.result);
      }
      if (Object.keys(data.requests).length >= limits.requests) {
        throw new WorkerError('capacity_exceeded', `The board already holds ${limits.requests} recorded requests; no more mutations can be accepted.`);
      }
      authorize(data);
      const draft = structuredClone(data);
      const result = run(draft);
      guard?.();
      draft.requests[key] = { fingerprint, result: structuredClone(result), at: new Date().toISOString() };
      await this.commit(draft, guard);
      return structuredClone(result);
    });
  }

  hasRequest(ownerId: string, requestId: string): boolean {
    return this.requireOpen().requests[digest(['coordinator', ownerId, requestId])] !== undefined;
  }
  requestId(ownerId: string, key: string): string {
    return epochRequest(this.requireOpen(), ownerId, key);
  }
  assertRequest(ownerId: string, requestId: string): void {
    assertRequestEpoch(this.requireOpen(), ownerId, requestId, undefined, false, this.requestIdPolicy);
  }
  epoch(ownerId: string): number {
    return currentEpoch(this.requireOpen(), ownerId);
  }
  /**
   * Durable owner of a team id for receipt rollover: the live record, else a
   * historical team receipt, else the exact team_deleted acknowledgment. It
   * never throws, so one hard-deleted team cannot fail rollover with not_found;
   * a receipt whose owner cannot be proved simply stays live and replayable.
   */
  private durableTeamOwner(data: BoardData, teamId: string): string | undefined {
    const live = data.teams.find(team => team.id === teamId);
    if (live) {
      return live.coordinatorOwnerId;
    }
    for (const record of Object.values(data.requests)) {
      const team = teamSchema.safeParse(record.result);
      if (team.success && team.data.id === teamId) {
        return team.data.coordinatorOwnerId;
      }
    }
    for (const record of Object.values(data.requests)) {
      const deletion = deletionReceipt.safeParse(record.result);
      if (deletion.success && deletion.data.kind === 'team_deleted' && deletion.data.id === teamId) {
        return deletion.data.coordinatorOwnerId;
      }
    }
    return undefined;
  }

  /** Recomputes the immutable reference identities one archived receipt set contributes. */
  private referenceHistoryFor(data: BoardData, selected: BoardData['requests']): BoardData['referenceHistory'] {
    const history = new Map((data.referenceHistory ?? []).map(entry => [digest([entry.taskId, entry.kind, entry.ref.id, entry.ref.version]), entry]));
    for (const receipt of Object.values(selected)) {
      const task = taskSchema.safeParse(receipt.result);
      if (!task.success) {
        continue;
      }
      for (const [kind, refs] of [['candidate', task.data.candidates], ['contract', task.data.agreedContracts], ['report', [...task.data.validations, ...archivedValidations(task.data)].flatMap(v => v.resultRef ? [v.resultRef] : [])]] as const) {
        for (const ref of refs) {
          history.set(digest([task.data.id, kind, ref.id, ref.version]), { taskId: task.data.id, kind, ref });
        }
      }
    }
    if (history.size > 8192) {
      throw new WorkerError('receipt_capacity', '8192 immutable reference identities are retained. Keep this board read-only and start a new team namespace in a separate canonical project; identities cannot be erased for capacity.');
    }
    return [...history.values()];
  }

  /** Archive records still reserved by a pending publication intent cannot be reused by another epoch. */
  private reservedArchiveRecords(pending: readonly ReceiptArchivePublication[]): number {
    return pending.reduce((total, intent) => total + intent.archives.length, 0);
  }

  /** Removes exactly one completed intent; every other owner keeps its own. */
  private clearArchivePublication(draft: BoardData, publication: ReceiptArchivePublication): void {
    const left = (draft.receiptArchivePublications ?? []).filter(intent => intent.namespace !== publication.namespace
      || intent.ownerId !== publication.ownerId || intent.fromEpoch !== publication.fromEpoch);
    if (left.length) {
      draft.receiptArchivePublications = left;
    } else {
      delete draft.receiptArchivePublications;
    }
  }

  /**
   * Applies the frozen epoch/owner mutation of one publication intent. It only
   * removes the exact archived receipts, advances that owner's epoch, records
   * the published parts and clears that one intent, so a replay of the same
   * intent converges instead of re-planning against a changed receipt set.
   * Receipts accepted after the intent stay live and replayable.
   */
  private applyArchivePublication(draft: BoardData, publication: ReceiptArchivePublication, selected: BoardData['requests'], archives: ReceiptArchive[], referenceHistory: BoardData['referenceHistory']): void {
    draft.legacyRequestKeys ??= Object.keys(draft.requests);
    for (const key of Object.keys(selected)) {
      delete draft.requests[key];
    }
    (draft.receiptEpochs ??= {})[digest(publication.ownerId)] = publication.toEpoch;
    (draft.receiptArchives ??= []).push(...archives);
    draft.referenceHistory = referenceHistory;
    this.clearArchivePublication(draft, publication);
  }

  private rolloverResult(epoch: number, archives: ReceiptArchive[], retained: number, replay: boolean): Record<string, unknown> {
    return { epoch, prefix: 'e' + epoch + ':', archives, archive: archives.length === 1 ? archives[0] : undefined, retainedUnscopedLegacyReceipts: retained, ...(replay ? { replay: true, resumed: true } : {}) };
  }

  /**
   * Completes one owner's durable publication intent: only its missing parts are
   * opened, its frozen receipt selection is archived, and its exact epoch
   * advance is committed. Parts opened before an interruption stay named by that
   * intent, so a bounded file is never orphaned; receipts accepted after the
   * intent stay live and replayable.
   */
  private async resumeArchivePublication(publication: ReceiptArchivePublication): Promise<{ archives: ReceiptArchive[]; retained: number }> {
    // A pending-intent retry is the same durable filesystem phase as a fresh
    // rollover, so it takes the same store write fence before any missing part
    // is opened, published or committed.
    return this.withStorageWrite(async () => {
      const data = this.requireOpen();
      if (publication.namespace !== digest(this.root) || currentEpoch(data, publication.ownerId) !== publication.fromEpoch) {
        throw new WorkerError('receipt_corrupt', 'The pending receipt archive publication does not match this board or its durable receipt epoch; inspect this store before rolling over.');
      }
      const selected = selectPublicationReceipts(publication, data.requests);
      const referenceHistory = this.referenceHistoryFor(data, selected);
      const others = (data.receiptArchivePublications ?? []).filter(intent => intent.namespace !== publication.namespace
        || intent.ownerId !== publication.ownerId || intent.fromEpoch !== publication.fromEpoch);
      const records = MAX_RECEIPT_ARCHIVE_FILES - (data.receiptArchives?.length ?? 0) - (data.receiptArchiveDeletes?.length ?? 0) - this.reservedArchiveRecords(others);
      const archives = await publishArchivePublication(path.join(this.directory, 'board-retention'), publication, selected, records);
      const draft = structuredClone(this.requireOpen());
      this.applyArchivePublication(draft, publication, selected, archives, referenceHistory);
      await this.commit(draft);
      return { archives, retained: Object.keys(draft.requests).length };
    });
  }

  /**
   * `enroll` is the lifecycle host's optional first-time durable registration. It
   * runs INSIDE this board's mutex at the start of the durable phase - after the
   * epoch, pending-intent, replay and capacity checks - and before the one whole
   * filesystem write fence, so a refused rollover enrolls nothing. It is handed
   * the read-only archive preflight and runs it ONLY while this store is not yet
   * registered, so a physical archive refusal leaves no registration and no
   * aggregate row, while an already registered store pays no second archive
   * preparation. A direct domain caller that omits it keeps the original
   * behavior.
   */
  async rolloverReceipts(ownerId: string, expectedEpoch: number, enroll?: (check: () => Promise<void>) => Promise<void>): Promise<unknown> {
    return this.mutex.run(async () => {
      const data = this.requireOpen(); this.mutationGuard?.();
      const epoch = currentEpoch(data, ownerId);
      const pending = data.receiptArchivePublications ?? [];
      // A pending intent belongs to its initiating owner and exact fromEpoch: no
      // other owner and no other epoch may publish under its authority.
      const own = pending.find(intent => intent.namespace === digest(this.root) && intent.ownerId === ownerId);
      if (own) {
        if (own.fromEpoch !== expectedEpoch || epoch !== expectedEpoch) {
          throw new WorkerError('revision_conflict', `This owner still has a pending receipt archive publication for epoch ${own.fromEpoch}. Retry the rollover with expectedEpoch ${own.fromEpoch} to finish it; no other epoch can be published first.`);
        }
        // Recovering a durable pending publication follows the same first
        // registration rule: this exact owner and epoch were accepted above, so it
        // enrolls before the store write fence resumes the publication. A store that
        // is not registered yet first revalidates its own frozen archive read-only.
        await enroll?.(() => {
          const frozen = selectPublicationReceipts(own, data.requests);
          const others = pending.filter(intent => intent.namespace !== own.namespace
            || intent.ownerId !== own.ownerId || intent.fromEpoch !== own.fromEpoch);
          const records = MAX_RECEIPT_ARCHIVE_FILES - (data.receiptArchives?.length ?? 0) - (data.receiptArchiveDeletes?.length ?? 0) - this.reservedArchiveRecords(others);
          return preflightArchivePublication(path.join(this.directory, 'board-retention'), own, frozen, records);
        });
        const resumed = await this.resumeArchivePublication(own);
        return this.rolloverResult(own.toEpoch, resumed.archives, resumed.retained, true);
      }
      if (epoch === expectedEpoch + 1) {
        return { epoch, replay: true, retainedUnscopedLegacyReceipts: Object.keys(data.requests).length };
      }
      if (epoch !== expectedEpoch || !Number.isSafeInteger(epoch + 1)) {
        throw new WorkerError('revision_conflict', 'Receipt epoch changed; inspect before rolling over.');
      }
      // One epoch can need several deterministic parts, so the record and
      // directory caps are checked before any part is published. Records already
      // reserved by any owner's pending intent stay unavailable here.
      const archiveCapacity = MAX_RECEIPT_ARCHIVE_FILES - (data.receiptArchives?.length ?? 0) - (data.receiptArchiveDeletes?.length ?? 0) - this.reservedArchiveRecords(pending);
      if (archiveCapacity < 1) {
        throw new WorkerError('receipt_capacity', `${MAX_RECEIPT_ARCHIVE_FILES} receipt archives are retained, pending deletion or reserved by ${pending.length} pending publication(s). Finish that owner's rollover or collect unreferenced archives before rollover.`);
      }
      const selected: BoardData['requests'] = {};
      for (const [key, receipt] of Object.entries(data.requests)) {
        const team = teamSchema.safeParse(receipt.result); const task = taskSchema.safeParse(receipt.result);
        const deletion = deletionReceipt.safeParse(receipt.result);
        // A hard-deleted team has no live record, so its task receipts resolve
        // their owner from durable proof (a historical team receipt or the exact
        // team_deleted acknowledgment) instead of failing rollover as not_found.
        const owner = team.success ? team.data.coordinatorOwnerId
          : task.success ? this.durableTeamOwner(data, task.data.teamId)
            : deletion.success ? deletion.data.coordinatorOwnerId : undefined;
        if (owner === undefined || owner !== ownerId) {
          continue;
        }
        selected[key] = receipt;
      }
      const referenceHistory = this.referenceHistoryFor(data, selected);
      const publication = planArchivePublication(digest(this.root), ownerId, epoch, selected);
      if (publication.archives.length > archiveCapacity) {
        throw new WorkerError('receipt_capacity', `Receipt archive records are bounded to ${MAX_RECEIPT_ARCHIVE_FILES} and only ${archiveCapacity} remain, but this epoch needs ${publication.archives.length} parts. Collect unreferenced expired archives before rollover; no requests were expired and no archive part was published.`);
      }
      const folder = path.join(this.directory, 'board-retention');
      // A physical archive refusal must not register this store, so the whole
      // read-only archive preflight is handed to the host: it runs under this mutex
      // and BEFORE any first registration, never for an already registered store.
      await enroll?.(() => preflightArchivePublication(folder, publication, selected, archiveCapacity));
      // Every bound is proven before the intent is durable and before any part
      // is opened, so a rejected rollover leaves no metadata and no file. The
      // durable filesystem phase - preflight, publication intent, every archive
      // part and the epoch commit - runs under ONE store write fence, and no
      // resource admission runs inside it: a reclaiming rollover never waits for
      // a permit, so it stays available when the lane is exhausted. The read-only
      // preflight above proved this archive directory usable while the store was
      // still unregistered; the fenced preflight revalidates it under this same
      // single fence before the intent becomes durable.
      const committed = await this.withStorageWrite(async () => {
        await preflightArchivePublication(folder, publication, selected, archiveCapacity);
        const intent = structuredClone(data);
        intent.receiptArchivePublications = [...pending, publication];
        await this.commitPublicationIntent(intent);
        // Parts are opened only after the intent is durable. An interruption from
        // here on is recoverable by this owner's exact retry, never an orphan file.
        const archives = await publishArchivePublication(folder, publication, selected, archiveCapacity);
        const draft = structuredClone(this.requireOpen());
        this.applyArchivePublication(draft, publication, selected, archives, referenceHistory);
        await this.commit(draft);
        return { archives, retained: Object.keys(draft.requests).length };
      });
      return this.rolloverResult(epoch + 1, committed.archives, committed.retained, false);
    });
  }

  async collectReceiptArchives(ownerId: string, retained: ReadonlySet<string>): Promise<number> {
    return this.mutex.run(async () => {
      const data = this.requireOpen();
      const folder = path.join(this.directory, 'board-retention');
      const keep = new Set([...retained, ...this.retainedUris()]);
      const pending = data.receiptArchiveDeletes ?? [];
      // Only this owner's proven-unretained entries are completed. Another
      // owner's intent, and any identity still pinned or referenced here, stay
      // published for its own explicit retry after the reference is released.
      const others = pending.filter(archive => archive.ownerId !== ownerId);
      const retainedIntent = pending.filter(archive => archive.ownerId === ownerId && keep.has(archive.uri));
      const work = pending.filter(archive => archive.ownerId === ownerId && !keep.has(archive.uri));
      const removed = (data.receiptArchives ?? []).filter(archive => archive.ownerId === ownerId && !keep.has(archive.uri));
      for (const archive of removed) {
        if (!work.some(done => done.hash === archive.hash)) {
          work.push(archive);
        }
      }
      const intent = [...others, ...retainedIntent, ...work];
      if (intent.length > MAX_RECEIPT_ARCHIVE_FILES) {
        throw new WorkerError('receipt_capacity', 'Archive deletions for this board are already pending. Retry this collection to finish them before removing more archives.');
      }
      if (!removed.length && !work.length) {
        return 0;
      }
      // Durable intent published with the reference removal; a crash after this
      // point leaves exact recoverable identities, never unreachable files.
      const draft = structuredClone(data);
      if (removed.length) {
        draft.receiptArchives = (data.receiptArchives ?? []).filter(archive => !removed.some(r => r.hash === archive.hash));
      }
      if (intent.length) {
        draft.receiptArchiveDeletes = intent;
      } else {
        delete draft.receiptArchiveDeletes;
      }
      await this.commit(draft);
      if (!work.length) {
        return 0;
      }
      // Verified, scoped unlink of exactly the unreferenced identities.
      const outcome = await completeArchiveDeletions(folder, work);
      const left = [...others, ...retainedIntent, ...outcome.remaining];
      const final = structuredClone(this.requireOpen());
      if (left.length) {
        final.receiptArchiveDeletes = left;
      } else {
        delete final.receiptArchiveDeletes;
      }
      await this.commit(final);
      if (outcome.remaining.length) {
        throw new WorkerError('receipt_unavailable', `Receipt archive cleanup could not finish ${outcome.remaining.length} pending deletion(s) in ${folder}. The immutable intent was kept; retry this collection after restoring access. ${outcome.diagnostics.join(' ')}`, true);
      }
      return outcome.deleted.length;
    });
  }
  async withReferences<T>(action: (uris: Set<string>) => Promise<T>): Promise<T> {
    return this.mutex.run(async () => action(this.retainedUris()));
  }
  retainedUris(): Set<string> {
    const data = this.requireOpen(); const uris = new Set<string>();
    const reportRefs = (task: Pick<BoardTask, 'validations' | 'validationHistory'>): Ref[] =>
      [...task.validations, ...archivedValidations(task)].flatMap(v => v.resultRef ? [v.resultRef] : []);
    for (const task of data.tasks) {
      for (const ref of [...task.candidates, ...task.agreedContracts, ...reportRefs(task)]) {
        uris.add(ref.uri);
      }
    }
    for (const receipt of Object.values(data.requests)) {
      const task = taskSchema.safeParse(receipt.result);
      if (task.success) {
        for (const ref of [...task.data.candidates, ...task.data.agreedContracts, ...reportRefs(task.data)]) {
          uris.add(ref.uri);
        }
      }
    }
    return uris;
  }
  /** Atomic, explicit coordinator setup; never inference or task planning. */
  async assignStartup(ownerId: string, input: { requestId: string; teamId: string; taskId: string; workerId: string; teamRevision: number; taskRevision: number }, guard?: () => void): Promise<BoardTask> {
    const actor = boardActor.parse({ kind: 'coordinator', ownerId });
    return this.mutate(actor, 'assignStartup', 'task:' + input.taskId, input,
      data => {
        const team = this.findTeam(data, input.teamId);
        if (team.coordinatorOwnerId !== ownerId) {
          throw new WorkerError('forbidden', 'Startup team belongs to another coordinator.');
        }
        this.requireEligibleMember(team, input.workerId);
      }, data => {
        const team = this.findTeam(data, input.teamId); const task = this.findTask(data, input.taskId);
        if (task.teamId !== team.id || team.revision !== input.teamRevision || task.revision !== input.taskRevision) {
          throw new WorkerError('revision_conflict', 'Startup team/task changed. Inspect setup; the original request remains stopped.');
        }
        if (task.state !== 'ready' || (task.assigneeWorkerId && task.assigneeWorkerId !== input.workerId)
          || this.busyTask(data, input.workerId)) {
          throw new WorkerError('assignment_conflict', 'Startup requires a ready, unassigned task and an unoccupied worker.');
        }
        if (!team.memberWorkerIds.includes(input.workerId)) {
          if (team.memberWorkerIds.length >= limits.members) {
            throw new WorkerError('capacity_exceeded', 'Team member limit reached.');
          }
          team.memberWorkerIds.push(input.workerId); team.revision++; team.updatedAt = new Date().toISOString();
          this.pushHistory(team.history, actor, { revision: team.revision, reason: 'isolated startup membership' });
        }
        task.assigneeWorkerId = input.workerId; task.revision++; task.updatedAt = new Date().toISOString();
        this.pushHistory(task.history, actor, { revision: task.revision, reason: 'isolated startup assignment' });
        return task;
      }, taskSchema, guard);
  }
  async createTeam(actor: BoardActor, input: TeamCreateInput): Promise<Team> {
    const trusted = boardActor.parse(actor);
    const parsed = teamCreateInput.parse(input);
    const owner = requireCoordinator(trusted);
    return this.mutate(trusted, 'createTeam', 'board', parsed,
      () => {
        requireCoordinator(trusted);
      },
      data => {
        if (data.teams.length >= limits.teams) {
          throw new WorkerError('capacity_exceeded', `The board already holds ${limits.teams} teams.`);
        }
        const now = new Date().toISOString();
        const team: Team = {
          id: randomUUID().replace(/-/g, ''),
          name: parsed.name,
          description: parsed.description,
          workspaceRoot: this.root,
          coordinatorOwnerId: owner,
          memberWorkerIds: [],
          revision: 0,
          createdAt: now,
          updatedAt: now,
          history: emptyHistory()
        };
        this.pushHistory(team.history, trusted, { revision: 0, reason: 'created' });
        data.teams.push(team);
        return team;
      },
      teamSchema);
  }

  async updateTeam(actor: BoardActor, input: TeamUpdateInput): Promise<Team> {
    const trusted = boardActor.parse(actor);
    const parsed = teamUpdateInput.parse(input);
    const owner = requireCoordinator(trusted);
    const authorize = (data: BoardData): void => {
      if (this.findTeam(data, parsed.teamId).coordinatorOwnerId !== owner) {
        throw new WorkerError('forbidden', `Team ${parsed.teamId} belongs to a different coordinator.`);
      }
    };
    return this.mutate(trusted, 'updateTeam', `team:${parsed.teamId}`, parsed,
      authorize,
      data => {
        authorize(data);
        const team = this.findTeam(data, parsed.teamId);
        if (team.revision !== parsed.expectedRevision) {
          throw new WorkerError('revision_conflict', `Team ${team.id} is at revision ${team.revision}; expected ${parsed.expectedRevision}.`);
        }
        const add = parsed.addMembers ?? [];
        const remove = parsed.removeMembers ?? [];
        if (new Set(add).size !== add.length || new Set(remove).size !== remove.length) {
          throw new WorkerError('invalid_arguments', 'Member lists contain duplicates.');
        }
        for (const workerId of add) {
          if (team.memberWorkerIds.includes(workerId)) {
            throw new WorkerError('conflict', `Worker ${workerId} is already a member of team ${team.id}.`);
          }
          this.requireEligibleMember(team, workerId);
        }
        for (const workerId of remove) {
          if (!team.memberWorkerIds.includes(workerId)) {
            throw new WorkerError('not_found', `Worker ${workerId} is not a member of team ${team.id}.`);
          }
          const busy = this.busyTask(data, workerId, team.id);
          if (busy) {
            throw new WorkerError('member_busy', `Worker ${workerId} still holds an active assignment on task ${busy.id} in team ${team.id}.`);
          }
        }
        if (team.memberWorkerIds.length + add.length - remove.length > limits.members) {
          throw new WorkerError('capacity_exceeded', `A team can hold at most ${limits.members} members.`);
        }
        team.memberWorkerIds = [...team.memberWorkerIds.filter(id => !remove.includes(id)), ...add];
        if (parsed.name !== undefined) {
          team.name = parsed.name;
        }
        if (parsed.description !== undefined) {
          team.description = parsed.description;
        }
        team.revision++;
        team.updatedAt = new Date().toISOString();
        const parts: string[] = [];
        if (parsed.name !== undefined) {
          parts.push('name');
        }
        if (parsed.description !== undefined) {
          parts.push('description');
        }
        if (add.length) {
          parts.push(`+${add.length} members`);
        }
        if (remove.length) {
          parts.push(`-${remove.length} members`);
        }
        this.pushHistory(team.history, trusted, { revision: team.revision, reason: parts.length ? parts.join(', ') : 'no-op update' });
        return team;
      },
      teamSchema);
  }

  /** A worker owns a task only when it is the explicit current assignee; unassigned tasks are not editable by members. */
  private workerOwnsTask(task: BoardTask, _team: Team, workerId: string): boolean {
    return task.assigneeWorkerId === workerId;
  }

  /** Current live authorization a worker must still satisfy on every update, including idempotent replays. */
  private authorizeWorkerTask(_data: BoardData, team: Team, task: BoardTask, workerId: string): void {
    if (!team.memberWorkerIds.includes(workerId)) {
      throw new WorkerError('forbidden', `Worker ${workerId} is not a member of team ${team.id}.`);
    }
    this.requireEligibleMember(team, workerId);
    if (!this.workerOwnsTask(task, team, workerId)) {
      throw new WorkerError('forbidden', `Worker ${workerId} does not currently hold task ${task.id}.`);
    }
  }

  /** Explicit transition table; the worker's subset is a strict subset of the coordinator's. */
  private assertTransition(task: BoardTask, to: TaskState, actor: BoardActor): void {
    if (task.state === to && !isTerminalState(task.state)) {
      return;
    }
    if (!TASK_TRANSITIONS[task.state].includes(to)) {
      throw new WorkerError('transition_invalid', `Cannot move task ${task.id} from ${task.state} to ${to}.`);
    }
    if (actor.kind === 'worker') {
      if (!WORKER_TRANSITIONS[task.state].includes(to)) {
        throw new WorkerError('transition_invalid', `Workers cannot move a task from ${task.state} to ${to}.`);
      }
      if (to !== 'failed' && task.assigneeWorkerId !== actor.workerId) {
        throw new WorkerError('transition_invalid', `Worker ${actor.workerId} is not the assignee of task ${task.id}.`);
      }
    }
  }

  /** A verdict must reference an existing exact artifactId+candidateVersion; resultRef metadata is immutable when reused. */
  private assertValidation(_data: BoardData, task: BoardTask, candidateVersion: number, artifactId: string, resultRef?: Ref): void {
    if (!task.candidates.some(ref => ref.id === artifactId && ref.version === candidateVersion)) {
      throw new WorkerError('validation_invalid', `Task ${task.id} has no candidate artifact ${artifactId} v${candidateVersion}.`);
    }
    // Archived verdicts are immutable audit history too, so a resultRef they
    // already name can never be re-bound (and a live one can never be rebound to
    // a uri/label an archived verdict disproves).
    const existing = resultRef
      ? [...task.validations, ...archivedValidations(task)].find(ref => ref.resultRef?.id === resultRef.id && ref.resultRef?.version === resultRef.version)
      : undefined;
    if (existing?.resultRef && resultRef && (
      existing.resultRef.uri !== resultRef.uri
      || existing.resultRef.label !== resultRef.label
    )) {
      throw new WorkerError('validation_invalid', `The resultRef of validation ${artifactId} v${candidateVersion} is immutable.`);
    }
  }

  /** Acceptance gate: validating, candidates present, readiness clean, and a PASSED verdict for the LATEST version of every artifact. */
  private assertAcceptable(data: BoardData, task: BoardTask): void {
    if (task.state !== 'validating') {
      throw new WorkerError('transition_invalid', `Task ${task.id} can only be accepted from validating.`);
    }
    if (task.candidates.length === 0) {
      throw new WorkerError('acceptance_invalid', `Task ${task.id} has no submitted candidates to accept.`);
    }
    const view = this.toTaskView(data, task);
    if (!view.readiness.ready) {
      const reasons = [
        ...view.readiness.unmetDependencies.map(dep => `${dep.kind}:${dep.taskId} (${dep.reason})`),
        ...view.readiness.blockers.map(blocker => `blocker: ${blocker}`)
      ];
      throw new WorkerError('acceptance_invalid', `Task ${task.id} is not ready for acceptance: ${reasons.join('; ')}.`);
    }
    for (const { id: artifactId, version } of activeCandidateRefs(task)) {
      if ([...task.validations].reverse().find(ref => ref.artifactId === artifactId && ref.candidateVersion === version)?.outcome !== 'passed') {
        throw new WorkerError('acceptance_invalid', `Task ${task.id} has no passed verdict for the latest candidate ${artifactId} v${version}; stale or failed verdicts do not count.`);
      }
    }
  }

  /**
   * Moves the ACTIVE verdicts into the durable audit trail before a rework
   * transition clears them. They keep their original insertion order (never a
   * caller timestamp sort), a byte-identical archived repeat is a no-op, and an
   * archive that would exceed its bound refuses the WHOLE mutation before the
   * draft (and therefore the receipt) is touched - no verdict is evicted.
   */
  private archiveActiveValidations(task: BoardTask): void {
    const active = task.validations;
    if (active.length === 0) {
      return;
    }
    const archived = [...archivedValidations(task)];
    const seen = new Set(archived.map(entry => digest(entry)));
    for (const entry of active) {
      const key = digest(entry);
      if (!seen.has(key)) {
        seen.add(key);
        archived.push(entry);
      }
    }
    if (archived.length !== (task.validationHistory?.length ?? 0)) {
      if (archived.length > limits.validationHistory) {
        throw new WorkerError('capacity_exceeded', `Task ${task.id} already retains ${task.validationHistory?.length ?? 0} archived validations (bound ${limits.validationHistory}) and this rework would archive ${active.length} more, needing ${archived.length}. No verdict is evicted and no state or receipt changed; re-verify the recorded evidence again under the active bound (${limits.validations}) and keep the audit trail intact, or start a new task whose evidence this task does not need to retain.`);
      }
      task.validationHistory = archived;
    }
    task.validations = [];
  }

  /** Stored history must never omit identities, branch or cycle. */
  private assertCandidateSupersessions(task: BoardTask): void {
    const links = task.candidateSupersessions ?? [];
    const edges = new Map<string, string>();
    const key = (ref: Ref): string => JSON.stringify([ref.id, ref.version, ref.uri]);
    for (const link of links) {
      if (link.previous.id === link.replacement.id
        || ![link.previous, link.replacement].every(ref => task.candidates.some(candidate => sameCandidateRef(candidate, ref)))
        || edges.has(key(link.previous))) {
        throw new WorkerError('candidate_supersession_invalid', 'Supersession requires two distinct recorded candidate identities and one replacement per exact previous ref.');
      }
      edges.set(key(link.previous), key(link.replacement));
    }
    for (const start of edges.keys()) {
      const visited = new Set<string>();
      let current: string | undefined = start;
      while (current !== undefined) {
        if (visited.has(current)) {
          throw new WorkerError('candidate_supersession_invalid', 'Candidate supersession cannot contain a cycle.');
        }
        visited.add(current); current = edges.get(current);
      }
    }
  }

  /** Immutable, versioned ref list updates: same id/version must be an exact no-op; versions advance per id. */
  private applyRefList(task: BoardTask, label: 'candidates' | 'agreedContracts', refs: Ref[]): void {
    if (refs.length === 0) {
      return;
    }
    if (refs.length > limits.contracts) {
      throw new WorkerError('capacity_exceeded', `A task can hold at most ${limits.contracts} ${label}.`);
    }
    const existing = task[label];
    const incoming = refs.map(ref => ({ ...ref }));
    if (existing.length + new Set(incoming.filter(ref => !existing.some(x => x.id === ref.id && x.version === ref.version)).map(ref => JSON.stringify([ref.id, ref.version]))).size > (label === 'candidates' ? limits.candidates : limits.contracts)) {
      throw new WorkerError('capacity_exceeded', `A task can hold at most ${label === 'candidates' ? limits.candidates : limits.contracts} ${label}.`);
    }
    for (const ref of incoming) {
      const match = existing.find(candidate => candidate.id === ref.id && candidate.version === ref.version);
      if (match) {
        if (match.uri !== ref.uri || match.label !== ref.label) {
          throw new WorkerError('ref_conflict', `${label[0].toUpperCase()}${label.slice(1)} ${ref.id} v${ref.version} already has a different uri.`);
        }
        continue;
      }
      const sameId = existing.filter(candidate => candidate.id === ref.id);
      if (sameId.length > 0 && ref.version <= Math.max(...sameId.map(candidate => candidate.version))) {
        throw new WorkerError('ref_conflict', `New ${label} ${ref.id} versions must advance beyond v${Math.max(...sameId.map(candidate => candidate.version))}.`);
      }
      existing.push(ref);
    }
  }

  /** Contract agreement is independent of producer state; removal never invalidates an active consumer's dependency. */
  private applyContracts(data: BoardData, task: BoardTask, changes: { add?: Ref[]; remove?: { id: string; version: number }[] }): void {
    const add = changes.add ?? [];
    const remove = changes.remove ?? [];
    if (add.length > limits.contracts) {
      throw new WorkerError('capacity_exceeded', `A task can hold at most ${limits.contracts} agreed contracts.`);
    }
    for (const key of remove) {
      if (!task.agreedContracts.some(ref => ref.id === key.id && ref.version === key.version)) {
        throw new WorkerError('not_found', `Task ${task.id} has no agreed contract ${key.id} v${key.version}.`);
      }
    }
    const removeKeys = new Set(remove.map(key => `${key.id}:${key.version}`));
    const keep = task.agreedContracts.filter(ref => !removeKeys.has(`${ref.id}:${ref.version}`));
    for (const key of remove) {
      for (const consumer of data.tasks) {
        const depends = consumer.dependencies.some(dep => dep.taskId === task.id && dep.kind === 'contract');
        const active = !['ready', 'failed', 'cancelled'].includes(consumer.state);
        if (depends && active) {
          throw new WorkerError('contract_in_use', `Contract ${key.id} v${key.version} is still used by active task ${consumer.id}; it cannot be removed.`);
        }
      }
    }
    task.agreedContracts = keep;
    this.applyRefList(task, 'agreedContracts', add);
  }

  /** Starting (ready->in_progress) and submitting (in_progress->submitted) are gated on the derived readiness, blockers included. */
  private assertStartTransition(data: BoardData, task: BoardTask, to: TaskState): void {
    // Same-state updates are not a start/submit action, so the readiness gate must not run
    // against just-applied blockers/candidates; true starts and submissions are still gated.
    if (task.state === to && !isTerminalState(task.state)) {
      return;
    }
    if (to !== 'in_progress' && to !== 'submitted') {
      return;
    }
    const view = this.toTaskView(data, task);
    if (!view.readiness.ready) {
      const reasons = [
        ...view.readiness.unmetDependencies.map(dep => `${dep.kind}:${dep.taskId} (${dep.reason})`),
        ...view.readiness.blockers.map(blocker => `blocker: ${blocker}`)
      ];
      throw new WorkerError('transition_blocked', `Task ${task.id} is not ready to ${to === 'submitted' ? 'submit' : 'start'}: ${reasons.join('; ')}.`);
    }
    if (to === 'submitted' && task.candidates.length === 0) {
      throw new WorkerError('transition_blocked', `Task ${task.id} has no candidate artifacts to submit.`);
    }
  }

  async updateTask(actor: BoardActor, input: unknown, authorize?: () => void): Promise<BoardTask> {
    const trusted = boardActor.parse(actor);
    const isCoordinator = trusted.kind === 'coordinator';
    const parsed: CoordinatorTaskUpdateInput = isCoordinator
      ? coordinatorTaskUpdateInput.parse(input)
      : workerTaskUpdateInput.parse(input);
    const owner = trusted.kind === 'coordinator' ? trusted.ownerId : trusted.workerId;
    return this.mutate(trusted, 'updateTask', `task:${parsed.taskId}`, parsed,
      data => {
        const team = this.findTeam(data, this.findTask(data, parsed.taskId).teamId);
        if (isCoordinator) {
          if (team.coordinatorOwnerId !== owner) {
            throw new WorkerError('forbidden', `Team ${team.id} belongs to a different coordinator.`);
          }
        } else {
          this.authorizeWorkerTask(data, team, this.findTask(data, parsed.taskId), owner);
        }
        authorize?.();
      },
      data => {
        const team = this.findTeam(data, this.findTask(data, parsed.taskId).teamId);
        const task = this.findTask(data, parsed.taskId);
        if (task.revision !== parsed.expectedRevision) {
          throw new WorkerError('revision_conflict', `Task ${task.id} is at revision ${task.revision}; expected ${parsed.expectedRevision}.`);
        }
        const prev = task.state;
        const prevAssignee = task.assigneeWorkerId;
        if (task.state === 'accepted') {
          throw new WorkerError('terminal', `Task ${task.id} is accepted and immutable.`);
        }
        if (task.state === 'cancelled') {
          throw new WorkerError('terminal', `Task ${task.id} is cancelled and immutable.`);
        }
        if (parsed.progress !== undefined) {
          task.progress = parsed.progress;
        }
        if (parsed.blockers !== undefined) {
          task.blockers = parsed.blockers;
        }
        const canEditStructure = task.state === 'ready' || task.state === 'failed';
        const canEditText = task.state === 'ready' || task.state === 'in_progress' || task.state === 'submitted' || task.state === 'validating' || task.state === 'failed';
        if (parsed.acceptanceCriteria !== undefined) {
          if (!canEditStructure) {
            throw new WorkerError('transition_invalid', `Task ${task.id} acceptance criteria can only change while ready or failed.`);
          }
          task.acceptanceCriteria = parsed.acceptanceCriteria;
        }
        if (parsed.dependencies !== undefined) {
          if (!canEditStructure) {
            throw new WorkerError('transition_invalid', `Task ${task.id} dependencies can only change while ready or failed.`);
          }
          task.dependencies = parsed.dependencies;
        }
        if (parsed.assigneeWorkerId !== undefined) {
          if (task.assigneeWorkerId === parsed.assigneeWorkerId) {
            // exact no-op
          } else {
            if (!canEditStructure) {
              throw new WorkerError('transition_invalid', `Task ${task.id} assignment can only change while ready or failed.`);
            }
            if (parsed.assigneeWorkerId !== null) {
              this.requireEligibleMember(team, parsed.assigneeWorkerId);
              if (!team.memberWorkerIds.includes(parsed.assigneeWorkerId)) {
                throw new WorkerError('member_invalid', `Worker ${parsed.assigneeWorkerId} is not a member of team ${team.id}.`);
              }
              if (this.busyTask(data, parsed.assigneeWorkerId)) {
                throw new WorkerError('assignment_conflict', `Worker ${parsed.assigneeWorkerId} still holds an active assignment.`);
              }
            }
            task.assigneeWorkerId = parsed.assigneeWorkerId;
          }
        }
        if (!canEditText) {
          throw new WorkerError('transition_invalid', `Task ${task.id} title and description can only change while non-terminal.`);
        }
        if (parsed.title !== undefined) {
          task.title = parsed.title;
        }
        if (parsed.description !== undefined) {
          task.description = parsed.description;
        }
        if (parsed.candidates !== undefined) {
          const to = parsed.state;
          const candidateStateOk = task.state === 'ready' || task.state === 'in_progress'
            || (task.state === 'submitted' && to === 'submitted');
          if (isCoordinator) {
            if (task.state === 'validating') {
              throw new WorkerError('transition_invalid', `Candidates can no longer change while ${task.state}.`);
            }
          } else if (!candidateStateOk) {
            throw new WorkerError('transition_invalid', `Worker candidates can only be set while ready/in_progress or on the submission update.`);
          }
          this.applyRefList(task, 'candidates', parsed.candidates);
        }
        if (parsed.supersedeCandidates?.length) {
          if (!isCoordinator || !['in_progress', 'submitted', 'validating'].includes(task.state)) {
            throw new WorkerError('transition_invalid', 'Only the coordinator may supersede candidates during implementation or review.');
          }
          for (const link of parsed.supersedeCandidates) {
            if (task.candidateSupersessions?.some(prior => sameCandidateRef(prior.previous, link.previous) && sameCandidateRef(prior.replacement, link.replacement))) {
              continue;
            }
            const active = activeCandidateRefs(task);
            if (!active.some(ref => sameCandidateRef(ref, link.previous)) || !active.some(ref => sameCandidateRef(ref, link.replacement))) {
              throw new WorkerError('candidate_supersession_invalid', 'Both previous and replacement must be exact active latest candidate refs.');
            }
            task.candidateSupersessions ??= [];
            if (task.candidateSupersessions.length >= limits.candidates) {
              throw new WorkerError('capacity_exceeded', 'Candidate supersession history is full.');
            }
            task.candidateSupersessions.push(structuredClone(link));
            this.assertCandidateSupersessions(task);
          }
        }
        if (isCoordinator && parsed.agreedContracts) {
          this.applyContracts(data, task, parsed.agreedContracts);
        }
        if (parsed.validations !== undefined) {
          if (!isCoordinator) {
            throw new WorkerError('forbidden', 'Only the coordinator records validation verdicts.');
          }
          if (task.state !== 'validating') {
            throw new WorkerError('validation_invalid', `Validations can only be recorded while the task is validating.`);
          }
          const additions = parsed.validations.map(v => structuredClone(v));
          const capacity = limits.validations - task.validations.length;
          const dedup = new Map(additions.map(v => [digest(v), v]));
          for (const v of dedup.values()) {
            this.assertValidation(data, task, v.candidateVersion, v.artifactId, v.resultRef);
          }
          const fresh = [...dedup.values()].filter(v => !task.validations.some(x => digest(x) === digest(v)));
          if (fresh.length > capacity) {
            throw new WorkerError('capacity_exceeded', `A task can hold at most ${limits.validations} validations.`);
          }
          for (const v of fresh) {
            task.validations.push(v);
          }
        }
        let to: TaskState | undefined;
        if (parsed.state !== undefined) {
          to = parsed.state;
          this.assertTransition(task, to, trusted);
          this.assertStartTransition(data, task, to);
          if (to === 'accepted') {
            this.assertAcceptable(data, task);
          }
          if (to === 'validating' && task.candidates.length === 0) {
            throw new WorkerError('transition_invalid', `Task ${task.id} needs at least one submitted candidate before validating.`);
          }
          if (to === 'in_progress' && prev !== 'ready') {
            this.archiveActiveValidations(task);
          }
          if (to === 'ready') {
            this.archiveActiveValidations(task);
          }
          task.state = to;
          if (activeTaskStates.includes(task.state) && task.assigneeWorkerId) {
            this.requireEligibleMember(team, task.assigneeWorkerId);
          }
        }
        const parts: string[] = [];
        if (to !== undefined && to !== prev) {
          const label = prev === 'ready' && to === 'in_progress' ? 'started'
            : prev === 'in_progress' && to === 'submitted' ? 'submitted'
              : prev === 'submitted' && to === 'validating' ? 'validating'
                : prev === 'validating' && to === 'accepted' ? 'accepted'
                  : `${prev}->${to}`;
          parts.push(label);
        }
        if (parsed.title !== undefined) {
          parts.push('title');
        }
        if (parsed.description !== undefined) {
          parts.push('description');
        }
        if (parsed.acceptanceCriteria !== undefined) {
          parts.push('criteria');
        }
        if (parsed.dependencies !== undefined) {
          parts.push('dependencies');
        }
        if (parsed.assigneeWorkerId !== undefined && parsed.assigneeWorkerId !== prevAssignee) {
          parts.push('assignment');
        }
        if (parsed.candidates !== undefined) {
          parts.push('candidates');
        }
        if (parsed.supersedeCandidates?.length) {
          parts.push('candidate supersession');
        }
        if (isCoordinator && parsed.agreedContracts) {
          parts.push('contracts');
        }
        if (parsed.validations !== undefined) {
          parts.push('validations');
        }
        if (parsed.progress !== undefined) {
          parts.push('progress');
        }
        if (parsed.blockers !== undefined) {
          parts.push('blockers');
        }
        const reason = parsed.reason ?? (parts.length ? parts.join(', ') : 'no-op update');
        task.revision++;
        task.updatedAt = new Date().toISOString();
        this.pushHistory(task.history, trusted, {
          revision: task.revision,
          reason,
          from: to !== undefined ? prev : undefined,
          to: to !== undefined ? to : undefined
        });
        return task;
      },
      taskSchema,
      authorize);
  }

  async createTask(actor: BoardActor, input: unknown): Promise<BoardTask> {
    const trusted = boardActor.parse(actor);
    const parsed = taskCreateInput.parse(input);
    const owner = requireCoordinator(trusted);
    return this.mutate(trusted, 'createTask', `team:${parsed.teamId}`, parsed,
      data => {
        const team = this.findTeam(data, parsed.teamId);
        if (team.coordinatorOwnerId !== owner) {
          throw new WorkerError('forbidden', `Team ${parsed.teamId} belongs to a different coordinator.`);
        }
      },
      data => {
        if (data.tasks.length >= limits.tasks) {
          throw new WorkerError('capacity_exceeded', `The board already holds ${limits.tasks} tasks.`);
        }
        const team = this.findTeam(data, parsed.teamId);
        const assignee = parsed.assigneeWorkerId ?? null;
        if (assignee) {
          this.requireEligibleMember(team, assignee);
          if (!team.memberWorkerIds.includes(assignee)) {
            throw new WorkerError('member_invalid', `Worker ${assignee} is not a member of team ${team.id}.`);
          }
          const busy = this.busyTask(data, assignee);
          if (busy) {
            throw new WorkerError('assignment_conflict', `Worker ${assignee} still holds active assignment on task ${busy.id}.`);
          }
        }
        const now = new Date().toISOString();
        const task: BoardTask = {
          id: randomUUID().replace(/-/g, ''),
          teamId: team.id,
          title: parsed.title,
          description: parsed.description,
          acceptanceCriteria: parsed.acceptanceCriteria ?? [],
          dependencies: parsed.dependencies ?? [],
          assigneeWorkerId: assignee,
          progress: '',
          blockers: [],
          state: 'ready',
          candidates: [],
          agreedContracts: [],
          validations: [],
          revision: 0,
          createdAt: now,
          updatedAt: now,
          history: emptyHistory()
        };
        this.pushHistory(task.history, trusted, { revision: 0, reason: 'created' });
        data.tasks.push(task);
        return task;
      },
      taskSchema);
  }

  /** Derived readiness: contract deps need agreed contracts on the producer; artifact deps need acceptance plus candidates. */
  private toTaskView(data: BoardData, task: BoardTask): TaskView {
    const unmet: UnmetDependency[] = [];
    for (const dependency of task.dependencies) {
      const producer = data.tasks.find(candidate => candidate.id === dependency.taskId);
      if (!producer) {
        unmet.push({ taskId: dependency.taskId, kind: dependency.kind, reason: 'missing task' });
        continue;
      }
      if (dependency.kind === 'contract') {
        if (producer.agreedContracts.length === 0) {
          unmet.push({ taskId: dependency.taskId, kind: dependency.kind, reason: 'producer has no agreed contracts' });
        }
      } else if (producer.state !== 'accepted' || producer.candidates.length === 0) {
        unmet.push({ taskId: dependency.taskId, kind: dependency.kind, reason: 'producer is not accepted with candidate artifacts' });
      }
    }
    const blockers = [...task.blockers];
    return {
      ...structuredClone(task),
      readiness: { ready: unmet.length === 0 && blockers.length === 0, unmetDependencies: unmet, blockers }
    };
  }

  /**
   * Durable owner resolution for one manual deletion route. Exactly two proofs
   * are accepted: the live team record (a fresh deletion is authorized against
   * it), or the EXACT deletion acknowledgment whose stored request key equals
   * `digest(['coordinator', receipt.coordinatorOwnerId, requestId])` and whose
   * kind/id/teamId match the request (an exact retry). No create/update/other
   * historical receipt can ever authorize a deletion, so a stale receipt cannot
   * be turned into delete authority by guessing a request id.
   *
   * Host-only: it carries no actor, returns no message text, and is not part of
   * BoardPort, so no MCP or worker catalog can reach it.
   */
  deletionContext(input: { kind: 'task' | 'team'; teamId: string; requestId: string; taskId?: string }): { ownerId: string; replay: boolean } | undefined {
    const data = this.requireOpen();
    const target = input.kind === 'task' ? input.taskId : input.teamId;
    if (!target) {
      return undefined;
    }
    for (const [key, record] of Object.entries(data.requests)) {
      const parsed = deletionReceipt.safeParse(record.result);
      if (!parsed.success || parsed.data.id !== target) {
        continue;
      }
      if (parsed.data.kind !== (input.kind === 'task' ? 'task_deleted' : 'team_deleted')) {
        continue;
      }
      if (parsed.data.kind === 'task_deleted' && parsed.data.teamId !== input.teamId) {
        continue;
      }
      if (key === digest(['coordinator', parsed.data.coordinatorOwnerId, input.requestId])) {
        return { ownerId: parsed.data.coordinatorOwnerId, replay: true };
      }
    }
    const team = data.teams.find(candidate => candidate.id === input.teamId);
    return team ? { ownerId: team.coordinatorOwnerId, replay: false } : undefined;
  }

  /**
   * Proves that one recorded result is the exact deletion acknowledgment this
   * request claims. Actor, resource, kind and team must all match; anything else
   * (including a create/update receipt reused under the same request id) is
   * refused before the fingerprinted replay is answered.
   */
  private assertDeletionReplay(result: unknown, expected: { kind: 'task_deleted'; id: string; teamId: string } | { kind: 'team_deleted'; id: string }, owner: string): void {
    const parsed = deletionReceipt.safeParse(result);
    if (!parsed.success || parsed.data.kind !== expected.kind || parsed.data.id !== expected.id
      || parsed.data.coordinatorOwnerId !== owner) {
      throw new WorkerError('forbidden', 'This request id does not record this deletion for this coordinator.');
    }
    if (parsed.data.kind === 'task_deleted' && (expected.kind !== 'task_deleted' || parsed.data.teamId !== expected.teamId)) {
      throw new WorkerError('forbidden', 'This request id does not record this deletion for this team.');
    }
  }

  /** Fresh-or-replay guard for a deletion; the live record is never required to answer an exact retry. */
  private authorizeDeletion(data: BoardData, expected: { kind: 'task_deleted'; id: string; teamId: string } | { kind: 'team_deleted'; id: string }, owner: string, requestId: string): void {
    const recorded = data.requests[digest(['coordinator', owner, requestId])];
    if (recorded !== undefined) {
      this.assertDeletionReplay(recorded.result, expected, owner);
      return;
    }
    const team = data.teams.find(candidate => candidate.id === (expected.kind === 'team_deleted' ? expected.id : expected.teamId));
    if (!team) {
      throw new WorkerError('not_found', `Team ${expected.kind === 'team_deleted' ? expected.id : expected.teamId} was not found on this board.`);
    }
    if (team.coordinatorOwnerId !== owner) {
      throw new WorkerError('forbidden', `Team ${team.id} belongs to a different coordinator.`);
    }
    if (expected.kind === 'task_deleted') {
      const task = data.tasks.find(candidate => candidate.id === expected.id);
      if (!task || task.teamId !== team.id) {
        throw new WorkerError('not_found', `Task ${expected.id} is not in team ${team.id}.`);
      }
    }
  }

  /**
   * Manual HARD deletion of ONE task record, authorized only by the owning
   * coordinator. The record is physically removed from the board array: no
   * lifecycle transition, no implicit accept/cancel, no worker change, no pin
   * release and no evidence/runner/integration cleanup happens here. EVERY task
   * state is deletable - live execution is the runtime's fence, never a board
   * state check - and the only board-level refusal left is a remaining
   * dependent task.
   */
  async deleteTask(actor: BoardActor, input: unknown, authorize?: () => void): Promise<TaskDeletedReceipt> {
    const trusted = boardActor.parse(actor);
    const parsed = taskDeleteInput.parse(input);
    const owner = requireCoordinator(trusted);
    const expected = { kind: 'task_deleted' as const, id: parsed.taskId, teamId: parsed.teamId };
    return this.mutate(trusted, 'deleteTask', `task:${parsed.taskId}`, parsed,
      data => this.authorizeDeletion(data, expected, owner, parsed.requestId),
      data => {
        const team = this.findTeam(data, parsed.teamId);
        const index = data.tasks.findIndex(candidate => candidate.id === parsed.taskId);
        if (index < 0) {
          throw new WorkerError('not_found', `Task ${parsed.taskId} was not found on this board.`);
        }
        const task = data.tasks[index];
        if (task.teamId !== team.id) {
          throw new WorkerError('not_found', `Task ${parsed.taskId} is not in team ${team.id}.`);
        }
        if (task.revision !== parsed.expectedRevision) {
          throw new WorkerError('revision_conflict', `Task ${task.id} is at revision ${task.revision}; expected ${parsed.expectedRevision}.`);
        }
        const dependents = data.tasks.filter(other => other.id !== task.id
          && other.dependencies.some(dependency => dependency.taskId === task.id));
        if (dependents.length) {
          throw new WorkerError('task_has_dependents', `Task ${task.id} ("${previewText(task.title)}") cannot be deleted: ${dependents.length} remaining task(s) depend on it: ${describeRecords(dependents)}. Remove those dependencies first.`);
        }
        const receipt: TaskDeletedReceipt = {
          kind: 'task_deleted', id: task.id, teamId: task.teamId, coordinatorOwnerId: owner, revision: task.revision
        };
        data.tasks.splice(index, 1);
        return receipt;
      },
      taskDeletedReceipt,
      // The caller's trusted cancellation check, re-applied immediately before the
      // rename exactly like every other board mutation: a request aborted while
      // its I/O was paused never publishes, and there is no undo after a commit.
      authorize,
      (_data, recorded) => this.assertDeletionReplay(recorded.result, expected, owner));
  }

  /**
   * Manual HARD deletion of ONE empty team record. A team that still holds any
   * task is refused with the exact ids/titles: deleting the team would otherwise
   * leave tasks that no longer have their team, a state validateGraph rejects.
   */
  async deleteTeam(actor: BoardActor, input: unknown, authorize?: () => void): Promise<TeamDeletedReceipt> {
    const trusted = boardActor.parse(actor);
    const parsed = teamDeleteInput.parse(input);
    const owner = requireCoordinator(trusted);
    const expected = { kind: 'team_deleted' as const, id: parsed.teamId };
    return this.mutate(trusted, 'deleteTeam', `team:${parsed.teamId}`, parsed,
      data => this.authorizeDeletion(data, expected, owner, parsed.requestId),
      data => {
        const index = data.teams.findIndex(candidate => candidate.id === parsed.teamId);
        if (index < 0) {
          throw new WorkerError('not_found', `Team ${parsed.teamId} was not found on this board.`);
        }
        const team = data.teams[index];
        if (team.revision !== parsed.expectedRevision) {
          throw new WorkerError('revision_conflict', `Team ${team.id} is at revision ${team.revision}; expected ${parsed.expectedRevision}.`);
        }
        const tasks = data.tasks.filter(task => task.teamId === team.id);
        if (tasks.length) {
          throw new WorkerError('team_has_tasks', `Team ${team.id} ("${previewText(team.name)}") still has ${tasks.length} task(s): ${describeRecords(tasks)}. Delete those tasks first.`);
        }
        const receipt: TeamDeletedReceipt = {
          kind: 'team_deleted', id: team.id, coordinatorOwnerId: owner, revision: team.revision
        };
        data.teams.splice(index, 1);
        return receipt;
      },
      teamDeletedReceipt,
      authorize,
      (_data, recorded) => this.assertDeletionReplay(recorded.result, expected, owner));
  }

  getTeam(actor: BoardActor, id: string): Team {
    const trusted = boardActor.parse(actor);
    if (typeof id !== 'string' || !id) {
      throw new WorkerError('invalid_arguments', 'Team id is required.');
    }
    const team = this.findTeam(this.requireOpen(), id);
    this.authorizeRead(trusted, team);
    return structuredClone(team);
  }

  getTask(actor: BoardActor, id: string): TaskView {
    const trusted = boardActor.parse(actor);
    if (typeof id !== 'string' || !id) {
      throw new WorkerError('invalid_arguments', 'Task id is required.');
    }
    const data = this.requireOpen();
    const task = this.findTask(data, id);
    this.authorizeRead(trusted, this.findTeam(data, task.teamId));
    return this.toTaskView(data, task);
  }

  listTeams(actor: BoardActor): Team[] {
    const trusted = boardActor.parse(actor);
    const data = this.requireOpen();
    return data.teams.filter(team => {
      try {
        this.authorizeRead(trusted, team);
        return true;
      } catch {
        return false;
      }
    }).map(team => structuredClone(team));
  }

  listTasks(actor: BoardActor, teamId?: string): TaskView[] {
    const trusted = boardActor.parse(actor);
    const data = this.requireOpen();
    if (teamId !== undefined && (typeof teamId !== 'string' || !teamId)) {
      throw new WorkerError('invalid_arguments', 'Team id filter must be a non-empty string.');
    }
    return data.tasks
      .filter(task => teamId === undefined || task.teamId === teamId)
      .filter(task => {
        try {
          this.authorizeRead(trusted, this.findTeam(data, task.teamId));
          return true;
        } catch {
          return false;
        }
      })
      .map(task => this.toTaskView(data, task));
  }

  /** Trusted internal read for the host UI; no actor, no MCP mutation path, cloned records. */
  snapshot(): BoardSnapshot {
    const data = this.requireOpen();
    return {
      workspaceRoot: data.workspaceRoot,
      teams: data.teams.map(team => structuredClone(team)),
      tasks: data.tasks.map(task => this.toTaskView(data, task))
    };
  }
}
