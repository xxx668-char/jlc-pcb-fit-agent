import { execFile, execFileSync } from 'node:child_process';
import { acquireSession, checkRunning, tracked, trackSession } from './background.js';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const defaultRunner = promisify(execFile);
const isWindows = process.platform === 'win32';
const cliNames = ['lceda-pro', 'easyeda-pro'];
const defaultTimeoutMs = 45000;
const projectReadyTimeoutMs = 15000;
const maxInvokeTimeoutMs = 86400000;

function executableFile(filename) {
  const files = isWindows && !path.extname(filename) ? [filename + '.exe', filename] : [filename];
  for (const file of files) {
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, isWindows ? constants.F_OK : constants.X_OK);
      return path.resolve(file);
    } catch {
      // Continue searching if this installation is missing or inaccessible.
    }
  }
  return null;
}

function findCommand(name, directories) {
  for (const dir of directories) {
    const file = executableFile(path.join(dir, name));
    if (file) return file;
  }
  return null;
}

function commonExecutables() {
  if (isWindows) {
    const bases = [process.env.ProgramFiles, process.env.ProgramW6432, process.env['ProgramFiles(x86)'],
      'C:/Program Files', 'D:/Program Files'];
    if (process.env.LOCALAPPDATA) bases.push(path.join(process.env.LOCALAPPDATA, 'Programs'));
    return cliNames.flatMap((name) => [...new Set(bases.filter(Boolean))]
      .map((base) => path.join(base, name, name + '.exe')));
  }
  if (process.platform === 'darwin') {
    return ['JLCEDA Pro', 'EasyEDA Pro'].map((name) => `/Applications/${name}.app/Contents/MacOS/${name}`);
  }
  return cliNames.flatMap((name) => [`/opt/${name}/${name}`, `/usr/local/bin/${name}`, `/usr/bin/${name}`]);
}

const waitForProject = `
  const { mountTimeoutMs, readyTimeoutMs } = __CLI__.args;
  const deadline = Date.now() + mountTimeoutMs;
  let project = await eda.dmt_Project.getCurrentProjectInfo();
  while (!project?.uuid && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(500, deadline - Date.now())));
    project = await eda.dmt_Project.getCurrentProjectInfo();
  }
  if (!project?.uuid) return { ready: false, phase: 'mount' };
  const ready = await eda.dmt_Project.waitForReady(project.uuid, readyTimeoutMs);
  if (ready !== true) return { ready: false, phase: 'ready' };
  return { ready, project, pcbs: await eda.dmt_Pcb.getAllPcbsInfo() };
`;

function parseEnvelope(result) {
  const response = result?.stdout ?? result;
  const raw = typeof response === 'string' || Buffer.isBuffer(response)
    ? JSON.parse(response.toString().replace(/^\uFEFF/, '').trim()) : response;
  if (typeof raw?.ok !== 'boolean') throw new Error('Expected a JLCEDA Pro JSON envelope');
  return raw;
}

function cliError(command, raw) {
  const detail = raw.error?.message ?? raw.error?.code ?? raw.error ?? 'unknown error';
  const error = new Error(`${command}: ${detail}`);
  error.code = raw.error?.code;
  error.raw = raw;
  return error;
}

function sessionRows({ value }) {
  const rows = Array.isArray(value) ? value : value?.sessions;
  if (!Array.isArray(rows)) throw Error('无法验证嘉立创会话列表');
  return rows;
}
const sessionKey = row => String(row.sessionId ?? row.id);
const matchesFile = (row, file) => {
  const name = row.projectPath ?? row.path;
  return typeof name === 'string' && path.isAbsolute(name) && path.relative(file, name) === '';
};

