/**
 * Lightweight local Magic Memory daemon probe, RPC proxy, and Tool proxy client
 * for Route A single-writer hosts, CLI commands, and automated tests.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import {
  backupCorruptFile,
  normalizeCanonicalPath,
  type HarnessId,
  type LifecycleHookRequest,
  type LifecycleHookResponse,
  type RpcResponseEnvelope,
  type ToolExecutionResult,
  type TurnQueueStats,
} from '@magic-memory/core'
import {
  isLoopbackHostHeader,
  resolveDaemonStatePath,
  resolveDaemonTokenPath,
  type DaemonProxyToolName,
} from '../server/daemon-server.js'

const DEFAULT_PROBE_TIMEOUT_MS = 500
const DEFAULT_RPC_TIMEOUT_MS = 15_000
const DEFAULT_TOOL_TIMEOUT_MS = 30_000
const DEFAULT_LIFECYCLE_TIMEOUT_MS = 5_000
const DEFAULT_PROXY_PROBE_CACHE_TTL_MS = 10_000
const DEFAULT_PROXY_OFFLINE_CACHE_TTL_MS = 5_000
const DEFAULT_PROXY_TOOL_TIMEOUT_MS = 15_000
const DEFAULT_PROXY_LONG_TOOL_TIMEOUT_MS = 120_000

export interface DaemonStateFile {
  readonly pid: number
  readonly host: string
  readonly port: number
  readonly dbPath: string
  readonly hookSocketPath?: string | null
  readonly version?: string
  readonly coreVersion?: string
  readonly startedAt?: number
}

export interface DaemonHealthResponse {
  readonly ok: boolean
  readonly status: string
  readonly schemaVersion: number
  readonly version: string
  readonly coreVersion?: string
  readonly pid?: number
  readonly dbPath?: string
  readonly hookSocketPath?: string | null
  readonly hookSocketError?: string | null
  readonly workerHealthy?: boolean
  readonly workerWarnings?: readonly string[]
  readonly queuePending?: number
  readonly queueStats?: TurnQueueStats
  readonly uptimeSec?: number
}

export type DaemonProbeResult =
  | {
      readonly ok: true
      readonly url: string
      readonly token: string
      readonly state: DaemonStateFile | null
      readonly health: DaemonHealthResponse
      readonly dbMatches: boolean
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly url?: string
      readonly state?: DaemonStateFile | null
      readonly health?: DaemonHealthResponse
    }

export interface ProbeLocalDaemonOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly statePath?: string
  readonly tokenPath?: string
  readonly url?: string
  readonly token?: string
  readonly expectedDbPath?: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

export interface DaemonConnectionTarget {
  readonly url: string
  readonly token: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
}

export interface CallDaemonRpcOptions {
  readonly defaultHarness?: HarnessId
  readonly allowAdminRpc?: boolean
}

export interface CallDaemonToolRequest {
  readonly tool: DaemonProxyToolName
  readonly args?: Record<string, unknown>
  readonly sourceHarness?: HarnessId
  readonly isSubagent?: boolean
  readonly defaultCwd?: string
  readonly fallbackHarnessSession?: HarnessId
  readonly preferLatestProject?: boolean
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: unknown) {
    return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'EPERM'
  }
}

export function readDaemonStateFile(
  statePath?: string,
  env: NodeJS.ProcessEnv = process.env,
): DaemonStateFile | null {
  const targetPath = statePath?.trim() || resolveDaemonStatePath(env)
  if (!existsSync(targetPath)) return null
  let rawText: string
  try {
    rawText = readFileSync(targetPath, 'utf8')
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[magic-memory] warning: failed to read daemon.json at "${targetPath}": ${msg}\n`)
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText) as unknown
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    backupCorruptFile(targetPath, `invalid JSON: ${msg}`, 'daemon.json')
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    backupCorruptFile(targetPath, 'expected a JSON object', 'daemon.json')
    return null
  }
  const obj = parsed as Record<string, unknown>
  const pid = typeof obj['pid'] === 'number' && Number.isInteger(obj['pid']) ? obj['pid'] : 0
  const host = typeof obj['host'] === 'string' && obj['host'].trim() ? obj['host'].trim() : ''
  const port = typeof obj['port'] === 'number' && Number.isInteger(obj['port']) && obj['port'] > 0 ? obj['port'] : 0
  const dbPath = typeof obj['dbPath'] === 'string' ? obj['dbPath'].trim() : ''
  if (pid <= 0 || !host || port <= 0) {
    backupCorruptFile(targetPath, 'missing required pid/host/port fields', 'daemon.json')
    return null
  }
  return {
    pid,
    host,
    port,
    dbPath,
    hookSocketPath: typeof obj['hookSocketPath'] === 'string' ? obj['hookSocketPath'] : null,
    version: typeof obj['version'] === 'string' ? obj['version'] : undefined,
    coreVersion: typeof obj['coreVersion'] === 'string' ? obj['coreVersion'] : undefined,
    startedAt: typeof obj['startedAt'] === 'number' ? obj['startedAt'] : undefined,
  }
}

function readDaemonTokenIfPresent(tokenPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  const targetPath = tokenPath?.trim() || resolveDaemonTokenPath(env)
  if (!existsSync(targetPath)) return ''
  try {
    return readFileSync(targetPath, 'utf8').trim()
  } catch {
    return ''
  }
}

function normalizeDbPathForCompare(dbPath: string): string {
  const trimmed = dbPath.trim()
  if (!trimmed) return ''
  if (trimmed === ':memory:') return ':memory:'
  const norm = normalizeCanonicalPath(trimmed)
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

function buildCombinedSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(Math.max(50, timeoutMs))
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal
}

/**
 * Probe the local Magic Memory daemon via `GET /health` with Bearer authentication,
 * validating liveness and optional canonical `dbPath` equality.
 */
