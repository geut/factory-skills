import { randomUUID } from 'node:crypto';
import { accessSync, constants, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { getAsset, isSea } from 'node:sea';
import type { DatabaseSync } from 'node:sqlite';
import { piAgentDir } from '../actions/review-rules.ts';
import { buildOpenApiDocument } from '../api/openapi.ts';
import { ProblemError } from '../api/problem.ts';
import { createRouter } from '../api/router.ts';
import { apiRoutes } from '../api/routes.ts';
import {
  DEFAULT_SYNC_MINUTES,
  readFactoryConfig,
  writeCommunication,
  type LinearTrackerConfig,
} from '../config.ts';
import {
  createFactoryService,
  factoryPaths,
  type FactoryCommands,
  type FactoryService,
} from '../controller/service.ts';
import { factoryIsIdle } from '../controller/store.ts';
import { verifyGithubSignature, type CodeHost } from '../ports/code-host.ts';
import { ghJson, type GhJson } from '../ports/gh.ts';
import { githubCliClient, type GithubClient } from '../ports/github.ts';
import { checkLinearSettings } from '../ports/linear.ts';
import {
  createTracker,
  linearFromEnv,
  linearInventory,
  type TrackerClients,
} from '../ports/trackers.ts';
import { ensureHerdrPlugin, herdrPluginDir } from '../runtime/herdr-plugin.ts';
import {
  createPiHerdrRuntime,
  defaultRunner,
  factorySkillsPath,
  handshakeExtensionPath,
} from '../runtime/pi-herdr.ts';
import type { FactorySubagentRuntime } from '../runtime/runtime.ts';
import { currentPrFormat, prFormatInUse } from '../stages/wrapup/pr-format.ts';
import { openStateDatabase, SCHEMA_VERSION, stateDatabasePath } from '../state/database.ts';
import { createUpdateChecker } from '../update/checker.ts';
import { binaryVersion, ghDownload, type Download } from '../update/install.ts';
import { versionOf } from '../update/releases.ts';
import { openServerPane, waitForHandoff } from '../update/restart.ts';
import { lossSince, restoreDatabase, storedSchemaVersion } from '../update/rollback.ts';
import { createUpdater } from '../update/updater.ts';
import { factoryVersion } from '../version.ts';
import { createAuthorizer, ensureLocalClient } from './clients.ts';
import { writeEmbeddedSkills } from './embedded-skills.ts';
import { createEventHub } from './events.ts';
import {
  acquireServerLease,
  HEARTBEAT_MS,
  leaseIsLive,
  readServerLease,
  releaseServerLease,
  renewServerLease,
  type ServerLease,
} from './lease.ts';
import { PI_EXTENSION_ASSET, setUpPiExtension } from './pi-extension.ts';

export type RunningServer = {
  close: () => Promise<void>;
  instanceId: string;
  url: string;
};

export type ServeResult =
  | { kind: 'error'; message: string }
  | { kind: 'ok'; server: RunningServer };

type ServeInput = {
  // The instance this server replaces: it waits for that server to hand back
  // the lease (an update's restart).
  after?: string;
  // The running binary, or null for a source run; the single executable's
  // own path otherwise. Tests pass a stand-in.
  binary?: string | null;
  // Tests pass stand-ins; the server uses the gh CLI otherwise.
  codeHost?: () => CodeHost;
  cwd: string;
  // Tests pass a stand-in for downloading a release; gh otherwise.
  download?: Download;
  env: NodeJS.ProcessEnv;
  github?: GithubClient;
  // Tests pass a stand-in; a Linear tracker uses the SDK otherwise.
  linear?: TrackerClients['linear'];
  // The pauses between retries of a linked-issues read; tests shorten them.
  linksRetryDelaysMs?: Array<number>;
  // Called when the server loses its lease and has shut itself down.
  onLost?: (message: string) => void;
  // Called when an update started a new server and this one has shut down.
  onRestarted?: () => void;
  out: (line: string) => void;
  // Overrides FACTORY.json server.port; tests pass 0 for a free port.
  port?: number;
  // Opens the pane that runs the new server after an update; Herdr otherwise.
  // `after` is null on a rollback, whose older binary may not know it.
  relaunch?: (input: { after: string | null }) => Promise<void>;
  // Tests pass a stand-in for GitHub's releases list; gh otherwise.
  releases?: GhJson;
  // Tests pass a fake; the server builds the Herdr runtime otherwise.
  runtime?: (input: { handshakePath: string; piBin: string }) => FactorySubagentRuntime;
};

// Resolves a command the way a shell would, so launch scripts can use an
// absolute path: the Herdr dispatcher runs them in a non-login shell.
export function findOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env['PATH'] ?? '').split(path.delimiter)) {
    if (dir.length === 0) {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

function piBinary(env: NodeJS.ProcessEnv): string | null {
  const override = env['FACTORY_PI_BIN'];
  if (override !== undefined && override.length > 0) {
    return path.isAbsolute(override) ? override : null;
  }
  return findOnPath('pi', env);
}

// The files of the child handshake extension, which it imports side by side.
const HANDSHAKE_FILES = ['child-handshake.ts', 'ticket-access.ts', 'work-report.ts'] as const;

// The single executable carries the child handshake extension as assets and
// writes them into the factory root, where each agent's Pi loads it with -e.
function handshakePath(factoryRoot: string): string {
  if (!isSea()) {
    return handshakeExtensionPath();
  }
  const directory = path.join(factoryRoot, 'runtime');
  for (const name of HANDSHAKE_FILES) {
    const file = path.join(directory, name);
    const source = getAsset(name, 'utf8');
    let current: string | null = null;
    try {
      current = readFileSync(file, 'utf8');
    } catch {
      // Not written yet.
    }
    if (current !== source) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(file, source);
    }
  }
  return path.join(directory, 'child-handshake.ts');
}

// The skills directory an untrusted agent's Pi gets its skill from: this
// package's, or, in the single executable, the carried ones written into the
// factory root.
function skillsPath(factoryRoot: string): string {
  return isSea()
    ? writeEmbeddedSkills(path.join(factoryRoot, 'runtime', 'skills'), (key) =>
        getAsset(key, 'utf8'),
      )
    : factorySkillsPath();
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

// The address clients use: a wildcard bind is reached through loopback.
function clientUrl(host: string, port: number): string {
  const reachable = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  return `http://${reachable.includes(':') ? `[${reachable}]` : reachable}:${port}`;
}

function listen(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const address = server.address();
      resolve(typeof address === 'object' && address !== null ? address.port : port);
    });
  });
}

