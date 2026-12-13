import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { appVersion, sha256 } from '../scripts/runtime-status.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(await readFile(path.join(__dirname, 'extension.json'), 'utf8'));
if (manifest.version !== appVersion) throw Error('extension.json 与 package.json 版本不一致，请同步后重新构建');

let esbuild;
try {
  esbuild = await import('esbuild');
} catch {
  throw new Error('请先运行 npm install 安装 esbuild 后再打包 .eext 扩展');
}

const common = {
  absWorkingDir: __dirname,
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
};

const [, panelBundle, html, css, sharedCss] = await Promise.all([
  esbuild.build({
    ...common,
    entryPoints: ['src/index.js'],
    outfile: 'dist/index.js',
    globalName: 'edaEsbuildExportName',
  }),
  esbuild.build({
    ...common,
    entryPoints: ['src/panel.js'],
    write: false,
    minify: true,
  }),
  readFile(path.join(__dirname, 'src/panel.html'), 'utf8'),
  readFile(path.join(__dirname, 'src/panel.css'), 'utf8'),
  readFile(path.join(__dirname, '../packages/ui-dashboard/public/assistant-ui.css'), 'utf8'),
]);

const inlineJs = panelBundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const page = html
  .replace('<!-- BUILD_STYLE -->', () => `<style>${css}\n${sharedCss}</style>`)
  .replace('<!-- BUILD_SCRIPT -->', () => `<script>${inlineJs}</script>`);

await mkdir(path.join(__dirname, 'iframe'), { recursive: true });
await writeFile(path.join(__dirname, 'iframe/index.html'), page, 'utf8');

const zip = new JSZip();
zip.file('extension.json', await readFile(path.join(__dirname, 'extension.json')));
zip.file('dist/index.js', await readFile(path.join(__dirname, 'dist/index.js')));
zip.file('iframe/index.html', await readFile(path.join(__dirname, 'iframe/index.html')));

const outDir = path.join(__dirname, 'build', 'dist');
await mkdir(outDir, { recursive: true });
const outFile = path.join(outDir, `${manifest.name}_v${manifest.version}.eext`);
// Preserve the same digest across repeated UI test builds.
zip.forEach((_, entry) => { entry.date = new Date('2000-01-01T00:00:00Z'); });
const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
await writeFile(outFile, bytes);
const metadata = { file: path.basename(outFile), version: appVersion, sha256: sha256(bytes), bytes: bytes.length };
await writeFile(outFile + '.json', JSON.stringify(metadata, null, 2) + '\n');
console.log(outFile, 'SHA-256', metadata.sha256);
