import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';

// Shared by HTTP and browser checks. Compare the entire project, not just the ZIP header.
export async function verifyArchive(bytes, repair) {
  assert.equal(repair.committed, true);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const entries = Object.values(zip.files).filter(f => !f.dir);
  const files = await readdir(repair.copyDir, { recursive: true, withFileTypes: true });
  const expected = files.filter(f => f.isFile()).map(f =>
    path.relative(repair.copyDir, path.join(f.parentPath, f.name)).split(path.sep).join('/'));
  assert.deepEqual(entries.map(f => f.name).sort(), expected.sort());
  const manifests = entries.filter(f => /^[^/]+\.eprj3$/i.test(f.name));
  assert.equal(manifests.length, 1);
  const manifest = JSON.parse((await manifests[0].async('text')).replace(/^\uFEFF/, ''));
  assert.equal(manifest.format, 'folder');
  const pcb = path.relative(repair.copyDir, repair.copyPcbPath).split(path.sep).join('/');
  assert.match(pcb, /^pcb\/.+\.epcb2$/i);
  assert.ok(zip.file(pcb));
  for (const entry of entries) {
    assert.equal(entry.unsafeOriginalName, entry.name);
    const contents = await entry.async('nodebuffer');
    assert.deepEqual(contents, await readFile(path.join(repair.copyDir, entry.name)));
    if (entry.name === pcb) {
      assert.equal(createHash('sha256').update(contents).digest('hex'), repair.afterSha256);
      assert.notEqual(repair.afterSha256, repair.beforeSha256);
    }
  }
  return { bytes: bytes.length, manifest: manifests[0].name, pcb, files: entries.length, sha256: repair.afterSha256 };
}
