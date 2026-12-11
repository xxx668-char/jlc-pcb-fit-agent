import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadFile, loadFolder } from './inputs.js';

const asFile = async (filename) => new File([await readFile(filename)], path.basename(filename));
const portable = (name) => name.replaceAll('\\', '/');

function selectBoard(boards, member) {
  if (member === undefined) return boards[0];
  const wanted = portable(member).replace(/^\.\//, '');
  const exact = boards.find((board) => board.member === wanted);
  // A single member can hold several PCB documents. Their order is preserved.
  if (exact) return exact;
  const matches = wanted.includes('/') ? [] : boards.filter((board) =>
    (board.member ?? board.source).split('/').at(-1) === wanted);
  if (new Set(matches.map((board) => board.member)).size > 1) throw new Error(`PCB 成员名称不唯一：${member}`);
  if (!matches.length) throw new Error(`未找到 PCB 成员：${member}`);
  return matches[0];
}

async function projectBoard(directory, manifest, member) {
  const pcbDirectory = path.join(directory, 'pcb');
  const names = (await readdir(pcbDirectory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.epcb2$/i.test(entry.name))
    .map((entry) => portable(path.relative(directory, path.join(entry.parentPath, entry.name))))
    .sort();
  if (!names.length) throw new Error('该工程的 pcb/ 目录中没有 .epcb2 文件');
  const selected = selectBoard(names.map((name) => ({ member: name })), member).member;
  const { boards } = await loadFolder([
    { relativePath: manifest, file: new File([], manifest) },
    { relativePath: selected, file: await asFile(path.join(directory, selected)) },
  ]);
  return boards[0];
}

export async function loadBoardFromPath(targetPath, { pcbMember } = {}) {
  if ((await stat(targetPath)).isDirectory()) {
    const manifests = (await readdir(targetPath, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && /\.eprj3$/i.test(entry.name));
    if (manifests.length !== 1) throw new Error('请选择只含一个 .eprj3 清单的工程文件夹');
    return projectBoard(targetPath, manifests[0].name, pcbMember);
  }
  if (/\.eprj3$/i.test(targetPath)) return projectBoard(path.dirname(targetPath), path.basename(targetPath), pcbMember);
  const { boards } = await loadFile(await asFile(targetPath));
  return selectBoard(boards, pcbMember);
}

export async function loadStlFromPath(stlPath) {
  return asFile(stlPath);
}
