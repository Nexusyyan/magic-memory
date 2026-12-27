#!/usr/bin/env node
/**
 * Zero-dependency thin Claude Code hook client for Magic Memory.
 *
 * Reads a Claude Code hook event JSON payload from stdin, forwards it to the
 * local loopback `magic-memoryd` lifecycle endpoint (`POST /api/magic-memory/hook/lifecycle`),
 * and writes Claude Code hook JSON to stdout.
 *
 * Strictly fail-open: on any missing daemon, invalid input, timeout, HTTP error,
 * or disable flag, writes `{}\n` to stdout, emits zero stderr noise, and exits 0.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const MAX_STDIN_BYTES = 4 * 1024 * 1024
const SESSION_START_TIMEOUT_MS = 2500
const RECALL_TIMEOUT_MS = 4500
const RECALL_MAX_LATENCY_MS = 3800
const INGEST_TIMEOUT_MS = 2500

interface DaemonTarget {
  readonly url: string
  readonly token: string
}

interface LifecycleResultPayload {
  readonly injected?: boolean
  readonly text?: string
}

function emit(payload: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function isDisabled(env: NodeJS.ProcessEnv): boolean {
  return (
    env['MAGIC_MEMORY_INTERNAL'] === '1'
    || env['AGY_INTERNAL_INVOCATION'] === '1'
    || env['MAGIC_MEMORY_CLAUDE_DISABLE'] === '1'
  )
}

function resolveSharedHome(env: NodeJS.ProcessEnv): string {
  const profile = env['MAGIC_MEMORY_PROFILE']?.trim()
  if (profile) return resolve(profile)
  const home = env['MAGIC_MEMORY_HOME']?.trim()
  if (home) return resolve(home)
  return join(homedir(), '.magic-memory')
}

function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]'
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: unknown) {
    return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'EPERM'
  }
}

function loadDaemonTarget(sharedHome: string): DaemonTarget | null {
  const statePath = join(sharedHome, 'daemon.json')
  const tokenPath = join(sharedHome, 'daemon.token')
  if (!existsSync(statePath) || !existsSync(tokenPath)) return null

  let stateRaw: unknown
  try {
    stateRaw = JSON.parse(readFileSync(statePath, 'utf8')) as unknown
  } catch {
    return null
  }
  if (typeof stateRaw !== 'object' || stateRaw === null || Array.isArray(stateRaw)) return null
  const state = stateRaw as Record<string, unknown>

  const rawHost = typeof state['host'] === 'string' ? state['host'].trim() : ''
  const port = typeof state['port'] === 'number' && Number.isInteger(state['port']) ? state['port'] : 0
  if (!rawHost || !isLoopbackHost(rawHost) || port <= 0 || port > 65535) return null

  const pid = state['pid']
  if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
    return null
  }

  let token: string
  try {
    token = readFileSync(tokenPath, 'utf8').trim()
  } catch {
    return null
  }
  if (token.length < 16) return null

  const hostPart = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost
  return { url: `http://${hostPart}:${port}`, token }
}

async function readStdinText(maxBytes = MAX_STDIN_BYTES): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  try {
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      total += buf.byteLength
      if (total > maxBytes) return ''
      chunks.push(buf)
    }
    return Buffer.concat(chunks).toString('utf8')
  } catch {
    return ''
  }
}

async function postLifecycle(
  target: DaemonTarget,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<LifecycleResultPayload | null> {
  try {
    const resp = await fetch(`${target.url}/api/magic-memory/hook/lifecycle`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${target.token}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!resp.ok) return null
    const parsed = (await resp.json().catch(() => null)) as
      | { readonly ok?: unknown; readonly result?: unknown }
      | null
    if (!parsed || parsed.ok !== true || typeof parsed.result !== 'object' || parsed.result === null) {
      return null
    }
    return parsed.result as LifecycleResultPayload
  } catch {
    return null
  }
}

async function main(): Promise<void> {
  try {
    if (isDisabled(process.env)) {
      emit()
      return
    }

    const rawInput = (await readStdinText()).trim()
    if (!rawInput) {
      emit()
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawInput) as unknown
    } catch {
      emit()
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      emit()
      return
    }
    const payload = parsed as Record<string, unknown>

    const eventName = typeof payload['hook_event_name'] === 'string' ? payload['hook_event_name'].trim() : ''
    const rawSessionId = typeof payload['session_id'] === 'string' ? payload['session_id'].trim() : ''
    if (!eventName || !rawSessionId) {
      emit()
      return
    }

    if (eventName === 'Stop' && payload['stop_hook_active'] === true) {
      emit()
      return
    }

    if (
      eventName !== 'SessionStart'
      && eventName !== 'UserPromptSubmit'
      && eventName !== 'Stop'
      && eventName !== 'PreCompact'
    ) {
      emit()
      return
    }

    const prompt = typeof payload['prompt'] === 'string' ? payload['prompt'] : ''
    if (eventName === 'UserPromptSubmit' && !prompt.trim()) {
      emit()
      return
    }

    const target = loadDaemonTarget(resolveSharedHome(process.env))
    if (!target) {
      emit()
      return
    }

    const sessionId = `claude:${rawSessionId}`
    const cwd = typeof payload['cwd'] === 'string' && payload['cwd'].trim().length > 0
      ? payload['cwd'].trim()
      : undefined
    const transcriptPath =
      typeof payload['transcript_path'] === 'string' && payload['transcript_path'].trim().length > 0
        ? payload['transcript_path'].trim()
        : undefined

    if (eventName === 'SessionStart') {
      const result = await postLifecycle(
        target,
        {
          action: 'baseline',
          sourceHarness: 'claude-code',
          sessionId,
          ...(cwd ? { cwd } : {}),
          isReanchor: payload['source'] === 'compact',
          ...(transcriptPath ? { transcriptPath } : {}),
        },
        SESSION_START_TIMEOUT_MS,
      )
      if (result?.injected === true && typeof result.text === 'string' && result.text.length > 0) {
        emit({
          hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: result.text,
          },
        })
        return
      }
      emit()
      return
    }

    if (eventName === 'UserPromptSubmit') {
      const result = await postLifecycle(
        target,
        {
          action: 'recall',
          sourceHarness: 'claude-code',
          sessionId,
          ...(cwd ? { cwd } : {}),
          prompt,
          maxLatencyMs: RECALL_MAX_LATENCY_MS,
        },
        RECALL_TIMEOUT_MS,
      )
      if (result?.injected === true && typeof result.text === 'string' && result.text.length > 0) {
        emit({
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: result.text,
          },
        })
        return
      }
      emit()
      return
    }

    if (eventName === 'Stop') {
      const lastAssistantMessage =
        typeof payload['last_assistant_message'] === 'string' && payload['last_assistant_message'].length > 0
          ? payload['last_assistant_message']
          : undefined
      await postLifecycle(
        target,
        {
          action: 'ingest_turn',
          sourceHarness: 'claude-code',
          sessionId,
          ...(cwd ? { cwd } : {}),
          ...(transcriptPath ? { transcriptPath } : {}),
          ...(lastAssistantMessage !== undefined ? { lastAssistantMessage } : {}),
          reason: 'stop',
        },
        INGEST_TIMEOUT_MS,
      )
      emit()
      return
    }

    await postLifecycle(
      target,
      {
        action: 'ingest_turn',
        sourceHarness: 'claude-code',
        sessionId,
        ...(cwd ? { cwd } : {}),
        ...(transcriptPath ? { transcriptPath } : {}),
        reason: 'pre_compact',
      },
      INGEST_TIMEOUT_MS,
    )
    emit()
  } catch {
    emit()
  }
}

void main().finally(() => {
  process.exitCode = 0
})
