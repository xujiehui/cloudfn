import assert from 'node:assert/strict';
import { readdir, lstat, readFile } from 'node:fs/promises';
import { brandAssetsDirectory, brandFiles, brandAsset } from '../index.mjs';

assert.deepEqual((await readdir(brandAssetsDirectory)).sort(), [...brandFiles].sort(),
  '品牌资源清单与 assets/ 实际文件不一致，请同步更新 brandFiles。');

for (const filename of brandFiles) {
  const file = brandAsset(filename);
  const metadata = await lstat(file);
  assert(metadata.isFile() && !metadata.isSymbolicLink() && metadata.size > 0,
    '品牌资源必须是非空普通文件：' + filename);
  if (filename.endsWith('.svg')) {
    const svg = await readFile(file, 'utf8');
    assert(!/<script\b|<foreignObject\b|\bon\w+\s*=|(?:href|src)\s*=\s*["'](?:https?:|\/\/)/i.test(svg),
      '品牌 SVG 不应包含脚本、事件处理器或远程资源：' + filename);
  }
}

console.log('品牌资源检查通过：' + brandFiles.length + ' 个文件，统一由 @cloudfn/brand 提供。');
