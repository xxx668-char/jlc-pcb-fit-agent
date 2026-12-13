import { execFile } from 'node:child_process';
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

export function createEdaCliClient({ executable, execRunner, tempDir = process.cwd(), isolatedProjectRoot } = {}) {
  const runner = execRunner ?? defaultRunner;
  const codeDirectory = path.resolve(tempDir);
  const ownedSessions = new Set();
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

  async function closeSession(sessionId) {
    const id = String(sessionId);
    if (!ownedSessions.has(id)) {
      const { value } = await sessionList();
      const sessions = Array.isArray(value) ? value : value?.sessions;
      const session = sessions?.find((item) => String(item.sessionId ?? item.id) === id);
      if (session?.origin !== 'cli') throw new Error(`Refusing to close session ${id} without CLI origin`);
    }
    const result = await run(['session', 'close', '--session', id, '--destroy']);
    ownedSessions.delete(id);
    return result;
  }

  async function closeOwnedSessions() {
    const errors = [];
    for (const id of [...ownedSessions]) {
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
  async function recoverOpen(filename) {
    if (!isolatedProjectRoot) return;
    const relative = path.relative(isolatedProjectRoot, filename);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return;
    const { value } = await sessionList();
    const sessions = Array.isArray(value) ? value : value?.sessions;
    const matches = sessions?.filter(s => {
      const file = s.projectPath ?? s.path;
      return s.origin === 'cli' && typeof file === 'string' && path.isAbsolute(file)
        && path.relative(filename, file) === '';
    });
    if (matches?.length === 1) return matches[0].sessionId ?? matches[0].id;
  }

  async function openProject(projectEprj3Path, { headless = true, fallbackToVisible = false, mountTimeoutMs = 15000 } = {}) {
    const readyTimeoutMs = projectReadyTimeoutMs;
    const timeoutMs = mountTimeoutMs + readyTimeoutMs + 5000;
    if (!Number.isInteger(mountTimeoutMs) || mountTimeoutMs < 0 || timeoutMs > maxInvokeTimeoutMs) {
      throw new RangeError('Invalid mountTimeoutMs');
    }
    const filename = path.resolve(projectEprj3Path);
    // Only retry acquiring a saved project. The caller has not executed any board commands yet.
    const modes = !headless ? [false] : fallbackToVisible ? [true, false] : mountTimeoutMs ? [true,true] : [true];
    for (const [attempt,hidden] of modes.entries()) {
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
            recovered = await recoverOpen(filename);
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
        sessionId = String(id);
        ownedSessions.add(sessionId);
        if (failure) throw failure;
        const probe = () => invoke(sessionId, waitForProject, { timeoutMs, args: { mountTimeoutMs, readyTimeoutMs } });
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
        transferred = true; // runProjectPcbDrc takes over cleanup on success.
        return { sessionId, headless: hidden, project: mounted.project, pcbs: mounted.pcbs };
      } catch (error) {
        failure = error;
        const timedOut = ['PROJECT_NOT_READY', 'REQUEST_TIMEOUT', 'ETIMEDOUT'].includes(error.code);
        if (!(sessionId && hidden && attempt+1<modes.length && timedOut)) throw error;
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
