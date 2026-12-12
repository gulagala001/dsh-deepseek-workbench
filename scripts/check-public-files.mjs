import { execFileSync } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

const forbidden = path => /(?:^|\/)(?:AGENTS|CLAUDE|AI_README|PLAN|REFERENCE|COMPONENT-ALLOCATION|.*HANDOFF.*|PROMPT_(?:MAINTENANCE|CHANGES))\.md$/i.test(path)
  || /(?:^|\/)[^/]*(?:raw[-_ ](?:research|review|audit)|prompt[-_ ]maintenance|agent[-_ ](?:allocation|handoff)|session[-_ ](?:transcript|archive))[^/]*$/i.test(path)
  || /(?:^|\/)(?:\.local|\.git|\.codegraph|node_modules|work|data|user-data|profiles?|sessions?|research|evidence|handoffs?|test-results|playwright-report|coverage)(?:\/|$)/i.test(path)
  || /(?:^|\/)(?:codegraph\.json|\.env(?:\.[^/]*)?|[^/]+\.(?:log|pem|key|p12|pfx|tgz)|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?)$/i.test(path) && !path.endsWith('.env.example')
  || /(?:^|\/)(?:id_rsa|id_ed25519|\.DS_Store|\.npmrc|\.netrc|cookies?\.json|storage-state\.json|.*\.(?:har|trace|session\.jsonl))$/i.test(path);

function checkPath(path, label) {
  if (!path || path.includes('\\') || path.includes('\0') || isAbsolute(path) || path.split('/').some(part => part === '..' || part === '.') || forbidden(path)) throw Error(`${label}: forbidden public path ${JSON.stringify(path)}`);
}

function checkBytes(bytes, label) {
  if (bytes.includes(0)) return;
  const text = bytes.toString('utf8');
  const patterns = [
    /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
    /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,})\b/,
    /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{32,}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bxox[baprs]-[0-9A-Za-z-]{24,}\b/,
  ];
  if (patterns.some(pattern => pattern.test(text))) throw Error(`${label}: possible credential material; remove it before distribution`);
}

const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
await lstat(join(root, '.git')).catch(() => { throw Error('Public distribution requires this project’s own Git repository; initialize it before packaging'); });
if (await realpath(git(['rev-parse', '--show-toplevel']).trim()) !== await realpath(root)) throw Error('Refusing to audit a parent Git repository');
if (git(['rev-parse', '--is-shallow-repository']).trim() !== 'false') throw Error('Public history audit requires full history and tags (fetch-depth: 0)');
const current = git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
for (const path of new Set(current)) {
  checkPath(path, 'Git working files');
  const full = join(root, path);
  const stat = await lstat(full);
  if (!stat.isFile() || await realpath(full) !== full) throw Error(`Git working files: non-owned file ${path}`);
  checkBytes(await readFile(full), `Git working file ${path}`);
}
const objects = new Map();
for (const entry of git(['ls-files', '--stage', '-z']).split('\0').filter(Boolean)) {
  const match = entry.match(/^(\d+) ([a-f0-9]+) (\d+)\t([\s\S]+)$/);
  if (!match) throw Error('Malformed Git index entry');
  const [, mode, oid, stage, path] = match;
  checkPath(path, 'Git index');
  if (stage !== '0' || !['100644', '100755'].includes(mode)) throw Error(`Git index: unresolved or non-file entry ${path}`);
  objects.set(oid, path);
}
// Audit this publication and existing public refs; retained local adaptation
// branches are not implicitly published by pushing main and the release tag.
const commits = git(['rev-list', 'HEAD', '--tags', '--remotes=origin']).trim().split('\n').filter(Boolean);
// Shared by scripts/sync-docs-kit.mjs in oh-my-dsh.
function auditHistory(root, commits, objects, checkPath, checkBytes) {
  const max = 128 * 1024 * 1024;
  const git = (args, lines = [], encoding = 'utf8') => execFileSync('git', args, {
    cwd: root, input: lines.length ? lines.join('\n') + '\n' : '', encoding, maxBuffer: max + 1024,
  });
  // For a complete ancestry every path and mode was introduced by a root
  // or a change against a parent. Check names BEFORE deduplicating blobs.
  // Include all parents of merges and additions under new names.
  const changes = git(['diff-tree', '--stdin', '--root', '-m', '-r', '--no-renames', '--no-abbrev',
    '--no-ext-diff', '--raw', '--diff-filter=AMT', '-z'], commits).split('\0');
  if (changes.pop() !== '') throw Error('Incomplete Git history');
  const payloads = new Map(commits.map(id => [id, ['commit', 'Commit ' + id]]));
  let revision;
  for (let i = 0; i < changes.length; i++) {
    if (payloads.has(changes[i])) { revision = changes[i]; continue; }
    const entry = /^:\d+ (\d+) [a-f0-9]+ ([a-f0-9]+) [AMT]$/.exec(changes[i]);
    const path = changes[++i];
    if (!revision || !entry || !path) throw Error('Malformed Git change in ' + revision);
    checkPath(path, 'History ' + revision);
    if (entry[1] !== '100644' && entry[1] !== '100755') throw Error('History ' + revision + ': non-file public entry ' + path);
    objects.set(entry[2], path);
  }
  for (const [oid, path] of objects) payloads.set(oid, ['blob', 'Historical file ' + path]);
  const tags = git(['for-each-ref', '--format=%(objectname) %(objecttype) %(refname)', 'refs/tags']).trim().split('\n').filter(Boolean);
  for (const line of tags) {
    const [id, type, ref] = line.split(' ');
    if (type === 'commit') continue;
    if (type !== 'tag') throw Error('Only commit tags may be published: ' + ref);
    payloads.set(id, ['tag', 'Tag ' + ref]);
  }
  const ids = [...payloads.keys()];
  const peeled = tags.filter(line => line.includes(' tag ')).map(line => line.split(' ')[0] + '^{}');
  const info = git(['cat-file', '--batch-check'], [...ids, ...peeled]).trimEnd().split('\n');
  for (const line of info.slice(ids.length)) if (!/^[a-f0-9]+ commit \d+$/.test(line)) throw Error('Only commit tags may be published');
  if (info.length !== ids.length + peeled.length && ids.length + peeled.length) throw Error('Incomplete Git inventory');
  // Bound the buffer by decoded size, not by the number of objects. Verify
  // the framing as binary data so embedded NULs and newlines remain intact.
  for (let i = 0; i < ids.length;) {
    const begin = i;
    let total = 0;
    while (i < ids.length) {
      const [id, type, size] = info[i].split(' ');
      if (id !== ids[i] || type !== payloads.get(id)[0] || !/^\d+$/.test(size) || Number(size) > max) throw Error('Invalid Git object ' + ids[i]);
      const length = info[i].length + 2 + Number(size);
      if (total && total + length > 32 * 1024 * 1024) break;
      total += length;
      i++;
    }
    const data = git(['cat-file', '--batch'], ids.slice(begin, i), null);
    if (data.length !== total) throw Error('Incomplete Git batch');
    let offset = 0;
    for (let j = begin; j < i; j++) {
      const start = offset + info[j].length + 1, end = start + Number(info[j].split(' ')[2]);
      if (data.toString('ascii', offset, start) !== info[j] + '\n' || data[end] !== 10) throw Error('Invalid Git batch framing');
      checkBytes(data.subarray(start, end), payloads.get(ids[j])[1]);
      offset = end + 1;
    }
  }
}
auditHistory(root, commits, objects, checkPath, checkBytes);

