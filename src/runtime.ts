import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { invoke, ToolResult } from './api';
import { BridgeHost, forward } from './bridge';
import { WorkerLifecycle } from './worker-lifecycle';
import { ResourceGovernor, resourceDefaults, storageUsage } from './resource-governor';
import type { ResourceConfig, WorkLane } from './resource-governor';
import { isGovernedTool } from './worker-startup';
import { WorkerEngine, type ExecutionGovernance } from './engine';
import { TaskBoard } from './task-board';
import type { BoardActor, WorkerActor } from './task-board-types';
import { taskDeleteInput, teamDeleteInput } from './task-board-types';

/** Strict kinds a board deletion can name. */
const boardDeletePrepareInput = z.object({
  kind: z.enum(['task', 'team']),
  teamId: z.string().regex(/^[a-f0-9]{32}$/),
  taskId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  // A SEED, not the final request id: the host prefixes the owner's current
  // epoch. 48 characters leave room for that prefix inside the 64-char cap.
  requestId: z.string().min(1).max(48)
}).strict().refine(value => value.kind === 'team' ? value.taskId === undefined : value.taskId !== undefined,
  'A task deletion requires taskId; a team deletion forbids it.');

/** Bounded single-line preview for deletion messages and preparation rows. */
const previewText = (text: string, max = 120): string => text.length > max ? `${text.slice(0, max - 3)}...` : text;
import { integrationDeleteBlockers } from './integration-attempts';
import { mailboxWriteRequired, TeamMailbox, type MailboxMessage } from './team-mailbox';
import { invokeMailbox, isMailboxTool, mailboxStorageReservation, workerMailboxTools } from './mailbox-tools';
import type { MailboxPort } from './mailbox-tools';
import { boardAdmissionLane, boardStorageReservation, invokeBoard, isBoardTool, workerBoardTools } from './task-board-tools';
import type { BoardPort } from './task-board-tools';
import { summarizeBoard } from './task-board-summary';
import type { BoardWorkspaceStatus } from './task-board-summary';
import { digest, Mutex, sessionHeader, SessionStore } from './storage';
import { failure, Provider, Session, SessionHeader, Settings, WorkerError, WorkspaceTools } from './types';
import { FileToolOptions, FileTools } from './workspace-tools';
import { IsolatedViewHost } from './isolated-view-host';
import type { RunnerHostConfig } from './isolated-view-host';
import { integrationReservation, isIntegrationTool, isIsolatedViewTool, isOfflineViewTool } from './isolated-view-tools';
import type { OpenDocument } from './snapshot-content';
import { contains, prepareWorkspaces, registeredWorktrees, rememberWorkspaceRoots, rootMetadata, worktreeRoot, workspaceCatalog, workspaceDirectory } from './workspaces';

export interface RuntimeOptions {
  storage: string; registry: string; roots: string[]; identity: string; provider: Provider;
  settings: () => Settings; files: FileToolOptions;
  onChange: () => void; onError: (message: string) => void;
  /** Opt-in task board gate; absent or false keeps every board surface off. Read on every call. */
  taskBoardEnabled?: () => boolean;
  /**
   * Opt-in durable team mail gate. Absent or false keeps every mailbox surface
   * off: no mailbox storage is opened, no mailbox tool is advertised and every
   * mailbox call fails closed. It can only ever narrow the board (mail also
   * requires taskBoard.enabled), is read on every call, and never affects board
   * records, legacy workers or the separate resource-governance opt-in.
   */
  messagingEnabled?: () => boolean;
  isolatedViewsEnabled?: () => boolean;
  integrationEnabled?: () => boolean;
  /**
   * Live physical-runner configuration for isolated workers. Absent keeps runner
   * execution off exactly as before: no runner storage is created and bound
   * commands stay unavailable. The enabled flag is read on every decision point;
   * capacity/maxQueue are applied when the runner manager is opened.
   */
  runners?: () => RunnerHostConfig;
  /** Check the trusted opt-in flag independently of the resource limits. */
  resourcesEnabled?: () => boolean;
  resources?: () => ResourceConfig;
  /** Internal test seam; never configurable by a checkout or an MCP caller. */
  resourceDirectory?: string;
  /**
   * Internal test seam for the per-user runner material base, forwarded verbatim.
   * Absent keeps the production rule (Windows and an absolute LOCALAPPDATA), and
   * returning undefined keeps the legacy layout, so a fixture never materializes
   * into the real user profile. Never configurable by a checkout or an MCP caller.
   */
  runnerMaterialBase?: () => string | undefined;
  /** Fresh owning-window dirty document enumeration, queried at each capture boundary. */
  openDocuments?: () => OpenDocument[];
  /** All file-backed and associated untitled buffers in the owning window, including clean ones. */
  publicationDocuments?: () => OpenDocument[];
}
interface Local { root: string; roots: string[]; store: SessionStore; engine: WorkerEngine; files: FileTools; host: BridgeHost; board: BoardHost; mailbox: MailboxHost; isolation: IsolatedViewHost; lifecycle: WorkerLifecycle }
const identifier = z.string().regex(/^[a-f0-9]{32}$/);
const changeIdentifier = z.string().uuid();
/**
 * The domain error code carried by a failed tool result, read without throwing so
 * the coordinator mailbox branch can tell an internal `mailbox_write_required`
 * probe answer apart from every real error, which it returns unchanged.
 */
function resultErrorCode(result: ToolResult): string | undefined {
  try {
    const value = JSON.parse(result.content[0].text) as { error?: { code?: unknown } };
    return typeof value.error?.code === 'string' ? value.error.code : undefined;
  } catch {
    return undefined;
  }
}

export function unpack<T>(result: ToolResult): T {
  const value = JSON.parse(result.content[0].text) as T & { error?: { code: string; message: string; retryable?: boolean } };
  if (result.isError || value.error) {
    throw new WorkerError(value.error?.code || 'remote_error', value.error?.message || 'Worker host returned an error.', value.error?.retryable);
  }
  return value;
}
/**
 * Lazy, single-flight board handle for one canonical root. The board lives in
 * the root's own store directory under the same owner lock as the sessions, so
 * it is opened on demand, cached once (concurrent callers share one promise),
 * and closed before the store releases ownership. A malformed board is reported
 * and cached: board calls and the UI keep failing closed while standalone
 * workers keep running from the session store. Recovering a broken board needs
 * an explicit host restart; nothing here repairs or resets board data.
 *
 * It is also the BoardPort the adapters call. Worker membership filtering reads
 * the loaded board synchronously or through the pending open; every call is
 * gated by the live feature flag and by this host closing (not just the broker).
 */
class BoardHost implements BoardPort {
  private board?: TaskBoard;
  private opening?: Promise<TaskBoard>;
  private failure?: string;
  /** Set the instant close() starts, so no new open/read/write can begin retirement. */
  private closing = false;
  private drained?: Promise<void>;

  constructor(
    private readonly directory: string,
    private readonly root: string,
    private readonly worker: (id: string) => Session | undefined,
    private readonly enabled: () => boolean,
    private readonly guard: () => void,
    private readonly ordinaryRequestIds: () => boolean,
    private readonly withStorageWrite: <T>(action: () => Promise<T>) => Promise<T>
  ) {}

  /** Host-stopping / feature-off gate shared by open, reads and the commit guard. */
  private assertUsable(): void {
    if (this.closing) {
      throw new WorkerError('host_stopping', 'The board is closing; the call was not applied.', true);
    }
    if (!this.enabled()) {
      throw new WorkerError('feature_disabled', 'The task board is disabled; enable codexSubagent.taskBoard.enabled in User Settings.');
    }
  }

  /**
   * Guard handed to the board's commit: this host closing is as fatal as the
   * broker stopping, because the root owner lock is released once close drains.
   */
  private commitGuard(): void {
    this.assertUsable();
    this.guard();
  }

  get error(): string | undefined {
    return this.failure;
  }

  async open(): Promise<TaskBoard> {
    this.assertUsable();
    if (!this.opening) {
      const board = new TaskBoard(this.directory, this.root, this.worker, () => this.commitGuard(),
        { ordinaryRequestIds: this.ordinaryRequestIds }, this.withStorageWrite);
      this.opening = board.open().then(() => {
        this.board = board;
        return board;
      }, error => {
        this.failure = `${failure(error).code}: ${failure(error).message}`;
        throw error;
      });
    }
    return this.opening;
  }

  /**
   * Idempotent retirement: refuse new work immediately, then drain the SAME
   * pending open and close that board before the root owner lock is released.
   */
  close(): Promise<void> {
    this.closing = true;
    this.drained ??= (async () => {
      const pending = this.opening;
      const board = pending ? await pending.catch(() => undefined) : this.board;
      this.opening = undefined;
      this.board = undefined;
      await board?.close();
    })();
    return this.drained;
  }

  /**
   * Worker tool filtering needs membership synchronously. Once the board is open
   * this is a raw synchronous read of the real array; before that it resolves
   * through the single-flight open, so an unopened board is never reported as
   * empty. A disabled, failed or closing host rejects instead of answering [].
   */
  listTeams(actor: BoardActor): unknown {
    this.assertUsable();
    if (this.board) {
      return this.board.listTeams(actor);
    }
    return this.open().then(board => board.listTeams(actor));
  }

  async getTeam(actor: BoardActor, id: string): Promise<unknown> {
    return (await this.open()).getTeam(actor, id);
  }

  /**
   * Synchronous live team list from the ACTUAL loaded board, used by durable
   * mail delivery. A missing, failed or closing board throws instead of
   * answering an empty list, so mail never authorizes against a guess.
   */
  teams(actor: BoardActor): { id: string; coordinatorOwnerId: string; memberWorkerIds: string[] }[] {
    this.assertUsable();
    if (!this.board) {
      throw new WorkerError('unavailable', 'The task board has not loaded.');
    }
    return this.board.listTeams(actor);
  }

  /** Synchronous live team record; the domain enforces coordinator/member visibility. */
  team(actor: BoardActor, teamId: string): { coordinatorOwnerId: string; memberWorkerIds: string[] } {
    this.assertUsable();
    if (!this.board) {
      throw new WorkerError('unavailable', 'The task board has not loaded.');
    }
    return this.board.getTeam(actor, teamId);
  }

