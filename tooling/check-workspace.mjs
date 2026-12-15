import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url));
const expected = new Map([
  ['apps/platform', '@cloudfn/platform'],
  ['apps/website', '@cloudfn/website'],
  ['apps/freessl', '@cloudfn/freessl'],
  ['packages/contracts', '@cloudfn/contracts'],
  ['packages/brand', '@cloudfn/brand'],
  ['packages/upload-client', '@cloudfn/upload-client'],
]);
const names = new Set(expected.values());
const exists = async file => Boolean(await stat(file).catch(() => null));
const digest = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const graph = new Map();

for (const [directory, name] of expected) {
  const manifest = JSON.parse(await readFile(path.join(root, directory, 'package.json'), 'utf8'));
  assert.equal(manifest.name, name, directory + ': unexpected package name');
  assert.equal(await exists(path.join(root, directory, 'pnpm-lock.yaml')), false, 'Keep one root lockfile');
  assert.equal(await exists(path.join(root, directory, 'pnpm-workspace.yaml')), false, 'Keep one workspace definition');
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies };
  const edges = [];
  for (const [dependency, range] of Object.entries(dependencies)) {
    if (!dependency.startsWith('@cloudfn/')) continue;
    assert(names.has(dependency), name + ': unresolved workspace package ' + dependency);
    assert.equal(range, 'workspace:*', name + ': shared dependency must use workspace:*');
    assert(!dependency.startsWith('@cloudfn/platform') && dependency !== '@cloudfn/website', 'Apps must not be dependencies of another workspace package');
    edges.push(dependency);
  }
  graph.set(name, edges);
}
function visit(name, stack = []) {
  assert(!stack.includes(name), 'Workspace dependency cycle: ' + [...stack, name].join(' -> '));
  for (const edge of graph.get(name) || []) visit(edge, [...stack, name]);
}
for (const name of names) visit(name);
assert.deepEqual(graph.get('@cloudfn/website'), ['@cloudfn/brand'], 'The website should only consume shared brand assets');
assert.deepEqual(graph.get('@cloudfn/contracts'), [], 'Contracts must not depend on application packages');

async function sources(directory) {
  const files = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, item.name);
    if (item.isDirectory()) files.push(...await sources(file));
    else if (/\.[cm]?[jt]sx?$/.test(item.name)) files.push(file);
  }
  return files;
}
for (const file of await sources(path.join(root, 'packages/contracts/src'))) {
  const source = await readFile(file, 'utf8');
  const imports = [...source.matchAll(/(?:from\s*|import\s*\(|import\s*)['"]([^'"]+)['"]/g)].map(match => match[1]);
  for (const specifier of imports) {
    assert(specifier.startsWith('./') && !specifier.includes('..'), 'Contracts must use local browser-safe modules: ' + specifier);
  }
  assert(!/\b(?:SqlDatabase|FileObjectStore)\b/.test(source), 'Server ports must remain in the platform');
}
for (const file of await sources(path.join(root, 'packages/upload-client/src'))) {
  const source = await readFile(file, 'utf8');
  assert(!/['"][^'"]*(?:apps\/platform|@cloudfn\/platform|cloudflare:|node:)/.test(source), 'The upload SDK must not import platform or host code');
}

const brand = path.join(root, 'packages/brand/assets');
for (const name of await readdir(brand)) {
  assert.equal(await digest(path.join(root, 'apps/platform/public/brand', name)), await digest(path.join(brand, name)), 'Platform brand asset is stale: ' + name);
}
assert.equal(await digest(path.join(root, 'apps/platform/public/cloudfn-upload.js')), await digest(path.join(root, 'packages/upload-client/dist/cloudfn-upload.js')), 'The browser SDK URL is stale');
assert.equal(await exists(path.join(root, 'apps/website/src/assets/brand')), false, 'Brand authoring belongs in packages/brand');
const lock = await readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8');
for (const directory of expected.keys()) assert(lock.includes('\n  ' + directory + ':'), 'Lockfile is missing importer: ' + directory);
console.log('Workspace checks passed: ' + expected.size + ' packages, dependency boundaries, one lockfile, and synchronized public assets.');
