/**
 * Online SQLite WAL snapshot manager (`VACUUM INTO` + `PRAGMA integrity_check` + safe restore).
 *
 * - Captures consistent WAL snapshots without stopping live writers, verified via `PRAGMA integrity_check`.
 * - `createSnapshotAsync()` offloads `VACUUM INTO` + `PRAGMA integrity_check` to a `worker_threads`
 *   worker so persistent daemons experience zero event-loop stalls during background backups.
 * - `listSnapshots()` is fast & metadata-only (filesystem stats + filename parsing, never opens `.db` files).
 * - Restores safely with mandatory `pre_restore` safety backup, close-handle + atomic swap + `-wal`/`-shm` cleanup + `reopen()`.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import type { SnapshotInfo, SnapshotRestoreResult } from '../shared/types.js'
import { MemoryDatabase } from './database.js'
import { LeaseManager } from './leases.js'
import { LATEST_SUPPORTED_VERSION, readSchemaVersion } from './migrations.js'

export const DEFAULT_MAX_SNAPSHOTS = 4
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+\.db$/
export const MAINTENANCE_RESTORE_LEASE_KEY = 'maintenance:restore'
const MAINTENANCE_RESTORE_LEASE_TTL_MS = 120_000

// Self-contained inline worker script so `createSnapshotAsync()` works identically across
// source execution, Vitest, compiled dist, and esbuild single-file bundles.
const SNAPSHOT_WORKER_SCRIPT = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');

function run() {
  const { dbPath, destPath, busyTimeoutMs } = workerData;
  let srcConn = null;
  let dstConn = null;
  try {
    srcConn = new DatabaseSync(dbPath);
    srcConn.exec('PRAGMA busy_timeout = ' + Math.max(0, Number(busyTimeoutMs) || 5000));
    srcConn.exec("VACUUM INTO '" + String(destPath).replace(/'/g, "''") + "'");
    srcConn.close();
    srcConn = null;

    dstConn = new DatabaseSync(destPath, { readOnly: true });
    const check = dstConn.prepare('PRAGMA integrity_check').get();
    if (!check || check.integrity_check !== 'ok') {
      throw new Error('integrity_check returned "' + (check && check.integrity_check ? check.integrity_check : 'unknown') + '"');
    }
    const tableRow = dstConn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'").get();
    let schemaVersion = null;
    if (tableRow && tableRow.name) {
      const verRow = dstConn.prepare('SELECT version FROM schema_meta WHERE singleton = 1').get();
      if (verRow && typeof verRow.version === 'number' && verRow.version > 0) {
        schemaVersion = verRow.version;
      }
    }
    dstConn.close();
    dstConn = null;
    parentPort.postMessage({ ok: true, schemaVersion });
  } catch (err) {
    try { if (srcConn) srcConn.close(); } catch {}
    try { if (dstConn) dstConn.close(); } catch {}
    parentPort.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

run();
`

function sanitizeTag(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'manual'
}

function formatTimestamp(now: number): string {
  const d = new Date(now)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${p(d.getUTCMilliseconds(), 3)}`
}

function parseTagFromFilename(filename: string): string {
  return /^memory-\d{8}-\d{6}-\d{3}-([A-Za-z0-9_-]+)\.db$/.exec(filename)?.[1] ?? 'snapshot'
}

function inspectSnapshotFile(filePath: string): { ok: boolean; schemaVersion: number | null; error?: string } {
  const conn = new DatabaseSync(filePath, { readOnly: true })
  try {
    const check = conn.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
    if (check?.integrity_check !== 'ok') {
      return { ok: false, schemaVersion: null, error: `integrity_check returned "${check?.integrity_check ?? 'unknown'}"` }
    }
    const version = readSchemaVersion(conn)
    return { ok: true, schemaVersion: version > 0 ? version : null }
  } catch (err: unknown) {
    return { ok: false, schemaVersion: null, error: err instanceof Error ? err.message : String(err) }
  } finally {
    try { conn.close() } catch { /* ignore */ }
  }
}

export class SnapshotManager {
  readonly snapshotsDir: string | null
  private readonly leases: LeaseManager

  constructor(private readonly storage: MemoryDatabase, snapshotsDir?: string, leases?: LeaseManager) {
    this.snapshotsDir = snapshotsDir?.trim()
      ? snapshotsDir.trim()
      : storage.path !== ':memory:' ? join(dirname(storage.path), 'snapshots') : null
    this.leases = leases ?? new LeaseManager(storage)
  }

