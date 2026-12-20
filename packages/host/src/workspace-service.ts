/**
 * Owns the open workspace: the folder scan behind the picker, the manifest, one
 * {@link ProjectHost} per project reference, the `entityId → projectId` index every IPC
 * channel routes through, and `workspace-state.json`.
 *
 * Path authority (ADR-0005, extended by the workspaces spec §6): the only roots this class
 * ever touches are `<userData>/workspaces/<workspaceId>`, the absolute folder a *linked*
 * project reference names, and a folder the user just chose in a native dialog — and a linked
 * or exported path only ever enters the manifest (or a write) from that dialog pick, made in
 * main and recorded in `DialogPicks`. Nothing here accepts a path from the renderer, and
 * deletion is trash-only through the injected {@link WorkspaceServiceDeps.trash} (never an
 * `rm` of anything under `userData`, and never anything at all under a linked root).
 *
 * The folder picker is injected ({@link WorkspaceServiceDeps.dialogs}), which is the whole point
 * of these methods taking a `Caller`.
 */

import type { HostState } from './host/host-state.js';
import type { Caller } from './host/platform.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { isInsideReal, realpathOfPrefix } from './path-containment.js';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  activeEnvironmentFor,
  allContainers,
  assertBranchName,
  assertEnvironmentInScope,
  assertPathSegment,
  assertRemoteUrl,
  createProject,
  createWorkspace,
  createWorkspaceEnvironment,
  DEFAULT_GIT_SHARE_SETTINGS,
  DEFAULT_SYNC_SETTINGS,
  environmentsForProject,
  exportCollection,
  grpcApisOf,
  isTeamSecretsPath,
  loadLocalState,
  loadProject,
  loadWorkspace,
  nodeFs,
  parseLocalSecretSources,
  parseSecretSources,
  probeTlsChain,
  ProjectError,
  reidentifyProject,
  restApisOf,
  saveLocalState,
  saveProject,
  saveShare,
  saveWorkspace,
  scopeChangeMessage,
  secretNamesInValue,
  secretRefsInValue,
  secretSourcesHash,
  serializeSecretSources,
  shareSyncSettings,
  slugify,
  soapInterfacesOf,
  TEAM_SECRETS_DIR,
  uniqueSlug,
  WirebenchError,
  WORKSPACE_ENVIRONMENTS_DIR,
  WORKSPACE_JOINING_DIR,
  WORKSPACE_MANIFEST,
  WORKSPACE_PROJECTS_DIR,
  WORKSPACE_SHARE_FILE,
  workspaceDir,
  WorkspaceError,
  workspaceManifestFile,
  workspaceProjectDir,
  WORKSPACES_DIR,
  writeFileAtomic,
  wsApisOf,
  createBuiltinRegistry,
  apiDir,
} from '@wirebench/engine';
import type { EgressPolicy, ExtensionRegistry, ProtocolRegistry } from '@wirebench/engine';
import type {
  FeatureState,
  CollectionExportFormat,
  CollectionExportResult,
  FsLike,
  GitCli,
  GitShareSettings,
  IssuedTokenSource,
  LocalSecretSource,
  PemCertificateSummary,
  Project,
  SaveResult,
  SecretSourceIssue,
  ServerAccount,
  SharedSecretSource,
  SyncSettings,
  TeamWorkspace,
  TlsOptions,
  Workspace,
  WorkspaceEnvironment,
  WorkspaceLocalState,
  WorkspaceProjectRef,
  WorkspaceShare,
} from '@wirebench/engine';
import type { RecordsReadPicks, RecordsWritePicks, ReadPicks } from './dialog-picks.js';
import { applyColorAndProtection } from './environment-flags.js';
import type { EngineService } from './engine-service.js';
import type { CurrentValuesStore } from './current-values.js';
import type { SecretSourcesSnapshot } from './secret-sources-service.js';
import {
  NOTHING_OPEN,
  secretSourceRenameIssue,
  secretSourcesStateOf,
  withSecretSourceEntry,
} from './secret-sources-state.js';
import type { GlobalProperties } from './global-properties.js';
import type { HistoryService } from './history-service.js';
import type { PreferencesService } from './preferences.js';
import { isWorkspaceManagedDir, isWorkspaceManagedPath, ProjectWatcher, SELF_WRITE_TTL_MS } from './project-watch.js';
import { ProjectHost } from './project-host.js';
import { copyEndpointKey, rekeyEndpoints, renamedContainerSlugs } from './endpoint-renames.js';
import { checkCertificates } from './certificate-expiry.js';
import type { KindRouters } from './kinds/kind-main.js';
import { KIND_ENTITY_IDS, KIND_ROUTES, type KindEntityIds } from './kinds/kind-routes.js';
import { requireFeatureEnabled, requireKindEnabled } from './project-mutations.js';
import { KINDS, type KindId } from '@wirebench/wire/kinds/kind-module';
import type { ProjectRouter } from './project-router.js';
import type { SecretScanSessions } from './secret-scan-session.js';
import type { SecretUse, TeamSecretsService } from './team-secrets-service.js';
import type { SecretStore } from './secrets.js';
import type { AccountService } from './account-service.js';
import type { AuditTarget } from './audit/reporter.js';
import { withToken, type TokenSource } from './server-token.js';
import type { ConflictSides } from './sync/backend.js';
import { createSyncBackend, SERVER_SYNC_UNAVAILABLE_ERROR, type ServerSyncServices } from './sync/create-backend.js';
import { HeldChanges } from './sync/held-changes.js';
import type { HeldBatch } from './sync/held-changes.js';
import { fillConflictProjectIds, planPull } from './sync/pull-plan.js';
import { readRecordingFlags, SERVER_STATE_DIR } from './sync/server-state.js';
import type { FeaturesRun, ResolvedFeatures } from './features/startup.js';
import { SyncService } from './sync/sync-service.js';
import type { SyncServiceDeps } from './sync/sync-service.js';
import type { SyncConflictWire, SyncPulledEvent, SyncStatusWire } from './sync/types.js';
import {
  copyProjectPayload,
  errorMessage,
  isEmptyDir,
  requireAbsolute,
  requireWorkspaceId,
  resolveWorkspaceTree,
} from './workspace-files.js';
import {
  copyProjectIntoWorkspace,
  joinFromFolder,
  joinFromServer,
  joinRemote,
  keepLegacyActiveEnvironment,
  migrateLegacyActiveEnvironment,
  nodeFileOps,
  openableTeamWorkspaces,
  serverShareTargets,
  shareAsGit,
  shareToFolder,
  shareToServer,
  stopSharing,
} from './workspace-share.js';
import type {
  OpenableTeamWorkspace,
  ServerShareRequest,
  ShareDeps,
  WorkspaceDialogs,
  WorkspaceFileOps,
} from './workspace-share.js';
import { WorkspaceState } from './workspace-state.js';
import { recordToFiles, UnsavedStore } from './unsaved-store.js';
import type { ProjectWire, WorkspaceRestoredResponse } from '@wirebench/wire/wire-types';
import type { GrpcRequestPatchWire } from '@wirebench/wire/kinds/grpc/wire';
import type { RestRequestPatchWire } from '@wirebench/wire/kinds/rest/wire';
import type { RequestPatchWire } from '@wirebench/wire/kinds/soap/wire';
import type { WsRequestPatchWire } from '@wirebench/wire/kinds/ws/wire';
import type { McpRequestPatchWire } from '@wirebench/wire/kinds/mcp/wire';
import type {
  CertificatesCheckResponse,
  EngineProgressEvent,
  HydrationStatus,
  SecretSourcesSetRequest,
  SecretSourcesState,
  SyncSettingsPatchWire,
  UnsavedRestoreNoticeWire,
  WorkspaceChange,
  WorkspaceEnvironmentWire,
  WorkspaceProjectWire,
  WorkspaceShareWire,
  WorkspaceSummaryWire,
  WorkspaceWire,
  AppFeaturesWire,
  FeatureStateWire,
  SyncApiHistoryWire,
} from '@wirebench/wire/wire-base';

/**
 * How long after a change a project's unsaved-changes record is rewritten. Short enough that a
 * crash costs only the last moment of work, long enough that typing does not write per keystroke.
 */
export const UNSAVED_RECORD_DEBOUNCE_MS = 2_000;

/** The SSH hosts file, at the tree root; the workspace watcher reports it apart from the manifest. */
const HOSTS_FILE_PATH = 'hosts.yaml';
/** The SSH snippets file, beside `hosts.yaml`; reported apart from the manifest too. */
const SNIPPETS_FILE_PATH = 'snippets.yaml';

/**
 * What the service raises. Every project-scoped hook carries the `projectId` its host belongs
 * to, which is what lets one renderer hold several projects at once.
 */
export interface WorkspaceHooks {
  /** The open workspace changed (opened, closed, renamed, a project's status moved). */
  readonly onChanged?: (workspace: WorkspaceWire | null) => void;
  /** A workspace was deleted: what main keeps for it outside its folder (its cookies, its current values) goes too. */
  readonly onDeleted?: (workspaceId: string) => void;
  /** One project's model changed; `null` means that host closed. */
  readonly onProjectChanged?: (projectId: string, project: ProjectWire | null) => void;
  /** Files under one project's folder changed outside the app. */
  readonly onProjectChangedOnDisk?: (projectId: string, paths: readonly string[]) => void;
  /**
   * The workspace-level reload triggered by an outside edit to `workspace.yaml` or
   * `environments/*.yaml` failed to load (most often unparsable YAML mid-write); the in-memory
   * model was left untouched. `paths` is the batch that triggered the attempt.
   */
  readonly onWorkspaceChangedOnDisk?: (workspaceId: string, paths: readonly string[], message: string) => void;
  /** `hosts.yaml` at the tree root changed on disk (an outside edit, or this app's own save). */
  readonly onHostsFileChanged?: (workspaceId: string) => void;
  /** `snippets.yaml` at the tree root changed on disk (an outside edit, or this app's own save). */
  readonly onSnippetsFileChanged?: (workspaceId: string) => void;
  /** One interface of one project finished (or failed) re-importing. */
  readonly onHydration?: (
    projectId: string,
    event: { interfaceId: string; status: HydrationStatus; message?: string },
  ) => void;
  /** Import progress, forwarded from whichever host raised it. */
  readonly onProgress?: (event: EngineProgressEvent) => void;
  /** The open shared workspace's sync status changed (including `syncing` while an operation runs). */
  readonly onSyncStatus?: (workspaceId: string, status: SyncStatusWire) => void;
  /** A pull (or a finished merge) was applied: clean hosts reloaded, dirty ones told their files changed. */
  readonly onSyncPulled?: (event: SyncPulledEvent) => void;
  /** A merge stopped on conflicts; each conflict's `projectId` is filled from its `projects/<slug>/` path. */
  readonly onSyncConflict?: (workspaceId: string, conflicts: readonly SyncConflictWire[]) => void;
  /** A commit needs a name and email first; `sync().setIdentity` retries it. */
  readonly onGitIdentityNeeded?: (workspaceId: string) => void;
  /**
   * Where the open workspace's desktop audit events go (desktop audit events §2.4): told as a
   * workspace opens, `undefined` as it closes, and again after each fetch (`fetched`), which carries
   * the head's `recordDesktopActivity`. A local or folder workspace's target is `undefined`.
   */
  readonly onAuditTarget?: (target: AuditTarget | undefined, fetched: boolean) => void;
}

/** Everything {@link WorkspaceService} needs; all of it injected, none of it from `electron`. */
export interface WorkspaceServiceDeps {
  /** Electron's `userData` directory: `workspaces/` and `workspace-state.json` live under it. */
  readonly userDataDir: string;
  /** The single in-process engine every host shares. */
  readonly engine: EngineService;
  /** This host's state, handed on to every project host it opens. */
  readonly hostState: Pick<HostState, 'redactor' | 'e2eTrustAnchors' | 'systemValues'>;
  /** The `${#Global#name}` scope. Omitted in tests that never expand properties. */
  readonly globals?: Pick<GlobalProperties, 'get'>;
  /** Resolves `passwordRef`s at import time. Omitted in tests that never import with auth. */
  readonly secrets?: Pick<SecretStore, 'get'>;
  /** The user's preferences, folded into every send input. */
  readonly preferences?: Pick<PreferencesService, 'get'>;
  /**
   * The session's native-dialog picks; the only evidence a path outside a project is readable.
   * The hosts consume the read-check half; the link/import/export/locate pickers *record* into
   * it, which is why the full `DialogPicks` shape is wanted here and not just {@link ReadPicks}.
   */
  readonly picks?: ReadPicks & RecordsReadPicks & RecordsWritePicks;
  /** Answers Chromium's PAC-style proxy string for a URL; omitted in tests. */
  readonly resolveSystemProxy?: (url: string) => Promise<string | undefined>;
  /** The session's issued-token cache, which every host's WS-Security preview peeks at; omitted in tests. */
  readonly issuedTokens?: IssuedTokenSource;
  /** One history file per open project, shared by every window's service (each holds its own). */
  readonly history: Pick<HistoryService, 'open' | 'close'> & Partial<Pick<HistoryService, 'newestFor'>>;
  /**
   * `workspace-state.json`, shared by every window's service so their writes queue one after another.
   * Omitted, the service makes its own.
   */
  readonly state?: WorkspaceState;
  /**
   * Whether this service empties `.joining/` when it starts. Only the first window's does: a later
   * window's must not delete a clone another window's join is making. Default true.
   */
  readonly sweepJoining?: boolean;
  /** The kinds this run has on, handed to each project host. Absent, all. Superseded by `features` when set. */
  readonly enabledKinds?: readonly KindId[];
  /** The engine registry for this run, handed to each project host for its loads, saves and sends. */
  readonly registry?: ProtocolRegistry;
  /**
   * This run's feature switches (phase 4 spec §4.2): the machine's preference, which a server share's
   * team policy restricts further (§6.2). Each workspace's project hosts get the registry resolved for it.
   */
  readonly features?: FeaturesRun;
  /**
   * Whether this host keeps workspaces of its own on the machine: local ones and git or folder shares.
   * `false` on a platform without the `files` capability (the server's), where only a server workspace
   * opens; the rest answer `host-capability-missing`. Default true.
   */
  readonly machineFiles?: boolean;
  /** The egress rule a certificate probe and a gRPC rediscovery are held to (`HostPlatform.network`); absent, none. */
  readonly egress?: EgressPolicy;
  /**
   * Whether another window holds `workspaceId` open. Opening, renaming or deleting it from this one is
   * refused (`workspace-open-elsewhere`), so one workspace's files have one writer. Omitted, never.
   */
  readonly heldElsewhere?: (workspaceId: string) => boolean;
  /**
   * Takes `workspaceId` over from the window that holds it: that window hands over its drafts and closes it, and
   * resolves `true` once it has. Only a host whose callers are browser tabs passes it (opening a link in a new tab is
   * routine there); without it, or when it resolves `false`, an open of a held workspace is refused as before.
   */
  readonly takeOver?: (workspaceId: string) => Promise<boolean>;
  /**
   * Closes every WebSocket session belonging to `projectId` — all of them when it is omitted —
   * and resolves once each has written its History entry.
   *
   * Awaited before a project's history file is closed, so a session the user left open does not
   * lose its entry to the project closing under it. Injected (the engine in the app, nothing in
   * tests that never open one) so this file stays free of the engine.
   */
  readonly closeWsSessions?: (projectId?: string) => Promise<void>;
  readonly hooks?: WorkspaceHooks;
  /**
   * Moves a folder to the OS trash. Injected (`shell.trashItem` in the app, a folder move in
   * e2e) so this file stays free of `electron` — and so deletion can never become an `rm`.
   */
  readonly trash?: (path: string) => Promise<void>;
  /** Overrides the filesystem workspace/project writes go through. Test-only (deferred writes). */
  readonly fs?: FsLike;
  /** Clock, injectable so tests can pin `createdAt`/`lastOpenedAt`. */
  readonly now?: () => Date;
  /**
   * Debounce for the workspace-level watcher (see the "workspace-level watcher" region below).
   * Test-only; defaults to {@link DEFAULT_DEBOUNCE_MS}.
   */
  readonly watchDebounceMs?: number;
  /**
   * Finds git for a shared workspace, located afresh on every open; resolving `undefined` means no
   * git is available (a git share then opens with a `git-not-found` status instead of syncing).
   * Omitted in tests that never open a shared workspace.
   */
  readonly git?: () => Promise<GitCli | undefined>;
  /** The empty `core.hooksPath` directory every `GitCli` is built with (clones and inits need it). */
  readonly hooksDir?: string;
  /** The folder pickers share and join run; the native ones in the app, a test's own otherwise. */
  readonly dialogs?: WorkspaceDialogs;
  /** rename/cp/rm for moving a tree between folders; `node:fs` unless a test injects its own. */
  readonly files?: WorkspaceFileOps;
  /**
   * The open projects' secret scans: a shared workspace holds its automatic commits while they
   * have unreviewed findings. Omitted in tests that never scan (nothing is held).
   */
  readonly secretScans?: Pick<SecretScanSessions, 'findings' | 'onChange'>;
  /** The session's current values, which every host's sends and previews read. Omitted in tests. */
  readonly currentValues?: Pick<CurrentValuesStore, 'overlaysFor'>;
  /**
   * Team secrets for the open shared workspace (team-secrets spec): attached on open, told about
   * every pull, and asked to decide vault conflicts. Omitted in tests that never share secrets.
   */
  readonly teamSecrets?: Pick<
    TeamSecretsService,
    'attach' | 'detach' | 'turnOn' | 'turnOnIfAdmin' | 'afterPull' | 'resolveConflicts' | 'backfill'
  >;
  /**
   * The Wirebench Server client and accounts a server share syncs through (server-sync §5.3). The
   * accounts also say when they have loaded (`ready`: a server workspace's first call waits for
   * it) and when a sign-in should resume a stopped sync (`onChange`). Omitted in tests that never
   * open a server share, which then opens with `sync-not-supported`.
   */
  readonly server?: ServerSyncServices & {
    readonly accounts: TokenSource & Pick<AccountService, 'onChange' | 'ready' | 'list' | 'active'>;
  };
}

/** One project reference of the open workspace, plus the host that is (or is not) behind it. */
interface OpenProjectEntry {
  /** Mutable because `locateProject` re-points a linked reference at a new folder in place. */
  ref: WorkspaceProjectRef;
  /** Absolute: `projects/<slug>` inside the workspace, or the linked folder's own path. */
  dir: string;
  host: ProjectHost | undefined;
  /** The id the project's own `wirebench.yaml` carries once open; `ref.id` until then. */
  projectId: string;
  status: WorkspaceProjectWire['status'];
  message: string | undefined;
}

/** The open workspace: its manifest, its folder and its project entries in manifest order. */
interface OpenWorkspace {
  workspace: Workspace;
  /** This machine's `local.yaml` as last read or written: a write keeps the fields it does not change. */
  local: WorkspaceLocalState;
  /** The app-data directory: `<userData>/workspaces/<id>`. Never the tree — see `tree`. */
  readonly dir: string;
  /** Where the shared files (`workspace.yaml`, `environments/`, `projects/`) actually live:
   * `dir` itself for a local workspace, or wherever `share` points once sharing exists. */
  readonly tree: string;
  /**
   * `undefined` for a local workspace (tree === dir); set once `share.yaml` exists. Mutable:
   * `updateSyncSettings` patches its `.git` or `.server` settings in place after persisting them.
   */
  share: WorkspaceShare | undefined;
  readonly entries: OpenProjectEntry[];
  /**
   * Watches `tree` for `workspace.yaml`/`environments/*.yaml` edits made outside the app.
   * `undefined` only for the brief window in `open()` before hosts have finished coming up (see
   * the "workspace-level watcher" region).
   */
  watcher: ProjectWatcher | undefined;
  /**
   * Set as the very first statement of `close()`, before anything else — including before
   * `this.current` is nulled — so an in-flight {@link reloadWorkspaceFromDisk} (which cannot
   * detect closing purely from `this.current`, since that stays `open` throughout `close()`'s own
   * entry-closing loop) has a signal it can check between its own awaits.
   */
  closing: boolean;
  /** Drives the share's backend; `undefined` for a local workspace and until `startSync` has built it. */
  sync: SyncService | undefined;
  /** Outside-edit notifications held while sync runs an operation or sits in a conflict (see the sync region). */
  readonly held: HeldChanges;
  /**
   * `team-secrets/` paths the watcher reported while sync ran an operation or sat in a conflict: a pull's own
   * vault writes arrive through `applyPulled`, so these are handed to team secrets only once sync settles.
   */
  readonly teamHeld: Set<string>;
  /**
   * `team-secrets/` paths a pull brought in, until when (epoch ms) the watcher's report of them is that pull's
   * own write: an event recorded before `applyPulled` could `expect` it is still flushed after the debounce.
   */
  readonly teamPulled: Map<string, number>;
  /** Settles once `startSync` has built and started the sync service (at once for a local workspace). Never rejects. */
  syncReady: Promise<void>;
  /** A server share's last fetched head said `recordDesktopActivity` (kept in `server/state.yaml`). */
  recording: boolean;
  /** A server share's last fetched head said `recordSessionLogs` (#430): every SSH session is logged and streamed. */
  sessionLogRecording: boolean;
  /** The team policy the workspace opened under (ADR-0029): the last fetched head's list at that time. */
  readonly featurePolicy: readonly string[];
  /** A later fetch reported another policy; it applies when the workspace is next opened (spec §6.2). */
  policyChanged: boolean;
  /** The `lastSyncAt` of the last sync status seen: a new one means a fetch (or a push) went through. */
  lastSyncAt: string | undefined;
}