export async function probeLocalDaemon(options: ProbeLocalDaemonOptions = {}): Promise<DaemonProbeResult> {
  const env = options.env ?? process.env
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const state = readDaemonStateFile(options.statePath, env)
  const explicitUrl = options.url?.trim().replace(/\/+$/, '')

  if (!explicitUrl) {
    if (!state) return { ok: false, reason: 'missing_daemon_state', state: null }
    if (!isProcessAlive(state.pid)) return { ok: false, reason: 'stale_pid', state }
    if (!isLoopbackHostHeader(state.host)) return { ok: false, reason: 'non_loopback_host', state }
  }

  const hostPart = state && state.host.includes(':') && !state.host.startsWith('[')
    ? `[${state.host}]`
    : state?.host
  const url = explicitUrl || `http://${hostPart}:${state!.port}`
  const token = options.token?.trim() || readDaemonTokenIfPresent(options.tokenPath, env)
  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)

  try {
    const headers: Record<string, string> = {}
    if (token) headers['authorization'] = `Bearer ${token}`
    const resp = await fetchImpl(`${url}/health`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!resp.ok) {
      return { ok: false, reason: `http_${resp.status}`, url, state }
    }
    const health = (await resp.json()) as DaemonHealthResponse
    if (!health || health.ok !== true) {
      return { ok: false, reason: 'unhealthy_response', url, state, health }
    }

    let dbMatches = true
    if (options.expectedDbPath?.trim()) {
      const expectedNorm = normalizeDbPathForCompare(options.expectedDbPath)
      const actualRaw = health.dbPath ?? state?.dbPath ?? ''
      const actualNorm = normalizeDbPathForCompare(actualRaw)
      dbMatches = expectedNorm.length > 0 && actualNorm.length > 0 && expectedNorm === actualNorm
    }

    return { ok: true, url, token, state, health, dbMatches }
  } catch (err: unknown) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
      url,
      state,
    }
  }
}