  /** Synchronous live task routing: the team a task belongs to, authorized for this actor. */
  taskTeam(actor: BoardActor, taskId: string): string {
    this.assertUsable();
    if (!this.board) {
      throw new WorkerError('unavailable', 'The task board has not loaded.');
    }
    return this.board.getTask(actor, taskId).teamId;
  }

  /** Synchronous live authorization used immediately before private publication. */
  assertTeam(ownerId: string, teamId: string, workerId?: string): void {
    this.assertUsable();
    if (!this.board) {
      throw new WorkerError('unavailable', 'The task board has not loaded.');
    }
    const team = this.board.getTeam({ kind: 'coordinator', ownerId }, teamId);
    if (workerId && !team.memberWorkerIds.includes(workerId)) {
      throw new WorkerError('permission_denied', 'This worker is no longer a member of the private view team.');
    }
  }

  async createTeam(actor: BoardActor, input: unknown): Promise<unknown> {
    return (await this.open()).createTeam(actor, input as Parameters<TaskBoard['createTeam']>[1]);
  }

  async updateTeam(actor: BoardActor, input: unknown): Promise<unknown> {
    return (await this.open()).updateTeam(actor, input as Parameters<TaskBoard['updateTeam']>[1]);
  }

  async createTask(actor: BoardActor, input: unknown): Promise<unknown> {
    return (await this.open()).createTask(actor, input);
  }

  async getTask(actor: BoardActor, id: string): Promise<unknown> {
    return (await this.open()).getTask(actor, id);
  }

  async listTasks(actor: BoardActor, teamId?: string): Promise<unknown> {
    return (await this.open()).listTasks(actor, teamId);
  }

  async updateTask(actor: BoardActor, input: unknown, authorize?: () => void): Promise<unknown> {
    return (await this.open()).updateTask(actor, input, authorize);
  }
}

/**
 * Lazy, single-flight mailbox handle for one canonical root.
 *
 * Durable mail lives inside the root's own store directory, under the same
 * owner lock as the sessions and the board, so it is opened on demand, cached
 * once (concurrent callers share one promise) and closed before the store
 * releases ownership. The feature gate is live: a disabled or closing host
 * refuses before any storage is opened, and a failure is reported and cached so
 * mailbox calls keep failing closed while standalone workers and board records
 * stay usable. Nothing here repairs or resets mailbox data.
 *
 * It is also the MailboxPort the adapters call. Every authorization read is a
 * synchronous read of the ACTUAL loaded board - the only identity authority -
 * so live membership, coordinator ownership, worker existence and root sharing
 * are rechecked by the domain on every call. Writes are fenced by the store's
 * durable write path, so their bytes are accounted for the owning root, and the
 * commit guard rechecks the live feature, the host state and cancellation
 * immediately before the domain publishes.
 */
class MailboxHost implements MailboxPort {
  private mailbox?: TeamMailbox;
  private opening?: Promise<TeamMailbox>;
  private failure?: string;
  /** Set the instant close() starts, so no new open/read/write can begin retirement. */
  private closing = false;
  private drained?: Promise<void>;

  constructor(
    private readonly directory: string,
    private readonly board: BoardHost,
    private readonly enabled: () => boolean,
    private readonly guard: () => void,
    private readonly withStorageWrite: <T>(action: () => Promise<T>) => Promise<T>
  ) {}

  /** Host-stopping / feature-off gate shared by open, reads and the commit guard. */
  private assertUsable(): void {
    if (this.closing) {
      throw new WorkerError('host_stopping', 'The mailbox is closing; the call was not applied.', true);
    }
    if (!this.enabled()) {
      throw new WorkerError('feature_disabled', 'Team mail is disabled; enable codexSubagent.taskBoard.messaging.enabled and codexSubagent.taskBoard.enabled in User Settings.');
    }
  }

  /**
   * Guard handed to the mailbox's own commit: this host closing is as fatal as
   * the broker stopping, because the root owner lock is released once close drains.
   */
  private commitGuard(): void {
    this.assertUsable();
    this.guard();
  }

  get error(): string | undefined {
    return this.failure;
  }

  open(): Promise<TeamMailbox> {
    this.assertUsable();
    if (!this.opening) {
      this.opening = (async () => {
        // Authorization reads must come from the loaded board, never a guess.
        await this.board.open();
        const mailbox = new TeamMailbox(this.directory, {
          team: (actor: BoardActor, teamId: string) => {
            this.assertUsable();
            const team = this.board.team(actor, teamId);
            return { coordinatorOwnerId: team.coordinatorOwnerId, memberWorkerIds: [...team.memberWorkerIds] };
          },
          task: (actor: BoardActor, taskId: string) => {
            this.assertUsable();
            return { teamId: this.board.taskTeam(actor, taskId) };
          },
          guard: () => this.commitGuard()
        });
        await mailbox.open();
        this.mailbox = mailbox;
        return mailbox;
      })().catch((error: unknown) => {
        this.failure = `${failure(error).code}: ${failure(error).message}`;
        throw error;
      });
    }
    return this.opening;
  }

  /**
   * Idempotent retirement: refuse new work immediately, then drain the SAME
   * pending open and close that mailbox before the root owner lock is released.
   */
  close(): Promise<void> {
    this.closing = true;
    this.drained ??= (async () => {
      const pending = this.opening;
      const mailbox = pending ? await pending.catch(() => undefined) : this.mailbox;
      this.opening = undefined;
      this.mailbox = undefined;
      await mailbox?.close();
    })();
    return this.drained;
  }

  /** Send: one durable message. The store write fence only covers the mailbox write. */
  async send(actor: BoardActor, input: unknown, guard?: () => void): Promise<unknown> {
    const mailbox = await this.open();
    return this.withStorageWrite(() => mailbox.send(actor, input, () => {
      guard?.();
      this.commitGuard();
    }));
  }

  async list(actor: BoardActor, input: unknown): Promise<unknown> {
    return (await this.open()).list(actor, input);
  }

  async acknowledge(actor: BoardActor, input: unknown, guard?: () => void): Promise<unknown> {
    const mailbox = await this.open();
    return this.withStorageWrite(() => mailbox.acknowledge(actor, input, () => {
      guard?.();
      this.commitGuard();
    }));
  }

  /**
   * The read-only port a coordinator admission probe uses. An exact send replay or
   * an acknowledgement that changes nothing answers exactly as a real call would;
   * anything that would change durable state answers the internal
   * `mailbox_write_required`, which the caller answers by re-running the identical
   * arguments through the normal, fenced port. It deliberately never takes the
   * store write fence or a storage reservation, so a no-op retry cannot queue
   * behind an exhausted budget, and the domain refuses before its commit, so this
   * port can never publish. It carries the same composed host/feature/
   * cancellation guard and grants no identity or authority of its own.
   */
  readonlyPort(): MailboxPort {
    return {
      send: async (actor, input, guard) => (await this.open()).send(actor, input, () => {
        guard?.();
        this.commitGuard();
      }, { readOnly: true }),
      list: async (actor, input) => (await this.open()).list(actor, input),
      acknowledge: async (actor, input, guard) => (await this.open()).acknowledge(actor, input, () => {
        guard?.();
        this.commitGuard();
      }, { readOnly: true })
    };
  }

  /**
   * Synchronous pending read from the loaded mailbox. Delivery only ever sees
   * messages that are already durable, so an unopened mailbox has nothing to
   * offer instead of creating storage at a prompt boundary. Several teams name
   * the internal multi-team read, which keeps root delivery order; a bound
   * worker passes its single bound team. `limit` is the engine's bounded SCAN
   * size (bounded again by the mailbox's retained-message cap), independent of
   * the smaller per-turn injection count.
   */
  pending(actor: WorkerActor, teamId: string | readonly string[], limit: number): MailboxMessage[] {
    this.assertUsable();
    const mailbox = this.mailbox;
    return mailbox ? mailbox.pending(actor, teamId, limit) : [];
  }

  /** Delivery receipt: exactly the notices the provider accepted. */
  async delivered(actor: WorkerActor, teamId: string, ids: string[], guard?: () => void): Promise<void> {
    if (!ids.length) {
      return;
    }
    const mailbox = await this.open();
    await this.withStorageWrite(() => mailbox.delivered(actor, teamId, ids, () => {
      guard?.();
      this.commitGuard();
    }));
  }

  /** Synchronous reply state of one durable message; an unopened mailbox cannot answer. */
  replyState(actor: WorkerActor, teamId: string, messageId: string): 'waiting' | 'ready' | 'unavailable' {
    this.assertUsable();
    const mailbox = this.mailbox;
    return mailbox ? mailbox.replyState(actor, teamId, messageId) : 'unavailable';
  }
}

