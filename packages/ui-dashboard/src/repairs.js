import { staleError } from '../../fit-agent/src/binding.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { createProjectCopy } from '../../eda-bridge/src/index.js';
import { resolvedPath } from '../../fit-agent/src/evidence.js';

const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const portable = (name) => name.replaceAll('\\', '/');
const missing = () => Object.assign(new Error('未找到工程副本或已过期'), { status: 404 });
const changed = () => staleError('工程副本已变动，无法确认校验结果');

async function inventory(dir, zip) {
  const files = [];
  async function walk(folder, prefix) {
    const entries = await readdir(folder, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink() || /[\\:]/.test(entry.name)) throw changed();
      const name = prefix + entry.name;
      const filename = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        zip?.folder(name);
        files.push([name + '/', null]);
        await walk(filename, name + '/');
      } else if (entry.isFile()) {
        const data = await readFile(filename);
        files.push([name, hash(data)]);
        zip?.file(name, data);
      } else throw changed();
    }
  }
  await walk(dir, '');
  return files;
}

export function createRepairStore(root, limit = 20) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Invalid retention limit');
  root = path.resolve(root);
  const active = new Set();
  let queue = Promise.resolve();

  async function metadata(id) {
    if (!validId.test(id)) throw missing();
    const folder = path.join(root, id);
    const file = path.join(folder, 'repair.json');
    if (path.relative(file, await realpath(file)) || !(await lstat(file)).isFile()) throw missing();
    const meta = JSON.parse(await readFile(file, 'utf8'));
    if (meta.id !== id || meta.schema !== 'jlc-fit-repair/v1' || !Number.isFinite(meta.created)
        || !/^[^/\\:]+\.eprj3$/i.test(meta.manifest)) throw missing();
    return meta;
  }

  async function verify(meta, zip) {
    const dir = path.join(root, meta.id, 'project');
    if (path.relative(dir, await realpath(dir))) throw changed();
    const files = await inventory(dir, zip);
    if (hash(JSON.stringify(files)) !== meta.digest || !files.some(([name]) => name === meta.manifest)) throw changed();
    return path.join(dir, meta.manifest);
  }

  async function prune(newId) {
    const managed = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !validId.test(entry.name)) continue;
      const meta = await metadata(entry.name).catch(() => null);
      if (meta) managed.push(meta);
    }
    let excess = managed.length - limit;
    for (const meta of managed.sort((a, b) => a.created - b.created)) {
      if (excess <= 0) break;
      if (meta.id === newId || active.has(meta.id)) continue;
      // Preserve user edits and unrelated files, including projects changed in EDA.
      const folder = path.join(root, meta.id);
      if ((await readdir(folder)).length !== 2 || !await verify(meta).catch(() => null)) continue;
      if (active.has(meta.id)) continue;
      await rm(folder, { recursive: true, force: true });
      excess--;
    }
  }

  async function save(repair) {
    if (repair?.committed !== true || repair.rolledBack) return null;
    const id = randomUUID();
    const folder = path.join(root, id);
    const stage = path.join(root, '.staging-' + id);
    if (path.relative(root, await resolvedPath(root))) throw changed();
    await mkdir(root, { recursive: true });
    if (path.relative(root, await realpath(root))) throw changed();
    await mkdir(stage);
    try {
      const copy = await createProjectCopy(repair.copyDir, path.join(stage, 'project'));
      const member = path.relative(repair.copyDir, repair.copyPcbPath);
      const files = await inventory(copy.copyDir);
      if (!files.some(([name, digest]) => name === portable(member) && digest === repair.afterSha256)) throw changed();
      const meta = { member:portable(member), sha256:repair.afterSha256, schema: 'jlc-fit-repair/v1', id, created: Date.now(),
        pcbUuid: repair.pcbUuid ?? repair.afterAnalyze?.result?.candidate?.pcb_id,
        manifest: path.basename(copy.manifestPath), digest: hash(JSON.stringify(files)) };
      await writeFile(path.join(stage, 'repair.json'), JSON.stringify(meta));
      await rename(stage, folder);
      repair.copyDir = path.join(folder, 'project');
      repair.copyPcbPath = path.join(repair.copyDir, member);
      repair.repairId = id;
      await prune(id);
      return id;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  return {
    save(repair) {
      const next = queue.then(() => save(repair));
      queue = next.catch(() => {});
      return next;
    },
    async checkout(id) {
      const meta=await metadata(id);
      const file=await verify(meta);
      if(!meta.member || !meta.sha256)throw missing();
      return {newProjectDir:path.dirname(file),newPcbMember:meta.member,expectedSha256:meta.sha256,pcbUuid:meta.pcbUuid};
    },
    async download(id) {
      const zip = new JSZip();
      const meta = await metadata(id);
      await verify(meta, zip);
      return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    },
    async open(id, client, {keepForLink=false}={}) {
      const meta = await metadata(id);
      const file = await verify(meta);
      active.add(id);
      let opened, transferred = false;
      try {
        opened = await client.openProject(file, { headless:true, fallbackToVisible:false });
        const { sessionId, pcbs } = opened;
        // Older single-board deliveries predate the stored PCB UUID.
        const pcb = meta.pcbUuid ? pcbs.find(p => p.uuid === meta.pcbUuid) : pcbs.length === 1 && pcbs[0];
        if (!pcb?.uuid) throw new Error('无法确定修复的 PCB 图页，请下载工程后手动打开');
        const ready = await client.invoke(sessionId, `
          const editor = eda.dmt_EditorControl;
          const tab = await editor.openDocument(__CLI__.args.uuid);
          return !!tab && await editor.waitForDocumentReady(tab, 15000);
        `, { args: { uuid: pcb.uuid } });
        if (ready !== true) throw new Error('嘉立创未能加载修复的 PCB 图页');
        const result = {ok:true, pcbUuid:pcb.uuid, name:pcb.name ?? pcb.title};
        // Only a caller managing an isolated native-link test can take over the lease.
        if (!keepForLink) return {...result, closed:true};
        transferred = true;
        return {...result, sessionId};
      } finally {
        if (!transferred) {
          if (opened) await client.closeSession(opened.sessionId);
          active.delete(id);
        }
      }
    },
  };
}