/** Under `<workspaceDir>/server/`: the desktop audit events not yet reported (desktop audit events §2.4). */
const AUDIT_OUTBOX_DIR = 'audit-outbox';

/**
 * Refuses a project id that cannot safely be used as a single path segment.
 *
 * A project's id is its own `wirebench.yaml`'s, and a *linked* project keeps that id by design
 * (only import re-identifies). The folder may have been authored anywhere — "a colleague sent
 * me a project" is a first-class flow — so an id such as `../../tmp/x` would escape every
 * `<userData>/<dir>/<id>` path built from it, starting with the project's history file. The
 * rule is the engine's own {@link assertPathSegment}, re-thrown under a code the workspace
 * layer owns so the project becomes an `error` row instead of taking the workspace down.
 *
 * @throws WorkspaceError `project-id-invalid` when `id` is not a safe path segment.
 */
function assertSafeProjectId(id: string): void {
  try {
    assertPathSegment(id);
  } catch {
    throw new WorkspaceError('project-id-invalid', `"${id}" is not a usable project id.`, {
      details: { projectId: id },
    });
  }
}

/**
 * Loads the project stored in `dir`, turning "there is no project here" into the workspace-level
 * code the picker shows. Any other {@link ProjectError} (a malformed file, a too-new format) is
 * left alone: the user picked a real project folder, and the reason it will not load is the
 * project's, not the workspace's.
 *
 * @throws WorkspaceError `project-folder-missing` when the folder holds no `wirebench.yaml`.
 */
async function loadPickedProject(dir: string): Promise<Project> {
  try {
    // The built-in registry, every kind on: a copy carries every kind the folder holds, whatever this
    // run has switched off, and the copy's save below writes them all.
    const { project } = await loadProject(dir);
    assertSafeProjectId(project.id);
    return project;
  } catch (error) {
    if (error instanceof ProjectError && error.code === 'project-not-found') {
      throw new WorkspaceError('project-folder-missing', `No project in ${dir}`, { details: { dir } });
    }
    throw error;
  }
}

/**
 * Owns the open workspace and every host under it, and routes each IPC call to the right one.
 *
 * Only ever one workspace is open at a time: {@link open} closes the current one first, so the
 * set of hosts, the history files and the entity index are always those of a single workspace.
 */
/**
 * The environment `environmentId` names, or a `WorkspaceError` — a change addressed at an
 * environment that is not there is a renderer bug, and applying it as a no-op would hide it.
 *
 * @throws WorkspaceError `environment-not-found`.
 */
function requireEnvironment(workspace: Workspace, environmentId: string): WorkspaceEnvironment {
  const environment = workspace.environments.find((candidate) => candidate.id === environmentId);
  if (environment === undefined) {
    throw new WorkspaceError('environment-not-found', `No environment with id "${environmentId}" in this workspace.`, {
      details: { environmentId },
    });
  }
  return environment;
}

/**
 * Whether two references still name the same project *placement* — same slug, same source, and
 * (for a linked ref) the same folder. Used only by the workspace-level reload: a ref whose id
 * survived but whose slug or path changed on disk (a rename pulled from a teammate) has to be
 * released and reopened at the new folder, not left pointing at the old one.
 */
function refsEqual(a: WorkspaceProjectRef, b: WorkspaceProjectRef): boolean {
  return a.slug === b.slug && a.source === b.source && a.path === b.path;
}

/**
 * Every tree-relative path a write of `workspaces` might touch: `workspace.yaml` plus one
 * `environments/<slug>.yaml` per environment across every model given (typically the workspace
 * before and after the in-memory edit) — a conservative superset, not an exact diff. Passed to
 * `watcher.expect()` *before* `saveWorkspace` runs (not just after, with the actual written/
 * removed lists), because `saveWorkspace` performs several separately-awaited atomic renames,
 * each visible to `fs.watch` the moment it happens — a path only marked self-write once the
 * whole call resolves can already have been queued by the watcher as an outside edit.
 */
function candidateWorkspacePaths(...workspaces: readonly Workspace[]): string[] {
  const paths = new Set<string>([WORKSPACE_MANIFEST]);
  for (const workspace of workspaces) {
    for (const environment of workspace.environments) {
      paths.add(`${WORKSPACE_ENVIRONMENTS_DIR}/${environment.slug}.yaml`);
    }
  }
  return [...paths];
}

/**
 * Saves `workspace` into `tree`, pre-announcing `candidates` (see {@link candidateWorkspacePaths})
 * on `watcher` beforehand — `saveWorkspace`'s several atomic renames are each individually
 * visible to `fs.watch` before this call returns, so a path only marked self-write afterwards can
 * already have been queued by the watcher as an outside edit — and releasing that announcement
 * once the write settles, successfully or not (`finally`, so a failed save still releases). Paths
 * the write actually touched (`result.written ∪ result.removed`) are kept marked self-write;
 * every other announced candidate is restored to whatever it was before this call, and a genuine
 * outside edit to one of them made during the write's own window is re-delivered rather than
 * suppressed for the rest of `selfWriteTtlMs` — see {@link ProjectWatcher.announce}/`release`.
 */
async function saveWorkspaceAnnounced(
  watcher: ProjectWatcher | undefined,
  workspace: Workspace,
  tree: string,
  candidates: readonly string[],
  options?: { fs: FsLike },
): Promise<SaveResult> {
  const token = watcher?.announce(candidates);
  let result: SaveResult | undefined;
  try {
    result = await saveWorkspace(workspace, tree, options);
    return result;
  } finally {
    // Runs whether the save succeeded or threw: a failed write must not leave every candidate
    // suppressed for the rest of `selfWriteTtlMs` — `release()` with nothing in `keep` restores
    // each announced path to whatever it was before this call ever announced it.
    if (token !== undefined) {
      watcher?.release(token, result !== undefined ? [...result.written, ...result.removed] : []);
    }
  }
}

/**
 * The entries of `activeEnvironments` that still hold in `workspace` (#468): the project is in it,
 * and `activeEnvironmentFor` finds the environment (it exists and its scope covers the project).
 * The rest are dropped: a project or environment that is gone, or a scope that left the project out.
 */
function liveActiveEnvironments(
  workspace: Workspace,
  activeEnvironments: Readonly<Record<string, string>>,
): Record<string, string> {
  const probe: Workspace = { ...workspace, activeEnvironments };
  const entries: [string, string][] = [];
  for (const ref of workspace.projects) {
    const environment = activeEnvironmentFor(probe, ref.id);
    if (environment !== undefined) {
      entries.push([ref.id, environment.id]);
    }
  }
  return Object.fromEntries(entries);
}

/** True when the two per-project maps hold the same entries. */
function sameActiveEnvironments(
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
): boolean {
  const left = Object.entries(a ?? {});
  return left.length === Object.keys(b ?? {}).length && left.every(([key, value]) => b?.[key] === value);
}

/** `local` holding `activeEnvironments`, at v3; the field is dropped, not left empty, when there is none. */
function withActiveEntries(
  local: WorkspaceLocalState,
  activeEnvironments: Readonly<Record<string, string>>,
): WorkspaceLocalState {
  // By omission, so every other local field (the raw secretSources value included) survives.
  const next: { -readonly [K in keyof WorkspaceLocalState]: WorkspaceLocalState[K] } = { ...local, version: 3 };
  if (Object.keys(activeEnvironments).length > 0) {
    next.activeEnvironments = { ...activeEnvironments };
  } else {
    delete next.activeEnvironments;
  }
  return next;
}

/**
 * `environment` with `projects` as its scope, each id once in first-seen order; `null` drops the
 * field, so it applies to every project.
 */
function withScope(environment: WorkspaceEnvironment, projects: readonly string[] | null): WorkspaceEnvironment {
  if (projects !== null) {
    return { ...environment, projects: [...new Set(projects)] };
  }
  const copy: { -readonly [K in keyof WorkspaceEnvironment]: WorkspaceEnvironment[K] } = { ...environment };
  delete copy.projects;
  return copy;
}

/** True when `before` and `after` differ in their `projects` scope and in nothing else. */
function isScopeOnlyChange(before: WorkspaceEnvironment, after: WorkspaceEnvironment): boolean {
  const { projects: beforeProjects, ...beforeRest } = before;
  const { projects: afterProjects, ...afterRest } = after;
  return !isDeepStrictEqual(beforeProjects, afterProjects) && isDeepStrictEqual(beforeRest, afterRest);
}

/**
 * `workspace` with nothing of `project` left in its environments (#468): the id out of every scope,
 * the `<projectSlug>/…` endpoint overrides dropped, and its active entry gone. A scope it empties
 * is kept as `[]`. The manifest's project list is the caller's.
 */
function withoutProject(workspace: Workspace, project: WorkspaceProjectRef): Workspace {
  const prefix = `${project.slug}/`;
  const environments = workspace.environments.map((environment) => {
    const endpoints = Object.fromEntries(
      Object.entries(environment.endpoints).filter(([key]) => !key.startsWith(prefix)),
    );
    const scoped = environment.projects?.includes(project.id) === true;
    if (!scoped && Object.keys(endpoints).length === Object.keys(environment.endpoints).length) {
      return environment;
    }
    return {
      ...environment,
      endpoints,
      ...(scoped ? { projects: environment.projects?.filter((id) => id !== project.id) } : {}),
    };
  });
  const activeEnvironments = { ...workspace.activeEnvironments };
  delete activeEnvironments[project.id];
  return { ...workspace, environments, activeEnvironments };
}

/** `workspace` with no active environment — the field dropped, not set to `undefined`. */
function withoutActiveEnvironment(workspace: Workspace): Workspace {
  const copy: Omit<Workspace, 'activeEnvironmentId'> & { activeEnvironmentId?: string } = { ...workspace };
  delete copy.activeEnvironmentId;
  return copy;
}

/**
 * The name a workspace is shown under: a server share's name on the server when it is known (the
 * server's name wins), else `workspace.yaml`'s.
 */
function shownName(share: WorkspaceShare | undefined, workspace: Workspace): string {
  return serverNameOf(share) ?? workspace.name;
}

/** A server share's name on the server, when it is known. */
function serverNameOf(share: WorkspaceShare | undefined): string | undefined {
  return share?.kind === 'server' ? share.server?.name : undefined;
}

/**
 * `share` with a server share's `name` and `teamName` set from `names`, or `undefined` when it is not
 * a server share or nothing changes. A name `names` does not carry is left as it is.
 */
function withServerNames(
  share: WorkspaceShare | undefined,
  names: { readonly name?: string | undefined; readonly teamName?: string | undefined },
): WorkspaceShare | undefined {
  const server = share?.kind === 'server' ? share.server : undefined;
  if (share === undefined || server === undefined) {
    return undefined;
  }
  const name = names.name ?? server.name;
  const teamName = names.teamName ?? server.teamName;
  if (name === server.name && teamName === server.teamName) {
    return undefined;
  }
  return {
    ...share,
    server: {
      ...server,
      ...(name !== undefined ? { name } : {}),
      ...(teamName !== undefined ? { teamName } : {}),
    },
  };
}

/**
 * `WorkspaceWire.share`/`WorkspaceSummaryWire.share` from `resolveTree`'s result. `managed` is
 * true when the tree lives inside app data — a git or server share never sets `share.path` (its
 * tree is the managed `<dir>/tree`); a folder share always does (an external, user-picked folder).
 */
function shareWire(share: WorkspaceShare | undefined, recording = false): WorkspaceShareWire | undefined {
  if (share === undefined) {
    return undefined;
  }
  const settings = shareSyncSettings(share);
  const server = share.server;
  return {
    kind: share.kind,
    managed: share.path === undefined,
    ...(share.git?.remote !== undefined ? { remote: share.git.remote } : {}),
    ...(share.git?.branch !== undefined ? { branch: share.git.branch } : {}),
    ...(server !== undefined
      ? {
          server: {
            url: server.url,
            workspaceId: server.workspaceId,
            ...(server.teamName !== undefined ? { teamName: server.teamName } : {}),
            recording,
          },
        }
      : {}),
    ...(settings !== undefined
      ? {
          autoFetchSeconds: settings.autoFetchSeconds,
          commitOnSave: settings.commitOnSave,
          pushOnSave: settings.pushOnSave,
        }
      : {}),
  };
}

/** What `SyncService` reads: the share's own settings (`share.server ?? share.git`, §3.4), else the defaults. */
function syncSettingsOf(share: WorkspaceShare | undefined): SyncSettings {
  return (share === undefined ? undefined : shareSyncSettings(share)) ?? DEFAULT_SYNC_SETTINGS;
}

/**
 * `share` with `patch` applied. A git share takes all five fields, `branch` and `remote` validated and
 * trimmed first. A server share takes the three shared ones: its URL and workspace are fixed when it
 * is shared, so a `remote` or `branch` is refused (server-sync §3.4).
 *
 * @throws WirebenchError `sync-not-supported` for a local or folder workspace, or for a `remote` or
 * `branch` on a server share.
 */
function patchedSyncShare(share: WorkspaceShare | undefined, patch: SyncSettingsPatchWire): WorkspaceShare {
  const common = {
    ...(patch.autoFetchSeconds !== undefined ? { autoFetchSeconds: patch.autoFetchSeconds } : {}),
    ...(patch.commitOnSave !== undefined ? { commitOnSave: patch.commitOnSave } : {}),
    ...(patch.pushOnSave !== undefined ? { pushOnSave: patch.pushOnSave } : {}),
  };
  if (share?.kind === 'git') {
    const git: GitShareSettings = {
      ...(share.git ?? DEFAULT_GIT_SHARE_SETTINGS),
      ...common,
      ...(patch.branch !== undefined ? { branch: assertBranchName(patch.branch) } : {}),
      ...(patch.remote !== undefined ? { remote: assertRemoteUrl(patch.remote) } : {}),
    };
    return { ...share, git };
  }
  if (share?.kind === 'server' && share.server !== undefined) {
    if (patch.remote !== undefined || patch.branch !== undefined) {
      throw new WirebenchError(
        'sync-not-supported',
        'A workspace shared through Wirebench Server has no remote or branch to change.',
      );
    }
    return { ...share, server: { ...share.server, ...common } };
  }
  throw new WirebenchError('sync-not-supported', 'This workspace is not shared as a git repository or to a server.');
}

/** How long `close()` waits for a sync operation in flight before closing anyway. */
export const SYNC_CLOSE_WAIT_MS = 15_000;