export class WorkerBroker {
  private readonly local = new Map<string, Local>();
  private readonly scopes = new Set<string>();
  private readonly mutex = new Mutex();
  private closed = false;
  private readonly resources: ResourceGovernor;
  private resourceUsed = false;
  private lastDiscovery = 0;
  private savedRoots: string[] = [];
  private readonly leaseTimer: NodeJS.Timeout;
  constructor(readonly options: RuntimeOptions) {
    this.resources = new ResourceGovernor(() => options.resources?.() ?? resourceDefaults, options.resourceDirectory);
    this.leaseTimer = setInterval(() => {
      for (const runtime of this.local.values()) {
        void runtime.lifecycle.expirePreparing().catch(error => options.onError(failure(error).message)).then(() => runtime.engine.expireParents()).catch(error => options.onError(failure(error).message));
      }
    }, 5000);
    this.leaseTimer.unref();
  }
  async start(): Promise<void> {
    this.options.roots = await Promise.all(this.options.roots.map(r => fs.realpath(r)));
    if (!this.options.roots.length) {
      return;
    }
    this.savedRoots = await prepareWorkspaces(this.options.storage, this.options.identity, this.options.roots);
    for (const root of this.options.roots) {
      const deadline = Date.now() + 5000;
      while (!await this.ensure(root)) {
        // The owner may still be publishing its bridge. Probe outside all locks.
        try {
          unpack(await forward(this.options.registry, root, 'subagent_health', {}, undefined, root)); break;
        } catch (error) {
          if (this.closed || Date.now() >= deadline || !['host_unavailable', 'bridge_unavailable', 'host_stopping'].includes(failure(error).code)) {
            throw error;
          }
          await delay(50);
        }
      }
    }
    await this.discoverWorktrees(true);
  }
  private async discoverWorktrees(force = false): Promise<void> {
    for (const root of [...this.scopes]) {
      if (!await fs.stat(root).then(s => s.isDirectory(), error => {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) {
          return false;
        } throw error;
      })) {
        await this.retire(root);
      }
    }
    if (!force && Date.now() - this.lastDiscovery < 5000) {
      return;
    }
    this.lastDiscovery = Date.now();
    const registered = await registeredWorktrees(this.options.roots);
    for (const root of [...this.scopes]) {
      if (!this.options.roots.includes(root) && !registered.includes(root)) {
        await this.retire(root);
      }
    }
    for (const entry of await this.catalog()) {
      const root = entry.roots?.[0];
      if (root && !this.scopes.has(root) && registered.includes(root)) {
        await this.ensure(root);
      }
    }
  }
  /**
   * Live settings changed in this window. Ask every locally owned engine to
   * re-evaluate queued work against the new pool (repaired malformed config,
   * raised numSessions). Ownership, running jobs and draining tools are left
   * untouched; windows that do not own a store simply have nothing to do.
   *
   * A participating host also re-publishes its aggregate policy. The raw trusted
   * opt-in is forwarded as a READER, never as a captured value: the governor calls
   * it inside its own transaction, so an explicit `false` withdraws this host's
   * registered profile before any of its (now unused) limits is read or validated,
   * and a notification that waited behind another transaction cannot apply a stale
   * flag after a newer one. A throwing callback is reported by the same async
   * handler, and the refresh itself then aborts without publishing anything.
   */
  settingsChanged(): void {
    if (this.closed) {
      return;
    }
    if (this.resourceUsed) {
      void this.resources.refreshPolicy(() => this.options.resourcesEnabled?.())
        .catch(error => this.options.onError(failure(error).message));
    }
    for (const runtime of this.local.values()) {
      try {
        runtime.engine.reschedule();
      } catch (error) {
        this.options.onError(failure(error).message);
      }
    }
  }
  async catalog(): Promise<{ identity: string; roots: string[]; directory: string }[]> {
    return workspaceCatalog(this.options.storage);
  }
  /**
   * Structured tool failure for gates that run before the tool try/catch, so a
   * direct broker/invoke caller sees the same shape as the MCP bridge.
   */
  private boardFailure(code: string, message: string, retryable = false): ToolResult {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: failure(new WorkerError(code, message, retryable)) }) }] };
  }

  /** Live board gate: settings can flip at any time, so this is read on every call. */
  private boardEnabled(): boolean {
    return this.options.taskBoardEnabled?.() === true;
  }

  /**
   * Live team-mail gate: the separate messaging opt-in can only ever narrow the
   * board, so both flags must be on. A settings read that throws fails closed for
   * mail alone: unrelated board and legacy worker paths keep working.
   */
  private mailboxEnabled(): boolean {
    try {
      return this.boardEnabled() && this.options.messagingEnabled?.() === true;
    } catch {
      return false;
    }
  }

  /** Live commit guard for a mailbox write: the same host state as the board, plus its own opt-in. */
  private mailboxGuard(): void {
    if (this.closed) {
      throw new WorkerError('host_stopping', 'The host is stopping; the message was not applied.', true);
    }
    if (!this.mailboxEnabled()) {
      throw new WorkerError('feature_disabled', 'Team mail was disabled before this message applied.');
    }
  }

  /**
   * Guard handed to the board itself and re-checked inside its commit, so a
   * queued or replayed write cannot apply after the feature was disabled or the
   * host began stopping.
   */
  private boardGuard(): void {
    if (this.closed) {
      throw new WorkerError('host_stopping', 'The host is stopping; the board write was not applied.', true);
    }
    if (!this.boardEnabled()) {
      throw new WorkerError('feature_disabled', 'The task board was disabled before this write applied.');
    }
  }

  /** Worker ids resolve through the same store; only a missing session means "no worker". */
  private workerResolver(store: SessionStore): (id: string) => Session | undefined {
    return (id: string) => {
      try {
        return store.get(id);
      } catch (error) {
        if (failure(error).code === 'not_found') {
          return undefined;
        }
        throw error;
      }
    };
  }

  private resourcesEnabled(): boolean {
    return this.options.resourcesEnabled?.() ?? (this.options.resources?.().enabled === true);
  }
  /**
   * Trusted live resource switch for a NEW evidence pin, and nothing more.
   *
   * A board-only pin - a manual URI - has always been supported
   * with private views disabled, and an exact replay or a release is no new
   * admission at all, so the combined feature guard must not decide this one
   * boundary. Only resources.enabled may refuse a fresh pin before the
   * governor registers or charges this store, which is what would enroll an
   * opted-out, unused store as a side effect of a refused request.
   */
  private freshPinGate(): () => void {
    return () => {
      if (this.closed) {
        throw new WorkerError('host_stopping', 'The host is stopping.', true);
      }
      if (!this.resourcesEnabled()) {
        throw new WorkerError('feature_disabled', 'Enable codexSubagent.resources.enabled in User Settings to add a new evidence pin. Existing pins can still be replayed or released.');
      }
    };
  }

  /**
   * Private tools for one worker: file tools stay exactly as the engine built
   * them, so write/shell policy and the authorize callback are unchanged, and
   * the board adds only session-bound, membership-checked metadata tools.
   */
  private viewsEnabled(): boolean {
    return this.boardEnabled() && this.options.isolatedViewsEnabled?.() === true;
  }

  /**
   * Integration is an ADDITIONAL live opt-in over the same parent flags, read on
   * every request and never cached: it cannot enable the board, private views or resources
   * by itself, and the adapter re-reads it at every publication boundary.
   */
  private integrationEnabled(): boolean {
    return this.viewsEnabled() && this.resourcesEnabled() && this.options.integrationEnabled?.() === true;
  }

  private isolationHost(root: string, store: SessionStore, board: BoardHost): IsolatedViewHost {
    return new IsolatedViewHost(root, store, board, { enabled: () => this.viewsEnabled(), guard: () => {
      if (this.closed) {
        throw new WorkerError('host_stopping', 'The private view host is stopping.', true);
      }
    }, canWrite: this.options.files.canWrite, settings: this.options.settings, openDocuments: this.options.openDocuments,
    // Physical runners are an additional opt-in over the same parent flags;
    // without the callback this host behaves exactly as before. The global
    // shell switch and the approval surface are forwarded, not copied, so a
    // live revocation is seen by every runner decision point.
    runners: this.options.runners,
    runnerMaterialBase: this.options.runnerMaterialBase,
    // Integration is a separate, live User-scope opt-in over the same parent
    // flags; publication documents are forwarded, never copied, so an absent
    // enumeration keeps apply failing closed.
    integrationEnabled: () => this.integrationEnabled(),
    publicationDocuments: this.options.publicationDocuments,
    governanceEnabled: () => this.resourcesEnabled(),
    withStorageWrite: action => store.withStorageWrite(action),
    allowShell: this.options.files.allowShell,
    approveCommand: this.options.files.approveCommand,
    admission: (() => {
      const poolDirectory = path.join(store.directory, 'runners', 'pool');
      const accountedTerminal = new Set<string>();
      // Exact ids this scope asked the shared ledger about, so a queued runner
      // request can still cancel its own claim before any lease record exists.
      const admitted = new Set<string>();
      const admission = this.resources.runnerAdmission(poolDirectory, root, owner => store.get(owner.workerId).startup?.lane ?? 'work', async (owner, reason) => {
        const current = store.get(owner.workerId);
        if (current.startup && current.waitingReason !== reason) {
          await store.change(current.id, s => {
            s.waitingReason = reason; s.activity = reason ? 'Waiting: ' + reason : 'Preparing isolated command';
          }); this.options.onChange();
        }
      });
      // Live local participation: a lease whose session still carries governed
      // startup state, even before this store is registered in the ledger.
      const governed = (record: import('./runner-pool').RunnerLeaseRecord): boolean => {
        try {
          return !!store.get(record.owner.workerId).startup;
        } catch {
          return false;
        }
      };
      /**
       * Exact local participation in the shared ledger, and the only condition
       * under which this runner scope may touch it: a request this scope is still
       * cancelling its own claim for, or a local registration proving this store
       * opted in - now or in an earlier host - so retained claims stay
       * reconcilable after opt-out, reload or deletion of its sessions. `hasStore`
       * is a local metadata read (no ledger lock, read or write), and the
       * broker-wide resourceUsed flag is deliberately NOT consulted here: another
       * root participating, or a status call, must never push an unused opted-out
       * legacy runner scope into the shared ledger.
       */
      const participates = async (): Promise<boolean> => admitted.size > 0 || this.resources.hasStore(store.directory);
      return {
        applies: (owner: import('./runner-pool').RunnerLeaseOwner) => !!store.get(owner.workerId).startup,
        tryAcquire: async (id: string, owner: import('./runner-pool').RunnerLeaseOwner, localCapacity?: number) => {
          if (!store.get(owner.workerId).startup) {
            return true;
          }
          admitted.add(id); this.resourceUsed = true; return admission.tryAcquire(id, owner, localCapacity);
        },
        cancel: async (id: string) => {
          if (!await participates()) {
            return;
          }
          admitted.delete(id); await admission.cancel(id);
        },
        cancelMany: async (ids: readonly string[]) => {
          if (!await participates()) {
            return;
          }
          // Same local bookkeeping and participation rule as `cancel`, in the same
          // order: forget every id BEFORE the shared withdrawal, so a retried batch
          // still needs the same registered-store proof. The whole batch is ONE
          // scoped ledger transaction when the admission offers it; the per-id
          // fallback only covers an admission that does not.
          for (const id of ids) {
            admitted.delete(id);
          }
          const many = admission.cancelMany;
          if (many) {
            await many.call(admission, ids);
            return;
          }
          for (const id of ids) {
            await admission.cancel(id);
          }
        },
        reconcile: async (records: readonly import('./runner-pool').RunnerLeaseRecord[], recovery?: boolean, releasedIds?: readonly string[], physicalAvailable?: boolean) => {
          if (!records.some(governed) && !await participates()) {
            return;
          }
          this.resourceUsed = true;
          // A record that became a lease is reconciled through its own release or
          // quarantine state, so its exact cancellation id is no longer needed.
          for (const record of records) {
            admitted.delete(record.leaseId);
          }
          if (recovery || releasedIds?.length || records.some(r => ['released', 'quarantined'].includes(r.state) && !accountedTerminal.has(r.leaseId + r.state))) {
            await this.resources.account(store.directory, () => storageUsage(store.directory));
          }
          await admission.reconcile(records, recovery, releasedIds, physicalAvailable);
          accountedTerminal.clear();
          for (const record of records.filter(r => ['released', 'quarantined'].includes(r.state))) {
            accountedTerminal.add(record.leaseId + record.state);
          }
        }
      };
    })(),
    onRunnerPhase: async (id, reason) => {
      if (store.get(id).startup) {
        await store.change(id, s => {
          s.waitingReason = reason; s.activity = reason ? 'Waiting: ' + reason : 'Running isolated command';
        });
      }
    }
    });
  }

  /**
   * Private tools for one worker: file and board tools stay exactly as they were,
   * and the outermost mailbox wrapper adds session-bound mail tools whose worker
   * identity is this scoped session. The wait hook is bound to this host's
   * lifecycle, so only a governed, host-bound worker can hold a peer wait.
   */
  private workerTools(files: FileTools, board: BoardHost, mailbox: MailboxHost, isolation: IsolatedViewHost, lifecycle: () => WorkerLifecycle): WorkspaceTools {
    const scoped = (session: Session): WorkspaceTools => {
      if (session.startup && session.startup.phase !== 'started') {
        throw new WorkerError('startup_incomplete', 'Incomplete startup has no worker tools.');
      }
      // Live files ONLY for an explicit standalone worker with no binding. Any
      // other mode, an unknown/malformed record or any existing binding resolves
      // through the private host, which fails closed instead of using live files.
      return session.mode === 'standalone' && !session.isolatedView ? files.forSession(session) : isolation.scoped(session);
    };
    return {
      get workspaceRoot() {
        return files.workspaceRoot;
      },
      definitions: permission => files.definitions(permission),
      execute: (name, input, permission, signal, session, authorize) => (session ? scoped(session) : files).execute(name, input, permission, signal, session, authorize),
      forSession: session => workerMailboxTools(mailbox, session, {
        enabled: () => this.mailboxEnabled(),
        // Definitions only: a live nonmember sees no mailbox tool, and an
        // unloaded, corrupt or disabled board hides them instead of guessing.
        // Authorization of a real call stays the domain's live membership check.
        member: () => {
          try {
            return board.teams({ kind: 'worker', workerId: session.id }).length > 0;
          } catch {
            return false;
          }
        },
        wait: (teamId, messageId, signal) => lifecycle().waitForPeer(session.id, teamId, messageId, signal),
        onChange: this.options.onChange
      }, workerBoardTools(board, session, () => this.boardEnabled(), this.options.onChange, scoped(session)))
    };
  }

  private trackStorage(store: SessionStore): () => void {
    let registered = false; let restoring = true;
    /** This exact store is a real participant of the aggregate. */
    const participate = () => {
      registered = true; this.resourceUsed = true;
    };
    /**
     * Settle a FAILED attempt against durable proof. Tracking is kept only for a
     * store that really participates: its own pending or registered local marker
     * - published by this attempt before it failed, or by an earlier one - or a
     * claim the aggregate already holds. A definitive pre-admission refusal
     * publishes nothing, so an opted-out legacy scope keeps its original behavior
     * instead of being latched into a rejection it never enrolled in, while a
     * durable marker or fence - and any action that already entered - keeps being
     * tracked, so recovery and shutdown still see the participant.
     */
    const settle = async (): Promise<void> => {
      if (await this.resources.hasStore(store.directory).catch(() => true)) {
        participate();
      }
    };
    store.onWrite = async (session, action) => {
      // Opening recovery must never bootstrap a missing established ledger
      // before model ownership has been checked against durable worker history.
      if (!(session?.startup || registered || this.resourcesEnabled() || await this.resources.hasStore(store.directory))) {
        return action();
      }
      if (restoring && !await this.resources.hasState()) {
        return action();
      }
      try {
        const value = await this.resources.withStoreWrite(store.directory, action, () => storageUsage(store.directory), session?.startup ? undefined
          : error => this.options.onError('Legacy storage accounting ' + store.directory + ': ' + failure(error).message));
        // The write fence, the published marker and the action that entered are
        // the durable proof that this exact store participates.
        participate();
        return value;
      } catch (error) {
        await settle();
        throw error;
      }
    };
    store.onCheckpoint = async session => {
      try {
        if (session.startup || registered || this.resourcesEnabled() || await this.resources.hasStore(store.directory)) {
          if (restoring && !await this.resources.hasState()) {
            return;
          }
          await this.resources.account(store.directory, () => storageUsage(store.directory));
          participate();
        }
      } catch (error) {
        await settle();
        if (session.startup) {
          throw error;
        }
        // Accounting quarantines an unreadable store. Legacy execution keeps
        // its original behavior while fresh governed storage grants fail closed.
        this.options.onError('Legacy storage accounting ' + store.directory + ': ' + failure(error).message);
      }
    };
    return () => {
      restoring = false;
    };
  }
  private executionGovernance(lifecycle: () => WorkerLifecycle, queue = true): ExecutionGovernance {
    return {
      drainAdmissions: workerId => lifecycle().drainAdmissions(workerId),
      waitReady: (session, signal) => lifecycle().waitReady(session, signal),
      stream: (session, messages, tools, signal, maintenance, prepare) => lifecycle().stream(session, messages, tools, signal, maintenance, prepare),
      archive: (session, summary, signal) => lifecycle().archive(session, summary, signal, queue),
      execute: (session, name, signal, action) => lifecycle().execute(session, name, signal, action),
      activeForModel: (modelId, excludeId) => lifecycle().activeForModel(modelId, excludeId),
      authorize: (session, effect) => lifecycle().authorize(session, effect)
    };
  }
  /**
   * Automatic peer delivery for this root's engine. Notices are produced ONLY at
   * prompt preparation for a worker that is already running: nothing here starts,
   * resumes or wakes a worker, and no storage, runnable or runner slot is
   * acquired while the engine holds one.
   *
   * The read is effectively synchronous once the lazily opened mailbox is ready:
   * pending messages are ordered by the mailbox's INTERNAL root sequence (never
   * by a public per-team ordinal), and the live team filter is a synchronous
   * read of the ACTUAL board, with no await between that filter and returning to
   * provider preparation. A bound worker is limited to its bound team from the
   * CURRENT store session; a legacy member sees only the teams it is still a
   * live member of.
   */
  private peerDelivery(store: SessionStore, board: BoardHost, mailbox: MailboxHost): {
    read(session: Session, signal: AbortSignal, limit: number): Promise<{ id: string; teamId: string; text: string }[]>;
    delivered(session: Session, notices: readonly { id: string; teamId: string; text: string }[], signal: AbortSignal): Promise<void>;
  } {
    /** Structured JSON keeps the whole durable record visible to the worker. */
    const notice = (message: MailboxMessage) => ({ id: String(message.id), teamId: String(message.teamId), text: JSON.stringify(message) });
    return {
      read: async (session, signal, limit) => {
        if (limit <= 0 || !this.mailboxEnabled()) {
          return [];
        }
        try {
          signal.throwIfAborted();
          // The current store session is the only identity authority for a worker.
          const current = store.get(session.id);
          const actor: WorkerActor = { kind: 'worker', workerId: current.id };
          // A governed worker is scoped to its bound team (startup record or its
          // private view); a legacy member sees the teams it is still a member of.
          const bound = current.startup?.teamId ?? current.isolatedView?.teamId;
          const visible = (): { id: string }[] => {
            const teams = board.teams(actor);
            return bound ? teams.filter(team => team.id === bound) : teams;
          };
          // Live membership is decided BEFORE any storage is opened, so a
          // nonmember never touches the mailbox and a corrupt or unreadable
          // mailbox can never fail an unrelated standalone worker turn.
          if (!visible().length) {
            return [];
          }
          await mailbox.open();
          signal.throwIfAborted();
          // Re-check after the await: this same synchronous board read authorizes
          // the pending scan below, with no further await before the provider.
          const teams = visible();
          if (!teams.length) {
            return [];
          }
          // ONE multi-team read: the domain authorizes every team and returns
          // the messages in its INTERNAL root order before applying the scan
          // limit, so an older notice of a later team can never starve behind a
          // busy first team. The limit is the engine's bounded SCAN size (up to
          // the mailbox's 200-message bound), NOT its 8-notice per-turn
          // injection cap; the domain bounds it again. A public per-team
          // sequence must never be used to re-sort.
          return mailbox.pending(actor, teams.map(team => team.id), limit).map(notice);
        } catch {
          if (signal.aborted) {
            signal.throwIfAborted();
          }
          // Automatic delivery is best-effort: a disabled feature, a closing host,
          // an unloaded or corrupt board or an unreadable mailbox yields an empty
          // batch instead of failing a turn. Nothing is lost: the messages stay
          // pending for a later boundary.
          return [];
        }
      },
      delivered: async (session, notices, signal) => {
        if (!notices.length || !this.mailboxEnabled()) {
          return;
        }
        signal.throwIfAborted();
        let actor: WorkerActor;
        try {
          actor = { kind: 'worker', workerId: store.get(session.id).id };
        } catch {
          return;
        }
        const byTeam = new Map<string, string[]>();
        for (const entry of notices) {
          const ids = byTeam.get(entry.teamId) ?? [];
          ids.push(entry.id);
          byTeam.set(entry.teamId, ids);
        }
        for (const [teamId, ids] of byTeam) {
          try {
            await mailbox.delivered(actor, teamId, ids, () => signal.throwIfAborted());
          } catch (error) {
            if (['feature_disabled', 'host_stopping'].includes(failure(error).code)) {
              return;
            }
            throw error;
          }
        }
      }
    };
  }

  /**
   * Reply state of one durable message for a worker-bound wait. The bound team
   * comes from the current store session, either its startup record or its
   * private view; a legacy or unbound worker, a nonmember, a disabled feature or
   * an unreadable mailbox all answer 'unavailable', so a wait fails closed
   * instead of guessing or opening unrelated storage.
   */
  private async mailboxReplyState(mailbox: MailboxHost, board: BoardHost, store: SessionStore, session: Session, messageId: string, signal: AbortSignal): Promise<'waiting' | 'ready' | 'unavailable'> {
    if (!this.mailboxEnabled()) {
      return 'unavailable';
    }
    let current: Session;
    try {
      current = store.get(session.id);
    } catch {
      return 'unavailable';
    }
    const teamId = current.startup?.teamId ?? current.isolatedView?.teamId;
    if (!teamId) {
      return 'unavailable';
    }
    // A nonmember never opens storage: the wait answers unavailable instead.
    try {
      if (!board.teams({ kind: 'worker', workerId: current.id }).some(team => team.id === teamId)) {
        return 'unavailable';
      }
    } catch {
      return 'unavailable';
    }
    signal.throwIfAborted();
    try {
      await mailbox.open();
      signal.throwIfAborted();
      return mailbox.replyState({ kind: 'worker', workerId: current.id }, teamId, messageId);
    } catch {
      return 'unavailable';
    }
  }

  private async ensure(root: string): Promise<Local | undefined> {
    if (!this.closed && this.local.has(root)) {
      return this.local.get(root);
    }
    return this.mutex.run(async () => {
      if (this.closed) {
        throw new WorkerError('host_stopping', 'Workspace host is restarting. Retry after it reconnects.', true);
      }
      if (this.local.has(root)) {
        return this.local.get(root);
      }
      if (!this.savedRoots.includes(root)) {
        this.savedRoots = await rememberWorkspaceRoots(this.options.storage, this.options.identity, [root]);
      }
      this.scopes.add(root);
      const directory = await workspaceDirectory(this.options.storage, root);
      const store = new SessionStore(directory);
      const restored = this.trackStorage(store);
      try {
        await store.open();
      } catch (error) {
        if (failure(error).code !== 'workspace_locked') {
          throw error;
        }
        // Another window is the writer. Forward the eventual operation outside
        // this mutex; a health RPC here deadlocks mutually discovering windows.
        return undefined;
      }
      try {
        await rootMetadata(directory, root);
        for (const s of store.list()) {
          if (!s.workspaceRoot) {
            await store.change(s.id, draft => {
              draft.workspaceRoot = root;
            });
          }
        }
      } catch (error) {
        await store.close(); throw error;
      }
      const roots = [root];
      const files = await FileTools.create(roots, {
        ...this.options.files,
        recordChange: (session, change) => store.recordChange(session.id, change),
        finishChange: (session, change) => store.finishChange(session.id, change)
      }).catch(async error => {
        await store.close(); throw error;
      });
      const board = new BoardHost(directory, root, this.workerResolver(store), () => this.boardEnabled(), () => this.boardGuard(),
        () => !this.resourcesEnabled(), action => store.withStorageWrite(action));
      // An enabled board loads before any worker turn runs. Board trouble is
      // reported and cached but never blocks the standalone worker host.
      // Durable mail is a separate live opt-in over the board. It lives in the same
      // store directory (so it shares the root owner lock), opens lazily on the
      // first mailbox call, and a disabled flag never creates any storage.
      const mailbox = new MailboxHost(path.join(directory, 'mailbox'), board, () => this.mailboxEnabled(), () => this.mailboxGuard(),
        action => store.withStorageWrite(action));
      if (this.boardEnabled()) {
        await board.open().catch(error => this.options.onError(`board ${root}: ${failure(error).message}`));
      }
      const isolation = this.isolationHost(root, store, board);
      const engine: WorkerEngine = new WorkerEngine(store, this.options.provider, this.workerTools(files, board, mailbox, isolation, () => lifecycle), this.options.settings, this.executionGovernance(() => lifecycle),
        // Automatic peer delivery is opt-in, root-scoped and never starts a worker.
        this.peerDelivery(store, board, mailbox));
      const lifecycle: WorkerLifecycle = new WorkerLifecycle(root, store, engine, board, isolation, this.resources, this.options.provider, this.options.settings, () => {
        if (this.closed) {
          throw new WorkerError('host_stopping', 'The host is stopping.', true);
        }
        if (!this.viewsEnabled() || !this.resourcesEnabled()) {
          throw new WorkerError('feature_disabled', 'Governed workers require User resources.enabled, taskBoard.enabled and isolatedViews.enabled.');
        }
      }, this.freshPinGate(), () => {
        // Reported by the lifecycle only from real accounting/acquisition/enrollment.
        this.resourceUsed = true;
      },
      // Worker-bound reply state for durable mail waits; an unbound worker or a
      // disabled feature answers 'unavailable' instead of opening storage.
      (session, messageId, signal) => this.mailboxReplyState(mailbox, board, store, session, messageId, signal));
      engine.onChange = this.options.onChange;
      engine.onError = (id, error) => this.options.onError(`${id}: ${failure(error).message}`);
      try {
        if (await this.resources.recoverStoreWrite(store.directory, () => storageUsage(store.directory))) {
          this.resourceUsed = true;
        }
        const retainedStartup = await store.hasGovernedHistory();
        if (retainedStartup || this.resourcesEnabled()) {
          await lifecycle.restoreModelReservations(retainedStartup);
        }
        restored();
      } catch (error) {
        await lifecycle.close(); await engine.shutdown(); await isolation.close(); await board.close(); await mailbox.close(); await store.close(); throw error;
      }
      const host = new BridgeHost();
      const local: Local = { root, roots, store, engine, files, host, board, mailbox, isolation, lifecycle };
      this.local.set(root, local);
      try {
        await host.start(this.options.registry, roots, (name, args, signal, cwd) => this.invoke(cwd || root, name, args, signal));
      } catch (error) {
        this.local.delete(root);
        await lifecycle.close();
        const closing = Promise.all([board.close(), mailbox.close(), isolation.close()]);
        await engine.shutdown(); await closing; await store.close(); throw error;
      }
      return local;
    });
  }
  private async route(cwd: string): Promise<{ root: string; workspaceRoot: string; local?: Local }> {
    const real = await fs.realpath(cwd);
    const main = this.options.roots[0];
    const root = this.options.roots.filter(r => contains(r, real)).sort((a, b) => b.length - a.length)[0];
    let tree: string | undefined;
    if (!root) {
      tree = await worktreeRoot(real, this.options.roots);
    } else if (real !== root || root !== main) {
      // Nested .worktrees/feature checkouts must win over their containing root.
      for (let at = real; contains(root, at); at = path.dirname(at)) {
        if ((await fs.stat(path.join(at, '.git')).catch(() => undefined))?.isFile()) {
          tree = await worktreeRoot(real, this.options.roots); break;
        }
        if (at === root) {
          break;
        }
      }
    }
    if (tree && tree !== main) {
      return { root: tree, workspaceRoot: tree, local: await this.ensure(tree) };
    }
    if (this.savedRoots.includes(real) && !this.options.roots.includes(real)) {
      // Removing a nested folder must not redirect its workers to the enclosing
      // folder's independent store. History controls use savedInvoke instead.
      throw new WorkerError('workspace_changed', 'This worker’s original folder is not open. Restore it to continue work; saved history remains available.');
    }
    if (root) {
      return { root, workspaceRoot: root, local: await this.ensure(root) };
    }
    throw new WorkerError('outside_workspace', 'This path is neither an open workspace root nor a registered Git worktree.');
  }
  async invoke(cwd: string, name: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
    if (this.closed) {
      throw new WorkerError('host_stopping', 'Workspace host is stopping. Retry after another window takes ownership.', true);
    }
    if (name === 'subagent_isolated_spawn') {
      try {
        if (!this.viewsEnabled() || !this.resourcesEnabled()) {
          return this.boardFailure('feature_disabled', 'Isolated startup requires User resources.enabled, taskBoard.enabled and isolatedViews.enabled.');
        }
      } catch (error) {
        return this.boardFailure('invalid_arguments', failure(error).message);
      }
    }
    if (isMailboxTool(name) && !this.mailboxEnabled()) {
      // Structured failure before routing: disabled mail never opens a store or a bridge.
      return this.boardFailure('feature_disabled', 'Team mail is disabled; enable codexSubagent.taskBoard.messaging.enabled (which requires codexSubagent.taskBoard.enabled) in User Settings.');
    }
    if (isBoardTool(name) && !this.boardEnabled()) {
      // Structured failure before routing: a disabled board never opens a store or a bridge.
      return this.boardFailure('feature_disabled', 'The task board is disabled; enable codexSubagent.taskBoard.enabled in User Settings.');
    }
    if (isIsolatedViewTool(name) && !this.viewsEnabled()) {
      return this.boardFailure('feature_disabled', 'Private views require User Settings codexSubagent.taskBoard.enabled and codexSubagent.isolatedViews.enabled.');
    }
    if (isIntegrationTool(name) && !this.integrationEnabled()) {
      // A separate opt-in: private views alone never allow composed publication.
      return this.boardFailure('feature_disabled', 'Integration requires User Settings codexSubagent.taskBoard.enabled, codexSubagent.isolatedViews.enabled, codexSubagent.resources.enabled and codexSubagent.isolatedViews.integration.enabled.');
    }
    if (args && typeof args === 'object' && 'workspaceRoot' in args) {
      cwd = z.string().min(1).max(8000).parse(args.workspaceRoot);
      const { workspaceRoot: _scope, ...rest } = args as Record<string, unknown>; void _scope; args = rest;
    }
    let route: Awaited<ReturnType<WorkerBroker['route']>>;
    try {
      route = await this.route(cwd);
    } catch (error) {
      if (isOfflineViewTool(name)) {
        return this.savedInvoke(cwd, name, args, signal);
      }
      if (isIsolatedViewTool(name)) {
        throw new WorkerError('workspace_changed', 'Restore the original open workspace root before capturing, binding or sealing a worker view. Saved submissions and retention remain administrable.');
      }
      // Persisted history is still administrable after a folder is removed.
      // File-affecting operations never use this fallback.
      if (args && typeof args === 'object' && 'id' in args && ['ui_session', 'ui_change', 'subagent_status', 'subagent_cancel', 'subagent_delete', 'subagent_compact', 'subagent_discard_queued'].includes(name)) {
        return this.savedInvoke(cwd, name, args, signal);
      } else if (name === 'subagent_resume' || name === 'subagent_send') {
        throw new WorkerError('workspace_changed', 'Restore this worker’s original workspace root before continuing; its history remains available in the Workers panel.');
      } else {
        throw error;
      }
    }
    if (!route.local) {
      return this.ownerInvoke(route.root, cwd, name, args, signal);
    }
    const { engine, store, files } = route.local;
    const respond = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
    if (name === 'ui_board_delete_prepare') {
      // READ-ONLY preparation for the future UI command: no actor, no write, no
      // enrollment, no worker start/stop. The host derives the live owner and the
      // exact current revision, and names the request through the owner's CURRENT
      // epoch, so the UI can submit that exact input unchanged and an exact retry
      // still replays (or reports request_expired) instead of becoming a fresh delete.
      const prepared = boardDeletePrepareInput.parse(args);
      if (!this.boardEnabled()) {
        throw new WorkerError('feature_disabled', 'The task board is disabled; enable codexSubagent.taskBoard.enabled in User Settings.');
      }
      const board = await route.local.board.open();
      const context = board.deletionContext({ kind: prepared.kind, teamId: prepared.teamId, taskId: prepared.taskId, requestId: prepared.requestId });
      if (!context || context.replay) {
        throw new WorkerError('not_found', 'That board record is no longer on this workspace board. Refresh the Task Board; a deleted record is never prepared again.');
      }
      const actor = { kind: 'coordinator' as const, ownerId: context.ownerId };
      const team = board.getTeam(actor, prepared.teamId);
      const requestId = board.requestId(context.ownerId, prepared.requestId);
      if (prepared.kind === 'task') {
        const task = board.getTask(actor, prepared.taskId!);
        return respond({ kind: 'task', teamId: team.id, taskId: task.id, title: previewText(task.title), revision: task.revision, requestId });
      }
      return respond({ kind: 'team', teamId: team.id, name: previewText(team.name), revision: team.revision, requestId });
    }
    if (name === 'ui_board_delete_task' || name === 'ui_board_delete_team') {
      // Trusted, UI-only manual HARD deletion. No MCP tool, worker catalog or
      // `subagent_health.capabilities` entry reaches this route, and the
      // coordinator identity is derived HERE from the persisted board (the live
      // team, or the exact deletion acknowledgment). A caller-supplied ownerId is
      // impossible: the strict inputs reject unknown fields.
      const deletingTask = name === 'ui_board_delete_task';
      const taskRequest = deletingTask ? taskDeleteInput.parse(args) : undefined;
      const request = taskRequest ?? teamDeleteInput.parse(args);
      if (!this.boardEnabled()) {
        throw new WorkerError('feature_disabled', 'The task board is disabled; enable codexSubagent.taskBoard.enabled in User Settings.');
      }
      const local = route.local;
      const board = await local.board.open();
      const teamId = request.teamId;
      const taskId = taskRequest?.taskId;
      const context = board.deletionContext({ kind: deletingTask ? 'task' : 'team', teamId, taskId, requestId: request.requestId });
      if (!context) {
        throw new WorkerError('not_found', 'That board record is no longer on this workspace board. Refresh the Task Board; a deleted record is never restored.');
      }
      const actor = { kind: 'coordinator' as const, ownerId: context.ownerId };
      // The trusted cancellation check is re-applied immediately before the
      // durable rename: an aborted request never publishes, and a commit is never
      // undone afterwards.
      const guard = (): void => signal?.throwIfAborted();
      const remove = (): Promise<unknown> => deletingTask
        ? board.deleteTask(actor, request, guard)
        : board.deleteTeam(actor, request, guard);
      if (context.replay) {
        // The record is intentionally gone: an exact retry answers from the
        // durable acknowledgment and needs no live-work fence or admission.
        const ack = await remove();
        this.options.onChange();
        return respond(ack);
      }
      // The persisted identity snapshot, never a UI argument: an ordinary
      // unbound worker is only reachable through its current assignment, and a
      // team's members are its live member list.
      const team = board.getTeam(actor, teamId);
      const task = taskId ? board.getTask(actor, taskId) : undefined;
      // Exact identities the host derived from durable records only. A TASK delete
      // is about that task's CURRENT assignee; a TEAM delete is about the team's
      // live members. A validation/integration worker attached to an attempt's
      // stored seed is added below, from those attempt records and their live
      // bindings, so an unrelated worker is never swept in.
      const base = new Set<string>(taskId ? [] : team.memberWorkerIds);
      if (task?.assigneeWorkerId) {
        base.add(task.assigneeWorkerId);
      }
      // Only ATTEMPT-SPECIFIC seeds/candidate inputs count. The ordinary base
      // capture is shared by unrelated team tasks, so a worker bound to it is no
      // evidence and must never block another task's deletion.
      const boundTo = (seedSnapshotIds: readonly string[]): string[] => seedSnapshotIds.length === 0 ? [] : local.store.list()
        .filter(session => session.isolatedView !== undefined && seedSnapshotIds.includes(session.isolatedView.snapshotId))
        .map(session => session.id);
      const scope = { teamId, taskId, workerId: task?.assigneeWorkerId ?? undefined, workerIds: [] as string[] };
      const ack = await this.storageOperation(local, boardStorageReservation('work'), async () => local.isolation.withIntegrationScope(context.ownerId, teamId, async attempts => {
        const blockers = integrationDeleteBlockers(attempts, { teamId, taskId });
        if (blockers.length) {
          const named = blockers.slice(0, 8).map(attempt => `${attempt.id} (${attempt.status})`).join(', ');
          throw new WorkerError('integration_busy', `Team ${teamId} still has ${blockers.length} unfinished integration attempt(s): ${named}. Release ${blockers.length === 1 ? 'it' : 'them'} with subagent_integration release before deleting; no attempt or pin is released automatically.`);
        }
        // Only attempts that still hold this team/task and are not explicitly
        // settled can attach a worker to this deletion. An idle ready attempt
        // therefore adds nothing of its own; a LIVE worker on its derived seed
        // does, including one whose own task is a different task.
        const associated = attempts.filter(attempt => attempt.status !== 'released' && attempt.status !== 'abandoned'
            && (taskId === undefined || attempt.taskIds.includes(taskId)));
        scope.workerIds = [...new Set([...base, ...boundTo(associated.flatMap(attempt => attempt.seedSnapshotIds))])];
        // The lifecycle reservation refuses a governed startup, a still-held
        // model admission or in-flight inference of any named worker, and it is
        // taken BEFORE the engine fence so nothing can start meanwhile.
        const release = local.lifecycle.reserveBoardDelete({ teamId, taskId, workerIds: scope.workerIds });
        try {
          await local.isolation.assertTeamRunnersIdle(teamId);
          if (!deletingTask) {
            await local.isolation.assertTeamResourcesReleased(context.ownerId, teamId);
          }
          return await local.engine.withDeletionFence(scope, remove);
        } finally {
          release();
        }
      }), signal, false, 'work');
      this.options.onChange();
      return respond(ack);
    }
    let releaseControl: (() => void) | undefined;
    try {
      if (name === 'subagent_spawn' && args && typeof args === 'object' && 'ownerId' in args && typeof args.ownerId === 'string') {
        releaseControl = route.local.lifecycle.beginControl(args.ownerId);
      }
      if (['subagent_send', 'subagent_resume', 'subagent_compact', 'subagent_cancel', 'subagent_delete', 'subagent_discard_queued', 'subagent_schedule', 'ui_revert'].includes(name)
        && args && typeof args === 'object' && 'id' in args) {
        const session = engine.session(identifier.parse(args.id));
        if (name !== 'ui_revert') {
          engine.assertOwner(session.id, 'ownerId' in args ? z.string().optional().parse(args.ownerId) : undefined);
        }
        if (session.ownerId) {
          releaseControl = route.local.lifecycle.beginControl(session.ownerId);
        }
      }
      if (isIntegrationTool(name)) {
        // ONE strict coordinator action union, routed through the integration
        // resource lane: begin composes a derived snapshot (600 MiB), every other
        // metadata decision reserves 32 MiB, and status/release never queue for a
        // permit so an exhausted budget can still be inspected and released.
        const reservation = integrationReservation(args);
        const local = route.local;
        // Only apply has a durable receipt an exhausted admission can still
        // need to reach; every other action keeps its exact refusal.
        const apply = args !== null && typeof args === 'object' && (args as { action?: unknown }).action === 'apply';
        // The action callback is the ONLY place the ledger is entered, so this
        // flag proves whether the original attempt was ever started.
        let entered = false;
        const invokeIntegration = (recoveryError?: WorkerError): Promise<ToolResult> => {
          entered = true;
          return local.isolation.invoke(name, args, engine, signal, recoveryError);
        };
        let result: ToolResult;
        try {
          result = await this.storageOperation(local, reservation.bytes, () => invokeIntegration(), signal, reservation.reclaim, 'integration');
        } catch (error) {
          // An exact current apply can be refused BEFORE the ledger because its
          // own journal consumed the headroom this reservation needs. Only that
          // admission denial, for apply, before the action entered, is retried:
          // through the reclaim storage path (which still refreshes the accounted
          // store) with the original denial as internal recovery context. The
          // ledger proves the exact current receipt and throws this same denial
          // back for every new or stale request.
          if (!apply || entered || !(error instanceof WorkerError) || error.code !== 'storage_exhausted') {
            throw error;
          }
          result = await this.storageOperation(local, reservation.bytes, () => invokeIntegration(error), signal, true, 'integration');
        }
        this.options.onChange();
        return result;
      }
      if (isGovernedTool(name)) {
        // Dispatching a governed tool is NOT participation: this request can still
        // be refused by validation, authorization or a domain epoch check without
        // acquiring any ownership, and an unused opted-out window must never make
        // settingsChanged or close() touch an unrelated aggregate ledger. The
        // lifecycle reports participation from its real governor accounting or
        // acquisition, and trackStorage does the same for a durable store write.
        const value = await route.local.lifecycle.invoke(name, args, signal);
        this.options.onChange(); return respond(value);
      }
      if (isIsolatedViewTool(name)) {
        const result = await this.storageOperation(route.local, name === 'subagent_snapshot_create' ? 600 * 1024 ** 2 : 32 * 1024 ** 2,
          () => route.local!.isolation.invoke(name, args, engine, signal), signal, /_cleanup$|_release$|_status$|_result$|_read$/.test(name) || await route.local.isolation.hasReceipt(name, args));
        this.options.onChange();
        return result;
      }
      if (['subagent_resume', 'subagent_send'].includes(name) && args && typeof args === 'object' && 'id' in args) {
        const session = engine.session(identifier.parse(args.id));
        // Revert/control routing: only an unbound standalone worker belongs to
        // live files. A record claiming a binding, an isolated mode or an unknown
        // mode is re-proved through the private host and fails closed; a governed
        // setup that has not bound yet is refused by the engine's own
        // startup_incomplete check before any tool or provider request.
        if (session.isolatedView !== undefined || (session.mode !== 'standalone' && session.mode !== 'governed')) {
          engine.assertOwner(session.id, 'ownerId' in args ? z.string().optional().parse(args.ownerId) : undefined);
          await route.local.isolation.assertWorkerUsable(session, signal);
        }
      }
      if (isBoardTool(name)) {
        // Board tools are record-only metadata: they never touch worker sessions,
        // dispatch inference or automatically accept work; explicit acceptance stays
        // a coordinator call. The flag is checked here (so even bad
        // ids answer feature_disabled) and again inside the board's own commit
        // guard, and the domain still checks live membership and assignment.
        if (!this.boardEnabled()) {
          throw new WorkerError('feature_disabled', 'The task board is disabled; enable codexSubagent.taskBoard.enabled in User Settings.');
        }
        const lane = boardAdmissionLane(name, args);
        const board = await route.local.board.open();
        const replay = args && typeof args === 'object' && 'ownerId' in args && typeof args.ownerId === 'string' && 'requestId' in args && typeof args.requestId === 'string' && board.hasRequest(args.ownerId, args.requestId);
        const result = await this.storageOperation(route.local, boardStorageReservation(lane), async () => invokeBoard(board, name, args), signal, /_get$|_list$/.test(name) || !!replay, lane);
        if (!result.isError && /_create$|_update$/.test(name)) {
          this.options.onChange();
        }
        return result;
      }
      if (isMailboxTool(name)) {
        // Opt-in durable mail is record-only: it never dispatches a worker, edits
        // files or changes the board. The flag is re-read here (so even bad ids
        // answer feature_disabled) and again inside the mailbox's own commit guard,
        // and the domain rechecks live membership and coordinator ownership.
        if (!this.mailboxEnabled()) {
          throw new WorkerError('feature_disabled', 'Team mail is disabled; enable codexSubagent.taskBoard.messaging.enabled (which requires codexSubagent.taskBoard.enabled) in User Settings.');
        }
        const reading = name === 'subagent_mailbox_list';
        // The domain calls this immediately before its durable publication, so a
        // cancelled call that waited behind another write never publishes.
        const commit = (): void => {
          signal?.throwIfAborted();
          this.mailboxGuard();
        };
        // A pure list reserves and accounts nothing. A send or acknowledgement is
        // first ATTEMPTED read-only, through the domain's own mutex, so an exact
        // replay or an acknowledgement that changes nothing answers here with no
        // reservation and no write: an idempotent retry never queues behind an
        // exhausted budget and never charges it. Only a call that really changes
        // durable state comes back as `mailbox_write_required`, and only then is
        // the identical argument re-run through the governed reservation. The probe
        // cannot publish (the domain refuses before its commit) and the admitted
        // path still writes solely through the fenced normal port, so neither the
        // probe nor the gap between the two can produce an unreserved write. The
        // probe completes before admission is awaited, so no mailbox or store lock
        // is held while waiting.
        const probe = reading
          ? await invokeMailbox(route.local.mailbox, name, args, commit)
          : await invokeMailbox(route.local.mailbox.readonlyPort(), name, args, commit);
        if (!probe.isError) {
          if (!reading) {
            this.options.onChange();
          }
          return probe;
        }
        // Every other failure - identity, membership, expiry, conflict, capacity,
        // cancellation or a disabled feature - is returned exactly as it was.
        if (reading || resultErrorCode(probe) !== mailboxWriteRequired) {
          return probe;
        }
        const result = await this.storageOperation(route.local, mailboxStorageReservation(),
          () => invokeMailbox(route.local!.mailbox, name, args, commit), signal);
        if (!result.isError) {
          this.options.onChange();
        }
        return result;
      }
      if (name === 'ui_board_snapshot') {
        // Trusted read-only UI view: bounded summaries only, never the raw board.
        z.object({}).strict().parse(args ?? {});
        if (!this.boardEnabled()) {
          throw new WorkerError('feature_disabled', 'The task board is disabled; enable codexSubagent.taskBoard.enabled in User Settings.');
        }
        return respond(summarizeBoard((await route.local.board.open()).snapshot()));
      }
      if (name === 'ui_parent_scope') {
        return this.invokeParent(route.local, args, signal);
      }
      if (name === 'subagent_parent') {
        const result = await this.invokeParent(route.local, args, signal);
        if (result.isError) {
          return result;
        }
        await this.discoverWorktrees(true);
        // Parent IDs are global conversation identifiers. The cwd's owner may
        // have fewer open folders than the window that initiated the request.
        const known = (await this.catalog()).flatMap(entry => entry.roots);
        for (const scope of new Set([...this.scopes, ...this.savedRoots, ...known])) {
          if (!this.scopes.has(scope)) {
            // A removed folder may now be active in another window. Reach that
            // owner, without opening an offline store just to renew/stop it.
            try {
              const response = await forward(this.options.registry, scope, 'ui_parent_scope', args, signal, scope);
              if (response.isError) {
                return response;
              }
            } catch (error) {
              if (failure(error).code !== 'host_unavailable' && !['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) {
                throw error;
              }
            }
            continue;
          }
          const other = await this.route(scope);
          if (other.local?.engine === engine) {
            continue;
          }
          const response = other.local ? await this.invokeParent(other.local, args, signal) : await this.ownerInvoke(other.root, scope, 'ui_parent_scope', args, signal);
          if (response.isError) {
            return response;
          }
        }
        return result;
      }
      if (name === 'ui_session') {
        const a = z.object({ id: identifier }).strict().parse(args);
        const session = engine.session(a.id);
        let workflow: unknown;
        if (session.isolatedView) {
          try {
            const policy = (await this.resources.status(0, 1) as { policy: { runnerCapacity: number; serviceReserve: number } }).policy;
            workflow = await route.local.isolation.workerReview(session, policy);
          } catch (error) {
            workflow = { unavailable: failure(error).message };
          }
        }
        return respond({ ...session, storeDirectory: store.directory, ...(workflow ? { workflow } : {}) });
      }
      if (name === 'ui_private_diff') {
        const a = z.object({ id: identifier, submissionId: z.string().regex(/^[a-f0-9]{64}$/), path: z.string().min(1).max(4096) }).strict().parse(args);
        return respond(await route.local.isolation.workerDiff(engine.session(a.id), a.submissionId, a.path));
      }
      if (name === 'ui_change') {
        const a = z.object({ id: identifier, changeId: changeIdentifier }).strict().parse(args); return respond(await store.readChange(a.id, a.changeId));
      }
      if (name === 'ui_revert') {
        const a = z.object({ id: identifier, changeId: changeIdentifier }).strict().parse(args);
        return respond(await engine.edit(a.id, async (s, signal) => {
          const c = await store.readChange(a.id, a.changeId);
          const hash = (text: string): string => digestText(text);
          // Explicit trusted user-revert view: model write policy must not block
          // undoing a recorded worker change, while every other check (hashes,
          // protected paths, symlinks, dirty buffers, snapshots, undo, drains)
          // and the shared write mutex remain exactly as for worker writes.
          const scoped = files.forUserRevert(s);
          if (c.kind === 'rename') {
            await scoped.execute('rename_file', { path: c.target!, target: c.path, expectedHash: hash(c.after!) }, s.permission, signal, s);
          } else if (c.before === null) {
            await scoped.execute('delete_file', { path: c.path, expectedHash: hash(c.after!) }, s.permission, signal, s);
          } else {
            await scoped.execute('write_file', { path: c.path, content: c.before, expectedHash: c.after === null ? 'new' : hash(c.after) }, s.permission, signal, s);
          }
          await store.change(a.id, draft => {
            const change = draft.changes?.find(c => c.id === a.changeId); if (change) {
              change.state = 'reverted';
            }
          });
          return { reverted: true };
        }));
      }
      if (name === 'subagent_health') {
        return respond({ ready: true, root: route.root, workspaceRoots: route.local.roots, models: await engine.models(), capabilities: files.definitions('workspace-write').map(t => t.name), diagnostics: store.diagnostics, sessionsDirectory: store.directory, taskBoard: { enabled: this.boardEnabled(), ...(route.local.board.error ? { error: route.local.board.error } : {}) }, ...(this.mailboxEnabled() ? { messaging: { enabled: true, ...(route.local.mailbox.error ? { error: route.local.mailbox.error } : {}) } } : {}) });
      }
      if (['subagent_send', 'subagent_resume'].includes(name) && args && typeof args === 'object' && 'id' in args) {
        const session = engine.session(identifier.parse(args.id));
        if (session.startup) {
          engine.assertOwner(session.id, 'ownerId' in args ? z.string().optional().parse(args.ownerId) : undefined);
          const recorded = 'requestId' in args && typeof args.requestId === 'string' && store.findOperation(digest([session.ownerId, args.requestId]));
          if (!recorded) {
            // A service follow-up checkpoints bounded control metadata.
            const bytes = (session.startup.lane === 'work' ? 32 : 4) * 1024 ** 2;
            return await route.local.lifecycle.withStorage(bytes, () => invoke(engine, name, args, signal, route.workspaceRoot), signal, session.startup.lane);
          }
        }
      }
      return await invoke(engine, name, args, signal, route.workspaceRoot);
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: failure(error) }) }] };
    } finally {
      releaseControl?.();
    }
  }
  private async invokeParent(local: Local, input: unknown, signal?: AbortSignal): Promise<ToolResult> {
    const a = z.strictObject({ ownerId: z.string().min(1).max(200), action: z.enum(['heartbeat', 'stop']), leaseSeconds: z.number().int().min(30).max(3600).default(120) }).parse(input);
    let pendingError: unknown;
    try {
      await local.lifecycle.parent(a.ownerId, a.action, a.leaseSeconds);
    } catch (error) {
      pendingError = error;
    }
    const result = await invoke(local.engine, 'subagent_parent', a, signal);
    if (pendingError && !result.isError) {
      throw pendingError;
    }
    return result;
  }
  private async storageOperation<T>(local: Pick<Local, 'store' | 'lifecycle'>, bytes: number, action: () => Promise<T>, signal?: AbortSignal, reclaim = false, lane: WorkLane = 'work', queue = true): Promise<T> {
    const enabled = this.resourcesEnabled();
    if (!enabled && !await this.resources.hasStore(local.store.directory)) {
      return action();
    }
    this.resourceUsed = true;
    if (enabled && !reclaim) {
      return local.lifecycle.withStorage(bytes, action, signal, lane, queue);
    }
    try {
      return await action();
    } finally {
      await this.resources.account(local.store.directory, () => storageUsage(local.store.directory));
    }
  }
  async list(): Promise<SessionHeader[]> {
    await this.discoverWorktrees();
    const result: SessionHeader[] = [];
    for (const root of [...this.scopes]) {
      let offset: number | null = 0;
      while (offset !== null) {
        try {
          const response: { workers: SessionHeader[]; nextOffset: number | null } = unpack(await this.invoke(root, 'subagent_list', { limit: 100, offset }));
          result.push(...response.workers); offset = response.nextOffset;
        } catch (error) {
          if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '') && !['outside_workspace', 'workspace_changed'].includes(failure(error).code)) {
            throw error;
          }
          await this.retire(root); break;
        }
      }
    }
    for (const root of this.savedRoots.filter(r => !this.scopes.has(r))) {
      const directory = await workspaceDirectory(this.options.storage, root);
      result.push(...(await SessionStore.saved(directory)).map(sessionHeader));
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async session(root: string, id: string): Promise<Session> {
    return unpack(await this.invoke(root, 'ui_session', { id }));
  }
  private async ownerInvoke(root: string, cwd: string, name: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
    try {
      return await forward(this.options.registry, cwd, name, args, signal, root);
    } catch (error) {
      if (failure(error).code !== 'host_unavailable') {
        throw error;
      }
      throw new WorkerError('host_reconnecting', 'The worker store is owned by a host that is starting or stopping. Retry shortly with the SAME requestId; another checkout cannot serve as its owner.', true);
    }
  }
  private async savedInvoke(root: string, name: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
    if (!this.savedRoots.includes(root)) {
      throw new WorkerError('workspace_changed', 'Restore the worker’s original workspace root before continuing.');
    }
    if (this.local.has(root)) {
      await this.retire(root);
    }
    // Prefer an active owner. History-only administration must not retain its
    // lock or advertise a host that could prevent another window opening root.
    try {
      return await forward(this.options.registry, root, name, args, signal, root);
    } catch (error) {
      if (failure(error).code !== 'host_unavailable' && !['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) {
        throw error;
      }
    }
    return this.mutex.run(async () => {
      if (this.closed) {
        throw new WorkerError('host_stopping', 'Workspace host is restarting.', true);
      }
      const store = new SessionStore(await workspaceDirectory(this.options.storage, root));
      const restored = this.trackStorage(store);
      await store.open();
      const board = new BoardHost(store.directory, root, this.workerResolver(store), () => this.boardEnabled(), () => this.boardGuard(),
        () => !this.resourcesEnabled(), action => store.withStorageWrite(action));
      const isolation = this.isolationHost(root, store, board);
      const engine: WorkerEngine = new WorkerEngine(store, this.options.provider, await FileTools.create([], this.options.files), this.options.settings, this.executionGovernance(() => lifecycle, false));
      const lifecycle = new WorkerLifecycle(root, store, engine, board, isolation, this.resources, this.options.provider, this.options.settings, () => {
        throw new WorkerError('workspace_changed', 'Restore this folder before worker inference or tools. Saved history remains administrable.');
      }, this.freshPinGate(), () => {
        // Reported by the lifecycle only from real accounting/acquisition/enrollment.
        this.resourceUsed = true;
      });
      try {
        if (await this.resources.recoverStoreWrite(store.directory, () => storageUsage(store.directory))) {
          this.resourceUsed = true;
        }
        const retainedStartup = await store.hasGovernedHistory();
        if (retainedStartup || this.resourcesEnabled()) {
          await lifecycle.restoreModelReservations(retainedStartup);
        }
        restored();
        if (isOfflineViewTool(name) && isIsolatedViewTool(name)) {
          // This control owns the offline store mutex. Admission must fail
          // promptly so release/cleanup can enter and reclaim the needed space.
          return await this.storageOperation({ store, lifecycle }, 32 * 1024 ** 2,
            () => isolation.invoke(name, args, engine, signal), signal,
            /_cleanup$|_release$|_status$|_result$|_read$/.test(name) || await isolation.hasReceipt(name, args), 'work', false);
        }
        if (name === 'ui_session' || name === 'ui_change') {
          const a = z.object({ id: identifier, changeId: changeIdentifier.optional() }).strict().parse(args);
          const value = name === 'ui_session' ? { ...engine.session(a.id), storeDirectory: store.directory } : await store.readChange(a.id, changeIdentifier.parse(a.changeId));
          return { content: [{ type: 'text', text: JSON.stringify(value) }] };
        }
        if (name === 'subagent_compact' && !(args as { summary?: string }).summary) {
          throw new WorkerError('workspace_changed', 'Restore this folder before generating a history summary. Saved history can still be read, exported, or deleted.');
        }
        return await invoke(engine, name, args, signal);
      } finally {
        await lifecycle.close();
        const closing = Promise.all([isolation.close(), board.close()]);
        await engine.shutdown(); await closing; await store.close();
      }
    });
  }
  /**
   * Bounded board summaries for the Task Board view: one row per live canonical
   * root, read through that root's exact owner. A failing board contributes an
   * error row so other roots and legacy workers keep refreshing. Removed roots
   * are never opened offline and saved history is left untouched.
   */
  async boardStatus(): Promise<BoardWorkspaceStatus[]> {
    if (this.closed || !this.boardEnabled()) {
      return [];
    }
    await this.discoverWorktrees();
    const statuses: BoardWorkspaceStatus[] = [];
    for (const root of [...this.scopes]) {
      try {
        statuses.push(unpack<BoardWorkspaceStatus>(await this.invoke(root, 'ui_board_snapshot', {})));
      } catch (error) {
        const problem = failure(error);
        statuses.push({ workspaceRoot: root, teams: [], tasks: [], error: `${problem.code}: ${problem.message}` });
      }
    }
    return statuses;
  }
  private async retire(root: string): Promise<void> {
    await this.mutex.run(async () => {
      const local = this.local.get(root);
      if (local) {
        // Scope validation no longer permits this root. Withdraw its bridge so
        // history requests cannot forward back to the same retiring owner.
        await local.host.close();
        await local.lifecycle.close();
        const closing = Promise.all([local.board.close(), local.mailbox.close(), local.isolation.close()]);
        await local.engine.shutdown(); await closing;
        await local.store.close();
        this.local.delete(root);
      }
      this.scopes.delete(root);
    });
  }
  async close(): Promise<void> {
    this.closed = true; clearInterval(this.leaseTimer);
    await this.mutex.run(async () => undefined);
    // Every store this window opened is kept EXCLUSIVELY owned until the aggregate
    // shutdown below has run: the final sample of an exact affected store is the only
    // thing that can clear a drain fence its own host published, and it is only safe
    // while that store's owner lock is still held.
    const owned: SessionStore[] = [];
    // The per-local effect drain runs FIRST and deliberately outside every catch: if
    // it fails, this map - and with it each root's exact owner handle and lock - stays
    // intact, because a local whose board, runner or bridge effect is still draining
    // must remain reachable so a retried close can finish it. Dropping the map here
    // would leak a root lock that nothing could ever release again.
    for (const local of [...this.local.values()]) {
      await local.lifecycle.close();
      // Keep the exact owner discoverable while effects drain. Incoming requests
      // receive host_stopping instead of falling back to an unrelated checkout.
      const closing = Promise.all([local.board.close(), local.mailbox.close(), local.isolation.close()]);
      // A sibling drain may still be awaiting (engine, bridge) when this pair fails;
      // this handler only keeps the pair from being reported as an UNHANDLED rejection
      // in that window. The `await closing` below still reports the real error once, and
      // a failing drain keeps this local - and its store lock - for a retried close.
      closing.catch(() => undefined);
      await local.engine.shutdown(); await local.host.close(); await closing;
      // Drain engine/runner/board/bridge effects first; the store itself is released
      // below, after the governor's final sample of its directory.
      owned.push(local.store);
    }
    // Every local effect is drained, so no store can be sampled by a later fallback
    // any more: ONE aggregate shutdown over exactly these stores.
    let failed = false; let failure: unknown;
    try {
      // A window that never accounted, acquired or enrolled owes the aggregate
      // nothing: a refused request must not make shutdown write an unrelated ledger.
      if (this.resourceUsed) {
        await this.resources.close(owned.map(store => store.directory));
      }
    } catch (error) {
      failed = true; failure = error;
    }
    // Ownership kept for that final sample is released after the aggregate shutdown,
    // including after ITS failure: a store this window no longer serves must not keep
    // its lock (or its effects) behind. Each local is forgotten only once its exact
    // store was really released, so a lock that could not be dropped keeps its owner
    // - and the retry that can drop it - reachable. The first shutdown error wins.
    let release: unknown;
    for (const [root, local] of [...this.local]) {
      try {
        await local.store.close();
      } catch (error) {
        release ??= error;
        continue;
      }
      this.local.delete(root);
    }
    if (failed) {
      throw failure;
    }
    if (release !== undefined) {
      throw release;
    }
  }
}

import { createHash } from 'node:crypto';
function digestText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