function closeHttp(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function heldMessage(factoryRoot: string, lease: ServerLease): string {
  return `A factory server already runs for ${factoryRoot} (pid ${lease.pid}, ${lease.url}).`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// A Linear tracker needs its API key, and every team, label, project, and
// workflow state FACTORY.json names must already exist: the factory adapts to
// the workspace and never creates them. Null when all is well.
// A missing key or a name the workspace lacks stops the server; Linear being
// out of reach only warns, since local tickets and runs under way need none of
// it, and each tracker call reports its own failure.
async function checkLinearTracker(
  tracker: LinearTrackerConfig,
  env: NodeJS.ProcessEnv,
  linear: TrackerClients['linear'],
): Promise<{ kind: 'error' | 'warning'; message: string } | null> {
  const found = await linearInventory(tracker, env, linear);
  if (found.kind === 'error') {
    return found.reason === 'no_api_key'
      ? { kind: 'error', message: `FACTORY.json's tracker is Linear: ${found.message}` }
      : {
          kind: 'warning',
          message: `Warning: could not check FACTORY.json's tracker settings with ${found.message}`,
        };
  }
  const problems = checkLinearSettings(tracker, found.inventory);
  return problems.length === 0
    ? null
    : {
        kind: 'error',
        message: [
          "FACTORY.json's tracker names what this Linear workspace does not have (run factory tracker inspect to see what it has):",
          ...problems.map((problem) => `- ${problem}`),
        ].join('\n'),
      };
}

export async function serve(input: ServeInput): Promise<ServeResult> {
  const { codeRoot, factoryRoot } = factoryPaths(input.cwd);
  const targetPaneId = input.env['HERDR_PANE_ID'] ?? '';
  const socketPath = input.env['HERDR_SOCKET_PATH'] ?? '';
  if (targetPaneId.length === 0 || socketPath.length === 0) {
    return {
      kind: 'error',
      message:
        'factory serve must run inside a Herdr pane: HERDR_PANE_ID and HERDR_SOCKET_PATH are not set.',
    };
  }
  const piBin = piBinary(input.env);
  if (piBin === null) {
    return {
      kind: 'error',
      message: 'Cannot find pi. Put it on PATH or set FACTORY_PI_BIN to its absolute path.',
    };
  }
  if (input.runtime === undefined) {
    if (findOnPath('herdr', input.env) === null) {
      return { kind: 'error', message: 'Cannot find herdr on PATH.' };
    }
    // Agent and handoff panes open through the factory's own Herdr plugin.
    const plugin = await ensureHerdrPlugin({ dir: herdrPluginDir(input.env), run: defaultRunner });
    if (plugin.kind === 'error') {
      return plugin;
    }
  }
  const config = readFactoryConfig(factoryRoot);
  if (config.kind === 'error') {
    return config;
  }
  const { host } = config.config.server;
  // Ask only for what the tracker can do; better to stop here than to fail later.
  const tracker = config.config.tracker;
  const linear = input.linear ?? linearFromEnv(input.env);
  if (tracker !== null) {
    const { capabilities } = createTracker(tracker, {
      github: input.github ?? githubCliClient(),
      linear,
    });
    if (Object.keys(tracker.status).length > 0 && !capabilities.has('status')) {
      return {
        kind: 'error',
        message: `The ${tracker.kind} tracker cannot show statuses; remove tracker.status from FACTORY.json.`,
      };
    }
  }
  if (tracker?.kind === 'linear') {
    const checked = await checkLinearTracker(tracker, input.env, linear);
    if (checked?.kind === 'error') {
      return { kind: 'error', message: checked.message };
    }
    if (checked?.kind === 'warning') {
      input.out(checked.message);
    }
  }

  let db: DatabaseSync;
  try {
    db = openStateDatabase(factoryRoot, { create: true });
  } catch (error: unknown) {
    return { kind: 'error', message: messageOf(error) };
  }

  // After an update, the server being replaced hands back the lease as it stops.
  const { after } = input;
  if (after !== undefined) {
    const handedOver = await waitForHandoff({
      held: () => {
        const lease = readServerLease(db);
        return (
          lease !== null &&
          lease.instanceId === after &&
          leaseIsLive(lease, new Date().toISOString())
        );
      },
    });
    if (!handedOver) {
      db.close();
      return {
        kind: 'error',
        message:
          'The server being replaced did not stop within a minute; stop it and run factory serve.',
      };
    }
  }

  // Checked before binding so a second server reports the first, not a busy
  // port. Acquiring the lease below is the check that holds under a race.
  const existing = readServerLease(db);
  if (existing !== null && leaseIsLive(existing, new Date().toISOString())) {
    db.close();
    return { kind: 'error', message: heldMessage(factoryRoot, existing) };
  }

  const instanceId = randomUUID();
  const binary = input.binary === undefined ? (isSea() ? process.execPath : null) : input.binary;
  const relaunch =
    input.relaunch ??
    ((relaunched: { after: string | null }) =>
      openServerPane({
        after: relaunched.after,
        binary: binary ?? process.execPath,
        codeRoot,
        env: input.env,
        factoryRoot,
        paneId: targetPaneId,
        run: defaultRunner,
        waitPid: process.pid,
      }));
  const events = createEventHub(db);
  let document: Record<string, unknown> | null = null;
  // The router listens before the service exists; commands wait for it.
  let service: FactoryService | null = null;
  const started = (): FactoryService => {
    if (service === null) {
      throw new ProblemError('internal_error', 'The server is still starting.');
    }
    return service;
  };
  const ready = (): FactoryService & FactoryCommands => ({ ...started(), ...started().commands });
  const commands: FactoryCommands = {
    cancel: (key, reason, options) => ready().cancel(key, reason, options),
    complete: (key, options) => ready().complete(key, options),
    feedback: (key, request, options) => ready().feedback(key, request, options),
    pendingFeedback: (key) => ready().pendingFeedback(key),
    reply: (key, answer, options) => ready().reply(key, answer, options),
    requestWorkValidation: (key, token, selection) =>
      ready().requestWorkValidation(key, token, selection),
    rerun: (key, options) => ready().rerun(key, options),
    retry: (key, options) => ready().retry(key, options),
    retryRebased: (key, options) => ready().retryRebased(key, options),
    retryRebasedPreview: (key) => ready().retryRebasedPreview(key),
    returnToWork: (key, note, options) => ready().returnToWork(key, note, options),
    start: (source, options) => ready().start(source, options),
    stopRun: (id, options) => ready().stopRun(id, options),
  };
  // Updates: checked once a day, counted across restarts; FACTORY.json may
  // turn it off.
  const updates = createUpdateChecker({
    current: versionOf(factoryVersion()) ?? '0.0.0',
    enabled: () => {
      const current = readFactoryConfig(factoryRoot);
      return current.kind === 'ok' ? current.config.updates.check : config.config.updates.check;
    },
    factoryRoot,
    gh: input.releases ?? ghJson,
    now: () => new Date().toISOString(),
  });
  const updater = createUpdater({
    arch: process.arch,
    binary,
    checker: updates,
    current: versionOf(factoryVersion()) ?? '0.0.0',
    databasePath: stateDatabasePath(factoryRoot),
    download: input.download ?? ghDownload,
    factoryRoot,
    idle: () => factoryIsIdle(db),
    loss: (backup) => lossSince({ backup, databasePath: stateDatabasePath(factoryRoot) }),
    now: () => new Date().toISOString(),
    platform: process.platform,
    report: input.out,
    restart: async ({ restore, rollback, undo }) => {
      await relaunch({ after: rollback ? null : instanceId });
      await close();
      // With the database closed, before this process exits and the new
      // server opens it.
      // A restore that fails undoes the rollback: the new pane then starts
      // this version again, on the database it belongs to.
      if (restore !== null) {
        try {
          restoreDatabase({ backup: restore, databasePath: stateDatabasePath(factoryRoot) });
        } catch (error: unknown) {
          let undone = true;
          try {
            undo();
          } catch {
            undone = false;
          }
          input.out(
            undone
              ? `Could not restore ${restore}, so the rollback was undone and this version starts again: ${messageOf(error)}.`
              : `Could not restore ${restore} (${messageOf(error)}), nor put the binaries back. Before starting factory serve, either copy the backup over ${stateDatabasePath(factoryRoot)} (deleting state.sqlite-wal and state.sqlite-shm), or swap factory.previous back.`,
          );
        }
      }
      input.onRestarted?.();
    },
    schema: SCHEMA_VERSION,
    storedSchema: () => storedSchemaVersion(stateDatabasePath(factoryRoot)),
    version: binaryVersion,
  });
  const http = createServer(
    createRouter({
      authorize: createAuthorizer(db, () => new Date().toISOString()),
      context: {
        backlog: (refresh) => ready().backlog(refresh),
        // Read routes answer during startup too: no command is known until
        // the service is up.
        commandProgress: (actionId) => service?.commandProgress(actionId) ?? null,
        commands,
        db,
        events,
        factoryConfig: () => readFactoryConfig(factoryRoot),
        instanceId,
        openapi: () => (document ??= buildOpenApiDocument(apiRoutes)),
        pullRequestFormat: () => prFormatInUse(currentPrFormat(codeRoot)),
        saveCommunication: (communication) => writeCommunication(factoryRoot, communication),
        trackerInventory: async () => {
          const current = readFactoryConfig(factoryRoot);
          const configured = current.kind === 'ok' ? current.config.tracker : null;
          return configured?.kind === 'linear'
            ? linearInventory(configured, input.env, linear)
            : null;
        },
        updater,
        updates,
        webhooks: {
          pullRequestChanged: (pullRequest) => ready().pullRequestChanged(pullRequest),
          secret: () => {
            const current = readFactoryConfig(factoryRoot);
            const name = current.kind === 'ok' ? current.config.codeHost?.webhookSecretEnv : null;
            const value = name === null || name === undefined ? '' : (input.env[name] ?? '');
            return value.length > 0 ? value : null;
          },
          verify: verifyGithubSignature,
        },
      },
      onError: (error) => {
        input.out(
          `API error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        );
      },
      routes: apiRoutes,
      // Source runs and tests check every response against its schema; the
      // single executable trusts the types.
      validateResponses: !isSea(),
    }),
  );
  let port: number;
  try {
    port = await listen(http, host, input.port ?? config.config.server.port);
  } catch (error: unknown) {
    db.close();
    return { kind: 'error', message: `Cannot listen on ${host}: ${messageOf(error)}` };
  }
  const url = clientUrl(host, port);

  const acquired = acquireServerLease(db, {
    instanceId,
    now: new Date().toISOString(),
    pid: process.pid,
    url,
  });
  if (acquired.kind === 'held') {
    await closeHttp(http);
    db.close();
    return { kind: 'error', message: heldMessage(factoryRoot, acquired.lease) };
  }

  ensureLocalClient(db, factoryRoot, new Date().toISOString());
  // The release's Pi extension goes where Pi loads it; a source run is loaded
  // from the package instead.
  if (isSea()) {
    setUpPiExtension({
      agentDir: piAgentDir(input.env),
      codeRoot,
      out: input.out,
      source: getAsset(PI_EXTENSION_ASSET, 'utf8'),
    });
  }
  const handshake = handshakePath(factoryRoot);
  const runtime =
    input.runtime?.({ handshakePath: handshake, piBin }) ??
    createPiHerdrRuntime({
      env: input.env,
      handshakePath: handshake,
      piBin,
      skillsPath: skillsPath(factoryRoot),
      socketPath,
      tabsFile: path.join(factoryRoot, 'runtime', 'tabs.json'),
      targetPaneId,
    });
  const running = createFactoryService({
    codeRoot,
    db,
    factoryRoot,
    ...(input.codeHost === undefined ? {} : { codeHost: input.codeHost }),
    ...(input.github === undefined ? {} : { github: input.github }),
    leaseOwner: instanceId,
    linear,
    ...(input.linksRetryDelaysMs === undefined
      ? {}
      : { linksRetryDelaysMs: input.linksRetryDelaysMs }),
    log: input.out,
    notify: input.out,
    runtime,
    serverUrl: url,
  });

  let closed = false;
  async function close(): Promise<void> {
    if (closed) {
      return;
    }
    closed = true;
    clearInterval(heartbeat);
    if (timers.sync !== null) {
      clearInterval(timers.sync);
    }
    updates.close();
    updater.close();
    events.close();
    await running.stop();
    await closeHttp(http);
    releaseServerLease(db, instanceId);
    db.close();
  }

  // Set once recovery is done; close() may run before that.
  const timers: {
    sync: ReturnType<typeof setInterval> | null;
  } = { sync: null };
  const heartbeat = setInterval(() => {
    if (!renewServerLease(db, instanceId, new Date().toISOString())) {
      void close().then(() => {
        input.onLost?.('Another factory server took the lease; this one stopped.');
      });
    }
  }, HEARTBEAT_MS);

  if (!isLoopback(host)) {
    input.out(`Warning: listening on ${host} over plain HTTP; tokens travel unencrypted.`);
  }
  try {
    await running.recover();
  } catch (error: unknown) {
    await close();
    return { kind: 'error', message: `Recovery failed: ${messageOf(error)}` };
  }
  // Commands start after recovery has adopted the runs already in flight.
  service = running;

  // Pull requests of tickets in handoff: once now, then on an interval.
  // Webhooks are faster; this is the backstop, since GitHub does not retry a
  // failed delivery.
  const syncPullRequests = (): void => {
    void running.syncPullRequests().then(
      ({ errors }) => {
        for (const error of errors) {
          input.out(`Pull request sync: ${error}`);
        }
      },
      (error: unknown) => {
        input.out(`Pull request sync failed: ${messageOf(error)}`);
      },
    );
  };
  const minutes = config.config.codeHost?.syncMinutes ?? DEFAULT_SYNC_MINUTES;
  timers.sync = setInterval(syncPullRequests, minutes * 60_000);
  syncPullRequests();
  updates.start();
  updater.start();
  input.out(`Factory server for ${codeRoot} listening on ${url}`);
  return { kind: 'ok', server: { close, instanceId, url } };
}
