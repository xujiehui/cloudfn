import { copyFile, cp, mkdir, readFile, readdir, rm, lstat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const brand = path.join(root, 'packages/brand/assets');
const sdk = path.join(root, 'packages/upload-client/dist/cloudfn-upload.js');
const publicRoot = path.join(root, 'apps/platform/public');

// Validate all inputs before replacing generated assets. No package installation
// or compilation is triggered here; build:packages owns that order explicitly.
const brandFiles = await readdir(brand);
if (!brandFiles.includes('cloudfn-mark.svg') || !brandFiles.includes('cloudfn-icon.svg')) {
  throw new Error('Shared brand assets are incomplete.');
}
for (const name of brandFiles) {
  if (!(await lstat(path.join(brand, name))).isFile()) {
    throw new Error('Brand assets must be ordinary files: ' + name);
  }
}
await readFile(sdk).catch(() => {
  throw new Error('Build the upload SDK first: pnpm run build:packages');
});
await mkdir(publicRoot, { recursive: true });
const brandTarget = path.join(publicRoot, 'brand');
const targetStat = await lstat(brandTarget).catch(() => null);
if (targetStat?.isSymbolicLink() || (targetStat && !targetStat.isDirectory())) {
  throw new Error('Refusing to replace a non-directory brand output.');
}
await rm(brandTarget, { recursive: true, force: true });
await cp(brand, brandTarget, { recursive: true });
await copyFile(path.join(brand, 'cloudfn-icon.svg'), path.join(publicRoot, 'favicon.svg'));
await copyFile(sdk, path.join(publicRoot, 'cloudfn-upload.js'));
console.log('Prepared shared brand assets and /cloudfn-upload.js for the platform.');
