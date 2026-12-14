import { copyFile, mkdir } from "node:fs/promises";

const root = new URL("../", import.meta.url);
await mkdir(new URL("dist/", root), { recursive: true });
await Promise.all([
  copyFile(new URL("src/cloudfn-upload.js", root), new URL("dist/cloudfn-upload.js", root)),
  copyFile(new URL("src/cloudfn-upload.d.ts", root), new URL("dist/cloudfn-upload.d.ts", root)),
]);
console.log("Built @cloudfn/upload-client: ESM browser/Node client and TypeScript declarations.");