/** `promise`, or nothing after `ms`; never rejects. */
async function waitAtMost(promise: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Each kind's router methods (spec §5.3), which {@link routeKinds} installs on the prototype from the
 * kinds' route tables rather than one hand-written forwarder per method.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging, @typescript-eslint/no-empty-object-type -- the members are installed below
export interface WorkspaceService extends KindRouters {}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging -- see the interface above
export class WorkspaceService implements ProjectRouter {
  /** The open workspace, or `undefined` when the user is at the picker. */
  private current: OpenWorkspace | undefined;
  /** `entityId → projectId`, rebuilt from each host's snapshot whenever one changes. */
  private readonly index = new Map<string, string>();
  private readonly state: WorkspaceState;
  private readonly now: () => Date;
  /** Why the last {@link openLast} (or {@link close} save) failed; see {@link lastError}. */
  private failure: string | undefined;
  /** The open workspace's recovery records; `undefined` while none is open. */
  private unsaved: UnsavedStore | undefined;
  /** Pending debounced record writes, by manifest project id. */
  private readonly unsavedTimers = new Map<string, NodeJS.Timeout>();
  /** The renderer's staged request edits for the open workspace, as last stashed. */
  private drafts: Record<string, RequestPatchWire> = {};
  /** The REST editor's unsaved edits, kept beside {@link drafts} for the same reason. */
  private restDrafts: Record<string, RestRequestPatchWire> = {};
  /** The gRPC editor's unsaved edits, the third of the same set. */
  private grpcDrafts: Record<string, GrpcRequestPatchWire> = {};
  /** The WebSocket editor's unsaved edits, the fourth of the same set. */
  private wsDrafts: Record<string, WsRequestPatchWire> = {};
  private mcpDrafts: Record<string, McpRequestPatchWire> = {};
  /** What the last open restored, until the renderer takes it. */
  private restored: WorkspaceRestoredResponse | undefined;
  /** Resolvers waiting for the renderer's next `stashDrafts` (the quit flush). */
  private stashWaiters: (() => void)[] = [];
  /**
   * Serialises every operation that reads or replaces `open.workspace`/`open.entries`: a
   * workspace-level reload (the watcher) and every method that mutates the open workspace in
   * place — `addProject`, `removeProject`, `linkProject`, `importProjectFolder`,
   * `importKnownProjectFolder`, `locateProject`, `mutate`, `setActiveEnvironment`, and the
   * open-workspace branch of `rename` — all go through {@link enqueueWorkspaceOp}, so two of them
   * can never interleave. `mutate`/`setActiveEnvironment` used to run outside this chain on the
   * theory that they never touch `entries`; that missed that a watcher-driven reload replaces
   * `open.workspace` *wholesale* and can land between two such calls, silently reverting one of
   * them. `close()` still never awaits this chain — see `open.closing`
   * and {@link stale} — and resets it, so a closed workspace's still-pending op cannot delay (or
   * reach into) the next one opened.
   */
  private workspaceOps: Promise<void> = Promise.resolve();
  /** Launch-time removal of `<workspaces>/.joining/` (clones a crash left half-made); join waits for it. */
  private readonly startup: Promise<void>;
  /** Removes the accounts listener the constructor adds; see {@link dispose}. */
  private stopAccountWatch: (() => void) | undefined;
  /** What this service holds its history files as, so another window's service holding one too keeps it. */
  private readonly historyOwner = `workspace-service-${randomUUID()}`;

  constructor(private readonly deps: WorkspaceServiceDeps) {
    this.state = deps.state ?? new WorkspaceState(deps.userDataDir);
    this.now = deps.now ?? ((): Date => new Date());
    this.startup = deps.sweepJoining === false ? Promise.resolve() : this.clearJoining();
    // A sign-in (or any account change) may restart a server workspace's sync that a sign-out, a
    // disabled account or removed access stopped (server-sync §3.4, R6). Lives until `dispose`.
    this.stopAccountWatch = deps.server?.accounts.onChange((servers) => {
      this.resumeServerSync(servers);
    });
  }

  /** Ends what outlives a workspace: the accounts listener. Called when this service's window closes. */
  dispose(): void {
    this.stopAccountWatch?.();
    this.stopAccountWatch = undefined;
  }

  /** @throws WirebenchError `workspace-open-elsewhere` when another window holds `id`. */
  private refuseHeldElsewhere(id: string): void {
    if (this.deps.heldElsewhere?.(id) === true) {
      // A host without the machine's files serves browser tabs, where a caller is a tab rather than a window.
      const where = this.deps.machineFiles === false ? 'tab' : 'window';
      throw new WirebenchError('workspace-open-elsewhere', `That workspace is open in another ${where}.`, {
        details: { workspaceId: id },
      });
    }
  }

  /** Empties `.joining/` once per service; a failure is kept for {@link lastError}, never thrown. */
  private async clearJoining(): Promise<void> {
    try {
      await (this.deps.files ?? nodeFileOps).rm(join(this.deps.userDataDir, WORKSPACES_DIR, WORKSPACE_JOINING_DIR), {
        recursive: true,
        force: true,
      });
    } catch (error) {
      this.failure = errorMessage(error);
    }
  }
  /**
   * Resumes the open server workspace's sync when `servers` shows its account signed in. Both URLs
   * are stored normalised. `SyncService.resume` is itself a no-op unless polling was stopped.
   */
  private resumeServerSync(servers: readonly ServerAccount[]): void {
    const open = this.current;
    const server = open?.share?.kind === 'server' ? open.share.server : undefined;
    if (open?.sync === undefined || server === undefined) {
      return;
    }
    if (servers.some((account) => account.url === server.url && account.signedOut !== true)) {
      open.sync.resume();
    }
  }

  // ——— listing ————————————————————————————————————————————————————————————————————————————

  /**
   * Every workspace on disk: the directory scan of `<userData>/workspaces/*`, decorated with
   * `lastOpenedAt` from `workspace-state.json`.
   *
   * A folder whose manifest is missing or corrupt is listed with `unreadable: true` and its
   * folder name standing in for the display name — never dropped, because the user can still
   * reveal it in the file manager and repair it by hand. Sorted most-recently-opened first,
   * then by name.
   */
  async list(): Promise<WorkspaceSummaryWire[]> {
    const root = join(this.deps.userDataDir, WORKSPACES_DIR);
    let names: string[];
    try {
      names = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
    const { lastOpenedAt } = await this.state.read();
    const rows: WorkspaceSummaryWire[] = [];
    for (const name of names) {
      const dir = join(root, name);
      const hasManifest = existsSync(workspaceManifestFile(dir));
      const hasShare = existsSync(join(dir, WORKSPACE_SHARE_FILE));
      if (!hasManifest && !hasShare) {
        continue;
      }
      const stamp = lastOpenedAt[name];
      try {
        const { share, tree } = await this.resolveTree(dir);
        const { workspace } = await loadWorkspace(tree, this.fsOption());
        rows.push({
          id: workspace.id,
          name: shownName(share, workspace),
          dir,
          projectCount: workspace.projects.length,
          internalProjectCount: workspace.projects.filter((ref) => ref.source === 'internal').length,
          createdAt: workspace.createdAt,
          ...(stamp !== undefined ? { lastOpenedAt: stamp } : {}),
          ...(shareWire(share) !== undefined ? { share: shareWire(share) } : {}),
        });
      } catch {
        rows.push({
          id: name,
          name,
          dir,
          projectCount: 0,
          internalProjectCount: 0,
          createdAt: '',
          ...(stamp !== undefined ? { lastOpenedAt: stamp } : {}),
          unreadable: true,
        });
      }
    }
    rows.sort((left, right) => {
      const byStamp = (right.lastOpenedAt ?? '').localeCompare(left.lastOpenedAt ?? '');
      return byStamp !== 0 ? byStamp : left.name.localeCompare(right.name);
    });
    return rows;
  }

  /**
   * The message of the last failure that was swallowed rather than thrown — today only
   * {@link openLast}'s (which must never throw at startup) and a failed close-time save.
   * Cleared by the next successful {@link open}.
   */
  lastError(): string | undefined {
    return this.failure;
  }

  /** `dir`'s `share.yaml` (or `undefined` for a local workspace) and the tree root it points at. */
  private async resolveTree(dir: string): Promise<{ share: WorkspaceShare | undefined; tree: string }> {
    return await resolveWorkspaceTree(dir, this.fsOption());
  }

  // ——— lifecycle ——————————————————————————————————————————————————————————————————————————

  /**
   * Refuses what needs the machine's own files (a local workspace, a git or folder share) on a host
   * without them (`machineFiles: false`).
   *
   * @throws WirebenchError `host-capability-missing` naming `files`
   */
  private requireFiles(what: string): void {
    if (this.deps.machineFiles === false) {
      throw new WirebenchError('host-capability-missing', `This host cannot ${what}: it opens server workspaces only`, {
        details: { capability: 'files' },
      });
    }
  }

  /** Creates a workspace folder (named by its ULID, never by the display name) and opens it. */
  async create(name: string): Promise<WorkspaceWire> {
    // A new workspace is a local one.
    this.requireFiles('create a local workspace');
    const workspace = createWorkspace(name, { now: this.now });
    const dir = workspaceDir(this.deps.userDataDir, workspace.id);
    await mkdir(dir, { recursive: true });
    await saveWorkspace(workspace, dir, this.fsOption());
    // Created up front so the folder is recognisably a workspace even before it has projects.
    await mkdir(join(dir, WORKSPACE_PROJECTS_DIR), { recursive: true });
    return await this.open(workspace.id);
  }

  /**
   * Closes whatever is open, then opens `id`: loads the manifest and brings up one host per
   * project reference, sequentially (a workspace with a dozen projects must not fan out a dozen
   * parallel imports; each host's hydration then runs as its own background job as before).
   *
   * A project whose folder is gone, or that will not open, becomes a `missing`/`error` row with
   * no host behind it — the workspace still opens. That is the whole point of the per-project
   * status: a broken project can never cost the user their workspace.
   */
  async open(id: string): Promise<WorkspaceWire> {
    return await this.openWorkspace(id, {});
  }

  /**
   * {@link open}, plus an `initialCommitMessage` a new git share commits its tree under before
   * sync's own start-up commit could take it with a generated message, and `teamSecrets`, which
   * turns team secrets on in a git or folder share as it is made (§3.1).
   */
  private async openWorkspace(
    id: string,
    options: { readonly initialCommitMessage?: string; readonly teamSecrets?: boolean },
  ): Promise<WorkspaceWire> {
    if (this.deps.takeOver !== undefined && this.deps.heldElsewhere?.(id) === true) {
      await this.deps.takeOver(id);
    }
    this.refuseHeldElsewhere(id);
    if (this.deps.machineFiles === false) {
      // Read before the open workspace closes, so a refusal leaves it open.
      const kind = (await this.resolveTree(workspaceDir(this.deps.userDataDir, requireWorkspaceId(id)))).share?.kind;
      if (kind !== 'server') this.requireFiles(kind === undefined ? 'open a local workspace' : `open a ${kind} share`);
    }
    await this.close();
    const dir = workspaceDir(this.deps.userDataDir, requireWorkspaceId(id));
    const { share, tree } = await this.resolveTree(dir);
    const { workspace: loaded, legacy } = await loadWorkspace(tree, this.fsOption());
    // A workspace whose manifest is still v1/v2 carries a stale activeEnvironmentId that
    // `loadWorkspace` already stripped from the in-memory model (into `legacy`, not the
    // manifest) but has not yet stripped from disk. `local.yaml` cannot represent "the user
    // explicitly cleared it" separately from "nothing has ever been set here" — both read back
    // as `EMPTY_LOCAL_STATE` — so leaving the stale manifest key around would let it resurrect a
    // value the user cleared on a later open, once local.yaml goes missing again (e.g. after a
    // `setActiveEnvironment(null)`). The fix is to finish the migration right here: adopt the
    // legacy value into local.yaml only when there is not already one and it still names a real
    // environment, then immediately resave the manifest at v3 so the stale key never lingers on
    // disk past this open, regardless of whether it was adopted.
    let local = await loadLocalState(dir, this.fsOption());
    // A legacy id (a v1/v2 local.yaml's first, else the manifest's) becomes an entry for every
    // project its scope applies to (#468). Saved whenever it changed anything, so a stale v2 file is
    // rewritten at v3 (or removed when nothing is left).
    const migrated = migrateLegacyActiveEnvironment(local, loaded, legacy.activeEnvironmentId);
    if (migrated !== local) {
      local = migrated;
      await saveLocalState(dir, local, this.fsOption());
    }
    if (legacy.activeEnvironmentId !== undefined) {
      // No `watcher.expect()` needed here: the workspace-level watcher below is not created
      // until every project host has come up, and this re-save runs well before that.
      await saveWorkspace(loaded, tree, this.fsOption());
    }
    // Only entries that still hold are applied — a deleted environment, a narrowed scope, a project
    // gone from the manifest, or a workspace local.yaml was copied from by hand must not resurrect a
    // dangling pointer. The workspace-wide resolution slot stays empty: each send resolves under its
    // own project's entry (`workspaceForProject`).
    const workspace: Workspace = {
      ...loaded,
      activeEnvironments: liveActiveEnvironments(loaded, local.activeEnvironments ?? {}),
    };
    const open: OpenWorkspace = {
      workspace,
      local,
      dir,
      tree,
      share,
      entries: [],
      watcher: undefined,
      closing: false,
      sync: undefined,
      held: new HeldChanges(),
      teamHeld: new Set(),
      teamPulled: new Map(),
      syncReady: Promise.resolve(),
      recording: false,
      sessionLogRecording: false,
      // Read before any project host comes up: each host's registry is resolved under it (spec §6.2).
      featurePolicy:
        share?.kind === 'server' ? (await readRecordingFlags(join(dir, SERVER_STATE_DIR))).disabledFeatures : [],
      policyChanged: false,
      lastSyncAt: undefined,
    };
    this.current = open;
    this.failure = undefined;
    this.unsaved = new UnsavedStore(dir);
    this.drafts = {};
    this.restDrafts = {};
    this.grpcDrafts = {};
    this.wsDrafts = {};
    this.mcpDrafts = {};
    this.restored = undefined;
    const notices: UnsavedRestoreNoticeWire[] = [];

    // Past this point the service holds hosts, history files and a `current` — so anything that
    // still throws has to put it back at the picker rather than leave it half-open.
    try {
      for (const ref of workspace.projects) {
        await this.addEntryForRef(open, ref, notices);
      }

      // Only once every host from the manifest has had its chance to come up: an event the
      // watcher reports before this point would race a half-built `entries` array (see the
      // "workspace-level watcher" region below).
      open.watcher = new ProjectWatcher({
        dir: tree,
        isManaged: (path) =>
          isWorkspaceManagedPath(path) ||
          isTeamSecretsPath(path) ||
          path === HOSTS_FILE_PATH ||
          path === SNIPPETS_FILE_PATH,
        isWatchedDir: (dir) =>
          isWorkspaceManagedDir(dir) || dir === TEAM_SECRETS_DIR || dir.startsWith(`${TEAM_SECRETS_DIR}/`),
        ...(this.deps.watchDebounceMs !== undefined ? { debounceMs: this.deps.watchDebounceMs } : {}),
        onChange: (changed) => {
          // A folder share has no pull: another machine's team-secrets write arrives as an outside edit.
          const teamPaths = changed.filter(isTeamSecretsPath);
          if (teamPaths.length > 0) {
            this.teamSecretsChangedOnDisk(open, teamPaths);
          }
          if (changed.includes(HOSTS_FILE_PATH)) {
            this.deps.hooks?.onHostsFileChanged?.(open.workspace.id);
          }
          if (changed.includes(SNIPPETS_FILE_PATH)) {
            this.deps.hooks?.onSnippetsFileChanged?.(open.workspace.id);
          }
          const paths = changed.filter(
            (path) => !isTeamSecretsPath(path) && path !== HOSTS_FILE_PATH && path !== SNIPPETS_FILE_PATH,
          );
          if (paths.length === 0 || open.held.offerWorkspace(paths)) {
            return;
          }
          void this.enqueueWorkspaceOp(() => this.reloadWorkspaceFromDisk(open, paths));
        },
      });
      open.watcher.start();

      // Kept as the workspace's drafts until the renderer stashes its own, so a close before the
      // renderer has taken them still carries them forward.
      const stashed = await this.unsaved.readDrafts();
      this.drafts = stashed.requests;
      this.restDrafts = stashed.restRequests;
      this.grpcDrafts = stashed.grpcRequests;
      this.wsDrafts = stashed.wsRequests;
      this.mcpDrafts = stashed.mcpRequests;
      this.restored = {
        workspaceId: workspace.id,
        drafts: { ...this.drafts },
        restDrafts: { ...this.restDrafts },
        grpcDrafts: { ...this.grpcDrafts },
        wsDrafts: { ...this.wsDrafts },
        mcpDrafts: { ...this.mcpDrafts },
        notices,
      };

      await this.state.remember(id, this.now().toISOString());
      // The last fetched head's, as kept: a desktop that opens offline records as it did before.
      const flags = share?.kind === 'server' ? await readRecordingFlags(join(dir, SERVER_STATE_DIR)) : undefined;
      open.recording = flags?.desktopActivity === true;
      open.sessionLogRecording = flags?.sessionLogs === true;
      this.deps.hooks?.onChanged?.(this.snapshot());
      this.deps.hooks?.onAuditTarget?.(this.auditTargetOf(open), false);
      // Never awaited: a shared workspace opens on its files alone, and git (a missing
      // executable, a slow remote) only ever shows up in the sync status.
      this.attachTeamSecrets(open);
      open.syncReady = this.turnOnTeamSecrets(open, options.teamSecrets === true)
        .then(() => this.startSync(open, options.initialCommitMessage))
        .catch(() => undefined);
      return this.requireSnapshot();
    } catch (error) {
      await this.close().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Resolves `ref`'s folder, appends its entry and brings up its host — the shared shape between
   * the initial scan in {@link open} and the workspace-level reload below, so a ref added either
   * way ends up open the same way.
   */
  private async addEntryForRef(
    open: OpenWorkspace,
    ref: WorkspaceProjectRef,
    notices?: UnsavedRestoreNoticeWire[],
  ): Promise<void> {
    if (open.share !== undefined && ref.source === 'linked') {
      // A shared workspace.yaml (hand-edited, or pulled from a teammate) naming a folder outside
      // the tree: never opened, watched or written — only shown as a row that will not open.
      const refused = new WirebenchError(
        'share-linked-project-refused',
        'Shared workspaces hold their projects inside the workspace; this linked project folder is not opened here.',
        { details: { workspaceId: open.workspace.id } },
      );
      open.entries.push({
        ref,
        dir: ref.path ?? '',
        host: undefined,
        projectId: ref.id,
        status: 'error',
        message: refused.message,
      });
      return;
    }
    let projectDir: string;
    try {
      projectDir =
        ref.source === 'internal' ? workspaceProjectDir(open.tree, ref.slug) : requireAbsolute(ref.path, ref.slug);
    } catch (error) {
      // A corrupt reference (a linked ref with no absolute path) is a broken *project*, not a
      // broken workspace: it becomes an `error` row like any other one that will not open.
      open.entries.push({
        ref,
        dir: ref.path ?? '',
        host: undefined,
        projectId: ref.id,
        status: 'error',
        message: errorMessage(error),
      });
      return;
    }
    const entry: OpenProjectEntry = {
      ref,
      dir: projectDir,
      host: undefined,
      projectId: ref.id,
      status: 'loading',
      message: undefined,
    };
    open.entries.push(entry);
    await this.openEntry(entry, notices);
  }

  /** Brings up one project's host, recording the outcome on `entry` rather than throwing. */
  private async openEntry(entry: OpenProjectEntry, notices?: UnsavedRestoreNoticeWire[]): Promise<void> {
    try {
      // The manifest's recorded id, before anything is opened: a workspace linked by an older
      // build (or a manifest edited by hand) can already hold an unusable one.
      assertSafeProjectId(entry.ref.id);
    } catch (error) {
      entry.status = 'error';
      entry.message = errorMessage(error);
      return;
    }
    if (!existsSync(entry.dir)) {
      entry.status = 'missing';
      entry.message = `The project folder is gone: ${entry.dir}`;
      return;
    }
    // `project.changed` is what the renderer's history view reloads on, so it is not forwarded
    // until the project's history file is attached: the host's own first change (raised from
    // inside `openProject`) is held and replayed — latest snapshot only — once it is.
    let announced = false;
    let held: { project: ProjectWire | null } | undefined;
    const host = new ProjectHost(
      this.deps.engine,
      {
        hostState: this.deps.hostState,
        ...(this.deps.egress !== undefined ? { egress: this.deps.egress } : {}),
        onChanged: (project) => {
          if (project !== null) {
            entry.projectId = project.id;
          }
          // The index is the routing table for every `ipc/*` channel, so it is rebuilt from the
          // hosts' own snapshots on *every* change — an import, a rename or a removal all add
          // or drop entity ids, and a stale table would route a request to the wrong project.
          this.reindex();
          // Only once the host is adopted: its first change (the open itself) is not an edit, and
          // must not delete the record this open is still restoring from.
          if (entry.host !== undefined) {
            this.noteUnsaved(entry, project);
          }
          if (!announced) {
            held = { project };
            return;
          }
          this.deps.hooks?.onProjectChanged?.(entry.projectId, project);
        },
        onChangedOnDisk: (paths) => {
          if (this.current?.held.offerProject(entry.projectId, paths) === true) {
            return;
          }
          this.deps.hooks?.onProjectChangedOnDisk?.(entry.projectId, paths);
        },
        onSaved: (event) => {
          this.current?.sync?.afterSave(event.reason === 'autosave' ? 'autosave' : 'manual');
          this.backfillTeamSecrets();
        },
        onHydration: (event) => {
          this.deps.hooks?.onHydration?.(entry.projectId, event);
        },
        onProgress: (event) => {
          this.deps.hooks?.onProgress?.(event);
        },
        newestRest: (projectId, requestId) => this.deps.history.newestFor?.(projectId, requestId),
        // `current` is the workspace being opened: it is set before its entries come up.
        ...hostFeatureDeps(this.resolvedFeatures(this.current)),
      },
      this.deps.fs,
      this.deps.globals,
      this.deps.secrets,
      this.deps.preferences,
      this.deps.picks,
      this.deps.resolveSystemProxy,
    );
    // The host resolves properties and endpoints through the workspace from here on. The
    // closure re-reads `this.current` and `entry.ref` every time, so an environment switch or a
    // relocated linked project is picked up without touching the host again.
    host.setWorkspaceContext(() => {
      const open = this.current;
      return open === undefined
        ? undefined
        : { workspace: open.workspace, projectSlug: entry.ref.slug, projectId: entry.ref.id };
    });
    // Read afresh on every resolution, like the workspace context, so a value typed a moment ago applies.
    host.setCurrentValues(() => this.deps.currentValues?.overlaysFor(entry.projectId));
    host.setIssuedTokens(this.deps.issuedTokens);
    host.setSecretSources(() => this.secretSourcesSnapshot());
    try {
      const record = await this.unsaved?.readProject(entry.ref.id);
      const project = await host.openProject(
        entry.dir,
        record !== undefined
          ? { unsaved: { baseline: recordToFiles(record.baseline), unsaved: recordToFiles(record.unsaved) } }
          : {},
      );
      // The id the *folder* declares, which for a linked project is not necessarily the one the
      // manifest recorded — and which is what every `<userData>` path is built from.
      assertSafeProjectId(project.id);
      entry.host = host;
      entry.projectId = project.id;
      entry.status = 'ready';
      entry.message = undefined;
      this.reindex();
      if (record !== undefined) {
        this.settleRestore(entry, host, notices);
      }
      // History has to be open before anything can record a send against this project — and
      // before the project is announced (see `announced` above).
      await this.deps.history.open(project.id, this.historyOwner);
      announced = true;
      if (held !== undefined) {
        this.deps.hooks?.onProjectChanged?.(entry.projectId, held.project);
        held = undefined;
      }
    } catch (error) {
      entry.status = 'error';
      entry.message = errorMessage(error);
      entry.host = undefined;
      await host.close().catch(() => undefined);
    }
  }

  /**
   * Reopens the workspace recorded in `workspace-state.json`, or `null` when there is none or
   * it will not open. Never throws: a broken workspace has to leave the user at the picker with
   * an error ({@link lastError}), not at a dead app.
   */
  async openLast(): Promise<WorkspaceWire | null> {
    const { lastOpenedWorkspaceId } = await this.state.read();
    if (lastOpenedWorkspaceId === undefined) {
      return null;
    }
    try {
      return await this.open(lastOpenedWorkspaceId);
    } catch (error) {
      this.failure = errorMessage(error);
      await this.close().catch(() => undefined);
      return null;
    }
  }

  /** Saves every open project, stops every host and detaches every history file. */
  async close(): Promise<null> {
    const open = this.current;
    if (open === undefined) {
      return null;
    }
    // Set before anything else, together with stopping the watcher: `this.current` stays `open`
    // for the rest of this method (it is nulled further down, after the entries loop below), so
    // an in-flight `reloadWorkspaceFromDisk` cannot tell "closing" from "still open" by looking
    // at `this.current` alone — `closing` is the signal it checks instead.
    open.closing = true;
    open.watcher?.stop();
    // Before sync stops: a team-secrets write still in flight ends in `afterWrite`, whose commit (under its own
    // "Update secret …" message) must reach the sync queue while it still runs operations. Bounded as below.
    if (this.deps.teamSecrets !== undefined) {
      await waitAtMost(this.deps.teamSecrets.detach(), SYNC_CLOSE_WAIT_MS);
      if (open.sync !== undefined) {
        await waitAtMost(open.sync.idle(), SYNC_CLOSE_WAIT_MS);
      }
    }
    // No timer fetch or debounced save commit may start while this closes, and nothing held for a
    // conflict is replayed into a closing workspace.
    open.sync?.stop();
    open.held.clear();
    // The operation already running (a push or a merge, up to SYNC_TRANSFER_TIMEOUT_MS) finishes
    // before anything can reopen this workspace: a second backend on the same `server/` folder
    // would otherwise race it (I1, m2). Its callbacks see `closing` and do nothing. Bounded, so a
    // hung request cannot keep the app from switching workspaces.
    if (open.sync !== undefined) {
      await waitAtMost(open.sync.idle(), SYNC_CLOSE_WAIT_MS);
    }
    try {
      // Nothing is written to a project on close: unsaved changes stay unsaved and come back
      // the next time this workspace opens (see `unsaved-store.ts`).
      await this.keepUnsaved(open);
    } catch (error) {
      // A failed record write must not strand the app with a half-closed workspace; the message
      // is kept so the caller (or the picker) can surface it.
      this.failure = errorMessage(error);
    }
    // Every session, before the history files close below: same reason as in `releaseEntry`, and one
    // call rather than one per entry so sessions close in parallel.
    await this.deps.closeWsSessions?.().catch(() => undefined);
    // A snapshot: an in-flight `releaseEntry` splicing the live array must not make this skip one.
    for (const entry of [...open.entries]) {
      await entry.host?.close({ keepUnsaved: true }).catch(() => undefined);
    }
    this.unsaved = undefined;
    this.drafts = {};
    this.restDrafts = {};
    this.grpcDrafts = {};
    this.wsDrafts = {};
    this.mcpDrafts = {};
    this.restored = undefined;
    for (const entry of open.entries) {
      this.deps.history.close(entry.projectId, this.historyOwner);
    }
    this.index.clear();
    this.current = undefined;
    // A pending reload (or a project-set mutation) still queued behind `workspaceOps` must not
    // delay — or, worse, reach into — whatever opens next; each already re-checks `this.current`
    // against its own captured `open` and will no-op once it runs, but there is no reason to make
    // the next workspace's first queued op wait behind it.
    this.workspaceOps = Promise.resolve();
    this.deps.hooks?.onAuditTarget?.(undefined, false);
    this.deps.hooks?.onChanged?.(null);
    return null;
  }

  // ——— workspace-level watcher ————————————————————————————————————————————————————————————
  //
  // `open.watcher` watches the tree root for edits made outside the app — a `git pull`, a sync
  // client, a hand edit — to `workspace.yaml` or `environments/*.yaml` (see
  // `isWorkspaceManagedPath`; everything under `projects/**` is filtered out even though a
  // recursive watch on the tree root also sees those events). Every workspace-level mutation
  // here saves immediately, so there is no "dirty workspace" state to protect: a reload always
  // replaces the model, unlike a project's watcher-driven prompt.

  /**
   * Runs `op` after every previously enqueued workspace operation has settled (successfully or
   * not), so a workspace-level reload and every method that reads or replaces
   * `open.workspace`/`open.entries` (`addProject`, `removeProject`, `linkProject`,
   * `importProjectFolder`, `importKnownProjectFolder`, `locateProject`, `mutate`,
   * `setActiveEnvironment`, the open-workspace branch of `rename`) can never interleave. `op`'s
   * rejection propagates to *this* call's caller — it does not break the chain for whatever is
   * enqueued next.
   */
  private enqueueWorkspaceOp<T>(op: () => Promise<T>): Promise<T> {
    const result = this.workspaceOps.then(op, op);
    this.workspaceOps = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Reloads the manifest and environments after {@link OpenWorkspace.watcher} reports a change.
   * Never calls `saveManifest` (the change already happened on disk) and never trashes anything,
   * however large the diff — this only ever mirrors disk into memory.
   *
   * A load failure (most often unparsable YAML caught mid-write) leaves `open.workspace`
   * untouched and is reported through `onWorkspaceChangedOnDisk` instead of `onChanged`.
   */
  private async reloadWorkspaceFromDisk(open: OpenWorkspace, paths: readonly string[]): Promise<void> {
    // Re-checked after every `await` below (not just here): `enqueueWorkspaceOp` only keeps this
    // from interleaving with another *queued* op, but `close()` is deliberately *not* queued (a
    // shutdown must not wait behind a stuck reload), so the workspace can still close mid-reload.
    // `this.current !== open` alone would miss that window: `close()` leaves `this.current` set
    // to `open` for the whole of its own entry-closing loop, only nulling it afterwards — so
    // `open.closing` (set as `close()`'s very first statement) is the signal actually checked.
    if (this.stale(open)) {
      return;
    }
    let loaded: Workspace;
    try {
      ({ workspace: loaded } = await loadWorkspace(open.tree, this.fsOption()));
    } catch (error) {
      if (!this.stale(open)) {
        this.deps.hooks?.onWorkspaceChangedOnDisk?.(open.workspace.id, paths, errorMessage(error));
      }
      return;
    }
    if (this.stale(open)) {
      return;
    }

    // The active environments are machine-local (see `local-state.ts`): carried forward from the
    // in-memory model, each entry only while it still holds in the reloaded one (#468). A pull that
    // deletes an environment, narrows its scope, or drops a project takes the entry with it. The
    // entries key on project ids, so a slug renamed on disk keeps its entry (and its scope).
    // The drop is NOT written to local.yaml here: a reload can land mid-pull, with an environment
    // file not yet written, and writing then would lose this machine's pick for good. The next
    // `mutate`, `setActiveEnvironment` or `open` writes the in-memory map (or drops the same
    // stale entries on read).
    open.workspace = withoutActiveEnvironment({
      ...loaded,
      activeEnvironments: liveActiveEnvironments(loaded, open.workspace.activeEnvironments),
    });

    // Re-derive the project entries: a ref gone from the reloaded manifest (or one whose slug or
    // path changed — a rename pulled from a teammate) is released; anything new is opened. A
    // relocation's release keeps the unsaved-changes record (`discardUnsaved: false`) — the same
    // id is about to be re-added by `addEntryForRef` below, and `openEntry` restores from it; only
    // a ref genuinely gone from the manifest (`nextRef === undefined`) has that record discarded.
    const nextRefs = new Map(loaded.projects.map((ref) => [ref.id, ref] as const));
    for (const entry of [...open.entries]) {
      if (this.stale(open)) {
        return;
      }
      const nextRef = nextRefs.get(entry.ref.id);
      if (nextRef === undefined || !refsEqual(nextRef, entry.ref)) {
        await this.releaseEntry(open, entry, {
          discardUnsaved: nextRef === undefined,
          closeSessions: nextRef === undefined,
        });
      }
    }
    for (const ref of loaded.projects) {
      if (this.stale(open)) {
        return;
      }
      if (!open.entries.some((entry) => entry.ref.id === ref.id)) {
        await this.addEntryForRef(open, ref);
        if (open.closing) {
          // `close()`'s own entry-closing loop started before this entry existed (it was pushed
          // by `addEntryForRef` mid-await), so nothing else is going to stop this host or it
          // would outlive the workspace it belongs to.
          const added = open.entries.find((candidate) => candidate.ref.id === ref.id);
          await added?.host?.close({ keepUnsaved: true }).catch(() => undefined);
          return;
        }
      }
    }
    if (this.stale(open)) {
      return;
    }
    this.reindex();
    this.deps.hooks?.onChanged?.(this.snapshot());
  }

  /** Whether `open` is no longer the live workspace to keep reloading — closed, replaced, or in
   * the middle of closing (see {@link OpenWorkspace.closing}). */
  private stale(open: OpenWorkspace): boolean {
    return this.current !== open || open.closing;
  }

  /**
   * Throws the same error `requireOpen()` throws, once `open` has gone {@link stale} — used
   * inside a queued op after an `await`, when the workspace it captured at the start may have
   * closed (or been replaced) while the op's write was in flight.
   *
   * @throws WorkspaceError `workspace-not-found`.
   */
  private requireStillOpen(open: OpenWorkspace): void {
    if (this.stale(open)) {
      throw new WorkspaceError('workspace-not-found', 'No workspace is open.');
    }
  }

  /**
   * Closes one entry's host and releases its history file, and — unless `discardUnsaved` is
   * `false` — its unsaved-changes record. `removeProject` always discards (the project is truly
   * gone); the workspace-level reload's relocation case (a slug or path change with the same ref
   * id) passes `discardUnsaved: false`, because the very next step re-adds the same id and
   * `openEntry` restores from that record — deleting it here would silently drop the local user's
   * uncommitted work on a routine pulled rename.
   *
   * `closeSessions` follows the same split. A project that is genuinely gone takes its WebSocket
   * sessions with it, and waits for their History entries. A relocation must not: the project is
   * about to be re-added under the same id, so killing the user's open sessions — and blocking the
   * reload for up to the recording timeout — would make a teammate's rename look like a dropped
   * connection.
   */
  private async releaseEntry(
    open: OpenWorkspace,
    entry: OpenProjectEntry,
    options: { discardUnsaved: boolean; closeSessions: boolean },
  ): Promise<void> {
    this.cancelUnsavedWrite(entry.ref.id);
    // Before the host and the history file go: a session still open against one of this project's
    // requests records its entry when it closes, and `history.close` below would leave that entry
    // nowhere to be written.
    if (options.closeSessions) {
      await this.deps.closeWsSessions?.(entry.projectId).catch(() => undefined);
    }
    await entry.host?.close({ keepUnsaved: true }).catch(() => undefined);
    if (options.discardUnsaved) {
      await this.unsaved?.deleteProject(entry.ref.id).catch(() => undefined);
    }
    this.deps.history.close(entry.projectId, this.historyOwner);
    const index = open.entries.indexOf(entry);
    if (index !== -1) {
      open.entries.splice(index, 1);
    }
  }

  // ——— sync ———————————————————————————————————————————————————————————————————————————————
  //
  // A shared workspace (one with `share.yaml`) gets a `SyncService` once `open()` has returned.
  // Pulls are applied inside the workspace operation chain, pre-announcing their own writes to
  // both watchers. While sync runs an operation (a merge rewrites files under the watchers) or
  // sits in a conflict, outside-edit notifications from both watchers are held in `open.held` —
  // the watchers themselves keep running — and replayed, through the chain, once it does not.
  // The pure parts live in `sync/pull-plan.ts` and `sync/held-changes.ts`.

  /** The open workspace's sync service; `undefined` for a local workspace, or until it has been built. */
  sync(): SyncService | undefined {
    return this.current?.sync;
  }

  /**
   * `sync.status` for the open workspace. A shared workspace answers through its `SyncService`;
   * a local one answers with a synthetic status instead of throwing, so the badge never needs a
   * special case for "not shared". `gitAvailable` has no cheap cache to read for a local
   * workspace (nothing has probed git yet), so it defaults to `true` — `git.detect` is the
   * source of truth once the user actually shares.
   *
   * @throws WorkspaceError `workspace-not-found` when no workspace is open.
   */
  syncStatus(): SyncStatusWire {
    const open = this.requireOpen();
    const sync = open.sync;
    if (sync !== undefined) {
      return open.policyChanged ? { ...sync.status(), policyChanged: true } : sync.status();
    }
    return { kind: 'local', gitAvailable: true, state: 'clean', ahead: 0, behind: 0, uncommitted: 0 };
  }

  /** The open workspace's id, or `undefined` when none is open. */
  openWorkspaceId(): string | undefined {
    return this.current?.workspace.id;
  }

  /**
   * The server workspace id of the open workspace's share, which a send bundle carries (hosted edition spec
   * §18.4); `undefined` unless it is shared to a server.
   */
  serverWorkspaceId(): string | undefined {
    const open = this.current;
    return open?.share?.kind === 'server' ? open.share.server?.workspaceId : undefined;
  }

  /** The open workspace's tree root: `sync.revealTree` joins its (tree-relative) path against this. */
  treeDir(): string {
    return this.requireOpen().tree;
  }

  /**
   * The commits that touched one REST API's folder (API Overview spec §3.2). The folder is found
   * here from the id, so no path crosses the bridge. A workspace that is not shared, or a share
   * without per-path history, has none; a project outside the shared tree (a linked one) neither.
   *
   * @throws WirebenchError `not-found` when no open project has a REST API with that id.
   */
  async apiHistory(apiId: string, limit: number): Promise<SyncApiHistoryWire> {
    const projectId = this.projectId(apiId);
    const snapshot = projectId === undefined ? null : this.projectSnapshot(projectId);
    const api = snapshot?.apis.find((candidate) => candidate.id === apiId);
    if (snapshot === null || api === undefined) {
      throw new WirebenchError('not-found', `No REST API with id "${apiId}"`, { details: { apiId } });
    }
    const sync = this.current?.sync;
    if (sync === undefined) {
      return { status: 'unavailable', reason: 'no-history' };
    }
    // Real paths on both sides: the workspace folder may sit behind a symlink (macOS /var → /private/var).
    const tree = await realpathOfPrefix(this.treeDir());
    const folder = await realpathOfPrefix(apiDir(snapshot.dir, api.slug));
    if (!isInsideReal(tree, folder)) {
      return { status: 'unavailable', reason: 'outside-tree' };
    }
    const entries = await sync.pathLog(relative(tree, folder).split(sep).join('/'), limit);
    return entries === undefined ? { status: 'unavailable', reason: 'no-history' } : { status: 'ok', entries };
  }

  /**
   * Patches the open workspace's sync settings and applies them to the running `SyncService` (picks
   * up a new `autoFetchSeconds`): all five for a git share (`branch`/`remote` validated and trimmed
   * first), the three shared ones for a server share (server-sync §3.4).
   *
   * @throws WirebenchError `sync-not-supported` when the workspace is neither a git nor a server
   * share, or for a `remote`/`branch` on a server share.
   */
  async updateSyncSettings(patch: SyncSettingsPatchWire): Promise<SyncStatusWire> {
    const open = this.requireOpen();
    return await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      const nextShare = patchedSyncShare(open.share, patch);
      // Persisted before anything in memory changes: a failed write must leave the live
      // settings (and what a concurrent read sees) exactly as they were.
      await saveShare(open.dir, nextShare, this.fsOption());
      open.share = nextShare;
      open.sync?.applySettings();
      // The Sync panel reads persisted settings off `workspace.share`, not off the returned
      // status — without this, a settings change made from one window (or the panel itself,
      // once re-opened) would never reach `useWorkspaceStore`.
      this.deps.hooks?.onChanged?.(this.snapshot());
      return this.syncStatus();
    });
  }

  /** Builds the share's backend and starts syncing. Never throws: failures end up in the status. */
  private async startSync(open: OpenWorkspace, initialCommitMessage?: string): Promise<void> {
    const share = open.share;
    if (share === undefined) {
      return;
    }
    if (share.kind === 'server' && this.deps.server !== undefined) {
      // The launch reopens the last workspace while the accounts are still loading. Before they
      // have, there is no token, and the first fetch would show *Sign in* by mistake (§3.4, R6).
      await this.deps.server.accounts.ready;
      if (this.stale(open)) {
        return;
      }
    }
    const gitSettings = (): GitShareSettings => open.share?.git ?? DEFAULT_GIT_SHARE_SETTINGS;
    const backend = await createSyncBackend({
      share,
      tree: open.tree,
      git: this.deps.git,
      settings: gitSettings,
      dir: open.dir,
      ...(this.deps.server !== undefined ? { server: this.deps.server } : {}),
    });
    if (this.stale(open)) {
      return;
    }
    const workspaceId = open.workspace.id;
    const sync = new SyncService({
      backend,
      settings: () => syncSettingsOf(open.share),
      onStatus: (status) => {
        this.onSyncStatus(open, status);
      },
      onPulled: (changedPaths) => this.applyPulled(open, changedPaths),
      onConflict: (conflicts) => {
        if (this.stale(open)) {
          return;
        }
        const filled = fillConflictProjectIds(conflicts, (slug) => this.entryOfSlug(open, slug)?.projectId);
        this.deps.hooks?.onSyncConflict?.(workspaceId, filled);
      },
      onIdentityNeeded: () => {
        if (!this.stale(open)) {
          this.deps.hooks?.onGitIdentityNeeded?.(workspaceId);
        }
      },
      ...this.secretHoldDeps(open),
      ...this.teamConflictDeps(),
    });
    open.sync = sync;
    if (initialCommitMessage !== undefined) {
      // Queued ahead of `start()`, whose "commit what changed while closed" would otherwise take
      // the freshly shared tree under a generated message. A failure (no identity yet) is in the
      // status, and setting the identity retries this commit with this message.
      void sync.commit(initialCommitMessage).catch(() => undefined);
    }
    await sync.start();
    // The first look: ask for access, or pick up what changed while this workspace was closed.
    this.notifyTeamSecrets([]);
  }

  /**
   * What a share's sync holds automatic commits on: the findings of this workspace's open
   * projects (a project that is not open has no model to scan, so it does not count), and whether
   * any of them has edits not yet written.
   */
  private secretHoldDeps(open: OpenWorkspace): Pick<SyncServiceDeps, 'scanFindings' | 'onScanChange' | 'unsaved'> {
    const scans = this.deps.secretScans;
    if (scans === undefined) {
      return {};
    }
    const openHosts = (): OpenProjectEntry[] => open.entries.filter((entry) => entry.host !== undefined);
    return {
      scanFindings: () => openHosts().reduce((sum, entry) => sum + scans.findings(entry.projectId), 0),
      onScanChange: (listener) => scans.onChange(listener),
      unsaved: () => openHosts().some((entry) => entry.host?.unsavedFiles() !== undefined),
    };
  }

  /** Sync settles vault conflicts through team secrets before any reach the Conflicts list (§3.5). */
  private teamConflictDeps(): Pick<SyncServiceDeps, 'resolveConflicts'> {
    const team = this.deps.teamSecrets;
    if (team === undefined) {
      return {};
    }
    return {
      resolveConflicts: (conflicts: readonly SyncConflictWire[], sides: (path: string) => Promise<ConflictSides>) =>
        team.resolveConflicts(conflicts, sides),
    };
  }

  /**
   * A save may start using a secret whose value only this machine holds: team secrets seal it now rather than
   * after the next pull (C1 keeps `recordValue` to secrets already in use). Not awaited; a local workspace has
   * nothing attached, so this does nothing there.
   */
  private backfillTeamSecrets(): void {
    if (this.current?.share !== undefined) {
      void this.deps.teamSecrets?.backfill().catch(() => undefined);
    }
  }

  /** Runs team secrets' pull hook without waiting on it; it never throws, and nothing it rejects goes unhandled. */
  private notifyTeamSecrets(paths: readonly string[]): void {
    void this.deps.teamSecrets?.afterPull(paths).catch(() => undefined);
  }

  /**
   * An outside edit under `team-secrets/` (plan decision 15: a folder share's only way in). Held while sync runs
   * an operation or sits in a conflict — a pull's vault writes arrive through `applyPulled` — and handed over
   * once it settles. A path a pull just brought in is that pull's own write (see `teamPulled`) and is dropped.
   */
  private teamSecretsChangedOnDisk(open: OpenWorkspace, reported: readonly string[]): void {
    // The real clock, as the watcher's own self-write TTL uses: an injected test clock must not stretch it.
    const now = Date.now();
    const paths = reported.filter((path) => {
      const until = open.teamPulled.get(path);
      if (until !== undefined && until < now) {
        open.teamPulled.delete(path);
      }
      return until === undefined || until < now;
    });
    if (paths.length === 0) {
      return;
    }
    const state = open.sync?.status().state;
    if (state === 'syncing' || state === 'conflict') {
      for (const path of paths) {
        open.teamHeld.add(path);
      }
      return;
    }
    this.notifyTeamSecrets(paths);
  }

  /**
   * The tree's own git identity, for a key request made before sync exists (a git or folder share turning team
   * secrets on as it is made). `undefined` without a git repository in the tree or without a name and email; the
   * request then carries the OS user.
   */
  private async treeIdentity(open: OpenWorkspace): Promise<{ name: string; email: string } | undefined> {
    if (!existsSync(join(open.tree, '.git'))) {
      return undefined;
    }
    const git = await this.deps.git?.().catch(() => undefined);
    if (git === undefined) {
      return undefined;
    }
    const value = async (key: string): Promise<string | undefined> => {
      const { stdout } = await git.run(open.tree, ['config', '--get', key]).catch(() => ({ stdout: '' }));
      const trimmed = stdout.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    };
    const name = await value('user.name');
    const email = await value('user.email');
    return name !== undefined && email !== undefined ? { name, email } : undefined;
  }

  /** Hands the open shared workspace to team secrets; a local workspace has none. */
  private attachTeamSecrets(open: OpenWorkspace): void {
    const team = this.deps.teamSecrets;
    const share = open.share;
    if (team === undefined || share === undefined) {
      return;
    }
    team.attach({
      workspaceId: open.workspace.id,
      dir: open.dir,
      tree: open.tree,
      kind: share.kind,
      role: () => open.sync?.status().role,
      uses: () => this.secretUses(open),
      identity: () => open.sync?.identity() ?? this.treeIdentity(open),
      beforeWrite: (paths) => {
        // Announced ahead of the write, so there is no final content to snapshot yet.
        open.watcher?.expect(paths, { snapshot: false });
      },
      afterWrite: (message) => {
        // `current`, not `stale`: `close()` lets a last write commit before it stops sync.
        if (this.current === open) {
          open.sync?.afterTeamSecretsWrite(message);
        }
      },
      ...(share.kind === 'server'
        ? {
            requestKey: (keyId: string, content: string) =>
              open.sync?.requestTeamSecretsKey(keyId, content) ?? Promise.resolve(),
            memberEmails: () => open.sync?.workspaceMembers() ?? Promise.resolve(undefined),
          }
        : {}),
    });
  }

  /** §3.1: a git or folder share turns team secrets on as it is made, inside its first commit. */
  private async turnOnTeamSecrets(open: OpenWorkspace, requested: boolean): Promise<void> {
    if (!requested || open.share === undefined || open.share.kind === 'server') {
      return;
    }
    // No keychain: the share still happens, and the Sync panel says why team secrets are off.
    await this.deps.teamSecrets?.turnOn({ commit: false }).catch(() => undefined);
  }

  /** Every secret the workspace's open projects and its environments name: refs and tokens. */
  private secretUses(open: OpenWorkspace): SecretUse[] {
    const uses: SecretUse[] = secretRefsInValue(open.workspace).map((ref) => ({ secret: { ref } }));
    for (const entry of open.entries) {
      const model = entry.host?.model();
      if (model === undefined) {
        continue;
      }
      for (const ref of secretRefsInValue(model)) {
        uses.push({ secret: { ref } });
      }
      for (const name of secretNamesInValue(model)) {
        uses.push({ secret: { token: { projectId: entry.projectId, name } } });
      }
    }
    return uses;
  }

  /** Holds outside-edit delivery while sync is busy or in conflict; replays what was held once it is neither. */
  private onSyncStatus(open: OpenWorkspace, status: SyncStatusWire): void {
    if (this.stale(open)) {
      return;
    }
    const holding = status.state === 'syncing' || status.state === 'conflict';
    const batch = open.held.setHolding(holding);
    this.deps.hooks?.onSyncStatus?.(open.workspace.id, status);
    if (status.kind === 'server' && status.lastSyncAt !== undefined && status.lastSyncAt !== open.lastSyncAt) {
      open.lastSyncAt = status.lastSyncAt;
      void this.afterServerFetch(open);
    }
    if (!holding && open.teamHeld.size > 0) {
      const teamPaths = [...open.teamHeld];
      open.teamHeld.clear();
      this.notifyTeamSecrets(teamPaths);
    }
    if (batch !== undefined) {
      void this.enqueueWorkspaceOp(() => this.replayHeld(open, batch));
    }
  }

  /**
   * After a server fetch: the head's `recordDesktopActivity`, as the backend kept it, reaches the share
   * the renderer is shown (only when it changed) and the audit reporter (always: it sends after a fetch).
   */
  private async afterServerFetch(open: OpenWorkspace): Promise<void> {
    const flags = await readRecordingFlags(join(open.dir, SERVER_STATE_DIR));
    const recording = flags.desktopActivity;
    if (this.stale(open)) {
      return;
    }
    open.sessionLogRecording = flags.sessionLogs;
    // A changed policy is not applied to running hosts: the next open does it, and the Sync panel says so.
    const changed = !samePolicy(flags.disabledFeatures, open.featurePolicy);
    if (changed !== open.policyChanged) {
      open.policyChanged = changed;
      this.deps.hooks?.onSyncStatus?.(open.workspace.id, this.syncStatus());
    }
    if (recording !== open.recording) {
      open.recording = recording;
      this.deps.hooks?.onChanged?.(this.snapshot());
    }
    if (withServerNames(open.share, flags) !== undefined) {
      void this.enqueueWorkspaceOp(() => this.keepServerNames(open, flags)).catch(() => undefined);
    }
    this.deps.hooks?.onAuditTarget?.(this.auditTargetOf(open), true);
  }

  /**
   * Keeps the server's names in `share.yaml`, where the list and the snapshot read them, and tells the
   * renderer, so the title bar changes without a reopen. `workspace.yaml` is left alone: rewriting it
   * would be a local change to commit. Runs as a workspace op, the only writer of `share.yaml`.
   */
  private async keepServerNames(
    open: OpenWorkspace,
    names: { readonly name?: string | undefined; readonly teamName?: string | undefined },
  ): Promise<void> {
    if (this.stale(open)) {
      return;
    }
    const next = withServerNames(open.share, names);
    if (next === undefined) {
      return;
    }
    await saveShare(open.dir, next, this.fsOption());
    if (this.stale(open)) {
      return;
    }
    open.share = next;
    this.deps.hooks?.onChanged?.(this.snapshot());
  }

  /**
   * Renames a server-shared workspace on the server, before anything changes here, and returns the
   * share with the name the server kept (it trims), or `undefined` for any other share. Only a
   * workspace admin may; the server's refusal (or a signed-out account) is thrown as it is.
   *
   * @throws WirebenchError `sync-not-supported` when this host has no server services.
   */
  private async renameOnServer(
    dir: string,
    share: WorkspaceShare | undefined,
    name: string,
  ): Promise<WorkspaceShare | undefined> {
    const server = share?.kind === 'server' ? share.server : undefined;
    if (share === undefined || server === undefined) {
      return undefined;
    }
    const services = this.deps.server;
    if (services === undefined) {
      throw new WirebenchError(SERVER_SYNC_UNAVAILABLE_ERROR.code, SERVER_SYNC_UNAVAILABLE_ERROR.message);
    }
    // As the account this copy syncs as, once a sync has recorded it (switch accounts ruling 5).
    const { userId } = await readRecordingFlags(join(dir, SERVER_STATE_DIR));
    const target = userId !== undefined ? { url: server.url, userId } : server.url;
    const row = await withToken(services, target, (origin, token) =>
      services.client.updateWorkspace(origin, token, server.workspaceId, { name }),
    );
    return withServerNames(share, { name: row.name, teamName: row.teamName }) ?? share;
  }

  /** Where the open workspace's desktop audit events go; `undefined` unless it is shared to a server. */
  auditTarget(): AuditTarget | undefined {
    const open = this.current;
    return open === undefined || open.closing ? undefined : this.auditTargetOf(open);
  }

  /**
   * Where the open workspace's SSH session logs stream to (#430): only a server share whose last fetched head
   * said `recordSessionLogs`; `undefined` otherwise.
   */
  sessionLogTarget(): { readonly url: string; readonly workspaceId: string } | undefined {
    const open = this.current;
    if (open === undefined || open.closing || !open.sessionLogRecording) return undefined;
    const server = open.share?.kind === 'server' ? open.share.server : undefined;
    return server === undefined ? undefined : { url: server.url, workspaceId: server.workspaceId };
  }

  private auditTargetOf(open: OpenWorkspace): AuditTarget | undefined {
    const server = open.share?.kind === 'server' ? open.share.server : undefined;
    if (server === undefined) {
      return undefined;
    }
    return {
      url: server.url,
      workspaceId: server.workspaceId,
      dir: join(open.dir, SERVER_STATE_DIR, AUDIT_OUTBOX_DIR),
      recording: open.recording,
      role: open.sync?.status().role,
    };
  }

  private async replayHeld(open: OpenWorkspace, batch: HeldBatch): Promise<void> {
    if (this.stale(open)) {
      return;
    }
    if (batch.workspacePaths.length > 0) {
      await this.reloadWorkspaceFromDisk(open, batch.workspacePaths);
    }
    for (const [projectId, paths] of batch.projects) {
      if (this.stale(open)) {
        return;
      }
      if (open.entries.some((entry) => entry.projectId === projectId && entry.host !== undefined)) {
        this.deps.hooks?.onProjectChangedOnDisk?.(projectId, paths);
      }
    }
  }

  /**
   * Applies a pull's `changedPaths` (tree-relative): workspace-level files go through the same
   * reload as an outside edit; each changed project's host is reloaded when clean, or — when it
   * holds unsaved edits — told its files changed on disk (the existing banner). Every pulled path
   * is announced to its watcher first, so the pull's own writes are not reported back.
   */
  private applyPulled(open: OpenWorkspace, changedPaths: readonly string[]): Promise<void> {
    // Closing: nothing to reload, and `close()` may be waiting on the sync operation that called
    // this from inside a queued workspace operation, so queuing behind it would never run.
    if (this.stale(open)) {
      return Promise.resolve();
    }
    const teamPaths = changedPaths.filter(isTeamSecretsPath);
    // The real clock, as the watcher's own self-write TTL uses (see `teamSecretsChangedOnDisk`).
    const now = Date.now();
    for (const [path, until] of open.teamPulled) {
      if (until < now) {
        open.teamPulled.delete(path);
      }
    }
    for (const path of teamPaths) {
      open.teamPulled.set(path, now + SELF_WRITE_TTL_MS);
    }
    return this.enqueueWorkspaceOp(async () => {
      try {
        await this.applyPulledNow(open, changedPaths, teamPaths);
      } finally {
        // Also after a failed reload or a workspace that went stale mid-pull. This pull covers whatever the
        // watcher held back under `team-secrets/` while it ran. Not awaited: team secrets never wait on this
        // pull's sync operation (plan decision 14).
        if (this.current === open) {
          open.teamHeld.clear();
          this.notifyTeamSecrets(teamPaths);
        }
      }
    });
  }

  /** {@link applyPulled}'s work, inside its queued workspace operation. */
  private async applyPulledNow(
    open: OpenWorkspace,
    changedPaths: readonly string[],
    teamPaths: readonly string[],
  ): Promise<void> {
    if (this.stale(open)) {
      return;
    }
    const plan = planPull(changedPaths);
    // Announced for a pull whose files are still being merged in: no snapshot, whole window suppressed.
    open.watcher?.expect(plan.workspacePaths, { snapshot: false });
    open.watcher?.expect(teamPaths, { snapshot: false });
    const byProjectId = new Map<string, readonly string[]>();
    for (const [slug, paths] of plan.projects) {
      const entry = this.entryOfSlug(open, slug);
      entry?.host?.expectOnDisk(paths);
      if (entry !== undefined) {
        byProjectId.set(entry.projectId, paths);
      }
    }
    // Events the merge produced before the announcements above were held; they are this pull.
    open.held.forget(plan.workspacePaths, byProjectId);

    const existing = new Set(open.entries);
    const workspaceChanged = plan.workspacePaths.length > 0;
    if (workspaceChanged) {
      await this.reloadWorkspaceFromDisk(open, plan.workspacePaths);
      if (this.stale(open)) {
        return;
      }
    }
    const projectIds: string[] = [];
    for (const [slug, paths] of plan.projects) {
      const entry = this.entryOfSlug(open, slug);
      if (entry === undefined) {
        continue;
      }
      projectIds.push(entry.projectId);
      // A host the reload above just opened already read the pulled files.
      if (entry.host === undefined || !existing.has(entry)) {
        continue;
      }
      if (entry.host.snapshot()?.dirty === true) {
        this.deps.hooks?.onProjectChangedOnDisk?.(entry.projectId, paths);
        continue;
      }
      try {
        await entry.host.reload();
      } catch {
        // Unloadable pulled files (a half-resolved merge, a newer format): leave the model and
        // let the user decide through the banner rather than failing the whole pull.
        this.deps.hooks?.onProjectChangedOnDisk?.(entry.projectId, paths);
      }
      if (this.stale(open)) {
        return;
      }
    }
    this.deps.hooks?.onSyncPulled?.({
      workspaceId: open.workspace.id,
      projectIds,
      workspaceChanged,
      entityCount: plan.entityCount,
    });
  }

  /** The internal project entry stored under `projects/<slug>/` in the tree. */
  private entryOfSlug(open: OpenWorkspace, slug: string): OpenProjectEntry | undefined {
    return open.entries.find((entry) => entry.ref.source === 'internal' && entry.ref.slug === slug);
  }

  // ——— manifest ———————————————————————————————————————————————————————————————————————————

  /** Renames a workspace — the open one, or any other on disk — and returns the fresh list. */
  async rename(id: string, name: string): Promise<WorkspaceSummaryWire[]> {
    this.refuseHeldElsewhere(id);
    const open = this.current;
    if (open !== undefined && open.workspace.id === id) {
      await this.enqueueWorkspaceOp(async () => {
        // Captured (not re-fetched via `requireOpen()`) before enqueueing: this is specifically
        // "rename *this* workspace", so if it closed while queued there is nothing left to do —
        // silently, since a rename racing a close is not a user-facing failure the way `mutate`
        // failing outright would be.
        if (this.stale(open)) {
          return;
        }
        const named = await this.renameOnServer(open.dir, open.share, name);
        if (this.stale(open)) {
          return;
        }
        if (named !== undefined) {
          await saveShare(open.dir, named, this.fsOption());
          open.share = named;
        }
        const previousWorkspace = open.workspace;
        open.workspace = { ...open.workspace, name: serverNameOf(named) ?? name };
        const candidates = candidateWorkspacePaths(previousWorkspace, open.workspace);
        await saveWorkspaceAnnounced(open.watcher, open.workspace, open.tree, candidates, this.fsOption());
        if (this.stale(open)) {
          return;
        }
        open.sync?.afterSave('workspace');
        this.deps.hooks?.onChanged?.(this.snapshot());
      });
    } else {
      const dir = workspaceDir(this.deps.userDataDir, requireWorkspaceId(id));
      const { share, tree } = await this.resolveTree(dir);
      const named = await this.renameOnServer(dir, share, name);
      if (named !== undefined) {
        await saveShare(dir, named, this.fsOption());
      }
      const { workspace, legacy } = await loadWorkspace(tree, this.fsOption());
      await keepLegacyActiveEnvironment(dir, workspace, legacy, this.fsOption());
      await saveWorkspace({ ...workspace, name: serverNameOf(named) ?? name }, tree, this.fsOption());
    }
    return await this.list();
  }

  /**
   * Moves a workspace folder to the trash (never an `rm`), closing it first when it is the open
   * one, and returns the list without it. The renderer's confirmation happens before this call.
   */
  async delete(id: string): Promise<WorkspaceSummaryWire[]> {
    this.refuseHeldElsewhere(id);
    const dir = workspaceDir(this.deps.userDataDir, requireWorkspaceId(id));
    // Resolved *before* the close: a service with no trash must refuse outright rather than drop
    // the user at the picker and then throw with the folder still on disk.
    const trash = this.deps.trash;
    if (trash === undefined) {
      throw new WirebenchError('trash-unavailable', 'Deleting a workspace needs a trash implementation.', {
        details: { workspaceId: id },
      });
    }
    if (this.current?.workspace.id === id) {
      await this.close();
    }
    await trash(dir);
    await this.state.forget(id);
    this.deps.hooks?.onDeleted?.(id);
    return await this.list();
  }

  // ——— share, join, stop sharing, move ———————————————————————————————————————————————————
  //
  // Thin, serialised entry points over `workspace-share.ts`. Each runs inside the workspace
  // operation chain (it closes and reopens a workspace, or rewrites a project set), and nothing
  // inside the chain awaits a `SyncService` operation: those wait on reloads queued on the same
  // chain. The first commit of a git share is queued by `startSync`; its push is started here,
  // after the queued operation has resolved.

  /**
   * Shares the open local workspace as a git repository (`<dir>/tree`), optionally with a remote
   * (validated, trimmed) and a branch (default `main`). Resolves once the first commit — and,
   * with a remote, the first push — has been attempted; their failures are in the sync status.
   */
  async share(options: { remote?: string; branch?: string }): Promise<WorkspaceWire> {
    this.requireFiles('share a workspace over git');
    const open = this.requireOpen();
    const sharedId = open.workspace.id;
    const wire = await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      return await shareAsGit(this.shareDeps(), open, options);
    });
    // Another queued op (a join, an import into a new workspace) may have opened a different
    // workspace by now: its sync is not this share's, so nothing is pushed for it.
    const reopened = this.current;
    if (reopened === undefined || reopened.workspace.id !== sharedId) {
      return wire;
    }
    await reopened.syncReady;
    if (this.stale(reopened) || reopened.workspace.id !== sharedId) {
      return wire;
    }
    if (options.remote !== undefined && options.remote.trim().length > 0) {
      // A rejection — including `sync-stopped` when a close raced this — is already in the status.
      await reopened.sync?.push().catch(() => undefined);
    }
    return this.current === reopened ? (this.snapshot() ?? wire) : wire;
  }

  /** Shares the open local workspace to an empty folder the user picks; `null` on cancel. */
  async shareToFolder(sender: Caller): Promise<WorkspaceWire | null> {
    this.requireFiles('share a workspace to a folder');
    const open = this.requireOpen();
    const picks = this.requirePicks();
    return await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      return await shareToFolder(this.shareDeps(), open, () =>
        this.dialogs().pickFolderToWrite(sender, picks, { title: 'Share to folder' }),
      );
    });
  }

  /** Clones a shared workspace from `remote` and opens it. */
  async join(options: { remote: string; branch?: string }): Promise<WorkspaceWire> {
    this.requireFiles('join a git share');
    return await this.enqueueWorkspaceOp(() => joinRemote(this.shareDeps(), options));
  }

  /** Joins a shared workspace from an existing clone or synced folder the user picks; `null` on cancel. */
  async joinFromFolder(sender: Caller): Promise<WorkspaceWire | null> {
    this.requireFiles('join a folder share');
    const picks = this.requirePicks();
    return await this.enqueueWorkspaceOp(() =>
      joinFromFolder(this.shareDeps(), () =>
        this.dialogs().pickFolder(sender, { title: 'Open shared workspace folder' }, picks),
      ),
    );
  }

  /** Makes the open shared workspace local again (see `workspace-share.ts` `stopSharing`). */
  async stopSharing(): Promise<WorkspaceWire> {
    // What is left is a local workspace.
    this.requireFiles('make a workspace local');
    const open = this.requireOpen();
    return await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      return await stopSharing(this.shareDeps(), open);
    });
  }

  /**
   * Shares the open local workspace to a Wirebench Server team (`workspace-share.ts`
   * `shareToServer`, server-sync §3.4). Adoption may give the workspace a new id, so the push
   * that follows is for the workspace the answer names.
   *
   * The catch-up push runs here, after the queued operation, as for a git share. A reconnect (O2)
   * is rejected with `parent: null`, so `pushNow` pulls, merges over the empty base and retries.
   * Any failure is already in the sync status.
   */
  async shareToServer(request: ServerShareRequest): Promise<WorkspaceWire> {
    const open = this.requireOpen();
    const wire = await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      return await shareToServer(this.shareDeps(), open, request);
    });
    const reopened = this.current;
    if (reopened === undefined || reopened.workspace.id !== wire.id) {
      return wire;
    }
    await reopened.syncReady;
    if (this.stale(reopened) || reopened.workspace.id !== wire.id) {
      return wire;
    }
    await reopened.sync?.push().catch(() => undefined);
    // Plan decision 10: the push told us the role; an admin's server workspace turns team secrets on.
    await this.deps.teamSecrets?.turnOnIfAdmin().catch(() => undefined);
    return this.current === reopened ? (this.snapshot() ?? wire) : wire;
  }

  /** Opens a team workspace from its server snapshot (`workspace-share.ts` `joinFromServer`). */
  async joinFromServer(request: { readonly url: string; readonly workspaceId: string }): Promise<WorkspaceWire> {
    return await this.enqueueWorkspaceOp(() => joinFromServer(this.shareDeps(), request));
  }

  /** The share dialog's *existing empty workspace* choices for one team (O1). Read-only, so not queued. */
  async serverShareTargets(request: { readonly url: string; readonly teamId: string }): Promise<TeamWorkspace[]> {
    return await serverShareTargets(this.shareDeps(), request);
  }

  /**
   * *Open a team workspace…*'s rows: the active account's team workspaces only (switch accounts spec §4), none
   * while no account is signed in. Read-only, so not queued.
   */
  async openableTeamWorkspaces(): Promise<OpenableTeamWorkspace[]> {
    const active = this.deps.server?.accounts.active() ?? null;
    return await openableTeamWorkspaces(this.shareDeps(), active === null ? [] : [active]);
  }

  /**
   * Copies an open project (its current model, unsaved edits included, plus attachments,
   * definition caches and placeholder folders) into the closed workspace `targetWorkspaceId`, then removes it from this
   * one — trashing its folder when it was internal. Ids are kept unless the target already has
   * the project id.
   *
   * @throws WirebenchError `workspace-move-same` when the target is the open workspace.
   */
  async moveProjectToWorkspace(projectId: string, targetWorkspaceId: string): Promise<WorkspaceWire> {
    const open = this.requireOpen();
    requireWorkspaceId(targetWorkspaceId);
    if (targetWorkspaceId === open.workspace.id) {
      throw new WirebenchError('workspace-move-same', 'The project is already in this workspace.', {
        details: { projectId, workspaceId: targetWorkspaceId },
      });
    }
    return await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      const entry = this.requireEntry(projectId);
      const model = entry.host?.model();
      if (model === undefined) {
        throw new WirebenchError('unknown-project', `Project "${projectId}" is not open.`, { details: { projectId } });
      }
      const deleteFiles = entry.ref.source === 'internal';
      // Checked before the copy: a move whose source cannot then be removed would leave two.
      if (deleteFiles && this.deps.trash === undefined) {
        throw new WirebenchError('trash-unavailable', 'Deleting a project folder needs a trash implementation.', {
          details: { projectId },
        });
      }
      await copyProjectIntoWorkspace(this.shareDeps(), { model, dir: entry.dir }, targetWorkspaceId);
      this.requireStillOpen(open);
      return await this.removeProjectNow(projectId, { deleteFiles });
    });
  }

  private shareDeps(): ShareDeps {
    const git = this.deps.git;
    const server = this.deps.server;
    return {
      userDataDir: this.deps.userDataDir,
      files: this.deps.files ?? nodeFileOps,
      fsOption: this.fsOption(),
      git: async () => (git === undefined ? undefined : await git()),
      ready: this.startup,
      close: () => this.close(),
      open: (id, options) => this.openWorkspace(id, options ?? {}),
      startEmpty: this.deps.machineFiles === false,
      ...(server !== undefined
        ? { server: { client: server.client, accounts: server.accounts, state: this.state } }
        : {}),
    };
  }

  private dialogs(): WorkspaceDialogs {
    if (this.deps.dialogs === undefined) {
      throw new WirebenchError('host-capability-missing', 'This host has no dialogs', {
        details: { capability: 'dialogs' },
      });
    }
    return this.deps.dialogs;
  }

  // ——— projects ———————————————————————————————————————————————————————————————————————————
  //
  // Not one of these takes a path. `addProject` and `removeProject` are named by id alone;
  // link, import, export and locate run the native folder picker in main and record what came
  // back. A renderer that could name a folder here would be a way out of every containment rule
  // the app has, which is why the `Caller` — and nothing else — crosses the boundary.

  /**
   * Creates an empty project inside the workspace at `projects/<uniqueSlug(name)>` and opens it.
   *
   * Two projects may share a display name; only the slug (and the ULID) has to be unique.
   */
  async addProject(name: string): Promise<{ workspace: WorkspaceWire; projectId: string }> {
    return await this.enqueueWorkspaceOp(async () => {
      const open = this.requireOpen();
      const slug = uniqueSlug(name, this.takenSlugs());
      const project = createProject(name);
      const dir = workspaceProjectDir(open.tree, slug);
      await mkdir(dir, { recursive: true });
      await saveProject(project, dir, this.fsOption());
      await this.adoptProject(open, { id: project.id, slug, source: 'internal' }, dir);
      return { workspace: this.requireSnapshot(), projectId: project.id };
    });
  }

  /**
   * Drops a project from the workspace: its host is closed, its history file detached and its
   * reference removed from the manifest.
   *
   * `deleteFiles` only ever applies to an **internal** project, and only ever moves the folder
   * to the trash. A linked project's folder is the user's own, outside the workspace: removing
   * the link never touches a byte of it, whatever `deleteFiles` says. The trash call comes
   * *after* the manifest is saved, so a trash that fails cannot leave the manifest pointing at
   * a folder the workspace no longer believes in.
   *
   * @throws WorkspaceError `project-not-in-workspace` when no reference has that id.
   */
  async removeProject(projectId: string, options: { deleteFiles: boolean }): Promise<WorkspaceWire> {
    return await this.enqueueWorkspaceOp(() => this.removeProjectNow(projectId, options));
  }

  private async removeProjectNow(projectId: string, options: { deleteFiles: boolean }): Promise<WorkspaceWire> {
    const open = this.requireOpen();
    const entry = open.entries.find((candidate) => candidate.projectId === projectId);
    if (entry === undefined) {
      throw new WorkspaceError('project-not-in-workspace', `No project with id "${projectId}" in this workspace.`, {
        details: { projectId },
      });
    }
    const trashFolder = options.deleteFiles && entry.ref.source === 'internal';
    const trash = this.deps.trash;
    // Resolved before anything is closed: refusing outright beats removing the project and then
    // failing to put its folder anywhere.
    if (trashFolder && trash === undefined) {
      throw new WirebenchError('trash-unavailable', 'Deleting a project folder needs a trash implementation.', {
        details: { projectId },
      });
    }
    // Removing a project discards its unsaved changes: there is no project left to restore into.
    await this.releaseEntry(open, entry, { discardUnsaved: true, closeSessions: true });
    this.reindex();
    // Nothing of the project is left in the environments either (#468): its id leaves every scope,
    // its `<projectSlug>/…` endpoint overrides go, and so does its active entry. A scope it was the
    // last project of stays `[]` (*No project*), so nothing typed into that environment is lost.
    open.workspace = withoutProject(open.workspace, entry.ref);
    await this.saveManifest(open);
    await this.persistActiveEnvironments(open);
    if (trashFolder && trash !== undefined) {
      await trash(entry.dir);
    }
    this.deps.hooks?.onChanged?.(this.snapshot());
    return this.requireSnapshot();
  }

  /**
   * Adds an existing project folder to the workspace *in place* — the files stay where they are
   * and the manifest records their absolute path.
   *
   * The folder is realpath'd before anything else, so the containment root a linked project's
   * host enforces is the real directory rather than a symlink that could be re-pointed later.
   * A project whose id is already open is refused rather than opened twice: two hosts over one
   * id would make the entity index ambiguous, and the renderer's answer to the refusal is
   * "import a copy" (which re-identifies).
   *
   * @returns the workspace, or `null` when the user cancelled the dialog.
   * @throws WorkspaceError `project-folder-missing` when the folder holds no project,
   * `project-already-in-workspace` (with `details.projectId`) when it is already here.
   */
  async linkProject(sender: Caller): Promise<WorkspaceWire | null> {
    return await this.enqueueWorkspaceOp(async () => {
      const open = this.requireOpen();
      if (open.share !== undefined) {
        throw new WirebenchError(
          'share-linked-project-refused',
          'Shared workspaces hold their projects inside the workspace; use Move to workspace… to copy it in.',
          { details: { workspaceId: open.workspace.id } },
        );
      }
      const picked = await this.dialogs().pickFolder(sender, { title: 'Link project folder' }, this.requirePicks());
      if (picked === undefined) {
        return null;
      }
      const dir = await realpath(picked);
      const project = await loadPickedProject(dir);
      if (open.entries.some((entry) => entry.ref.id === project.id || entry.projectId === project.id)) {
        throw new WorkspaceError('project-already-in-workspace', `"${project.name}" is already in this workspace.`, {
          details: { projectId: project.id },
        });
      }
      await this.adoptProject(
        open,
        { id: project.id, slug: uniqueSlug(project.name, this.takenSlugs()), source: 'linked', path: dir },
        dir,
      );
      return this.requireSnapshot();
    });
  }

  /**
   * Copies an existing project folder *into* the workspace under fresh ids.
   *
   * Re-identification is what lets the copy coexist with its source — including when the source
   * is itself linked into the same workspace — because entity ids have to stay globally unique
   * inside one open workspace. `secretRef`s are deliberately left alone: they name the user's
   * keychain entries, not the project's.
   *
   * With no workspace open (the picker's *Add project folder…*), a workspace named after the
   * folder is created first — but only once the folder is known to hold a project, so a wrong
   * pick never leaves an empty workspace behind.
   *
   * @returns the workspace, or `null` when the user cancelled the dialog.
   */
  async importProjectFolder(sender: Caller): Promise<WorkspaceWire | null> {
    return await this.enqueueWorkspaceOp(async () => {
      const picked = await this.dialogs().pickFolder(sender, { title: 'Add project folder' }, this.requirePicks());
      if (picked === undefined) {
        return null;
      }
      return await this.importFrom(picked);
    });
  }

  /**
   * {@link importProjectFolder} for a folder main already holds — one of the picker's
   * suggestions, read from the leftover pre-workspace recent list — rather than one picked in a
   * dialog. The caller resolves the suggestion; no renderer-supplied path ever reaches here.
   */
  async importKnownProjectFolder(folder: string): Promise<WorkspaceWire> {
    return await this.enqueueWorkspaceOp(() => this.importFrom(folder));
  }

  private async importFrom(picked: string): Promise<WorkspaceWire> {
    const source = await realpath(picked);
    const copy = reidentifyProject(await loadPickedProject(source));
    if (this.current === undefined) {
      await this.create(basename(source));
    }
    const open = this.requireOpen();
    const slug = uniqueSlug(copy.name, this.takenSlugs());
    const dir = workspaceProjectDir(open.tree, slug);
    await mkdir(dir, { recursive: true });
    await saveProject(copy, dir, this.fsOption());
    await copyProjectPayload(source, dir, copy);
    await this.adoptProject(open, { id: copy.id, slug, source: 'internal' }, dir);
    return this.requireSnapshot();
  }

  /**
   * Writes a copy of one open project into a folder the user picks, ids kept.
   *
   * The target must be empty: export writes a whole project folder, and quietly merging one
   * into a directory that already holds files is how a user loses the files that were there.
   * The model written is the host's current one, unsaved edits included.
   *
   * @returns the folder written to, or `null` when the user cancelled the dialog.
   * @throws WorkspaceError `export-target-not-empty` when the chosen folder holds anything.
   */
  async exportProject(projectId: string, sender: Caller): Promise<{ dir: string } | null> {
    const entry = this.requireEntry(projectId);
    const model = entry.host?.model();
    if (model === undefined) {
      throw new WirebenchError('unknown-project', `Project "${projectId}" is not open.`, { details: { projectId } });
    }
    const picked = await this.dialogs().pickFolderToWrite(sender, this.requirePicks(), {
      title: 'Export project to folder',
    });
    if (picked === undefined) {
      return null;
    }
    const dir = await realpath(picked);
    if (!(await isEmptyDir(dir))) {
      throw new WorkspaceError('export-target-not-empty', `"${dir}" is not empty.`, { details: { dir } });
    }
    // An export writes into an empty folder: there is nothing on disk for a switched-off kind to keep
    // untouched, so the built-in registry writes the model as it is.
    await saveProject(model, dir, this.fsOption());
    await copyProjectPayload(entry.dir, dir, model);
    return { dir };
  }

  /**
   * Writes a project, or one of its APIs or interfaces, as a collection another tool reads
   * (collection exporters spec §4), into a folder the user picks. The project is named by
   * `projectId`, or found as the one holding `containerId`. The export is built before the dialog,
   * so a target with nothing to export says so rather than asking where to put nothing. The
   * workspace's environments and properties go with the project's.
   *
   * @returns `null` when the dialog was cancelled.
   * @throws ExportError `export-target-not-found` or `export-nothing`; WirebenchError `unknown-project`.
   */
  async exportCollection(
    request: {
      readonly projectId?: string | undefined;
      readonly containerId?: string | undefined;
      readonly format: CollectionExportFormat;
    },
    sender: Caller,
  ): Promise<{
    readonly dir: string;
    readonly files: readonly string[];
    readonly result: CollectionExportResult;
  } | null> {
    const open = this.requireOpen();
    const holds = (entry: OpenProjectEntry): boolean => {
      const model = entry.host?.model();
      if (model === undefined || request.containerId === undefined) return false;
      const id = request.containerId;
      return [...soapInterfacesOf(model), ...restApisOf(model), ...grpcApisOf(model), ...wsApisOf(model)].some(
        (c) => c.id === id,
      );
    };
    const entry = request.projectId !== undefined ? this.requireEntry(request.projectId) : open.entries.find(holds);
    const model = entry?.host?.model();
    if (entry === undefined || model === undefined) {
      throw new WirebenchError('unknown-project', 'The project to export is not open.', {
        details: { ...(request.projectId !== undefined ? { projectId: request.projectId } : {}) },
      });
    }
    const result = exportCollection(request.format, {
      project: model,
      target: request.containerId !== undefined ? { kind: 'container', id: request.containerId } : { kind: 'project' },
      // Only the workspace environments that apply to this project (#468): one scoped elsewhere is
      // not this project's to hand out.
      environments: [...environmentsForProject(open.workspace, entry.ref.id), ...model.environments],
      workspaceProperties: open.workspace.properties,
      workspaceDisabledProperties: open.workspace.disabledProperties,
    });
    const picked = await this.dialogs().pickFolderToWrite(sender, this.requirePicks(), {
      title:
        request.format === 'postman' ? 'Export as Postman Collection to folder' : 'Export as OpenCollection to folder',
    });
    if (picked === undefined) {
      return null;
    }
    const dir = await realpath(picked);
    // Each name is a bare file name the exporter made from a slug, so joining it cannot leave `dir`.
    for (const file of result.files) {
      await writeFileAtomic(nodeFs, join(dir, file.name), file.text);
    }
    return { dir, files: result.files.map((file) => file.name), result };
  }

  /**
   * Re-points a linked project whose folder has moved at the folder the user picks.
   *
   * The picked folder has to hold the *same* project: locating is "this project moved", not
   * "use this other project instead", and silently swapping one project for another would
   * strand every history entry and every saved request that names the old ids.
   *
   * @returns the workspace, or `null` when the user cancelled the dialog.
   * @throws WorkspaceError `project-folder-mismatch` when the folder holds a different project.
   */
  async locateProject(projectId: string, sender: Caller): Promise<WorkspaceWire | null> {
    return await this.enqueueWorkspaceOp(async () => {
      const open = this.requireOpen();
      const entry = this.requireEntry(projectId);
      if (entry.ref.source !== 'linked' || entry.status !== 'missing') {
        throw new WirebenchError(
          'project-not-relocatable',
          'Only a linked project whose folder is gone can be located.',
          {
            details: { projectId, source: entry.ref.source, status: entry.status },
          },
        );
      }
      const picked = await this.dialogs().pickFolder(sender, { title: 'Locate project folder' }, this.requirePicks());
      if (picked === undefined) {
        return null;
      }
      const dir = await realpath(picked);
      const project = await loadPickedProject(dir);
      if (project.id !== entry.ref.id) {
        throw new WorkspaceError('project-folder-mismatch', `"${dir}" holds a different project.`, {
          details: { projectId: entry.ref.id, foundProjectId: project.id, dir },
        });
      }
      entry.ref = { ...entry.ref, path: dir };
      entry.dir = dir;
      entry.status = 'loading';
      entry.message = undefined;
      await this.openEntry(entry);
      await this.saveManifest(open);
      this.deps.hooks?.onChanged?.(this.snapshot());
      return this.requireSnapshot();
    });
  }

  /** Appends one reference, brings its host up, writes the manifest and raises `onChanged`. */
  private async adoptProject(open: OpenWorkspace, ref: WorkspaceProjectRef, dir: string): Promise<void> {
    const entry: OpenProjectEntry = {
      ref,
      dir,
      host: undefined,
      projectId: ref.id,
      status: 'loading',
      message: undefined,
    };
    open.entries.push(entry);
    await this.openEntry(entry);
    await this.saveManifest(open);
    this.deps.hooks?.onChanged?.(this.snapshot());
  }

  // ——— unsaved changes across sessions ————————————————————————————————————————————————————

  /**
   * Keeps `entry`'s recovery record in step with its host: a dirty project's record is rewritten
   * shortly after it changes (so a crash costs at most that moment), a clean one's is removed —
   * which is also how a save, or a reload, clears it.
   */
  private noteUnsaved(entry: OpenProjectEntry, project: ProjectWire | null): void {
    const store = this.unsaved;
    if (store === undefined || project === null) {
      return;
    }
    this.cancelUnsavedWrite(entry.ref.id);
    if (!project.dirty) {
      void store.deleteProject(entry.ref.id).catch(() => undefined);
      return;
    }
    const timer = setTimeout(() => {
      this.unsavedTimers.delete(entry.ref.id);
      void this.writeUnsaved(entry).catch(() => undefined);
    }, UNSAVED_RECORD_DEBOUNCE_MS);
    timer.unref?.();
    this.unsavedTimers.set(entry.ref.id, timer);
  }

  private cancelUnsavedWrite(projectRef: string): void {
    const timer = this.unsavedTimers.get(projectRef);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.unsavedTimers.delete(projectRef);
    }
  }

  /** Writes (or, when it has nothing unsaved, removes) one project's recovery record now. */
  private async writeUnsaved(entry: OpenProjectEntry): Promise<void> {
    const store = this.unsaved;
    if (store === undefined) {
      return;
    }
    const files = entry.host?.unsavedFiles();
    if (files === undefined) {
      await store.deleteProject(entry.ref.id);
      return;
    }
    await store.writeProject(entry.ref.id, files, this.now().toISOString());
  }

  /** Records every open project's unsaved changes, and the renderer's drafts, for next time. */
  private async keepUnsaved(open: OpenWorkspace): Promise<void> {
    const store = this.unsaved;
    if (store === undefined) {
      return;
    }
    for (const projectRef of [...this.unsavedTimers.keys()]) {
      this.cancelUnsavedWrite(projectRef);
    }
    for (const entry of open.entries) {
      if (entry.host !== undefined) {
        await this.writeUnsaved(entry);
      }
    }
    await store.writeDrafts(this.drafts, this.restDrafts, this.grpcDrafts, this.wsDrafts, this.mcpDrafts);
    await store.idle();
  }

  /** Acts on what `openProject` did with the record it was given, and says so in `notices`. */
  private settleRestore(
    entry: OpenProjectEntry,
    host: ProjectHost,
    notices: UnsavedRestoreNoticeWire[] | undefined,
  ): void {
    const store = this.unsaved;
    const outcome = host.lastRestore();
    if (store === undefined || outcome === undefined) {
      return;
    }
    const projectName = host.snapshot()?.name ?? entry.ref.slug;
    if (outcome.status === 'failed') {
      void store.setAsideProject(entry.ref.id).catch(() => undefined);
      notices?.push({
        projectId: entry.projectId,
        projectName,
        status: 'failed',
        conflicts: [],
        dropped: [],
        message: outcome.message,
      });
      return;
    }
    if (outcome.status === 'unchanged') {
      void store.deleteProject(entry.ref.id).catch(() => undefined);
      return;
    }
    // Restored: the host is dirty again, so its record is rewritten from the merged state.
    void this.writeUnsaved(entry).catch(() => undefined);
    notices?.push({
      projectId: entry.projectId,
      projectName,
      status: 'restored',
      conflicts: [...outcome.conflicts],
      dropped: [...outcome.dropped],
    });
  }

  /**
   * Replaces the open workspace's stashed request drafts. A stash naming another workspace is
   * ignored: it was sent for one that has since closed.
   */
  async stashDrafts(
    workspaceId: string,
    requests: Readonly<Record<string, RequestPatchWire>>,
    restRequests: Readonly<Record<string, RestRequestPatchWire>> = {},
    grpcRequests: Readonly<Record<string, GrpcRequestPatchWire>> = {},
    wsRequests: Readonly<Record<string, WsRequestPatchWire>> = {},
    mcpRequests: Readonly<Record<string, McpRequestPatchWire>> = {},
  ): Promise<void> {
    const waiters = this.stashWaiters;
    this.stashWaiters = [];
    try {
      if (this.current?.workspace.id !== workspaceId || this.unsaved === undefined) {
        return;
      }
      this.drafts = { ...requests };
      this.restDrafts = { ...restRequests };
      this.grpcDrafts = { ...grpcRequests };
      this.wsDrafts = { ...wsRequests };
      this.mcpDrafts = { ...mcpRequests };
      await this.unsaved.writeDrafts(this.drafts, this.restDrafts, this.grpcDrafts, this.wsDrafts, this.mcpDrafts);
    } finally {
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  /**
   * Resolves on the renderer's next {@link stashDrafts}, or after `timeoutMs` — what quitting
   * waits on after asking the renderer to flush, so a hung window cannot hold the quit forever.
   */
  nextDraftsStash(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
      this.stashWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Hands over (once) the drafts and notices the last open restored. */
  takeRestored(): WorkspaceRestoredResponse {
    const restored = this.restored;
    this.restored = undefined;
    return (
      restored ?? {
        workspaceId: this.current?.workspace.id ?? null,
        drafts: {},
        restDrafts: {},
        grpcDrafts: {},
        wsDrafts: {},
        mcpDrafts: {},
        notices: [],
      }
    );
  }

  /** Rewrites the manifest's project list from the entries, which are the source of truth. */
  private async saveManifest(open: OpenWorkspace): Promise<void> {
    open.workspace = { ...open.workspace, projects: open.entries.map((entry) => entry.ref) };
    // The write this call makes would otherwise come back through the watcher as if a teammate
    // had made it, triggering a redundant reload of the record this call just built.
    await saveWorkspaceAnnounced(
      open.watcher,
      open.workspace,
      open.tree,
      candidateWorkspacePaths(open.workspace),
      this.fsOption(),
    );
    open.sync?.afterSave('workspace');
  }

  /** Every slug already used in the open workspace — what `uniqueSlug` is asked to avoid. */
  private takenSlugs(): ReadonlySet<string> {
    return new Set((this.current?.entries ?? []).map((entry) => entry.ref.slug));
  }

  private requireOpen(): OpenWorkspace {
    if (this.current === undefined) {
      throw new WorkspaceError('workspace-not-found', 'No workspace is open.');
    }
    return this.current;
  }

  /**
   * The entry for `projectId`, open or not — `missing` and `error` projects can still be
   * removed and located, which is exactly when the user needs to.
   *
   * @throws WorkspaceError `project-not-in-workspace`.
   */
  private requireEntry(projectId: string): OpenProjectEntry {
    const entry = this.requireOpen().entries.find((candidate) => candidate.projectId === projectId);
    if (entry === undefined) {
      throw new WorkspaceError('project-not-in-workspace', `No project with id "${projectId}" in this workspace.`, {
        details: { projectId },
      });
    }
    return entry;
  }

  /** The pick recorder every dialog-driven operation writes its choice into. */
  private requirePicks(): ReadPicks & RecordsReadPicks & RecordsWritePicks {
    const picks = this.deps.picks;
    if (picks === undefined) {
      throw new WirebenchError('picks-unavailable', 'A native folder pick needs the session dialog picks.');
    }
    return picks;
  }

  // ——— environments and properties ———————————————————————————————————————————————————————

  /**
   * Makes sure the workspace has an environment for each of `names`, adding the missing ones.
   *
   * A project environment only takes part when the workspace environment of the same slug is the
   * active one, and only workspace environments can be switched to. So an import that brings
   * project environments along into `projectId` calls this, or they could never be selected.
   *
   * An environment it adds applies to `projectId` alone (#468): it exists for that project's own
   * environment. One the workspace already has is reused, and when it is scoped, `projectId` joins
   * its scope so the project can switch to it.
   *
   * @returns the names that were added.
   */
  async ensureEnvironments(names: readonly string[], projectId: string): Promise<string[]> {
    const added: string[] = [];
    for (const name of names) {
      const slug = slugify(name).toLowerCase();
      const existing = this.requireOpen().workspace.environments.find(
        (environment) => environment.slug.toLowerCase() === slug,
      );
      if (existing === undefined) {
        await this.mutate({ kind: 'add-workspace-environment', name, projects: [projectId] });
        added.push(name);
      } else if (existing.projects !== undefined && !existing.projects.includes(projectId)) {
        await this.mutate({
          kind: 'update-workspace-environment',
          environmentId: existing.id,
          patch: { projects: [...existing.projects, projectId] },
        });
      }
    }
    return added;
  }

  /**
   * Applies one {@link WorkspaceChange} to the open workspace: its name, its `${#Workspace#…}`
   * properties, or one of its environments. Every change is written through `saveWorkspace`
   * before it is announced, so what the renderer is shown is always what is on disk.
   *
   * `properties` and `endpoints` in an `update-workspace-environment` patch **replace** the
   * whole map (like a project `EnvironmentPatchWire`): removing a key is sending the map
   * without it. `disabled` replaces the whole list the same way. `projects` replaces the scope, and
   * `null` applies the environment to every project again. Removing an environment, or narrowing its
   * scope, drops every project's active entry that no longer holds (#468) — an id pointing at an
   * environment that no longer applies would silently resolve to "no environment" on the next send,
   * which is the same outcome said out loud.
   *
   * @returns the fresh snapshot, plus the id of the environment an `add-workspace-environment`
   * created (the UI has to select and focus it).
   * @throws WorkspaceError `workspace-not-found` when none is open, `environment-not-found`
   * when a change names an environment this workspace does not have.
   */
  async mutate(change: WorkspaceChange): Promise<{ workspace: WorkspaceWire; createdEnvironmentId?: string }> {
    // Captured *before* enqueueing, like `rename`'s open-workspace branch: this op may sit behind
    // others (a reload included) before its turn comes, and re-fetching `this.requireOpen()`
    // once the closure finally runs would silently apply to whatever workspace happens to be
    // open *then* — including a different one the user switched to while this call was queued.
    const open = this.requireOpen();
    return await this.enqueueWorkspaceOp(async () => {
      // The workspace this call captured may have closed (or a different one opened) while it
      // sat behind another queued op — checked again after every `await` below.
      this.requireStillOpen(open);
      const previousWorkspace = open.workspace;
      let createdEnvironmentId: string | undefined;
      // Set for a change to an environment's scope alone: its commit reads as one (#468).
      let commitHint: { readonly path: string; readonly message: string } | undefined;

      switch (change.kind) {
        case 'rename-workspace': {
          const named = await this.renameOnServer(open.dir, open.share, change.name);
          this.requireStillOpen(open);
          if (named !== undefined) {
            await saveShare(open.dir, named, this.fsOption());
            this.requireStillOpen(open);
            open.share = named;
          }
          open.workspace = { ...open.workspace, name: serverNameOf(named) ?? change.name };
          break;
        }
        case 'set-workspace-property':
          open.workspace = {
            ...open.workspace,
            properties: { ...open.workspace.properties, [change.name]: change.value },
          };
          break;
        case 'remove-workspace-property': {
          const properties = { ...open.workspace.properties };
          delete properties[change.name];
          open.workspace = { ...open.workspace, properties };
          break;
        }
        case 'set-workspace-property-enabled': {
          const disabledProperties = change.enabled
            ? open.workspace.disabledProperties.filter((name) => name !== change.name)
            : [...open.workspace.disabledProperties, change.name];
          open.workspace = { ...open.workspace, disabledProperties };
          break;
        }
        case 'add-workspace-environment': {
          // `order` is `max + 1`, not the count: after a removal the count can collide with an
          // order still in use, which would leave two environments claiming the same column.
          const highestOrder = open.workspace.environments.reduce(
            (highest, candidate) => Math.max(highest, candidate.order),
            -1,
          );
          const created = createWorkspaceEnvironment(
            change.name,
            new Set(open.workspace.environments.map((candidate) => candidate.slug)),
            { order: highestOrder + 1 },
          );
          const environment = change.projects === undefined ? created : withScope(created, change.projects);
          createdEnvironmentId = environment.id;
          open.workspace = { ...open.workspace, environments: [...open.workspace.environments, environment] };
          break;
        }
        case 'update-workspace-environment': {
          const existing = requireEnvironment(open.workspace, change.environmentId);
          const scoped = change.patch.projects === undefined ? existing : withScope(existing, change.patch.projects);
          const updated: WorkspaceEnvironment = {
            ...applyColorAndProtection(scoped, change.patch),
            ...(change.patch.name !== undefined ? { name: change.patch.name } : {}),
            ...(change.patch.properties !== undefined ? { properties: { ...change.patch.properties } } : {}),
            ...(change.patch.endpoints !== undefined ? { endpoints: { ...change.patch.endpoints } } : {}),
            ...(change.patch.disabled !== undefined ? { disabledProperties: [...change.patch.disabled] } : {}),
          };
          open.workspace = {
            ...open.workspace,
            environments: open.workspace.environments.map((candidate) =>
              candidate.id === updated.id ? updated : candidate,
            ),
          };
          if (isScopeOnlyChange(existing, updated)) {
            commitHint = {
              path: `${WORKSPACE_ENVIRONMENTS_DIR}/${updated.slug}.yaml`,
              message: scopeChangeMessage(updated.name, updated.projects, this.projectNames(open)),
            };
          }
          break;
        }
        case 'remove-workspace-environment': {
          requireEnvironment(open.workspace, change.environmentId);
          const environments = open.workspace.environments.filter((candidate) => candidate.id !== change.environmentId);
          open.workspace = { ...open.workspace, environments };
          break;
        }
      }
      // A removed environment, or a scope that now leaves a project out, takes its entries with it.
      open.workspace = {
        ...open.workspace,
        activeEnvironments: liveActiveEnvironments(open.workspace, open.workspace.activeEnvironments),
      };

      // Pre-announced before the write (not just after, with the actual written/removed lists):
      // `saveWorkspace`'s several atomic renames are each individually visible to `fs.watch`
      // before this call returns, and a path only marked self-write afterwards can already have
      // been queued by the watcher as an outside edit — see `candidateWorkspacePaths`. Released
      // once the write settles (`saveWorkspaceAnnounced`'s `finally`), whether it succeeded or
      // threw, so a failed save never leaves every candidate suppressed for the rest of the TTL.
      await this.saveChangedWorkspace(open, previousWorkspace, commitHint);
      return {
        workspace: this.requireSnapshot(),
        ...(createdEnvironmentId !== undefined ? { createdEnvironmentId } : {}),
      };
    });
  }

  /**
   * Writes `open.workspace` after a change from `previousWorkspace`, then this machine's active
   * environments, then tells sync (with `commitHint` for a scope-only change) and the hooks.
   */
  private async saveChangedWorkspace(
    open: OpenWorkspace,
    previousWorkspace: Workspace,
    commitHint?: { readonly path: string; readonly message: string },
  ): Promise<void> {
    const candidates = candidateWorkspacePaths(previousWorkspace, open.workspace);
    await saveWorkspaceAnnounced(open.watcher, open.workspace, open.tree, candidates, this.fsOption());
    this.requireStillOpen(open);
    // Best-effort: the change is already on disk, so a failed local.yaml write must not fail it
    // nor skip the commit and the renderer's notification. The in-memory entries are right, and
    // `open.local` still says what the file holds, so the next persist writes them again.
    await this.persistActiveEnvironments(open).catch(() => undefined);
    this.requireStillOpen(open);
    open.sync?.afterSave('workspace', commitHint);
    this.backfillTeamSecrets();
    this.deps.hooks?.onChanged?.(this.snapshot());
  }

  /**
   * Copies the workspace environments' endpoint override for one of a project's containers, keyed
   * `<projectSlug>/<from>`, to `<projectSlug>/<to>`. Saves only when one was copied.
   */
  private async copyWorkspaceEndpoint(projectSlug: string, from: string, to: string): Promise<void> {
    const open = this.requireOpen();
    await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      const previousWorkspace = open.workspace;
      let copied = false;
      const environments = open.workspace.environments.map((environment) => {
        const endpoints = copyEndpointKey(environment.endpoints, from, to, `${projectSlug}/`);
        if (endpoints === environment.endpoints) return environment;
        copied = true;
        return { ...environment, endpoints };
      });
      if (!copied) return;
      open.workspace = { ...open.workspace, environments };
      await this.saveChangedWorkspace(open, previousWorkspace);
    });
  }

  /**
   * Moves the workspace environments' endpoint overrides for a project's renamed interfaces and
   * APIs, keyed `<projectSlug>/<slug>`, to their new slugs (#477). Saves only when a key moved.
   */
  private async rekeyWorkspaceEndpoints(projectSlug: string, renames: ReadonlyMap<string, string>): Promise<void> {
    const open = this.requireOpen();
    await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      const previousWorkspace = open.workspace;
      let moved = false;
      const environments = open.workspace.environments.map((environment) => {
        const endpoints = rekeyEndpoints(environment.endpoints, renames, `${projectSlug}/`);
        if (endpoints === environment.endpoints) {
          return environment;
        }
        moved = true;
        return { ...environment, endpoints };
      });
      if (!moved) {
        return;
      }
      open.workspace = { ...open.workspace, environments };
      await this.saveChangedWorkspace(open, previousWorkspace);
    });
  }

  /**
   * Switches `projectId`'s active environment, or clears it with `null` (#468). Every open host
   * resolves its endpoints and `${#Env#…}` properties through the workspace, so this is the switch
   * behind the status bar's `● dev ▾`. Written to `local.yaml` (v3) before `onChanged` fires.
   *
   * @throws WorkspaceError `project-not-found` for a project id not in this workspace,
   * `environment-not-found` for an environment id it does not have, and `environment-out-of-scope`
   * when the environment does not apply to the project — an id the renderer could only have made
   * up, and silently ignoring it would leave the UI showing an environment that is not applied.
   */
  async setActiveEnvironment(request: {
    readonly projectId: string;
    readonly environmentId: string | null;
  }): Promise<WorkspaceWire> {
    // Captured before enqueueing — see `mutate`'s identical reasoning: re-fetching
    // `this.requireOpen()` only once the closure's turn comes up would silently apply this
    // change to whatever workspace happens to be open by then, not the one the caller meant.
    const open = this.requireOpen();
    return await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      const { projectId, environmentId } = request;
      const current = open.workspace.activeEnvironments;
      if (!open.workspace.projects.some((ref) => ref.id === projectId)) {
        throw new WorkspaceError('project-not-found', `No project with id "${projectId}" in this workspace.`, {
          details: { projectId },
        });
      }
      if (environmentId !== null) {
        assertEnvironmentInScope(open.workspace, environmentId, projectId);
      }
      const next: Record<string, string> = Object.fromEntries(
        Object.entries(current).filter(([key]) => key !== projectId),
      );
      if (environmentId !== null) {
        next[projectId] = environmentId;
      }
      open.workspace = { ...open.workspace, activeEnvironments: next };
      // Machine-local: written to local.yaml, in the app-data dir, never to a tree file (see
      // local-state.ts) — so, unlike `mutate`/`rename`, there is nothing here for
      // `open.watcher` (which only watches the tree) to ever see or need pre-announcing.
      open.local = withActiveEntries(open.local, next);
      await saveLocalState(open.dir, open.local, this.fsOption());
      this.requireStillOpen(open);
      this.deps.hooks?.onChanged?.(this.snapshot());
      return this.requireSnapshot();
    });
  }

  /** Writes the open workspace's active environments to `local.yaml` when they differ from it. */
  private async persistActiveEnvironments(open: OpenWorkspace): Promise<void> {
    if (sameActiveEnvironments(open.local.activeEnvironments, open.workspace.activeEnvironments)) {
      return;
    }
    // Assigned only once written, so `open.local` keeps saying what local.yaml holds after a failure.
    const local = withActiveEntries(open.local, open.workspace.activeEnvironments);
    await saveLocalState(open.dir, local, this.fsOption());
    open.local = local;
  }

  /** Each open project's display name by id, for commit messages that name projects. */
  private projectNames(open: OpenWorkspace): Record<string, string> {
    return Object.fromEntries(
      open.entries.map((entry) => [entry.projectId, entry.host?.snapshot()?.name ?? entry.ref.slug]),
    );
  }

  /** The open workspace's secret sources, with this machine's overrides and approval (secret sources spec D6). */
  secretSourcesSnapshot(): SecretSourcesSnapshot | undefined {
    const open = this.current;
    if (open === undefined) {
      return undefined;
    }
    return {
      shared: open.workspace.secretSources,
      local: open.local.secretSources,
      approvedHash: open.local.secretSourcesApproved?.hash,
    };
  }

  /** The open workspace's secret sources as the Secret Sources dialog shows them; never a value. */
  secretSourcesState(): SecretSourcesState {
    const open = this.current;
    if (open === undefined) {
      return NOTHING_OPEN;
    }
    return secretSourcesStateOf({
      shared: open.workspace.secretSources,
      sharedRaw: open.workspace.secretSourcesRaw,
      local: open.local.secretSources,
      localRaw: open.local.secretSourcesRaw,
      approved: open.local.secretSourcesApproved,
    });
  }

  /**
   * Writes one shared entry to `workspace.yaml` (secret sources spec D6): `previousName` and `name` are removed,
   * then `entry` is set under `name`, or nothing is when it is `null`. Only that entry is validated; every other
   * one, an invalid raw one included (A7), is written back as it was. Nothing is written when it is refused.
   *
   * @throws WorkspaceError `workspace-not-found` when none is open.
   */
  async setSharedSecretSources(
    request: SecretSourcesSetRequest,
  ): Promise<{ ok: boolean; issues: SecretSourceIssue[] }> {
    const open = this.requireOpen();
    const parsed = request.entry === null ? undefined : parseSecretSources({ [request.name]: request.entry });
    if (parsed !== undefined && parsed.issues.length > 0) {
      return { ok: false, issues: parsed.issues };
    }
    const entry: SharedSecretSource | undefined = parsed?.sources[request.name];
    return await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      const previousWorkspace = open.workspace;
      // Checked here, against the map as it is now, not the one the dialog was showing.
      const refused = secretSourceRenameIssue(
        open.workspace.secretSources,
        request.name,
        request.previousName,
        request.entry,
        request.create,
      );
      if (refused !== undefined) {
        return { ok: false, issues: [refused] };
      }
      const sources = withSecretSourceEntry(open.workspace.secretSources, request.name, request.previousName, entry);
      // A real map replaces a non-mapping value kept raw; with nothing to write, that raw value stays.
      const { secretSourcesRaw } = open.workspace;
      const rest: { -readonly [K in keyof Workspace]: Workspace[K] } = { ...open.workspace };
      delete rest.secretSources;
      delete rest.secretSourcesRaw;
      open.workspace =
        Object.keys(sources).length > 0
          ? { ...rest, secretSources: sources }
          : { ...rest, ...(secretSourcesRaw !== undefined ? { secretSourcesRaw } : {}) };
      const candidates = candidateWorkspacePaths(previousWorkspace, open.workspace);
      await saveWorkspaceAnnounced(open.watcher, open.workspace, open.tree, candidates, this.fsOption());
      this.requireStillOpen(open);
      open.sync?.afterSave('workspace');
      this.deps.hooks?.onChanged?.(this.snapshot());
      return { ok: true, issues: [] };
    });
  }

  /**
   * Writes one of this machine's overrides to `local.yaml`, the way {@link setSharedSecretSources} writes a
   * shared entry; `{ kind: none }` unmaps a shared name here. Nothing watches `local.yaml`, so this fires
   * `onChanged` itself, which drops cached source values.
   *
   * @throws WorkspaceError `workspace-not-found` when none is open.
   */
  async setLocalSecretSources(request: SecretSourcesSetRequest): Promise<{ ok: boolean; issues: SecretSourceIssue[] }> {
    const open = this.requireOpen();
    const parsed = request.entry === null ? undefined : parseLocalSecretSources({ [request.name]: request.entry });
    if (parsed !== undefined && parsed.issues.length > 0) {
      return { ok: false, issues: parsed.issues };
    }
    const entry: LocalSecretSource | undefined = parsed?.sources[request.name];
    return await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      // Checked here, against the map as it is now, not the one the dialog was showing.
      const refused = secretSourceRenameIssue(
        open.local.secretSources,
        request.name,
        request.previousName,
        request.entry,
        request.create,
      );
      if (refused !== undefined) {
        return { ok: false, issues: [refused] };
      }
      const sources = withSecretSourceEntry(open.local.secretSources, request.name, request.previousName, entry);
      const { secretSourcesRaw } = open.local;
      const rest: { -readonly [K in keyof WorkspaceLocalState]: WorkspaceLocalState[K] } = { ...open.local };
      delete rest.secretSources;
      delete rest.secretSourcesRaw;
      open.local =
        Object.keys(sources).length > 0
          ? { ...rest, version: 3, secretSources: sources }
          : { ...rest, version: 3, ...(secretSourcesRaw !== undefined ? { secretSourcesRaw } : {}) };
      await saveLocalState(open.dir, open.local, this.fsOption());
      this.requireStillOpen(open);
      this.deps.hooks?.onChanged?.(this.snapshot());
      return { ok: true, issues: [] };
    });
  }

  /**
   * Approves the shared mapping on this machine (secret sources spec D4): writes `hash` and a copy of the
   * mapping to `local.yaml`, but only while `hash` is still the current mapping's.
   *
   * @throws WirebenchError `secret-source-approval-stale` when the mapping changed since it was reviewed.
   * @throws WorkspaceError `workspace-not-found` when none is open.
   */
  async approveSecretSources(hash: string): Promise<SecretSourcesState> {
    const open = this.requireOpen();
    return await this.enqueueWorkspaceOp(async () => {
      this.requireStillOpen(open);
      const shared = open.workspace.secretSources;
      const current = secretSourcesHash(shared);
      if (current === undefined || current !== hash) {
        throw new WirebenchError(
          'secret-source-approval-stale',
          'The shared secret sources changed while you were reviewing them; review them again.',
        );
      }
      open.local = {
        ...open.local,
        version: 3,
        secretSourcesApproved: { hash, mapping: serializeSecretSources(shared ?? {}) },
      };
      await saveLocalState(open.dir, open.local, this.fsOption());
      this.requireStillOpen(open);
      this.deps.hooks?.onChanged?.(this.snapshot());
      return this.secretSourcesState();
    });
  }

  // ——— snapshot ———————————————————————————————————————————————————————————————————————————

  /** The open workspace as the renderer sees it, or `null` when none is open. */
  snapshot(): WorkspaceWire | null {
    const open = this.current;
    if (open === undefined) {
      return null;
    }
    const workspace = open.workspace;
    return {
      id: workspace.id,
      name: shownName(open.share, workspace),
      ...(workspace.description !== undefined ? { description: workspace.description } : {}),
      dir: open.dir,
      properties: { ...workspace.properties },
      disabled: [...workspace.disabledProperties],
      environments: workspace.environments.map((environment): WorkspaceEnvironmentWire => ({
        id: environment.id,
        name: environment.name,
        slug: environment.slug,
        order: environment.order,
        properties: { ...environment.properties },
        endpoints: { ...environment.endpoints },
        disabled: [...environment.disabledProperties],
        ...(environment.color !== undefined ? { color: environment.color } : {}),
        ...(environment.protected === true ? { protected: true } : {}),
        ...(environment.projects !== undefined ? { projects: [...environment.projects] } : {}),
      })),
      // Keyed on `entry.ref.id` (the manifest's id: environment scopes and active entries), while
      // `projects[].id` below is `entry.projectId` (the id the project's own `wirebench.yaml`
      // carries). The two are equal for a created, copied or linked project; a linked folder whose
      // own id changes after linking is not supported, and its scope and active entry would not match.
      activeEnvironments: { ...workspace.activeEnvironments },
      projects: open.entries.map((entry): WorkspaceProjectWire => {
        const project = entry.host?.snapshot();
        return {
          id: entry.projectId,
          name: project?.name ?? entry.ref.slug,
          slug: entry.ref.slug,
          source: entry.ref.source,
          dir: entry.dir,
          status: entry.status,
          ...(entry.message !== undefined ? { message: entry.message } : {}),
        };
      }),
      ...(shareWire(open.share, open.recording) !== undefined ? { share: shareWire(open.share, open.recording) } : {}),
    };
  }

  /** Saves every open project at once — `project.save` saves the workspace, not one project. */
  async saveAll(reason: string): Promise<void> {
    const results = await Promise.allSettled(this.hosts().map(async (host) => await host.save({ reason })));
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') {
      throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
    }
  }

  // ——— hosts and routing ——————————————————————————————————————————————————————————————————

  /** Every open host, in manifest order. Projects that are missing or failed contribute none. */
  hosts(): readonly ProjectHost[] {
    return (this.current?.entries ?? []).flatMap((entry) => (entry.host !== undefined ? [entry.host] : []));
  }

  /**
   * The host of `projectId`.
   *
   * @throws WirebenchError `unknown-project` when no open project has that id.
   */
  hostFor(projectId: string): ProjectHost {
    const host = this.current?.entries.find((entry) => entry.projectId === projectId)?.host;
    if (host === undefined) {
      throw new WirebenchError('unknown-project', `No open project with id "${projectId}"`, {
        details: { projectId },
      });
    }
    return host;
  }

  /**
   * The host owning `entityId` — a project, interface, request of either protocol, API, folder,
   * environment, keystore or WS-Security configuration id. This is how every entity-addressed IPC channel finds its
   * project without the renderer having to say which one.
   *
   * @throws WirebenchError `unknown-entity` when no open project holds it.
   */
  hostOfEntity(entityId: string): ProjectHost {
    const projectId = this.index.get(entityId);
    if (projectId === undefined) {
      throw new WirebenchError('unknown-entity', `No open project holds the entity "${entityId}"`, {
        details: { entityId },
      });
    }
    return this.hostFor(projectId);
  }

  /** Rebuilds {@link index} from every open host's snapshot. */
  private reindex(): void {
    this.index.clear();
    for (const entry of this.current?.entries ?? []) {
      const project = entry.host?.snapshot();
      if (project === null || project === undefined) {
        continue;
      }
      const add = (id: string): void => {
        const owner = this.index.get(id);
        if (owner !== undefined && owner !== project.id) {
          // Two open projects claiming one entity id makes this table — the routing table for
          // every entity-addressed channel — ambiguous, and last-one-wins would silently send
          // the user's edits to the wrong project. Link refuses a duplicate *project* id, so
          // reaching here means a deeper id collision; it must not pass unseen.
          console.warn(
            `[workspace] entity id "${id}" is claimed by both project "${owner}" and project "${project.id}"; ` +
              `routing it to "${project.id}"`,
          );
        }
        this.index.set(id, project.id);
      };
      add(project.id);
      // Each kind lists what its channels address, so a send of any kind resolves its host rather than
      // failing with `unknown-entity`. A kind that is off is asked too: its calls then reach the
      // `feature-disabled` refusal rather than `unknown-entity`.
      for (const id of kindEntityIds(project)) {
        add(id);
      }
      // `sequence.run` addresses a sequence by id, so it must route like any other entity.
      for (const sequence of project.sequences) {
        add(sequence.id);
      }
      // `mock.start` addresses a mock by id, so it must route like any other entity.
      for (const mock of project.mocks) {
        add(mock.id);
      }
      for (const environment of project.environments) {
        add(environment.id);
      }
      for (const keystore of project.keystores) {
        add(keystore.id);
      }
      for (const config of project.wssOutgoing) {
        add(config.id);
      }
      for (const config of project.wssIncoming) {
        add(config.id);
      }
    }
  }

  /** `loadWorkspace`/`saveWorkspace` options, carrying the injected filesystem when there is one. */
  private fsOption(): { fs: FsLike } | undefined {
    return this.deps.fs !== undefined ? { fs: this.deps.fs } : undefined;
  }

  private requireSnapshot(): WorkspaceWire {
    const snapshot = this.snapshot();
    if (snapshot === null) {
      throw new WorkspaceError('workspace-not-found', 'No workspace is open.');
    }
    return snapshot;
  }

  // ——— ProjectRouter ——————————————————————————————————————————————————————————————————————
  // Each method resolves its host from the id it already receives, then forwards unchanged.

  /** @inheritdoc */
  projectSnapshot(projectId: string): ProjectWire | null {
    return this.current?.entries.find((entry) => entry.projectId === projectId)?.host?.snapshot() ?? null;
  }

  /** @inheritdoc */
  projectId(entityId: string): string | undefined {
    return this.index.get(entityId);
  }

  /** @inheritdoc */
  async projectMutate(
    ...[projectId, change]: Parameters<ProjectRouter['projectMutate']>
  ): ReturnType<ProjectRouter['projectMutate']> {
    const host = this.hostFor(projectId);
    const before = host.open?.project;
    const result = await host.mutate(change);
    const after = host.open?.project;
    const renames = before !== undefined && after !== undefined ? renamedContainerSlugs(before, after) : new Map();
    const slug = this.current?.entries.find((entry) => entry.projectId === projectId)?.ref.slug;
    if (renames.size > 0 && slug !== undefined) {
      await this.rekeyWorkspaceEndpoints(slug, renames);
    }
    // A duplicated API starts with the original's base-URL overrides in the workspace environments too.
    if (change.kind === 'duplicate-api' && result.createdId !== undefined && slug !== undefined) {
      const slugOf = (project: typeof before, id: string): string | undefined =>
        project === undefined ? undefined : allContainers(project).find((container) => container.id === id)?.slug;
      const from = slugOf(before, change.apiId);
      const to = slugOf(after, result.createdId);
      if (from !== undefined && to !== undefined) await this.copyWorkspaceEndpoint(slug, from, to);
    }
    return result;
  }

  /** @inheritdoc */
  save(...[projectId, options]: Parameters<ProjectRouter['save']>): ReturnType<ProjectRouter['save']> {
    return options === undefined ? this.hostFor(projectId).save() : this.hostFor(projectId).save(options);
  }

  /** @inheritdoc */
  proxyFor(...[projectId, url]: Parameters<ProjectRouter['proxyFor']>): ReturnType<ProjectRouter['proxyFor']> {
    return this.hostFor(projectId).proxyFor(url);
  }

  /** @inheritdoc */
  trustAnchorsFor(projectId: string): ReturnType<ProjectRouter['trustAnchorsFor']> {
    return this.hostFor(projectId).trustAnchors();
  }

  /** @inheritdoc */
  clientIdentityFor(
    ...[projectId, keystoreId]: Parameters<ProjectRouter['clientIdentityFor']>
  ): ReturnType<ProjectRouter['clientIdentityFor']> {
    return this.hostFor(projectId).clientIdentityFor(keystoreId);
  }

  /** @inheritdoc */
  keystoreFor(
    ...[projectId, keystoreId]: Parameters<ProjectRouter['keystoreFor']>
  ): ReturnType<ProjectRouter['keystoreFor']> {
    return this.hostFor(projectId).keystoreFor(keystoreId);
  }

  /** @inheritdoc */
  importProperties(
    ...[projectId, properties, disabled]: Parameters<ProjectRouter['importProperties']>
  ): ReturnType<ProjectRouter['importProperties']> {
    return this.hostFor(projectId).importProperties(properties, disabled);
  }

  /** @inheritdoc */
  writeImportedScripts(
    ...[projectId, scripts]: Parameters<ProjectRouter['writeImportedScripts']>
  ): ReturnType<ProjectRouter['writeImportedScripts']> {
    return this.hostFor(projectId).writeImportedScripts(scripts);
  }

  /** @inheritdoc */
  reload(...[projectId]: Parameters<ProjectRouter['reload']>): ReturnType<ProjectRouter['reload']> {
    return this.hostFor(projectId).reload();
  }

  /** @inheritdoc */
  scopesFor(...[requestId, envId]: Parameters<ProjectRouter['scopesFor']>): ReturnType<ProjectRouter['scopesFor']> {
    return this.hostOfEntity(requestId).scopesFor(envId);
  }

  /** @inheritdoc */
  preflight(...args: Parameters<ProjectRouter['preflight']>): ReturnType<ProjectRouter['preflight']> {
    return this.hostOfEntity(args[0]).preflight(...args);
  }

  /** @inheritdoc */
  tlsFor(...args: Parameters<ProjectRouter['tlsFor']>): ReturnType<ProjectRouter['tlsFor']> {
    return this.hostOfEntity(args[0]).tlsFor(...args);
  }

  /** @inheritdoc */
  sendEnvironments(requestId: string): ReturnType<ProjectRouter['sendEnvironments']> {
    return this.hostOfEntity(requestId).sendEnvironments();
  }

  /** @inheritdoc */
  runContextFor(...args: Parameters<ProjectRouter['runContextFor']>): ReturnType<ProjectRouter['runContextFor']> {
    return this.hostOfEntity(args[0]).runContextFor(...args);
  }

  /**
   * The TLS material a discovery started from the Import dialog should use.
   *
   * An import may precede the project it will land in, so there is no host to ask; the open hosts
   * share one preferences service, and the first that answers is the configured trust bundle.
   */
  async grpcDiscoveryTls(trustInvalid: boolean): Promise<TlsOptions | undefined> {
    for (const host of this.hosts()) {
      const resolved = await host.kind('grpc').grpcDiscoveryTls(trustInvalid);
      if (resolved !== undefined) {
        return resolved;
      }
    }
    return trustInvalid ? { rejectUnauthorized: false } : undefined;
  }

  /**
   * `certificates.check`: every certificate the open workspace relies on, judged against
   * `warnDays` — each project's keystores and the CA bundle always, and the chains its TLS
   * endpoints present when `probeEndpoints` is set. Each probe goes through the proxy and judges
   * trust against the anchors a send from that project would use. See `certificate-expiry.ts`.
   *
   * @param options `probe` stands in for the network in tests
   */
  async checkCertificates(options: {
    readonly probeEndpoints: boolean;
    readonly warnDays: number;
    readonly probe?: typeof probeTlsChain;
  }): Promise<CertificatesCheckResponse> {
    const hosts = this.hosts();
    const sources = await Promise.all(hosts.map(async (host) => await host.certificateSources()));
    // The bundle is a preference, the same for every host; the first that may read it answers.
    let caBundle: PemCertificateSummary[] = [];
    for (const host of hosts) {
      caBundle = await host.caBundleCertificates();
      if (caBundle.length > 0) break;
    }
    const probe = options.probe ?? probeTlsChain;
    return await checkCertificates({
      sources,
      caBundle,
      warnDays: options.warnDays,
      probeEndpoints: options.probeEndpoints,
      probe: async (projectId, target) => {
        const host = this.hostFor(projectId);
        const proxy = await host.proxyFor(target.url);
        const ca = await host.trustAnchors();
        return await probe(target, {
          ...(proxy !== undefined
            ? { proxy: { url: proxy.url, ...(proxy.auth !== undefined ? { auth: proxy.auth } : {}) } }
            : {}),
          ...(ca !== undefined ? { ca } : {}),
          ...(this.deps.egress !== undefined ? { egress: this.deps.egress } : {}),
        });
      },
    });
  }

  apiDefinitionDocuments(
    ...args: Parameters<ProjectRouter['apiDefinitionDocuments']>
  ): ReturnType<ProjectRouter['apiDefinitionDocuments']> {
    return this.hostOfEntity(args[0]).apiDefinitionDocuments(...args);
  }

  apiDefinitionText(
    ...args: Parameters<ProjectRouter['apiDefinitionText']>
  ): ReturnType<ProjectRouter['apiDefinitionText']> {
    return this.hostOfEntity(args[0]).apiDefinitionText(...args);
  }

  exportApiDefinitionTo(
    ...args: Parameters<ProjectRouter['exportApiDefinitionTo']>
  ): ReturnType<ProjectRouter['exportApiDefinitionTo']> {
    return this.hostOfEntity(args[0]).exportApiDefinitionTo(...args);
  }

  /**
   * Refuses a call through a kind this run switched off (`WIREBENCH_KINDS`).
   *
   * @throws ProjectError `feature-disabled`
   */
  requireKind(kind: KindId): void {
    requireKindEnabled(kind, this.resolvedFeatures(this.current).enabledKinds);
  }

  /**
   * Refuses a call through a feature the open workspace has off (phase 4 spec §7).
   *
   * @throws ProjectError `feature-disabled`
   */
  requireFeature(feature: string): void {
    requireFeatureEnabled(feature, this.resolvedFeatures(this.current).enabledFeatures);
  }

  /** The protocol kinds the open workspace has on; the machine's when none is open. */
  enabledKinds(): readonly KindId[] {
    return this.resolvedFeatures(this.current).enabledKinds ?? KINDS.map((kind) => kind.kind);
  }

  /** Every feature id the open workspace has on, protocols included; all of them when this run has no `features`. */
  enabledFeatures(): readonly string[] {
    const resolved = this.resolvedFeatures(this.current);
    return resolved.enabledFeatures ?? resolved.states?.filter((state) => state.enabled).map((state) => state.id) ?? [];
  }

  /**
   * The importers, reporters and code generators the open workspace has on: this run's, plugins
   * included, under its team policy (ADR-0031); the built-ins when this run has no registry.
   */
  extensions(): ExtensionRegistry {
    return this.resolvedFeatures(this.current).registry?.extensions ?? createBuiltinRegistry().extensions;
  }

  /** Every feature switch as resolved for the open workspace, with its team policy when it has one (`app.features`). */
  featureStates(): AppFeaturesWire {
    const open = this.current;
    const resolved = this.resolvedFeatures(open);
    const states = resolved.states ?? [];
    const policy =
      open !== undefined && !open.closing && open.featurePolicy.length > 0
        ? { workspace: open.workspace.name, disabled: [...open.featurePolicy] }
        : undefined;
    return { states: states.map(toFeatureStateWire), ...(policy !== undefined ? { policy } : {}) };
  }

  /** The switches `open`'s hosts run under: this run's, restricted by the workspace's team policy. */
  private resolvedFeatures(open: OpenWorkspace | undefined): Partial<ResolvedFeatures> {
    const features = this.deps.features;
    if (features === undefined) {
      return {
        ...(this.deps.enabledKinds !== undefined ? { enabledKinds: this.deps.enabledKinds } : {}),
        ...(this.deps.registry !== undefined ? { registry: this.deps.registry } : {}),
      };
    }
    return open === undefined || open.closing ? features : features.forPolicy(open.featurePolicy);
  }

  /** @inheritdoc */
  inspectKeystore(...args: Parameters<ProjectRouter['inspectKeystore']>): ReturnType<ProjectRouter['inspectKeystore']> {
    return this.hostOfEntity(args[0]).inspectKeystore(...args);
  }
}