// Inspect the actual compressed archive, independently of npm's file-list report.
// No extraction means a malformed archive cannot write outside the temporary dir.
function inspectTar(compressed) {
  const tar = gunzipSync(compressed), files = new Map();
  const field = (header, start, length) => header.subarray(start, start + length).toString('utf8').split('\0')[0];
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const sizeField = field(header, 124, 12).trim();
    if (!/^[0-7]+$/.test(sizeField)) throw Error('Unsupported npm tar size');
    const size = parseInt(sizeField, 8), type = field(header, 156, 1), prefix = field(header, 345, 155);
    const rawPath = (prefix ? prefix + '/' : '') + field(header, 0, 100);
    if (!Number.isSafeInteger(size) || offset + 512 + size > tar.length) throw Error('Truncated npm tar entry');
    if (!rawPath.startsWith('package/')) throw Error(`Unexpected npm archive root: ${rawPath}`);
    const path = rawPath.slice('package/'.length);
    if (type === '5') { checkPath(path.replace(/\/$/, ''), 'Actual npm package'); }
    else {
      if (type !== '' && type !== '0') throw Error(`Non-file npm tar entry: ${rawPath}`);
      checkPath(path, 'Actual npm package');
      if (files.has(path)) throw Error(`Duplicate npm tar entry: ${path}`);
      const bytes = tar.subarray(offset + 512, offset + 512 + size);
      checkBytes(bytes, `Actual npm package ${path}`);
      files.set(path, { size, sha256: sha256(bytes) });
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

const temporary = await mkdtemp(join(tmpdir(), 'dsh-deepseek-workbench-public-'));
try {
  const report = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 }));
  const packed = typeof report?.filename === 'string' ? [report] : Object.values(report ?? {});
  if (packed.length !== 1 || !Array.isArray(packed[0]?.files)) throw Error('Expected exactly one npm archive');
  const archive = resolve(temporary, packed[0].filename);
  if (dirname(archive) !== resolve(temporary)) throw Error('Unexpected npm archive path');
  const bytes = await readFile(archive), files = inspectTar(bytes);
  for (const file of packed[0].files) if (files.get(file.path)?.size !== file.size) throw Error(`npm tar inventory mismatch: ${file.path}`);
  if (packed[0].files.length !== files.size) throw Error('npm tar inventory count mismatch');
  for (const path of ['package.json', 'src/index.mjs', 'src/import.mjs', 'src/client/index.jsx', 'src/client/native-chat-bridge.mjs', 'lib/client.js', 'cordis.patch.yml', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) if (!files.has(path)) throw Error(`Missing runtime file in npm package: ${path}`);
  console.log(`Public files, full history/tags and actual npm archive passed (${current.length} working files, ${commits.length} commits, ${files.size} package files; SHA256 ${sha256(bytes)}).`);
} finally { await rm(temporary, { recursive: true, force: true }); }