/** Invoke a Magic Memory RPC action via the daemon (`POST /api/magic-memory`). */
export async function callDaemonRpc(
  target: DaemonConnectionTarget,
  op: string,
  payload: unknown = {},
  options: CallDaemonRpcOptions = {},
): Promise<RpcResponseEnvelope> {
  const fetchImpl = target.fetchImpl ?? globalThis.fetch
  const baseUrl = target.url.trim().replace(/\/+$/, '')
  const body: Record<string, unknown> = { op, payload }
  if (options.defaultHarness) body['defaultHarness'] = options.defaultHarness
  if (options.allowAdminRpc === false) body['allowAdminRpc'] = false

  const resp = await fetchImpl(`${baseUrl}/api/magic-memory`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${target.token}`,
    },
    body: JSON.stringify(body),
    signal: buildCombinedSignal(target.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS, target.signal),
  })

  const parsed = (await resp.json().catch(() => null)) as RpcResponseEnvelope | null
  if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
    return parsed
  }
  throw new Error(`Daemon RPC "${op}" failed with HTTP ${resp.status}`)
}

/** Execute a canonical Magic Memory tool inside the single-writer daemon (`POST /api/magic-memory/tool`). */
export async function callDaemonTool(
  target: DaemonConnectionTarget,
  request: CallDaemonToolRequest,
): Promise<ToolExecutionResult> {
  const fetchImpl = target.fetchImpl ?? globalThis.fetch
  const baseUrl = target.url.trim().replace(/\/+$/, '')

  const resp = await fetchImpl(`${baseUrl}/api/magic-memory/tool`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${target.token}`,
    },
    body: JSON.stringify({
      ...request,
      args: request.args ?? {},
    }),
    signal: buildCombinedSignal(target.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS, target.signal),
  })

  const body = (await resp.json().catch(() => null)) as
    | { readonly ok?: boolean; readonly result?: ToolExecutionResult; readonly error?: { readonly code?: string; readonly message?: string } }
    | null

  if (!resp.ok || !body || body.ok !== true || !body.result) {
    const msg = body?.error?.message ?? `HTTP ${resp.status}`
    throw new Error(`Daemon tool "${request.tool}" failed: ${msg}`)
  }
  return body.result
}