/**
 * Installs each kind's router methods on `WorkspaceService`: each finds the host its route names (by
 * the entity id the call takes first, or by a leading project id) and calls the kind's host method.
 */
/** Every entity id `kinds` list in `project`, for the routing index; each kind's by default. */
export function* kindEntityIds(
  project: ProjectWire,
  kinds: readonly KindEntityIds[] = Object.values(KIND_ENTITY_IDS),
): Iterable<string> {
  for (const ids of kinds) yield* ids(project);
}

function routeKinds(): void {
  for (const [kind, routes] of Object.entries(KIND_ROUTES) as [KindId, (typeof KIND_ROUTES)[KindId]][]) {
    for (const [name, route] of Object.entries(routes)) {
      const forward = function (this: WorkspaceService, ...args: unknown[]): unknown {
        // A kind this run switched off has no channels, but its host is refused here too.
        this.requireKind(kind);
        const [id] = args as [string];
        const host = route.by === 'entity' ? this.hostOfEntity(id) : this.hostFor(id);
        const kindHost = host.kind(kind) as unknown as Record<string, (...rest: unknown[]) => unknown>;
        return kindHost[route.method]!.apply(kindHost, route.by === 'project' ? args.slice(1) : args);
      };
      Object.defineProperty(WorkspaceService.prototype, name, { value: forward, writable: true, configurable: true });
    }
  }
}