  private prepareSnapshotTarget(tag: string): { readonly cleanTag: string; readonly filename: string; readonly destPath: string } {
    if (this.storage.path === ':memory:' || !this.snapshotsDir) {
      throw new Error('Snapshots require a file-backed SQLite database')
    }
    mkdirSync(this.snapshotsDir, { recursive: true })
    if (process.platform !== 'win32') {
      try { chmodSync(this.snapshotsDir, 0o700) } catch { /* non-fatal */ }
    }

    const cleanTag = sanitizeTag(tag)
    const ts = formatTimestamp(Date.now())
    let filename = `memory-${ts}-${cleanTag}.db`
    let destPath = join(this.snapshotsDir, filename)
    for (let counter = 1; existsSync(destPath); counter += 1) {
      filename = `memory-${ts}-${cleanTag}-${counter}.db`
      destPath = join(this.snapshotsDir, filename)
    }
    return { cleanTag, filename, destPath }
  }

  private finalizeSnapshotFile(
    cleanTag: string,
    filename: string,
    destPath: string,
    schemaVersion: number | null,
    maxKeep: number,
  ): SnapshotInfo {
    if (process.platform !== 'win32') {
      try { chmodSync(destPath, 0o600) } catch { /* non-fatal */ }
    }
    const st = statSync(destPath)
    this.pruneSnapshots(maxKeep)
    return {
      filename,
      path: destPath,
      tag: cleanTag,
      sizeBytes: st.size,
      createdAt: Math.round(st.mtimeMs),
      schemaVersion,
    }
  }