/** Invoke the universal lifecycle hook endpoint (`POST /api/magic-memory/hook/lifecycle`). */
export async function callDaemonLifecycleHook(
  target: DaemonConnectionTarget,
  request: LifecycleHookRequest,
): Promise<LifecycleHookResponse> {
  const fetchImpl = target.fetchImpl ?? globalThis.fetch
  const baseUrl = target.url.trim().replace(/\/+$/, '')

  const resp = await fetchImpl(`${baseUrl}/api/magic-memory/hook/lifecycle`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${target.token}`,
    },
    body: JSON.stringify(request),
    signal: buildCombinedSignal(target.timeoutMs ?? DEFAULT_LIFECYCLE_TIMEOUT_MS, target.signal),
  })

  const body = (await resp.json().catch(() => null)) as
    | { readonly ok?: boolean; readonly result?: LifecycleHookResponse; readonly error?: { readonly code?: string; readonly message?: string } }
    | null

  if (!resp.ok || !body || body.ok !== true || !body.result) {
    const msg = body?.error?.message ?? `HTTP ${resp.status}`
    throw new Error(`Daemon lifecycle hook "${request.action}" failed: ${msg}`)
  }
  return body.result
}

export interface DaemonToolProxyOptions {
  readonly targetDbPath: string
  readonly env?: NodeJS.ProcessEnv
  readonly statePath?: string
  readonly tokenPath?: string
  readonly probeTimeoutMs?: number
  readonly probeCacheTtlMs?: number
  readonly toolTimeoutMs?: number
  readonly longToolTimeoutMs?: number
  readonly enabled?: boolean
  readonly fetchImpl?: typeof fetch
}

export type DaemonToolProxyCallResult =
  | { readonly proxied: true; readonly result: ToolExecutionResult }
  | { readonly proxied: false; readonly reason: string }

function readStateFileFingerprint(statePath: string): string {
  try {
    const st = statSync(statePath)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return 'missing'
  }
}

/**
 * Route-A single-writer tool proxy client with `daemon.json` fingerprint caching
 * and canonical DB path equality enforcement. Falls back cleanly when the local
 * daemon is offline, unauthenticated, or bound to a different DB.
 */
export class DaemonToolProxy {
  private readonly env: NodeJS.ProcessEnv
  private readonly statePath: string
  private readonly tokenPath?: string
  private readonly targetDbPath: string
  private readonly probeTimeoutMs: number
  private readonly probeCacheTtlMs: number
  private readonly toolTimeoutMs: number
  private readonly longToolTimeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly enabled: boolean
  private cached: { readonly result: DaemonProbeResult; readonly expiresAt: number; readonly fingerprint: string } | null = null
  private inflightProbe: Promise<DaemonProbeResult> | null = null

  constructor(options: DaemonToolProxyOptions) {
    this.env = options.env ?? process.env
    this.statePath = options.statePath?.trim() || resolveDaemonStatePath(this.env)
    this.tokenPath = options.tokenPath?.trim() || undefined
    this.targetDbPath = options.targetDbPath.trim()
    this.probeTimeoutMs = Math.max(50, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)
    this.probeCacheTtlMs = Math.max(0, options.probeCacheTtlMs ?? DEFAULT_PROXY_PROBE_CACHE_TTL_MS)
    this.toolTimeoutMs = Math.max(100, options.toolTimeoutMs ?? DEFAULT_PROXY_TOOL_TIMEOUT_MS)
    this.longToolTimeoutMs = Math.max(this.toolTimeoutMs, options.longToolTimeoutMs ?? DEFAULT_PROXY_LONG_TOOL_TIMEOUT_MS)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    const envDisabled = this.env['MAGIC_MEMORY_DISABLE_DAEMON_PROXY']?.trim() === '1'
    this.enabled =
      options.enabled !== false
      && !envDisabled
      && this.targetDbPath.length > 0
      && this.targetDbPath !== ':memory:'
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  invalidate(): void {
    this.cached = null
  }

  async probe(forceRefresh = false): Promise<DaemonProbeResult> {
    if (!this.enabled) {
      return { ok: false, reason: 'proxy_disabled' }
    }
    const fingerprint = readStateFileFingerprint(this.statePath)
    const now = Date.now()
    if (
      !forceRefresh
      && this.probeCacheTtlMs > 0
      && this.cached
      && this.cached.fingerprint === fingerprint
      && now < this.cached.expiresAt
    ) {
      return this.cached.result
    }
    if (this.inflightProbe) return this.inflightProbe

    const run = probeLocalDaemon({
      env: this.env,
      statePath: this.statePath,
      tokenPath: this.tokenPath,
      expectedDbPath: this.targetDbPath,
      timeoutMs: this.probeTimeoutMs,
      fetchImpl: this.fetchImpl,
    }).then(result => {
      const ttl = result.ok && result.dbMatches
        ? this.probeCacheTtlMs
        : Math.min(this.probeCacheTtlMs, DEFAULT_PROXY_OFFLINE_CACHE_TTL_MS)
      this.cached = {
        result,
        expiresAt: Date.now() + ttl,
        fingerprint: readStateFileFingerprint(this.statePath),
      }
      return result
    }).finally(() => {
      this.inflightProbe = null
    })

    this.inflightProbe = run
    return run
  }

  async callTool(request: CallDaemonToolRequest, signal?: AbortSignal): Promise<DaemonToolProxyCallResult> {
    if (!this.enabled) {
      return { proxied: false, reason: 'proxy_disabled' }
    }
    const probe = await this.probe()
    if (!probe.ok) {
      return { proxied: false, reason: probe.reason }
    }
    if (!probe.token || !probe.health.dbPath) {
      return { proxied: false, reason: 'unauthenticated_daemon_health' }
    }
    if (!probe.dbMatches) {
      return { proxied: false, reason: 'db_mismatch' }
    }

    const timeoutMs = request.tool === 'ctx_extract' || request.tool === 'ctx_dream'
      ? this.longToolTimeoutMs
      : this.toolTimeoutMs
    try {
      const result = await callDaemonTool(
        {
          url: probe.url,
          token: probe.token,
          timeoutMs,
          fetchImpl: this.fetchImpl,
          signal,
        },
        request,
      )
      return { proxied: true, result }
    } catch (err: unknown) {
      if (signal?.aborted) throw err
      this.invalidate()
      return {
        proxied: false,
        reason: err instanceof Error ? err.message : String(err),
      }
    }
  }
}
