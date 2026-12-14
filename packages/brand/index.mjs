import { fileURLToPath } from 'node:url';

/** Shared authoring source. Applications copy these files into their own public output. */
export const brandAssetsDirectory = fileURLToPath(new URL('./assets/', import.meta.url));

export const brandFiles = Object.freeze([
  'DejaVu-fonts-copyright.txt',
  'apple-touch-icon.png',
  'brand-guidelines.md',
  'cloudfn-icon.svg',
  'cloudfn-logo.svg',
  'cloudfn-mark-white.svg',
  'cloudfn-mark.svg',
  'favicon-16.png',
  'favicon-32.png',
  'favicon.ico',
  'icon-192.png',
  'logo-icon-24.png',
  'logo-icon-512.png'
]);

/** Resolve a known asset for Node.js build tools without allowing arbitrary paths. */
export function brandAsset(filename) {
  if (!brandFiles.includes(filename)) {
    throw new Error('Unknown CloudFn brand asset: ' + filename);
  }
  return fileURLToPath(new URL('./assets/' + filename, import.meta.url));
}