routeKinds();

/**
 * Every project folder already known to some workspace on disk — both internal (copied into
 * the workspace) and linked (an absolute path kept in the manifest) — resolved through
 * `realpath` so a symlinked or differently-cased path still matches.
 *
 * Used only to filter {@link readLeftoverProjectFolders}'s suggestions: a folder that is
 * already a project somewhere must never be offered again as something to import.
 */
async function existingWorkspaceProjectDirs(userDataDir: string): Promise<Set<string>> {
  const root = join(userDataDir, WORKSPACES_DIR);
  let names: string[];
  try {
    names = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return new Set();
  }
  const dirs = new Set<string>();
  for (const name of names) {
    const dir = join(root, name);
    if (!existsSync(workspaceManifestFile(dir)) && !existsSync(join(dir, WORKSPACE_SHARE_FILE))) {
      continue;
    }
    let workspace: Workspace;
    let tree: string;
    try {
      ({ tree } = await resolveWorkspaceTree(dir));
      ({ workspace } = await loadWorkspace(tree));
    } catch {
      continue;
    }
    for (const ref of workspace.projects) {
      let projectDir: string;
      try {
        projectDir =
          ref.source === 'internal' ? workspaceProjectDir(tree, ref.slug) : requireAbsolute(ref.path, ref.slug);
      } catch {
        continue;
      }
      dirs.add(await realpath(projectDir).catch(() => projectDir));
    }
  }
  return dirs;
}

