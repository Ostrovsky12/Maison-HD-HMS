/**
 * Database Backup — pg_dump → object storage (GCS)
 * Runs daily via cron scheduler in index.ts
 */
import { execFile } from "child_process";
import { promisify } from "util";
import { objectStorageClient } from "./objectStorage.js";
import { logAudit } from "./audit.js";

const execFileAsync = promisify(execFile);

function getBucketName(): string | null {
  const bucketId = process.env.DEFAULT_OBJECT_STORAGE_BUCKET_ID;
  if (!bucketId) return null;
  return bucketId;
}

export async function runBackup(): Promise<{ ok: boolean; path?: string; size?: number; error?: string }> {
  const bucket = getBucketName();
  if (!bucket) {
    return { ok: false, error: "DEFAULT_OBJECT_STORAGE_BUCKET_ID не налаштовано" };
  }

  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    return { ok: false, error: "DATABASE_URL не налаштовано" };
  }

  const now = new Date();
  const dateStr = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = `backup-${dateStr}.sql`;
  const objectPath = `backups/${filename}`;

  try {
    console.log(`[backup] Starting pg_dump → ${objectPath}`);

    const { stdout } = await execFileAsync("pg_dump", [
      "--no-password",
      "--format=plain",
      "--no-owner",
      "--no-acl",
      dbUrl,
    ], {
      maxBuffer: 200 * 1024 * 1024, // 200MB
      timeout: 120_000, // 2 min
    });

    const dumpBuffer = Buffer.from(stdout, "utf8");
    const gzipped = await gzip(dumpBuffer);

    const gcsFile = objectStorageClient.bucket(bucket).file(`${objectPath}.gz`);
    await gcsFile.save(gzipped, {
      contentType: "application/gzip",
      metadata: {
        description: `Maison HD database backup ${dateStr}`,
        created: now.toISOString(),
      },
    });

    const sizeKb = Math.round(gzipped.length / 1024);
    console.log(`[backup] Done: ${objectPath}.gz (${sizeKb} KB)`);

    await logAudit({
      action: "backup_created",
      resourceType: "backup",
      resourceId: filename,
      meta: { path: `${objectPath}.gz`, sizeKb, timestamp: now.toISOString() },
    });

    await cleanOldBackups(bucket);

    return { ok: true, path: `${objectPath}.gz`, size: gzipped.length };
  } catch (err: any) {
    console.error("[backup] Failed:", err.message);
    await logAudit({
      action: "backup_failed",
      resourceType: "backup",
      meta: { error: err.message, timestamp: now.toISOString() },
    });
    return { ok: false, error: err.message };
  }
}

async function cleanOldBackups(bucket: string, keepCount = 30): Promise<void> {
  try {
    const [files] = await objectStorageClient.bucket(bucket).getFiles({ prefix: "backups/" });
    const sorted = files
      .filter(f => f.name.endsWith(".sql.gz"))
      .sort((a, b) => a.name.localeCompare(b.name));

    if (sorted.length > keepCount) {
      const toDelete = sorted.slice(0, sorted.length - keepCount);
      await Promise.all(toDelete.map(f => f.delete()));
      console.log(`[backup] Cleaned ${toDelete.length} old backup(s)`);
    }
  } catch (e) {
    console.error("[backup] Failed to clean old backups:", e);
  }
}

async function gzip(input: Buffer): Promise<Buffer> {
  const { createGzip } = await import("zlib");
  const { pipeline } = await import("stream/promises");
  const { Readable, Writable } = await import("stream");

  const chunks: Buffer[] = [];
  const gz = createGzip({ level: 6 });

  const dest = new Writable({
    write(chunk, _enc, cb) { chunks.push(chunk); cb(); },
  });

  await pipeline(Readable.from(input), gz, dest);
  return Buffer.concat(chunks);
}

// ─── Scheduler ────────────────────────────────────────────────────────────────
// Autoscale instances sleep, so a fixed-time timer is usually never reached.
// While awake, check hourly and back up when the newest copy is over a day old.

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 60 * 60 * 1000;
let backupTimer: ReturnType<typeof setTimeout> | null = null;

export function isBackupDue(fileNames: string[], now: Date = new Date()): boolean {
  const times = fileNames
    .map((name) => /backup-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.sql\.gz$/.exec(name))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`));
  return times.length === 0 || now.getTime() - Math.max(...times) >= MAX_AGE_MS;
}

async function backupIfDue(): Promise<void> {
  const bucket = getBucketName();
  if (!bucket) return;
  try {
    const [files] = await objectStorageClient.bucket(bucket).getFiles({ prefix: "backups/" });
    if (isBackupDue(files.map((f) => f.name))) await runBackup();
  } catch (e: any) {
    console.error("[backup] Due check failed:", e?.message);
  }
}

export function scheduleBackups(): void {
  // Development shares the bucket; its dumps must not push production copies out.
  if (process.env.NODE_ENV === "development") return;
  const tick = async () => {
    await backupIfDue();
    backupTimer = setTimeout(tick, CHECK_EVERY_MS);
  };
  backupTimer = setTimeout(tick, 30_000);
}

export function stopBackupScheduler(): void {
  if (backupTimer) {
    clearTimeout(backupTimer);
    backupTimer = null;
  }
}
