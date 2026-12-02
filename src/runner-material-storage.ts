import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';

import { atomicWrite } from './storage';
import { WorkerError } from './types';

// ---------------------------------------------------------------------------
// Short, per-user physical material roots for the isolated runner pool.
//
// A runner command path is the materialized source directory it runs in. On a
// Windows host with long paths disabled, a deep store path made that directory
// long: the reported case was a 225-character path under
// `globalStorage/.../workspaces/<32hex>/runners/pool/slots/0/<32hexlease>/source`,
// where a directory operation failed. That length is a symptom, not a proven root
// cause: the failing component, the exact limit that applied (filesystem, API or
// shell) and the child tool involved were not established. Several such limits
// exist independently - the legacy Win32 per-path limit, each process's own
// handling of long paths, and the OS command-line length - and this extension's
// own Node APIs are long-path capable, so the risk sits with whatever the command
// itself invokes.
//
// What this module does is therefore narrow and honest: it owns ONE materially
// shorter alternative for exactly that physical layer,
//
//   <LOCALAPPDATA>/codex-subagent/run/<12hex store digest>/<32hex leaseId>/{s,t}
//
// so a command path derived from a deep store prefix no longer inherits that
// prefix. Everything else keeps its existing location: the pool journal, results,
// the manager caches and the aggregate runner scope. The prefix is not a Temp
// directory and not an extended-length (`\\?\`) spelling: it is a shorter
// ordinary absolute path, which lowers the compatibility risk for child tools
// that never see the store path. It does not guarantee that an arbitrary legacy
// child tool supports an arbitrarily deep tree the command itself creates, and it
// deliberately adds no length-based rejection, so long-path-capable APIs keep
// working.
//
// Ownership is durable and exact. One versioned registration in the SessionStore
// (`runner-material.json`) records the canonical store identity, its full SHA-256
// digest, the canonical LOCALAPPDATA base and the exact root. The root itself
// carries an owner marker (`owner.json`) with the same store identity, so a
// copied registration, a digest-prefix collision, a replaced root or a marker
// mismatch fails closed instead of sharing or adopting another store's files. The
// registration is persisted BEFORE the first external directory is created, and a
// registration or marker write that fails refuses the decision instead of leaving
// unaccounted files behind: the caller keeps the legacy layout rather than
// continuing.
//
// Recovery is deliberately conservative. A stored registration wins over the
// current environment, so changing LOCALAPPDATA never switches (and never
// orphans) an existing root. Unowned non-empty roots, non-plain components and
// any junction/symlink in the managed chain are refused; unknown material
// children are reported and preserved, never adopted or deleted.
// ---------------------------------------------------------------------------

/** Schema version of the stored runner-material registration. */
export const RUNNER_MATERIAL_VERSION = 1;
/** The one registration file inside the SessionStore directory. */
export const RUNNER_MATERIAL_FILE = 'runner-material.json';
/** The owner marker inside the material root. */
export const RUNNER_MATERIAL_OWNER_FILE = 'owner.json';
/** Managed parent directory under the per-user base. */
export const RUNNER_MATERIAL_APP_DIRECTORY = 'codex-subagent';
/** Managed run directory under the app directory. */
export const RUNNER_MATERIAL_RUN_DIRECTORY = 'run';
/** Materialized source directory name inside one material lease. */
export const RUNNER_MATERIAL_SOURCE_DIRECTORY = 's';
/** Lease-local temp directory name inside one material lease. */
export const RUNNER_MATERIAL_TEMP_DIRECTORY = 't';
/** Store-digest prefix length that names one store's material root. */
export const RUNNER_MATERIAL_ROOT_DIGEST_CHARS = 12;

const LEASE_ID_RE = /^[0-9a-f]{32}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const MAX_PATH_LENGTH = 8_192;
const MAX_REGISTRATION_BYTES = 4_096;
const OWNER_KIND = 'runner-material-owner';
/** Only in-flight preparations are retained; independent material roots never wait for each other. */
const materialPreparations = new Map<string, Promise<void>>();

