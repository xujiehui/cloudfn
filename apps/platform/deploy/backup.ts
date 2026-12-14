import { DatabaseSync, backup } from "node:sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

const destination = process.argv[2];
if (!destination) throw new Error("Usage: node --import tsx deploy/backup.ts /absolute/path/backup.sqlite");
const output = resolve(destination);
if (existsSync(output)) throw new Error("Backup destination already exists; choose a new file.");
mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
process.umask(0o077);
const database = new DatabaseSync(resolve(process.env.DB_PATH ?? "./data/cloudfn.sqlite"), { readOnly: true });
try {
  await backup(database, output);
  console.log(`SQLite backup created: ${output}`);
} finally { database.close(); }