export function createEdaCliClient({ executable, execRunner, tempDir = process.cwd(), isolatedProjectRoot } = {}) {
  const runner = execRunner ?? defaultRunner;
  const codeDirectory = path.resolve(tempDir);
  const ownedSessions = new Map();
  let selectedExecutable;

  function detectExecutable() {
    // An injected runner can represent an executable that is absent on the test machine.
    if (execRunner && executable) return executable;
    const pathDirs = (process.env.PATH ?? '').split(path.delimiter)
      .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
    for (const value of [executable, process.env.JLCEDA_CLI]) {
      if (!value) continue;
      const name = value.trim().replace(/^"(.*)"$/, '$1');
      if (!name) continue;
      const found = /[/\\]/.test(name) ? executableFile(name) : findCommand(name, pathDirs);
      if (found) return found;
    }
    for (const candidate of commonExecutables()) {
      const file = executableFile(candidate);
      if (file) return file;
    }
    for (const name of cliNames) {
      const file = findCommand(name, pathDirs);
      if (file) return file;
    }
    return null;
  }

  async function run(argv, { timeoutMs = defaultTimeoutMs, allowFailure = false } = {}) {
    selectedExecutable ??= detectExecutable() ?? (execRunner ? cliNames[0] : null);
    if (!selectedExecutable) throw new Error('JLCEDA Pro CLI not found. Set JLCEDA_CLI to its executable.');
    const firstFlag = argv.findIndex((arg) => arg.startsWith('--'));
    const command = (firstFlag < 0 ? argv : argv.slice(0, firstFlag)).join(' ');
    let result;
    let runnerError;
    try {
      result = await runner(selectedExecutable, argv, {
        encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
      });
    } catch (error) {
      if ((error.killed && error.code == null) || error.code === 'ETIMEDOUT') {
        const timeout = new Error(`${command}: CLI process timed out`, { cause: error });
        timeout.code = 'ETIMEDOUT';
        // A launcher can time out after reporting a newly allocated session.
        if (command === 'open' && error.stdout) {
          try { timeout.raw = parseEnvelope(error.stdout); } catch { /* partial stdout */ }
        }
        throw timeout;
      }
      // The CLI may set a process exit code and still return an actionable error envelope.
      if (!error.stdout) throw error;
      runnerError = error;
      result = error.stdout;
    }
    let raw;
    try {
      raw = parseEnvelope(result);
    } catch (error) {
      throw new Error(`${command}: invalid JLCEDA Pro JSON output`, { cause: runnerError ?? error });
    }
    if (!allowFailure && !raw.ok) throw cliError(command, raw);
    return raw;
  }

  const doctor = () => run(['doctor']);
  const modeQuery = () => run(['mode', 'query']);
  const sessionList = () => run(['session', 'list']);

  async function formatValidate(filePath, { lenient = false, maxProblems = 200 } = {}) {
    if (!Number.isSafeInteger(maxProblems) || maxProblems < 1) throw new RangeError('maxProblems must be a positive integer');
    const raw = await run(['format', 'validate', '--file', path.resolve(filePath),
      '--lenient', String(lenient), '--max-problems', String(maxProblems)], { allowFailure: true });
    return {
      ok: raw.ok, valueOk: raw.value?.ok, summary: raw.value?.summary, problems: raw.value?.problems, raw,
    };
  }

  async function invoke(sessionId, code, { timeoutMs = defaultTimeoutMs, args } = {}) {
    const lease = ownedSessions.get(String(sessionId));
    if (lease) {
      checkRunning();
      if (!verifyOwner(sessionRows(await sessionList()), lease)) throw Error('会话已关闭');
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxInvokeTimeoutMs) {
      throw new RangeError(`timeoutMs must be an integer from 1 to ${maxInvokeTimeoutMs}`);
    }
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      throw new TypeError('Invocation args must be a JSON object');
    }
    const directory = await mkdtemp(path.join(codeDirectory, '.eda-invoke-'));
    const script = path.join(directory, 'invoke.js');
    try {
      await writeFile(script, code, { flag: 'wx' });
      const argv = ['invoke', '--session', String(sessionId), '--timeout', String(timeoutMs), '--code-file', script];
      if (args !== undefined) argv.push('--args', JSON.stringify(args));
      return (await run(argv, { timeoutMs: timeoutMs + 5000 })).value;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  function verifyOwner(rows, { id, filename, hidden }) {
    const matches = rows.filter(row => sessionKey(row) === id);
    if (!matches.length || (matches.length === 1 && matches[0].status === 'closed')) return false;
    const [row] = matches;
    if (matches.length !== 1 || row.origin !== 'cli' || row.headless !== hidden || !matchesFile(row, filename))
      throw Object.assign(Error('拒绝操作归属、路径或后台状态不匹配的会话 ' + id), { code: 'OWNER_CHANGED' });
    return true;
  }

  const destroyArgs = id => ['session', 'close', '--session', id, '--destroy'];
  function remember(id, filename, hidden) {
    const lease = { id, filename, hidden };
    ownedSessions.set(id, lease);
    if (hidden) lease.unregister = trackSession({
      close: () => closeSession(id),
      closeSync() {
        if (execRunner) return; // Never launch a real binary for a simulated client.
        const sync = argv => {
          const raw = parseEnvelope(execFileSync(selectedExecutable, argv, {
            encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 * 1024,
          }));
          if (!raw.ok) throw cliError('session', raw);
          return raw;
        };
        if (verifyOwner(sessionRows(sync(['session', 'list'])), lease)) sync(destroyArgs(id));
      },
    });
    return lease;
  }

  async function closeSession(sessionId) {
    const id = String(sessionId);
    const lease = ownedSessions.get(id);
    if (!lease) throw Error('Refusing to close session without CLI origin and local ownership: ' + id);
    if (lease.closing) return lease.closing;
    lease.closing = (async () => {
      try {
        const live = verifyOwner(sessionRows(await sessionList()), lease);
        const result = live ? await run(destroyArgs(id)) : undefined;
        forget();
        return result;
      } catch (error) {
        if (error.code === 'OWNER_CHANGED') forget();
        throw error;
      } finally {
        lease.closing = null;
        lease.unlock?.();
      }
    })();
    return lease.closing;
    function forget() {
      ownedSessions.delete(id);
      lease.unregister?.();
    }
  }

  async function closeOwnedSessions() {
    const errors = [];
    for (const id of [...ownedSessions.keys()]) {
      try {
        await closeSession(id);
      } catch (error) {
        errors.push(new Error(`session ${id}: ${error.message}`, { cause: error }));
      }
    }
    if (errors.length) throw new AggregateError(errors, errors.map(e => e.message).join(', '));
  }

  // Only recover by exact manifest path inside a caller-owned, unique scratch tree.
  // A session-list diff or project title alone could target another CLI user.
  async function recoverOpen(filename, previous) {
    if (!isolatedProjectRoot) return;
    const relative = path.relative(isolatedProjectRoot, filename);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return;
    const matches = sessionRows(await sessionList()).filter(s => s.origin === 'cli' && s.headless === true
      && s.status !== 'closed' && !previous.has(sessionKey(s)) && matchesFile(s, filename));
    if (matches?.length === 1) return matches[0].sessionId ?? matches[0].id;
  }

  async function openProject(projectEprj3Path, { headless = true, fallbackToVisible = false, mountTimeoutMs = 25000 } = {}) {
    if (fallbackToVisible !== false || typeof headless !== 'boolean') throw Error('禁止后台会话回退到可见窗口');
    const filename = path.resolve(projectEprj3Path);
    // Visible opens are reserved for the explicit open-copy button.
    if (!headless) return mount(filename, false, mountTimeoutMs);
    const unlock = await acquireSession();
    try {
      return await tracked(() => mount(filename, true, mountTimeoutMs, unlock));
    } catch (error) {
      unlock();
      throw error;
    }
  }

  async function mount(filename, hidden, mountTimeoutMs, unlock) {
    const readyTimeoutMs = projectReadyTimeoutMs;
    const timeoutMs = mountTimeoutMs + readyTimeoutMs + 5000;
    if (!Number.isInteger(mountTimeoutMs) || mountTimeoutMs < 0 || timeoutMs > maxInvokeTimeoutMs) {
      throw new RangeError('Invalid mountTimeoutMs');
    }
    // Only retry acquiring a saved project. The caller has not executed any board commands yet.
    const attempts = hidden && mountTimeoutMs ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      checkRunning();
      const prior = sessionRows(await sessionList());
      if (prior.some(s => s.status !== 'closed' && matchesFile(s, filename)))
        throw Error('工程已在其他会话中打开，拒绝接管');
      const previous = new Set(prior.map(sessionKey));
      checkRunning();
      let sessionId, failure, transferred = false;
      try {
        let opened;
        try {
          ({ value: opened } = await run(['open', '--path', filename, '--headless', String(hidden)]));
        } catch (error) {
          failure = error;
          opened = [error.raw?.value, error.raw?.error?.data, error.raw?.error]
            .find(item => item?.sessionId != null);
        }
        if (opened?.sessionId == null) {
          failure ??= new Error('open returned no session ID');
          let recovered;
          try {
            if (hidden) recovered = await recoverOpen(filename, previous);
          } catch (lookupError) {
            throw new AggregateError([failure, lookupError],
              `${failure.message}. Cannot verify session cleanup: ${lookupError.message}`);
          }
          if (recovered == null) throw failure;
          opened = { sessionId: recovered, origin: 'cli' };
        }
        const id = opened?.sessionId;
        if (!(typeof id === 'string' && id.trim()) && !Number.isSafeInteger(id)) {
          throw new Error('open returned no session ID');
        }
        if (opened.origin === 'user') throw new Error(`open returned user session ${id}`);
        if (opened.origin != null && opened.origin !== 'cli') throw new Error('Unknown session origin');
        if (previous.has(String(id)) || ownedSessions.has(String(id))) throw Error('拒绝接管已有会话');
        const lease = remember(String(id), filename, hidden);
        sessionId = lease.id;
        if (failure) throw failure;
        const probe = () => {
          checkRunning();
          return invoke(sessionId, waitForProject, { timeoutMs, args: { mountTimeoutMs, readyTimeoutMs } });
        };
        // On cold starts the renderer can miss the first invocation while the
        // bridge is already up. Only retry the read-only probe, never a write.
        let mounted;
        try {
          mounted = await probe();
        } catch (error) {
          if (!['REQUEST_TIMEOUT', 'ETIMEDOUT'].includes(error.code)) throw error;
          mounted = { probeTimedOut: true };
        }
        if (mounted?.probeTimedOut || (hidden && mountTimeoutMs && mounted?.ready === false)) {
          mounted = await probe();
        }
        if (mounted?.ready === false) {
          const error = new Error(`Timed out waiting for project ${mounted.phase === 'mount' ? 'mount' : 'readiness'}: ${filename}`);
          error.code = 'PROJECT_NOT_READY';
          throw error;
        }
        if (mounted?.ready !== true || !mounted.project?.uuid || !Array.isArray(mounted.pcbs)) {
          throw new Error('Project readiness check returned incomplete project information');
        }
        checkRunning();
        lease.unlock = unlock;
        transferred = true;
        return { sessionId, headless: hidden, project: mounted.project, pcbs: mounted.pcbs };
      } catch (error) {
        failure = error;
        const timedOut = ['PROJECT_NOT_READY', 'REQUEST_TIMEOUT', 'ETIMEDOUT'].includes(error.code);
        if (!(sessionId && attempt + 1 < attempts && timedOut)) throw error;
      } finally {
        if (sessionId && !transferred) {
          try {
            await closeSession(sessionId);
          } catch (closeError) {
            throw new AggregateError([failure, closeError],
              `${failure.message}. Could not close session ${sessionId}: ${closeError.message}`);
          }
        }
      }
    }
  }

  return { detectExecutable, doctor, modeQuery, sessionList, formatValidate, openProject, invoke, closeSession, closeOwnedSessions };
}