/** Exact identity of one store's material root; the only accepted spelling. */
export interface RunnerMaterialRegistration {
  readonly version: 1;
  /** Canonical SessionStore directory this root belongs to. */
  readonly store: string;
  /** Full SHA-256 of that store path; the 12-hex prefix names the root only. */
  readonly storeDigest: string;
  /** Canonical per-user base the root was created under. */
  readonly localAppData: string;
  /** Exact material root: `<localAppData>/codex-subagent/run/<12hex>`. */
  readonly root: string;
  readonly createdAt: string;
}

/** Explicit material configuration; absent means the legacy in-store layout. */
export interface RunnerMaterialConfig {
  /** SessionStore directory the registration belongs to. */
  readonly store: string;
  /**
   * Absolute per-user base (canonical LOCALAPPDATA in production). Omitted means
   * "do not create a new registration"; an existing registration is still used.
   */
  readonly localAppData?: string;
  /** Optional write sequencing (the store's withStorageWrite) for the registration. */
  readonly withStorageWrite?: <T>(action: () => Promise<T>) => Promise<T>;
}

/** Placement facts the pool already proves for itself. */
export interface RunnerMaterialPlacement {
  readonly poolDirectory: string;
  readonly projectRoot?: string;
}

/** Exact material paths of one lease; rederived, never taken from a journal. */
export interface RunnerMaterialLeasePaths {
  readonly directory: string;
  readonly sourceDir: string;
  readonly tempDir: string;
}

const registrationSchema = z.strictObject({
  version: z.literal(RUNNER_MATERIAL_VERSION),
  store: z.string().min(1).max(MAX_PATH_LENGTH).refine(value => path.isAbsolute(value)),
  storeDigest: z.string().regex(DIGEST_RE),
  localAppData: z.string().min(1).max(MAX_PATH_LENGTH).refine(value => path.isAbsolute(value)),
  root: z.string().min(1).max(MAX_PATH_LENGTH).refine(value => path.isAbsolute(value)),
  createdAt: z.string().min(19).max(40).refine(value => ISO_RE.test(value) && Number.isFinite(Date.parse(value)))
});

const ownerMarkerSchema = z.strictObject({
  schema: z.literal(1),
  kind: z.literal(OWNER_KIND),
  store: z.string().min(1).max(MAX_PATH_LENGTH),
  storeDigest: z.string().regex(DIGEST_RE),
  root: z.string().min(1).max(MAX_PATH_LENGTH)
});

// Function DECLARATIONS (not const arrows) so TypeScript narrows control flow
// after a guard: a declared `never` return type terminates the branch.
function corrupt(message: string): never {
  throw new WorkerError('runner_material_corrupt', message);
}

function unavailable(message: string): never {
  throw new WorkerError('runner_material_unavailable', message);
}

/** True when `candidate` equals or sits inside `root` (native comparison). */
function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Native path identity: Windows compares case-insensitively, POSIX exactly. Two
 * spellings of the same existing directory - a drive-letter/document case or an
 * alias through a junction - are the same identity once both are canonicalized.
 */
