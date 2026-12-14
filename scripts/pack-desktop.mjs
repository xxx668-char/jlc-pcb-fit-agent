import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist-desktop');
const product = 'JLC-PCB-Fit-Agent';
const exe = product + '.exe';
const readPackage = async dir => JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
const { name, version, type, main, dependencies } = await readPackage(root);
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid desktop release version');
// Side-by-side minor releases keep any earlier desktop and its workspace open.
const target = path.join(dist, product + '-win32-x64-v' + version);

async function checkPath(file) {
  if (path.relative(file, await realpath(file))) throw new Error('Unexpected path link: ' + file);
}

async function copy(source, destination, skip = () => false) {
  await checkPath(source);
  await cp(source, destination, {
    recursive: true, force: false,
    async filter(file) {
      if (file !== source && skip(path.relative(source, file), path.basename(file))) return false;
      if ((await lstat(file)).isSymbolicLink()) throw new Error('Refusing link: ' + file);
      return true;
    },
  });
}

// Follow only declared production edges. Resolve both nested and hoisted packages
// within this checkout and preserve their relative positions in resources/app.
async function copyDependencies(app) {
  const copied = new Set();
  async function visit(parent, deps) {
    for (const dep of Object.keys(deps ?? {})) {
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(dep)) throw new Error('Invalid dependency: ' + dep);
      let directory = parent, source;
      for (;;) {
        source = path.join(directory, 'node_modules', dep);
        try {
          await checkPath(source);
          break;
        } catch (error) {
          if (error.code !== 'ENOENT' || directory === root) throw error;
          directory = path.dirname(directory);
        }
      }
      if (copied.has(source)) continue;
      copied.add(source);
      const pkg = await readPackage(source);
      await copy(source, path.join(app, path.relative(root, source)), (_, base) =>
        ['node_modules', '.cache', '.vite', '.github', 'test', 'tests'].includes(base));
      await visit(source, pkg.dependencies);
    }
  }
  await visit(root, dependencies);
  return copied.size;
}

async function build(stage) {
  const runtime = path.join(root, 'node_modules/electron/dist');
  await copy(runtime, stage);
  await rename(path.join(stage, 'electron.exe'), path.join(stage, exe));
  await unlink(path.join(stage, 'resources/default_app.asar'));
  const app = path.join(stage, 'resources/app');
  await mkdir(app);
  await writeFile(path.join(app, 'package.json'), JSON.stringify({ name, version, type, main, dependencies }, null, 2) + '\n');
  const files = ['desktop', 'packages', 'scripts/runtime-status.mjs', 'benchmarks', 'skills',
    'assets/3d-models/manifest.json', 'docs/USER_GUIDE.md', 'docs/LAYOUT_REVIEW.md', 'docs/JOINT_REVIEW.md', '.env.example', 'LICENSE'];
  for (const file of files) {
    await copy(path.join(root, file), path.join(app, file), (relative, base) =>
      ['.env', 'node_modules', '.cache', '.vite'].includes(base) ||
      (file === 'packages' && (relative.split(path.sep)[1] === 'test' || base.startsWith('.'))));
  }
  const dependencyCount = await copyDependencies(app);
  await writeFile(path.join(stage, 'README-DESKTOP.txt'), [
    product + ' ' + version + '  |  Windows x64',
    '保留整个文件夹，双击 ' + exe + ' 启动。请勿单独移动 EXE。',
    '默认使用本机 127.0.0.1:4173，端口占用时自动选择空闲端口。可设置 JLC_DESKTOP_PORT。',
    '工作副本和上传文件保存在应用用户数据目录下的 workspace。可用 JLC_DATA_DIR 指定可写目录。',
    '原生校验和导出需要本机安装嘉立创 EDA 专业版。请参阅 resources/app/docs/USER_GUIDE.md。',
    '',
  ].join('\r\n'));
  return dependencyCount;
}

async function removeBuild(dir) {
  if (path.dirname(dir) !== dist) throw new Error('Invalid build directory');
  await checkPath(dir);
  await rm(dir, { recursive: true, force: true, maxRetries: 4 });
}

async function publish(stage) {
  if (!(await readdir(dist)).includes(path.basename(target))) return rename(stage, target);
  await checkPath(path.join(target, 'resources/app/package.json'));
  const old = await readPackage(path.join(target, 'resources/app'));
  if (old.name !== name || old.main !== main) throw new Error('Unrecognized build at ' + target);
  const previous = stage + '-previous';
  await rename(target, previous);
  try {
    await rename(stage, target);
  } catch (error) {
    await rename(previous, target);
    throw error;
  }
  await removeBuild(previous);
}

await mkdir(dist, { recursive: true });
await checkPath(dist);
const stage = await mkdtemp(path.join(dist, '.build-'));
try {
  const dependencyCount = await build(stage);
  const files = await readdir(stage, { recursive: true, withFileTypes: true });
  let fileCount = 0, bytes = 0;
  for (const file of files) {
    if (!file.isFile()) continue;
    bytes += (await lstat(path.join(file.parentPath, file.name))).size;
    fileCount++;
  }
  await publish(stage);
  const marker = path.join(dist, 'active.txt');
  const next = stage + '-active';
  await writeFile(next,path.basename(target)+'\r\n',{flag:'wx'});
  await rename(next,marker);
  console.log(JSON.stringify({ exePath: path.join(target, exe), fileCount, totalMB: +(bytes / 1e6).toFixed(2), dependencyCount }));
} catch (error) {
  if ((await readdir(dist)).includes(path.basename(stage))) await removeBuild(stage);
  throw error;
}