  createSnapshot(tag = 'manual', maxKeep: number = DEFAULT_MAX_SNAPSHOTS): SnapshotInfo {
    const { cleanTag, filename, destPath } = this.prepareSnapshotTarget(tag)
    this.storage.db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`)
    const inspected = inspectSnapshotFile(destPath)
    if (!inspected.ok) {
      try { rmSync(destPath, { force: true }) } catch { /* ignore */ }
      throw new Error(`Snapshot verification failed: ${inspected.error ?? 'corrupted snapshot'}`)
    }
    return this.finalizeSnapshotFile(cleanTag, filename, destPath, inspected.schemaVersion, maxKeep)
  }

  /**
   * Non-blocking online WAL snapshot executed off the main Node event loop via `worker_threads`.
   * Prevents Daemon HTTP/MCP/Hook stalls during `VACUUM INTO` + `PRAGMA integrity_check`.
   */
  async createSnapshotAsync(
    tag = 'manual',
    maxKeep: number = DEFAULT_MAX_SNAPSHOTS,
    signal?: AbortSignal,
  ): Promise<SnapshotInfo> {
    if (signal?.aborted) {
      throw new Error('Snapshot aborted before start')
    }
    const { cleanTag, filename, destPath } = this.prepareSnapshotTarget(tag)
    const dbPath = this.storage.path
    const busyTimeoutMs = this.storage.busyTimeoutMs

    const outcome = await new Promise<{ readonly ok: true; readonly schemaVersion: number | null } | { readonly ok: false; readonly error: string }>(
      resolvePromise => {
        let settled = false
        const finish = (res: { readonly ok: true; readonly schemaVersion: number | null } | { readonly ok: false; readonly error: string }) => {
          if (settled) return
          settled = true
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          resolvePromise(res)
        }

        const worker = new Worker(SNAPSHOT_WORKER_SCRIPT, {
          eval: true,
          workerData: { dbPath, destPath, busyTimeoutMs },
        })

        const onAbort = () => {
          void worker.terminate().catch(() => undefined)
          finish({ ok: false, error: 'Snapshot aborted' })
        }
        if (signal) {
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }

        worker.once('message', (msg: { ok?: boolean; schemaVersion?: number | null; error?: string }) => {
          if (msg?.ok) {
            finish({ ok: true, schemaVersion: typeof msg.schemaVersion === 'number' ? msg.schemaVersion : null })
          } else {
            finish({ ok: false, error: msg?.error ?? 'Snapshot worker failed' })
          }
        })
        worker.once('error', err => {
          finish({ ok: false, error: err instanceof Error ? err.message : String(err) })
        })
        worker.once('exit', code => {
          if (!settled) {
            finish({ ok: false, error: `Snapshot worker exited unexpectedly (code=${code})` })
          }
        })
      },
    )

    if (!outcome.ok) {
      try { rmSync(destPath, { force: true }) } catch { /* ignore */ }
      throw new Error(`Snapshot verification failed: ${outcome.error}`)
    }
    return this.finalizeSnapshotFile(cleanTag, filename, destPath, outcome.schemaVersion, maxKeep)
  }

  /** Fast metadata-only snapshot listing (never opens historical `.db` files). */
  listSnapshots(): SnapshotInfo[] {
    if (!this.snapshotsDir || !existsSync(this.snapshotsDir)) return []
    const results: SnapshotInfo[] = []
    for (const entry of readdirSync(this.snapshotsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !SAFE_FILENAME_RE.test(entry.name)) continue
      const fullPath = join(this.snapshotsDir, entry.name)
      try {
        const st = statSync(fullPath)
        results.push({
          filename: entry.name,
          path: fullPath,
          tag: parseTagFromFilename(entry.name),
          sizeBytes: st.size,
          createdAt: Math.round(st.mtimeMs),
          schemaVersion: null,
        })
      } catch { /* skip vanished snapshot */ }
    }
    return results.sort((a, b) => b.createdAt - a.createdAt || b.filename.localeCompare(a.filename))
  }

  restoreSnapshot(filename: string): SnapshotRestoreResult {
    if (this.storage.path === ':memory:' || !this.snapshotsDir) {
      throw new Error('Snapshot restore requires a file-backed SQLite database')
    }
    const safeName = basename(filename.trim())
    if (safeName !== filename.trim() || !SAFE_FILENAME_RE.test(safeName)) {
      throw new Error(`Invalid snapshot filename: "${filename}"`)
    }
    const sourcePath = join(this.snapshotsDir, safeName)
    if (!existsSync(sourcePath)) throw new Error(`Snapshot not found: "${safeName}"`)

    const inspected = inspectSnapshotFile(sourcePath)
    if (!inspected.ok) throw new Error(`Refused to restore corrupted snapshot "${safeName}": ${inspected.error}`)
    if (inspected.schemaVersion !== null && inspected.schemaVersion > LATEST_SUPPORTED_VERSION) {
      throw new Error(`Refused to restore snapshot "${safeName}" (schema v${inspected.schemaVersion} > supported v${LATEST_SUPPORTED_VERSION})`)
    }

    const maintenanceLease = this.leases.acquire(MAINTENANCE_RESTORE_LEASE_KEY, MAINTENANCE_RESTORE_LEASE_TTL_MS)
    if (!maintenanceLease) {
      throw new Error(
        `Refused to restore snapshot "${safeName}": exclusive maintenance lease "${MAINTENANCE_RESTORE_LEASE_KEY}" is currently held by another process`,
      )
    }

    const dbPath = this.storage.path
    const stagedPath = `${dbPath}.restore.${process.pid}.${Date.now()}.tmp`

    try {
      const safetyBackup = this.createSnapshot('pre_restore')

      this.storage.close()
      try {
        copyFileSync(sourcePath, stagedPath)
        renameSync(stagedPath, dbPath)
        rmSync(`${dbPath}-wal`, { force: true })
        rmSync(`${dbPath}-shm`, { force: true })
        MemoryDatabase.notifyFileReplaced(dbPath)
        this.storage.reopen()
      } catch (err) {
        try { rmSync(stagedPath, { force: true }) } catch { /* ignore */ }
        if (this.storage.isClosed() && existsSync(dbPath)) {
          try { this.storage.reopen() } catch { /* ignore */ }
        }
        throw err
      }

      // Clear any snapshot-captured restore lease row and bump db_epoch so external handles reopen safely.
      try {
        this.storage.transaction(() => {
          this.storage.db.prepare('DELETE FROM leases WHERE lease_key = ?').run(MAINTENANCE_RESTORE_LEASE_KEY)
        })
      } catch {
        // Best-effort cleanup
      }
      const dbEpoch = this.storage.bumpDbEpoch()
      MemoryDatabase.notifyFileReplaced(dbPath)
      return { restoredFrom: safeName, safetyBackup, dbEpoch }
    } finally {
      if (!this.storage.isClosed()) {
        maintenanceLease.release()
      }
    }
  }

  private pruneSnapshots(maxKeep: number): void {
    if (!this.snapshotsDir || maxKeep <= 0) return
    for (const snap of this.listSnapshots().slice(maxKeep)) {
      try { rmSync(snap.path, { force: true }) } catch { /* best-effort prune */ }
    }
  }
}