export function samePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function lstatOrNull(target: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | null> {
  try {
    return await fs.lstat(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

/** `plain` is the only usable state; a link is never a usable component. */
async function plainDirectoryState(target: string): Promise<'plain' | 'missing' | 'unsafe'> {
  const stat = await lstatOrNull(target);
  if (stat === null) {
    return 'missing';
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return 'unsafe';
  }
  return 'plain';
}

/**
 * Canonicalize a path with native semantics, resolving existing ancestors and
 * keeping not-yet-created components verbatim. A linked ancestor therefore shows
 * up as its real target, which is what an alias check must compare.
 */
export async function canonicalMaterialPath(input: string): Promise<string> {
  let at = path.resolve(input);
  const missing: string[] = [];
  for (;;) {
    try {
      return path.join(await fs.realpath(at), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(at);
      if (parent === at) {
        throw error;
      }
      missing.push(path.basename(at));
      at = parent;
    }
  }
}

/** Full SHA-256 of the resolved store path; the root name uses its 12-hex prefix. */
export function materialStoreDigest(store: string): string {
  return createHash('sha256').update(path.resolve(store)).digest('hex');
}

/** The one accepted material root spelling for a base and store. */
export function materialRootFor(localAppData: string, store: string): string {
  return path.join(path.resolve(localAppData), RUNNER_MATERIAL_APP_DIRECTORY, RUNNER_MATERIAL_RUN_DIRECTORY,
    materialStoreDigest(store).slice(0, RUNNER_MATERIAL_ROOT_DIGEST_CHARS));
}

/** Every managed component, outermost first; all must be plain directories. */
export function materialRootChain(registration: RunnerMaterialRegistration): string[] {
  const app = path.join(registration.localAppData, RUNNER_MATERIAL_APP_DIRECTORY);
  const run = path.join(app, RUNNER_MATERIAL_RUN_DIRECTORY);
  return [registration.localAppData, app, run, registration.root];
}

/**
 * Exact lease paths, rederived from the authoritative registration. A journal
 * value is only ever compared against this result, never trusted as an input.
 */
export function materialLeasePaths(registration: RunnerMaterialRegistration, leaseId: string): RunnerMaterialLeasePaths {
  if (typeof leaseId !== 'string' || !LEASE_ID_RE.test(leaseId)) {
    unavailable(`A material lease id must be 32 lowercase hex characters, got ${JSON.stringify(leaseId)}.`);
  }
  const directory = path.join(registration.root, leaseId);
  return Object.freeze({
    directory,
    sourceDir: path.join(directory, RUNNER_MATERIAL_SOURCE_DIRECTORY),
    tempDir: path.join(directory, RUNNER_MATERIAL_TEMP_DIRECTORY)
  });
}

/** Validate and copy one registration value; anything else is corrupt metadata. */
export function validateMaterialRegistration(value: unknown): RunnerMaterialRegistration {
  const parsed = registrationSchema.safeParse(value);
  if (!parsed.success) {
    corrupt('Restore the runner material registration: ' + parsed.error.message);
  }
  const registration = parsed.data;
  if (registration.storeDigest !== materialStoreDigest(registration.store)) {
    corrupt('The runner material registration does not carry the full digest of its store path.');
  }
  if (registration.root !== materialRootFor(registration.localAppData, registration.store)) {
    corrupt('The runner material registration does not carry its exact derivable root.');
  }
  return Object.freeze({ ...registration });
}

/**
 * Validate and copy the optional material configuration. Bounded exactly like
 * every other runner configuration: an absolute store, an optional absolute
 * base and an optional write-sequencing function, and nothing else.
 */
export function validateMaterialConfig(value: unknown): RunnerMaterialConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    unavailable('Runner material configuration must be an object.');
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !['store', 'localAppData', 'withStorageWrite'].includes(key))) {
    unavailable('Runner material configuration accepts only store, localAppData and withStorageWrite.');
  }
  const store = record.store;
  if (typeof store !== 'string' || store.length === 0 || store.length > MAX_PATH_LENGTH || !path.isAbsolute(store)) {
    unavailable('A runner material store must be a non-empty absolute path.');
  }
  const localAppData = record.localAppData;
  if (localAppData !== undefined
    && (typeof localAppData !== 'string' || localAppData.length === 0 || localAppData.length > MAX_PATH_LENGTH || !path.isAbsolute(localAppData))) {
    unavailable('A runner material base must be a non-empty absolute path when supplied.');
  }
  const withStorageWrite = record.withStorageWrite;
  if (withStorageWrite !== undefined && typeof withStorageWrite !== 'function') {
    unavailable('Runner material withStorageWrite must be a function when supplied.');
  }
  return Object.freeze({
    store: path.resolve(store),
    ...(localAppData === undefined ? {} : { localAppData: path.resolve(localAppData as string) }),
    ...(withStorageWrite === undefined ? {} : { withStorageWrite: withStorageWrite as RunnerMaterialConfig['withStorageWrite'] })
  });
}

/** Bounded, plain-file read of one metadata file; absence is `undefined`. */
async function readBoundedFile(file: string, limit: number, label: string): Promise<string | undefined> {
  const stat = await lstatOrNull(file);
  if (stat === null) {
    return undefined;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) {
    corrupt(`Restore the plain bounded ${label} at ${file}.`);
  }
  return fs.readFile(file, 'utf8');
}

/**
 * Read this store's registration, if one exists.
 *
 * The registration is bound to one exact canonical store: a copied registration
 * from another store (with a perfectly valid digest, root and owner marker of its
 * own) is refused instead of being adopted and charged to this store. Any
 * malformed, oversized, non-plain or inconsistent registration also fails closed
 * rather than being read as "no registration", which would silently start a
 * second root or orphan the first one.
 */
export async function readMaterialRegistration(store: string): Promise<RunnerMaterialRegistration | undefined> {
  const file = path.join(path.resolve(store), RUNNER_MATERIAL_FILE);
  const text = await readBoundedFile(file, MAX_REGISTRATION_BYTES, 'runner material registration');
  if (text === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    corrupt(`The runner material registration at ${file} is not valid JSON.`);
  }
  const registration = validateMaterialRegistration(parsed);
  const canonical = await canonicalMaterialPath(store);
  if (!samePath(registration.store, canonical) && !samePath(registration.store, store)) {
    corrupt(`The runner material registration at ${file} belongs to a different store (${registration.store}).`);
  }
  return registration;
}

/** The exact owner-marker text expected in the registered root. */
function ownerMarkerText(registration: RunnerMaterialRegistration): string {
  return JSON.stringify({
    schema: 1, kind: OWNER_KIND, store: registration.store, storeDigest: registration.storeDigest, root: registration.root
  });
}

/**
 * Verify the root's durable ownership. A marker that names another store (for
 * example a 12-hex digest-prefix collision) is a hard failure, and a root that
 * already holds entries without a marker is never adopted.
 */
async function ownerMarkerState(registration: RunnerMaterialRegistration): Promise<'empty' | 'owned'> {
  const markerFile = path.join(registration.root, RUNNER_MATERIAL_OWNER_FILE);
  const text = await readBoundedFile(markerFile, MAX_REGISTRATION_BYTES, 'runner material owner marker');
  if (text === undefined) {
    const names = await materialChildren(registration.root);
    if (names.length > 0) {
      corrupt(`The runner material root ${registration.root} holds entries but no owner marker; unowned material files are neither adopted nor charged.`);
    }
    return 'empty';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    corrupt(`The runner material owner marker at ${markerFile} is not valid JSON.`);
  }
  const marker = ownerMarkerSchema.safeParse(parsed);
  if (!marker.success || marker.data.store !== registration.store || marker.data.storeDigest !== registration.storeDigest
    || marker.data.root !== registration.root) {
    corrupt(`The runner material root ${registration.root} is owned by another store; refuse to share or adopt it.`);
  }
  return 'owned';
}

/** Directory entries of a material root; a missing root has none. */
async function materialChildren(root: string): Promise<string[]> {
  const stat = await lstatOrNull(root);
  if (stat === null) {
    return [];
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    corrupt(`The runner material root ${root} is not a plain directory; refuse to use it.`);
  }
  return fs.readdir(root);
}

/**
 * Entries of this store's registered material root other than the owner marker.
 * Used to prove that a fresh pool start cannot sit above an untracked tree.
 */
export async function materialLeaseChildren(store: string): Promise<string[]> {
  const registration = await readMaterialRegistration(store);
  if (registration === undefined) {
    return [];
  }
  return (await materialChildren(registration.root)).filter(name => name !== RUNNER_MATERIAL_OWNER_FILE);
}

/**
 * Verify every managed component is a plain directory. Used before creating or
 * removing one lease, so a swapped or junctioned component is never traversed.
 */
export async function assertRunnerMaterialChain(registration: RunnerMaterialRegistration): Promise<void> {
  for (const component of materialRootChain(registration)) {
    if (await plainDirectoryState(component) !== 'plain') {
      throw new WorkerError('runner_material_unsafe',
        `${component} is not a plain directory; refusing to traverse the runner material root.`);
    }
  }
}

/**
 * Verify the managed chain is plain AND the root still carries this store's exact
 * owner marker. A root replaced by an ordinary (plain) directory, or one owned by
 * another store, is refused before any lease there is created, traversed or
 * purged.
 */
export async function assertRunnerMaterialOwnership(registration: RunnerMaterialRegistration): Promise<void> {
  await assertRunnerMaterialChain(registration);
  if (await ownerMarkerState(registration) !== 'owned') {
    throw new WorkerError('runner_material_unowned',
      `The runner material root ${registration.root} no longer carries this store's owner marker.`);
  }
}

/**
 * Claim the root's owner marker with a single exclusive create.
 *
 * The claim is `wx`, so an existing file can never be replaced or overwritten:
 * a competing claimant, or a root another store already took, is never renamed
 * over. An existing marker is accepted only when it carries exactly this store's identity; anything else -
 * including a partially written marker left by an interrupted claim, which is
 * never repaired automatically - fails closed for operator inspection.
 * Same-host preparations are serialized until writing and flushing finish, so
 * their readers cannot mistake an active claim's empty file for an abandoned one.
 */
async function claimOwnerMarker(registration: RunnerMaterialRegistration): Promise<void> {
  const markerFile = path.join(registration.root, RUNNER_MATERIAL_OWNER_FILE);
  // Re-prove the root immediately before the claim.
  if (await plainDirectoryState(registration.root) !== 'plain') {
    unavailable(`${registration.root} is not a plain directory; refusing to claim its owner marker.`);
  }
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(markerFile, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new WorkerError('runner_material_storage',
        `The runner material owner marker could not be created: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Somebody published a marker first: accept it ONLY as this exact store.
    if (await ownerMarkerState(registration) !== 'owned') {
      corrupt(`The runner material root ${registration.root} was claimed by another owner; refusing to adopt it.`);
    }
    return;
  }
  try {
    await handle.writeFile(ownerMarkerText(registration), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Create the managed chain one component at a time and claim the owner marker,
 * proving each parent immediately before its child is created. Nothing is ever
 * created recursively or through an unverified component. A marker write that
 * fails removes the directories this call created and rethrows, so a failed
 * registration never leaves a half-owned root behind.
 */
export async function prepareRunnerMaterialRoot(registration: RunnerMaterialRegistration): Promise<void> {
  const root = path.resolve(registration.root);
  const key = process.platform === 'win32' ? root.toLowerCase() : root;
  const previous = materialPreparations.get(key) ?? Promise.resolve();
  // A failed preparation still reports its own failure; the next caller must
  // recheck the durable marker, including any partial bytes that failure left.
  const preparation = previous.catch(() => undefined).then(() => prepareRunnerMaterialRootOnce(registration));
  materialPreparations.set(key, preparation);
  try {
    await preparation;
  } finally {
    if (materialPreparations.get(key) === preparation) {
      materialPreparations.delete(key);
    }
  }
}

async function prepareRunnerMaterialRootOnce(registration: RunnerMaterialRegistration): Promise<void> {
  const [, app, run, root] = materialRootChain(registration);
  const base = registration.localAppData;
  if (await plainDirectoryState(base) !== 'plain') {
    unavailable(`The runner material base ${base} is not a plain existing directory; the current runner layout is retained.`);
  }
  const created: string[] = [];
  for (const [parent, child] of [[base, app], [app, run], [run, root]]) {
    const state = await plainDirectoryState(child);
    if (state === 'unsafe') {
      unavailable(`${child} is not a plain directory; the runner material root cannot be used.`);
    }
    if (state === 'missing') {
      if (await plainDirectoryState(parent) !== 'plain') {
        unavailable(`${parent} is not a plain directory; refusing to create ${child} through it.`);
      }
      try {
        await fs.mkdir(child, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new WorkerError('runner_material_storage',
            `The runner material directory ${child} could not be created: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      created.push(child);
    }
    if (await plainDirectoryState(child) !== 'plain') {
      unavailable(`${child} is not a plain directory; the runner material root cannot be used.`);
    }
  }
  try {
    if (await ownerMarkerState(registration) !== 'owned') {
      await claimOwnerMarker(registration);
    }
  } catch (error) {
    // A root we cannot prove is not left behind as unaccounted material.
    for (const directory of [...created].reverse()) {
      await fs.rmdir(directory).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Prove the root is physically disjoint from the store, the pool and the project.
 *
 * Lexical containment is checked first and canonical containment second, because
 * a project or pool alias (a junction/symlink onto an ancestor of the root) would
 * pass a purely lexical test and then write into the project. Both proofs run
 * before the first external directory exists.
 */
async function assertPlacement(registration: RunnerMaterialRegistration, placement: RunnerMaterialPlacement): Promise<void> {
  const store = path.resolve(registration.store);
  const root = path.resolve(registration.root);
  const pool = path.resolve(placement.poolDirectory);
  const lexical = [[store, 'store'], [pool, 'pool']] as const;
  for (const [other] of lexical) {
    if (within(other, root) || within(root, other)) {
      unavailable(`The runner material root ${root} must sit outside both its store ${store} and the pool ${pool}.`);
    }
  }
  if (placement.projectRoot !== undefined) {
    const project = path.resolve(placement.projectRoot);
    if (within(project, root) || within(root, project)) {
      unavailable(`The runner material root ${root} must sit outside the project root ${project}.`);
    }
  }
  const [canonicalStore, canonicalPool, canonicalRoot] = await Promise.all([
    canonicalMaterialPath(store), canonicalMaterialPath(pool), canonicalMaterialPath(root)
  ]);
  const canonicalProject = placement.projectRoot === undefined ? undefined : await canonicalMaterialPath(placement.projectRoot);
  const others: [string, string][] = [[canonicalStore, 'store'], [canonicalPool, 'pool']];
  if (canonicalProject !== undefined) {
    others.push([canonicalProject, 'project root']);
  }
  for (const [other, label] of others) {
    if (within(other, canonicalRoot) || within(canonicalRoot, other)) {
      unavailable(`The runner material root ${root} resolves inside or around the ${label} ${other}; refusing to materialize there.`);
    }
  }
}

/**
 * Resolve this store's material root.
 *
 * A persisted registration always wins, so a changed (or missing) environment
 * never switches roots and never orphans material files. Without one, a new
 * registration is persisted durably BEFORE any external directory exists; a write
 * failure refuses the decision. Without a usable base the legacy layout is
 * retained and `undefined` is returned.
 */
export async function resolveRunnerMaterial(config: RunnerMaterialConfig, placement: RunnerMaterialPlacement): Promise<RunnerMaterialRegistration | undefined> {
  const store = path.resolve(config.store);
  const existing = await readMaterialRegistration(store);
  // Every creation step - the registration, its readback, the managed chain and
  // the owner marker - runs inside this one store write scope, so a census taken
  // against the committed registration can never observe a transient unowned
  // root, an uncharged marker or a registration whose root is not yet complete.
  const withinWrite = <T>(action: () => Promise<T>): Promise<T> =>
    config.withStorageWrite === undefined ? action() : config.withStorageWrite(action);
  if (existing !== undefined) {
    await assertPlacement(existing, placement);
    await withinWrite(async () => {
      await prepareRunnerMaterialRoot(existing);
      await assertRunnerMaterialOwnership(existing);
    });
    return existing;
  }
  if (config.localAppData === undefined) {
    return undefined;
  }
  const base = path.resolve(config.localAppData);
  if (await plainDirectoryState(base) !== 'plain') {
    // An unusable base keeps the current layout instead of failing the host.
    return undefined;
  }
  const localAppData = await fs.realpath(base);
  if (await plainDirectoryState(store) !== 'plain') {
    unavailable(`The runner material store ${store} is not a plain existing directory; no external material root was created.`);
  }
  const canonicalStore = await fs.realpath(store);
  const registration: RunnerMaterialRegistration = Object.freeze({
    version: RUNNER_MATERIAL_VERSION as 1,
    store: canonicalStore,
    storeDigest: materialStoreDigest(canonicalStore),
    localAppData,
    root: materialRootFor(localAppData, canonicalStore),
    createdAt: new Date().toISOString()
  });
  await assertPlacement(registration, placement);
  // Every component that already exists must be plain BEFORE the registration
  // is published; nothing is created through an unverified component.
  for (const component of materialRootChain(registration)) {
    if (await plainDirectoryState(component) === 'unsafe') {
      unavailable(`${component} is not a plain directory; the runner material root cannot be used.`);
    }
  }
  const file = path.join(store, RUNNER_MATERIAL_FILE);
  let persisted: RunnerMaterialRegistration | undefined;
  try {
    await withinWrite(async () => {
      // The registration is durable BEFORE any external directory exists, and the
      // readback plus the root and its owner marker complete inside the SAME write
      // scope, so the committed registration never describes a partially created
      // root and the marker bytes are part of the following census.
      await atomicWrite(file, JSON.stringify(registration), 0o600);
      const readback = await readMaterialRegistration(store);
      if (readback === undefined || !samePath(readback.store, canonicalStore)
        || readback.storeDigest !== registration.storeDigest || readback.root !== registration.root
        || readback.localAppData !== registration.localAppData) {
        throw new WorkerError('runner_material_storage',
          `The runner material registration at ${file} did not read back as its exact identity; no external material root is used.`);
      }
      await prepareRunnerMaterialRoot(readback);
      persisted = readback;
    });
  } catch (error) {
    if (error instanceof WorkerError) {
      throw error;
    }
    throw new WorkerError('runner_material_storage',
      `The runner material registration could not be established, so no external material root is used: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (persisted === undefined) {
    throw new WorkerError('runner_material_storage',
      `The runner material registration at ${file} was not established; no external material root is used.`);
  }
  return persisted;
}

/**
 * Charge one store's registered external material root through the caller's own
 * conservative walker, so material bytes share that walker's entry budget and
 * never-follow-links rules instead of a second accounting implementation.
 *
 * An absent registration charges 0, and an absent root charges 0 without ever
 * proving that any lease drained. A malformed registration, a non-plain root, a
 * linked component or a foreign marker fails closed. A root that has no marker
 * yet and holds nothing charges 0, because it cannot hide bytes.
 */
export async function materialStorageBytes(store: string, walk: (at: string) => Promise<number>): Promise<number> {
  const registration = await readMaterialRegistration(store);
  if (registration === undefined) {
    return 0;
  }
  const rootStat = await lstatOrNull(registration.root);
  if (rootStat === null) {
    return 0;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    corrupt(`The registered runner material root ${registration.root} is not a plain directory; storage cannot be accounted safely.`);
  }
  await assertRunnerMaterialChain(registration);
  if (await ownerMarkerState(registration) === 'empty') {
    return 0;
  }
  return walk(registration.root);
}