// Use the installed validator without starting a desktop session or sharing its profile.
export async function createIsolatedFormatClient(installedCli, workDir) {
  let version;
  const app = path.join(path.dirname(installedCli), 'resources', 'app');
  const nodeEntry = path.join(app, 'cli-node.js');
  const env = {
    ...process.env, TEMP: workDir, TMP: workDir, TMPDIR: workDir,
    APPDATA: path.join(workDir, 'Roaming'), LOCALAPPDATA: path.join(workDir, 'Local'),
    CHROME_LOG_FILE: path.join(workDir, 'chrome.log'),
  };
  await Promise.all([mkdir(env.APPDATA), mkdir(env.LOCALAPPDATA)]);
  const prefix = [];
  if (process.platform === 'win32' && existsSync(nodeEntry)) {
    // The desktop launcher initializes directories in the user's profile. Use its
    // shipped native CLI runtime directly for this offline, workspace-only check.
    const { version: installedVersion, productName } = JSON.parse(await readFile(path.join(app, 'package.json'), 'utf8'));
    version = installedVersion;
    const command = path.basename(installedCli, '.exe');
    const name = productName.replaceAll('_', ' ');
    env.ELECTRON_RUN_AS_NODE = '1';
    env.LCEDA_RUN_AS_NODE = '1';
    env.LCEDA_CLI_CTX = JSON.stringify({
      endpointName: 'eda-bridge-format-test', userDataDir: workDir, version,
      identity: { name, command, cliName: command, productName: name },
    });
    prefix.push(nodeEntry);
  }
  const client = createEdaCliClient({ executable: installedCli, tempDir: workDir, execRunner(exe, argv, options) {
    return defaultRunner(exe, [...prefix, ...argv], { ...options, cwd: workDir, env });
  } });
  return { version, formatValidate: client.formatValidate };
}