/**
 * The project folders named by a pre-workspace `recent-projects.json`, most recent first,
 * limited to folders that still exist, and with any folder already present as a project in
 * some workspace filtered out — those are no longer "leftover", they were already imported.
 *
 * Deliberately its own two-field reader rather than the `RecentProjects` class that used to
 * back the old "Open project…" flow: the picker only wants "here are folders you used to
 * open, link one if you like", and reading the file through that class would re-establish a
 * dependency on a list nothing else in the workspace world keeps up to date. The file is never
 * written here, and a missing or corrupt one yields none.
 */
export async function readLeftoverProjectFolders(userDataDir: string): Promise<readonly string[]> {
  let text: string;
  try {
    text = await readFile(join(userDataDir, 'recent-projects.json'), 'utf8');
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const shape = z.object({ entries: z.array(z.object({ dir: z.string() })) });
  const result = shape.safeParse(parsed);
  if (!result.success) {
    return [];
  }
  const candidates = result.data.entries.map((entry) => entry.dir).filter((dir) => existsSync(dir));
  const taken = await existingWorkspaceProjectDirs(userDataDir);
  const leftover: string[] = [];
  for (const dir of candidates) {
    const resolved = await realpath(dir).catch(() => dir);
    if (!taken.has(resolved)) {
      leftover.push(dir);
    }
  }
  return leftover;
}

/** The project-host deps a resolved feature set gives: only the fields it has. */
function hostFeatureDeps(resolved: Partial<ResolvedFeatures>): {
  readonly enabledKinds?: readonly KindId[];
  readonly enabledFeatures?: readonly string[];
  readonly registry?: ProtocolRegistry;
} {
  return {
    ...(resolved.enabledKinds !== undefined ? { enabledKinds: resolved.enabledKinds } : {}),
    ...(resolved.enabledFeatures !== undefined ? { enabledFeatures: resolved.enabledFeatures } : {}),
    ...(resolved.registry !== undefined ? { registry: resolved.registry } : {}),
  };
}

function samePolicy(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/** The engine's row, as the wire restates it (the same fields, with `requires` copied). */
export function toFeatureStateWire(state: FeatureState): FeatureStateWire {
  return {
    id: state.id,
    title: state.title,
    stage: state.stage,
    requires: [...state.requires],
    default: state.default,
    ...(state.preference !== undefined ? { preference: state.preference } : {}),
    policy: state.policy,
    enabled: state.enabled,
    ...(state.reason !== undefined ? { reason: state.reason } : {}),
  };
}
