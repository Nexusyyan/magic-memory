import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MemoryEngine,
  QueueWorker,
  type AuxiliaryLlmAdapter,
} from '@magic-memory/core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CORE_VERSION,
  DAEMON_VERSION,
  DaemonServer,
  DaemonToolProxy,
  callDaemonLifecycleHook,
  stageLaunchdRuntime,
} from '../src/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CLI_BUNDLE = resolve(__dirname, '../dist/cli.mjs')
const HOOK_CLAUDE_BUNDLE = resolve(__dirname, '../dist/hook-claude.mjs')

const EXTRACT_XML_RESPONSE = [
  '<extract>',
  '  <episode type="design" importance="80">',
  '    <title>Configured gRPC worker TLS port</title>',
  '    <summary>Migrated internal worker RPC transport to gRPC with TLS 1.3 on port 9876.</summary>',
  '    <decision>All internal workers must listen on gRPC TLS port 9876.</decision>',
  '  </episode>',
  '  <facts>',
  '    <fact category="CONFIG_VALUES" importance="65">Internal gRPC worker service listens on TLS port 9876.</fact>',
  '  </facts>',
  '</extract>',
].join('\n')

function buildCleanChildEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v
  }
  delete env['MAGIC_MEMORY_PROFILE']
  delete env['MAGIC_MEMORY_HOME']
  delete env['MAGIC_MEMORY_DB']
  delete env['MAGIC_MEMORY_HOOK_SOCK']
  delete env['MAGIC_MEMORY_LOG']
  delete env['MAGIC_MEMORY_HARNESS']
  delete env['MAGIC_MEMORY_INTERNAL']
  delete env['AGY_INTERNAL_INVOCATION']
  delete env['MAGIC_MEMORY_CLAUDE_DISABLE']
  delete env['MAGIC_MEMORY_DISABLE_DAEMON_PROXY']
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

function runBuiltHookClaude(
  stdinPayload: string,
  envOverrides: Record<string, string | undefined> = {},
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [HOOK_CLAUDE_BUNDLE], {
      env: buildCleanChildEnv(envOverrides),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectPromise(new Error('hook-claude.mjs test subprocess timed out'))
    }, 10_000)

    child.stdout.on('data', (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
    })
    child.once('error', err => {
      clearTimeout(timer)
      rejectPromise(err)
    })
    child.once('close', code => {
      clearTimeout(timer)
      resolvePromise({
        status: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
    child.stdin.on('error', () => {
      // Ignore EPIPE when hook exits early (e.g. disable env vars)
    })
    child.stdin.end(stdinPayload, 'utf8')
  })
}

function runBuiltCli(
  args: readonly string[],
  envOverrides: Record<string, string | undefined> = {},
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync(process.execPath, [CLI_BUNDLE, ...args], {
    env: buildCleanChildEnv(envOverrides),
    encoding: 'utf8',
    timeout: 15_000,
  })
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

function createWorkspaceDir(parent: string, name: string): string {
  const dir = join(parent, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }), 'utf8')
  return dir
}

describe('Universal Lifecycle HTTP Route, Claude Hook Client, and Route-A MCP Proxy', () => {
  const tempDirs: string[] = []
  const disposers: Array<() => Promise<void> | void> = []

  function makeTempDir(prefix = 'mm-lifecycle-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (disposers.length > 0) {
      const fn = disposers.pop()
      if (fn) {
        try {
          await fn()
        } catch {
          // Best-effort cleanup
        }
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup
      }
    }
  })

  it('enforces auth/validation on POST /api/magic-memory/hook/lifecycle and handles custom harness, baseline, recall, structured ingest_turn, and incremental Claude transcripts', async () => {
    const profileDir = makeTempDir('mm-lc-http-')
    const workspaceDir = createWorkspaceDir(profileDir, 'repo-alpha')
    const dbPath = join(profileDir, 'memory.db')
    const tokenPath = join(profileDir, 'daemon.token')

    const engine = new MemoryEngine(
      {
        dbPath,
        autoSearch: { enabled: true, scoreThreshold: 0.25, maxHints: 3, minPromptChars: 8 },
        decision: { mode: 'off' },
      },
      { defaultHarness: 'cli' },
    )
    const server = new DaemonServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      tokenPath,
      defaultCwd: workspaceDir,
      env: buildCleanChildEnv({ MAGIC_MEMORY_PROFILE: profileDir, MAGIC_MEMORY_HOME: profileDir }),
    })
    const addr = await server.start()
    disposers.push(async () => {
      await server.stop()
      engine.dispose()
    })

    // Seed workspace project + baseline memory + lower-importance recall-only memory
    const proj = await engine.resolveAndRegisterProject(workspaceDir)
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'PROJECT_RULES',
      content: 'Always run pure 7-bit ASCII checks before committing code.',
      importance: 90,
      scope: 'project',
      sourceKind: 'agent',
      sourceHarness: 'cli',
    })
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'ZephyrGatewayPort is fixed to 9443 with mutual TLS enabled.',
      importance: 55,
      scope: 'project',
      sourceKind: 'agent',
      sourceHarness: 'cli',
    })

    const endpoint = `${addr.url}/api/magic-memory/hook/lifecycle`

    // 1. Auth & HTTP method & loopback Origin guards
    const unauthRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'baseline', sourceHarness: 'pi', sessionId: 'sess-unauth', cwd: workspaceDir }),
    })
    expect(unauthRes.status).toBe(401)
    expect(await unauthRes.text()).not.toContain(server.token)

    const getRes = await fetch(endpoint, {
      method: 'GET',
      headers: { authorization: `Bearer ${server.token}` },
    })
    expect(getRes.status).toBe(405)

    const badOriginRes = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${server.token}`,
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ action: 'baseline', sourceHarness: 'pi', sessionId: 'sess-origin', cwd: workspaceDir }),
    })
    expect(badOriginRes.status).toBe(403)

    // 2. Payload validation returns 400 magic-memory/invalid-args
    const invalidPayloads: unknown[] = [
      ['not', 'an', 'object'],
      { action: 'destroy', sourceHarness: 'pi', sessionId: 's1' },
      { action: 'baseline', sourceHarness: 'pi', sessionId: '   ' },
      { action: 'baseline', sourceHarness: 'INVALID!!', sessionId: 's1' },
      { action: 'baseline', sourceHarness: '123-starts-with-digit', sessionId: 's1' },
      { action: 'ingest_turn', sourceHarness: 'pi', sessionId: 's1', highlights: 'not-array' },
      { action: 'ingest_turn', sourceHarness: 'pi', sessionId: 's1', highlights: [{ role: 'system', content: 'x' }] },
      { action: 'ingest_turn', sourceHarness: 'pi', sessionId: 's1', reason: 'unknown_reason' },
    ]
    for (const badBody of invalidPayloads) {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${server.token}`,
        },
        body: JSON.stringify(badBody),
      })
      expect(res.status).toBe(400)
      const json = (await res.json()) as { ok: boolean; error: { code: string } }
      expect(json.ok).toBe(false)
      expect(json.error.code).toBe('magic-memory/invalid-args')
    }

    const target = { url: addr.url, token: server.token }

    // 3. Baseline & reanchor with custom normalized harness ID
    const baseline1 = await callDaemonLifecycleHook(target, {
      action: 'baseline',
      sourceHarness: '  Gemini-CLI  ',
      sessionId: 'gem:session-1',
      cwd: workspaceDir,
    })
    expect(baseline1.ok).toBe(true)
    expect(baseline1.action).toBe('baseline')
    expect(baseline1.injected).toBe(true)
    expect(baseline1.text).toContain('pure 7-bit ASCII')

    const sessionStateAfterBase = engine.getSessionState('gem:session-1')
    expect(sessionStateAfterBase?.sourceHarness).toBe('gemini-cli')

    const baselineReanchor = await callDaemonLifecycleHook(target, {
      action: 'baseline',
      sourceHarness: 'gemini-cli',
      sessionId: 'gem:session-1',
      cwd: workspaceDir,
      isReanchor: true,
    })
    expect(baselineReanchor.ok).toBe(true)
    expect(baselineReanchor.injected).toBe(true)
    expect(baselineReanchor.text).toContain('pure 7-bit ASCII')

    // 4. Recall returns non-baseline memory matching prompt
    const recallRes = await callDaemonLifecycleHook(target, {
      action: 'recall',
      sourceHarness: 'gemini-cli',
      sessionId: 'gem:session-1',
      cwd: workspaceDir,
      prompt: 'What port does ZephyrGatewayPort listen on?',
      maxLatencyMs: 3000,
    })
    expect(recallRes.ok).toBe(true)
    expect(recallRes.action).toBe('recall')
    expect(recallRes.injected).toBe(true)
    expect(recallRes.hitCount).toBeGreaterThanOrEqual(1)
    expect(recallRes.text).toContain('9443')

    // 5. Structured ingest_turn with sourceHarness='pi' + eventId idempotency
    const piIngest1 = await callDaemonLifecycleHook(target, {
      action: 'ingest_turn',
      sourceHarness: 'pi',
      sessionId: 'pi:sess-42',
      cwd: workspaceDir,
      userPrompt: 'Switch our queue worker lease heartbeat to 30 seconds.',
      assistantResponse: 'Updated queue worker heartbeat interval to 30 seconds and verified tests.',
      toolSummary: 'Edit(packages/core/src/background/queue-worker.ts)',
      eventId: 'pi-evt-001',
      reason: 'stop',
    })
    expect(piIngest1.ok).toBe(true)
    expect(piIngest1.enqueued).toBe(true)
    expect(piIngest1.highlightsRecorded).toBeGreaterThanOrEqual(2)

    const piTurns = engine.turnQueue.getRecentTurns(10, proj.projectId).filter(t => t.sessionId === 'pi:sess-42')
    expect(piTurns.length).toBe(1)
    expect(piTurns[0]?.sourceHarness).toBe('pi')

    const piIngestDup = await callDaemonLifecycleHook(target, {
      action: 'ingest_turn',
      sourceHarness: 'pi',
      sessionId: 'pi:sess-42',
      cwd: workspaceDir,
      userPrompt: 'Switch our queue worker lease heartbeat to 30 seconds.',
      assistantResponse: 'Updated queue worker heartbeat interval to 30 seconds and verified tests.',
      toolSummary: 'Edit(packages/core/src/background/queue-worker.ts)',
      eventId: 'pi-evt-001',
      reason: 'stop',
    })
    expect(piIngestDup.ok).toBe(true)
    expect(piIngestDup.deduplicated).toBe(true)

    // 6. Incremental Claude Code JSONL transcript ingest_turn (PreCompact + Stop without duplicate seq errors)
    const transcriptPath = join(profileDir, 'claude-session.jsonl')
    const turn1Lines = [
      JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'System meta prompt' } }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '<magic-memory-baseline>Synthetic injected memory</magic-memory-baseline>' },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'Please configure the payment webhook timeout to 12 seconds.' },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Updated payment webhook timeout to 12 seconds in config.ts.' },
            { type: 'tool_use', id: 'tu-1', name: 'Edit', input: { path: 'config.ts' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'File updated' }] },
      }),
    ]
    writeFileSync(transcriptPath, `${turn1Lines.join('\n')}\n`, 'utf8')

    const claudeIngest1 = await callDaemonLifecycleHook(target, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'claude:tx-1',
      cwd: workspaceDir,
      transcriptPath,
      reason: 'pre_compact',
    })
    expect(claudeIngest1.ok).toBe(true)
    expect(claudeIngest1.enqueued).toBe(true)
    expect(claudeIngest1.nextTranscriptLine).toBe(5)
    expect(claudeIngest1.highlightsRecorded).toBeGreaterThanOrEqual(2)

    // Calling again with no new lines is a no-op
    const claudeNoop = await callDaemonLifecycleHook(target, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'claude:tx-1',
      cwd: workspaceDir,
      transcriptPath,
      reason: 'stop',
    })
    expect(claudeNoop.ok).toBe(true)
    expect(claudeNoop.enqueued).toBeFalsy()

    // Append turn 2 and ingest on Stop
    const turn2Lines = [
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: 'Add exponential backoff retry for webhook delivery.' },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: 'Added 3-attempt exponential backoff for payment webhooks.' },
      }),
    ]
    appendFileSync(transcriptPath, `${turn2Lines.join('\n')}\n`, 'utf8')

    const claudeIngest2 = await callDaemonLifecycleHook(target, {
      action: 'ingest_turn',
      sourceHarness: 'claude-code',
      sessionId: 'claude:tx-1',
      cwd: workspaceDir,
      transcriptPath,
      reason: 'stop',
    })
    expect(claudeIngest2.ok).toBe(true)
    expect(claudeIngest2.enqueued).toBe(true)
    expect(claudeIngest2.nextTranscriptLine).toBe(7)

    const claudeTurns = engine.turnQueue.getRecentTurns(10, proj.projectId).filter(t => t.sessionId === 'claude:tx-1')
    expect(claudeTurns.length).toBe(2)
    expect(claudeTurns.every(t => t.sourceHarness === 'claude-code')).toBe(true)
  })

  it('supports optional sourceHarness on POST /mcp via x-magic-memory-harness header and ?harness= query param', async () => {
    const profileDir = makeTempDir('mm-mcp-http-harness-')
    const workspaceDir = createWorkspaceDir(profileDir, 'repo-mcp-http')
    const engine = new MemoryEngine({ dbPath: join(profileDir, 'memory.db') }, { defaultHarness: 'cli' })
    const server = new DaemonServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      tokenPath: join(profileDir, 'daemon.token'),
      defaultCwd: workspaceDir,
      env: buildCleanChildEnv({ MAGIC_MEMORY_PROFILE: profileDir, MAGIC_MEMORY_HOME: profileDir }),
    })
    const addr = await server.start()
    disposers.push(async () => {
      await server.stop()
      engine.dispose()
    })

    // 1. Header x-magic-memory-harness: codex
    const headerClient = new Client({ name: 'test-header-harness', version: '1.0.0' })
    const headerTransport = new StreamableHTTPClientTransport(new URL(`${addr.url}/mcp`), {
      requestInit: {
        headers: {
          authorization: `Bearer ${server.token}`,
          'x-magic-memory-harness': 'codex',
        },
      },
    })
    await headerClient.connect(headerTransport)
    disposers.push(async () => {
      await headerClient.close()
    })

    const headerWrite = await headerClient.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'write',
        cwd: workspaceDir,
        category: 'ARCHITECTURE',
        content: 'Codex HTTP MCP harness tagging verification entry.',
      },
    })
    expect(headerWrite.isError).not.toBe(true)
    const headerJson = JSON.parse((headerWrite.content as Array<{ text: string }>)[0]!.text) as {
      memory: { sourceHarness: string }
    }
    expect(headerJson.memory.sourceHarness).toBe('codex')

    // 2. Query param ?harness=claude-code
    const queryClient = new Client({ name: 'test-query-harness', version: '1.0.0' })
    const queryTransport = new StreamableHTTPClientTransport(new URL(`${addr.url}/mcp?harness=claude-code`), {
      requestInit: {
        headers: {
          authorization: `Bearer ${server.token}`,
        },
      },
    })
    await queryClient.connect(queryTransport)
    disposers.push(async () => {
      await queryClient.close()
    })

    const queryWrite = await queryClient.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'write',
        cwd: workspaceDir,
        category: 'NAMING',
        content: 'Claude query param HTTP MCP harness tagging verification entry.',
      },
    })
    expect(queryWrite.isError).not.toBe(true)
    const queryJson = JSON.parse((queryWrite.content as Array<{ text: string }>)[0]!.text) as {
      memory: { sourceHarness: string }
    }
    expect(queryJson.memory.sourceHarness).toBe('claude-code')
  })

  it('executes built dist/hook-claude.mjs against a live daemon for all 4 Claude Code events, stop_hook_active guard, disable env vars, and offline fail-open', async () => {
    expect(existsSync(HOOK_CLAUDE_BUNDLE), 'dist/hook-claude.mjs must be built before running tests').toBe(true)

    const profileDir = makeTempDir('mm-hook-claude-')
    const workspaceDir = createWorkspaceDir(profileDir, 'repo-claude')
    const dbPath = join(profileDir, 'memory.db')
    const tokenPath = join(profileDir, 'daemon.token')
    const statePath = join(profileDir, 'daemon.json')

    const engine = new MemoryEngine(
      {
        dbPath,
        autoSearch: { enabled: true, scoreThreshold: 0.25, maxHints: 3, minPromptChars: 8 },
        decision: { mode: 'off' },
      },
      { defaultHarness: 'cli' },
    )
    const server = new DaemonServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      tokenPath,
      defaultCwd: workspaceDir,
      env: buildCleanChildEnv({ MAGIC_MEMORY_PROFILE: profileDir, MAGIC_MEMORY_HOME: profileDir }),
    })
    const addr = await server.start()
    disposers.push(async () => {
      await server.stop()
      engine.dispose()
    })

    writeFileSync(
      statePath,
      JSON.stringify({
        pid: process.pid,
        host: addr.host,
        port: addr.port,
        dbPath,
        version: DAEMON_VERSION,
        coreVersion: CORE_VERSION,
        startedAt: Date.now(),
      }),
      'utf8',
    )

    const proj = await engine.resolveAndRegisterProject(workspaceDir)
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'PROJECT_RULES',
      content: 'Use Vitest isolated temp profiles for all Claude hook tests.',
      importance: 92,
      scope: 'project',
      sourceKind: 'agent',
      sourceHarness: 'cli',
    })
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'NebulaCacheBucket uses TTL 420 seconds on Redis db 7.',
      importance: 55,
      scope: 'project',
      sourceKind: 'agent',
      sourceHarness: 'cli',
    })

    const hookEnv = { MAGIC_MEMORY_PROFILE: profileDir }
    const transcriptPath = join(profileDir, 'claude-live.jsonl')

    // 1. SessionStart (startup)
    const startRes = await runBuiltHookClaude(
      JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: 'cc-001',
        source: 'startup',
        cwd: workspaceDir,
        transcript_path: transcriptPath,
      }),
      hookEnv,
    )
    expect(startRes.status).toBe(0)
    expect(startRes.stderr).toBe('')
    const startJson = JSON.parse(startRes.stdout) as {
      hookSpecificOutput?: { hookEventName: string; additionalContext: string }
    }
    expect(startJson.hookSpecificOutput?.hookEventName).toBe('SessionStart')
    expect(startJson.hookSpecificOutput?.additionalContext).toContain('Vitest isolated temp profiles')

    // 2. SessionStart (compact -> isReanchor: true)
    const reanchorRes = await runBuiltHookClaude(
      JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: 'cc-001',
        source: 'compact',
        cwd: workspaceDir,
        transcript_path: transcriptPath,
      }),
      hookEnv,
    )
    expect(reanchorRes.status).toBe(0)
    expect(reanchorRes.stderr).toBe('')
    const reanchorJson = JSON.parse(reanchorRes.stdout) as {
      hookSpecificOutput?: { hookEventName: string; additionalContext: string }
    }
    expect(reanchorJson.hookSpecificOutput?.hookEventName).toBe('SessionStart')
    expect(reanchorJson.hookSpecificOutput?.additionalContext).toContain('Vitest isolated temp profiles')

    // 3. UserPromptSubmit -> recall
    const recallRes = await runBuiltHookClaude(
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'cc-001',
        cwd: workspaceDir,
        prompt: 'What is the NebulaCacheBucket TTL and Redis db number?',
      }),
      hookEnv,
    )
    expect(recallRes.status).toBe(0)
    expect(recallRes.stderr).toBe('')
    const recallJson = JSON.parse(recallRes.stdout) as {
      hookSpecificOutput?: { hookEventName: string; additionalContext: string }
    }
    expect(recallJson.hookSpecificOutput?.hookEventName).toBe('UserPromptSubmit')
    expect(recallJson.hookSpecificOutput?.additionalContext).toContain('NebulaCacheBucket')
    expect(recallJson.hookSpecificOutput?.additionalContext).toContain('420')

    // 4. PreCompact -> ingests turn 1 from JSONL transcript, always outputs {}
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Enable strict TLS verification on staging Redis.' },
        }),
        JSON.stringify({
          type: 'assistant',
          message: { role: 'assistant', content: 'Enabled strict TLS verification and updated staging config.' },
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    const preCompactRes = await runBuiltHookClaude(
      JSON.stringify({
        hook_event_name: 'PreCompact',
        session_id: 'cc-001',
        cwd: workspaceDir,
        transcript_path: transcriptPath,
      }),
      hookEnv,
    )
    expect(preCompactRes.status).toBe(0)
    expect(preCompactRes.stderr).toBe('')
    expect(preCompactRes.stdout).toBe('{}\n')

    const turnsAfterPreCompact = engine.turnQueue
      .getRecentTurns(10, proj.projectId)
      .filter(t => t.sessionId === 'claude:cc-001')
    expect(turnsAfterPreCompact.length).toBe(1)
    expect(turnsAfterPreCompact[0]?.sourceHarness).toBe('claude-code')

    // 5. Stop with stop_hook_active: true -> guarded no-op even with new transcript lines
    appendFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Add Prometheus metrics for cache hit ratio.' },
        }),
        JSON.stringify({
          type: 'assistant',
          message: { role: 'assistant', content: 'Added cache_hit_ratio_total counter in metrics.ts.' },
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    const guardedStopRes = await runBuiltHookClaude(
      JSON.stringify({
        hook_event_name: 'Stop',
        session_id: 'cc-001',
        cwd: workspaceDir,
        transcript_path: transcriptPath,
        stop_hook_active: true,
        last_assistant_message: 'Added cache_hit_ratio_total counter in metrics.ts.',
      }),
      hookEnv,
    )
    expect(guardedStopRes.status).toBe(0)
    expect(guardedStopRes.stderr).toBe('')
    expect(guardedStopRes.stdout).toBe('{}\n')
    expect(
      engine.turnQueue.getRecentTurns(10, proj.projectId).filter(t => t.sessionId === 'claude:cc-001').length,
    ).toBe(1)

    // 6. Stop with stop_hook_active: false -> ingests turn 2
    const stopRes = await runBuiltHookClaude(
      JSON.stringify({
        hook_event_name: 'Stop',
        session_id: 'cc-001',
        cwd: workspaceDir,
        transcript_path: transcriptPath,
        stop_hook_active: false,
        last_assistant_message: 'Added cache_hit_ratio_total counter in metrics.ts.',
      }),
      hookEnv,
    )
    expect(stopRes.status).toBe(0)
    expect(stopRes.stderr).toBe('')
    expect(stopRes.stdout).toBe('{}\n')

    const turnsAfterStop = engine.turnQueue
      .getRecentTurns(10, proj.projectId)
      .filter(t => t.sessionId === 'claude:cc-001')
    expect(turnsAfterStop.length).toBe(2)
    expect(turnsAfterStop.every(t => t.sourceHarness === 'claude-code')).toBe(true)

    // 7. Recursion / disable env flags immediately emit {} with exit 0
    for (const disableKey of ['MAGIC_MEMORY_INTERNAL', 'AGY_INTERNAL_INVOCATION', 'MAGIC_MEMORY_CLAUDE_DISABLE']) {
      const disabledRes = await runBuiltHookClaude(
        JSON.stringify({
          hook_event_name: 'SessionStart',
          session_id: 'cc-disabled',
          cwd: workspaceDir,
        }),
        { ...hookEnv, [disableKey]: '1' },
      )
      expect(disabledRes.status).toBe(0)
      expect(disabledRes.stderr).toBe('')
      expect(disabledRes.stdout).toBe('{}\n')
    }

    // 8. Invalid JSON & offline profile fail-open with {}\n, empty stderr, exit 0
    const badJsonRes = await runBuiltHookClaude('{not valid json', hookEnv)
    expect(badJsonRes.status).toBe(0)
    expect(badJsonRes.stderr).toBe('')
    expect(badJsonRes.stdout).toBe('{}\n')

    const offlineProfile = makeTempDir('mm-hook-offline-')
    const offlineRes = await runBuiltHookClaude(
      JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: 'cc-offline',
        cwd: workspaceDir,
      }),
      { MAGIC_MEMORY_PROFILE: offlineProfile },
    )
    expect(offlineRes.status).toBe(0)
    expect(offlineRes.stderr).toBe('')
    expect(offlineRes.stdout).toBe('{}\n')
  })

  it('runs built magic-memory mcp --harness claude-code with Route-A daemon proxying (including ctx_extract draining daemon queue), offline fallback, --print-config, and runtime staging', async () => {
    expect(existsSync(CLI_BUNDLE), 'dist/cli.mjs must be built before running tests').toBe(true)
    expect(existsSync(HOOK_CLAUDE_BUNDLE), 'dist/hook-claude.mjs must be built before running tests').toBe(true)

    const profileDir = makeTempDir('mm-mcp-route-a-')
    const workspaceDir = createWorkspaceDir(profileDir, 'repo-route-a')
    const dbPath = join(profileDir, 'memory.db')
    const tokenPath = join(profileDir, 'daemon.token')
    const statePath = join(profileDir, 'daemon.json')

    // 1. CLI --print-config includes --harness claude-code, and rejects invalid --harness with exit code 2
    const cfgRes = runBuiltCli(['mcp', '--print-config', '--profile', profileDir, '--harness', 'claude-code', '--json'])
    expect(cfgRes.status).toBe(0)
    const cfgEnv = JSON.parse(cfgRes.stdout) as {
      ok: boolean
      data: { mcpServers: { 'magic-memory': { command: string; args: string[] } } }
    }
    expect(cfgEnv.ok).toBe(true)
    const mcpArgs = cfgEnv.data.mcpServers['magic-memory'].args
    expect(mcpArgs).toContain('--harness')
    expect(mcpArgs[mcpArgs.indexOf('--harness') + 1]).toBe('claude-code')

    const badHarnessRes = runBuiltCli(['mcp', '--print-config', '--harness', 'INVALID!!', '--json'])
    expect(badHarnessRes.status).toBe(2)
    expect((JSON.parse(badHarnessRes.stdout) as { error: { code: string } }).error.code).toBe('INVALID_ARGUMENT')

    // 2. Start a live test daemon WITH a QueueWorker + mock LLM adapter
    let mockLlmCalls = 0
    const mockLlmAdapter: AuxiliaryLlmAdapter = {
      name: 'test-route-a-extractor',
      async resolveRoute() {
        return { provider: 'mock', model: 'mock-flash', source: 'http' }
      },
      async complete() {
        mockLlmCalls += 1
        return {
          ok: true,
          route: { provider: 'mock', model: 'mock-flash', source: 'http' },
          text: EXTRACT_XML_RESPONSE,
        }
      },
    }

    const daemonEngine = new MemoryEngine(
      {
        dbPath,
        decision: { mode: 'off' },
      },
      { defaultHarness: 'cli' },
    )
    const daemonWorker = new QueueWorker(daemonEngine, { llmAdapter: mockLlmAdapter })
    const daemonServer = new DaemonServer({
      engine: daemonEngine,
      worker: daemonWorker,
      host: '127.0.0.1',
      port: 0,
      tokenPath,
      defaultCwd: workspaceDir,
      env: buildCleanChildEnv({ MAGIC_MEMORY_PROFILE: profileDir, MAGIC_MEMORY_HOME: profileDir }),
    })
    const addr = await daemonServer.start()
    let daemonStopped = false
    const stopDaemon = async () => {
      if (daemonStopped) return
      daemonStopped = true
      daemonWorker.stop()
      await daemonServer.stop()
      daemonEngine.dispose()
    }
    disposers.push(stopDaemon)

    writeFileSync(
      statePath,
      JSON.stringify({
        pid: process.pid,
        host: addr.host,
        port: addr.port,
        dbPath,
        version: DAEMON_VERSION,
        coreVersion: CORE_VERSION,
        startedAt: Date.now(),
      }),
      'utf8',
    )

    // Verify DaemonToolProxy refuses to proxy when target DB path differs
    const otherDbProxy = new DaemonToolProxy({
      targetDbPath: join(profileDir, 'other.db'),
      statePath,
      tokenPath,
      env: buildCleanChildEnv({ MAGIC_MEMORY_PROFILE: profileDir, MAGIC_MEMORY_HOME: profileDir }),
    })
    const mismatchCall = await otherDbProxy.callTool({
      tool: 'ctx_status',
      args: { cwd: workspaceDir },
      sourceHarness: 'claude-code',
    })
    expect(mismatchCall.proxied).toBe(false)
    if (!mismatchCall.proxied) {
      expect(mismatchCall.reason).toBe('db_mismatch')
    }

    // 3. Connect real child-process `dist/cli.mjs mcp --harness claude-code` over stdio
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_BUNDLE, 'mcp', '--profile', profileDir, '--cwd', workspaceDir, '--harness', 'claude-code'],
      env: buildCleanChildEnv({ MAGIC_MEMORY_PROFILE: profileDir, MAGIC_MEMORY_HOME: profileDir }),
      stderr: 'pipe',
    })
    const mcpClient = new Client({ name: 'test-route-a-mcp-client', version: '1.0.0' })
    await mcpClient.connect(transport)
    disposers.push(async () => {
      await mcpClient.close()
    })

    // 3a. ctx_memory write proxies to daemon and tags sourceHarness='claude-code'
    const writeRes = await mcpClient.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'write',
        cwd: workspaceDir,
        category: 'ARCHITECTURE',
        content: 'Route-A MCP proxy serializes Claude Code writes through magic-memoryd.',
        importance: 85,
      },
    })
    expect(writeRes.isError).not.toBe(true)
    const writeJson = JSON.parse((writeRes.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean
      memory: { id: number; sourceHarness: string }
    }
    expect(writeJson.ok).toBe(true)
    expect(writeJson.memory.sourceHarness).toBe('claude-code')
    expect(daemonEngine.getMemory(writeJson.memory.id)?.sourceHarness).toBe('claude-code')

    // 3b. Enqueue a pending turn in daemonEngine -> call ctx_extract via stdio MCP -> daemon's QueueWorker drains it!
    const proj = await daemonEngine.resolveAndRegisterProject(workspaceDir)
    daemonEngine.turnQueue.enqueueTurn({
      projectId: proj.projectId,
      sessionId: 'claude:extract-test-1',
      sourceHarness: 'claude-code',
      userPrompt: 'Migrate our internal worker RPC transport to gRPC TLS on port 9876.',
      assistantResponse: 'Migrated internal worker RPC transport to gRPC TLS 1.3 on port 9876 and updated tests.',
      toolSummary: 'Edit(src/rpc/server.ts)',
      eventId: 'evt-extract-1',
    })
    expect(daemonEngine.turnQueue.getQueueStats().pending).toBe(1)

    const extractRes = await mcpClient.callTool({
      name: 'ctx_extract',
      arguments: { cwd: workspaceDir, force: true },
    })
    expect(extractRes.isError).not.toBe(true)
    const extractJson = JSON.parse((extractRes.content as Array<{ text: string }>)[0]!.text) as {
      turnsProcessed: number
      factsPromoted: number
      skippedReason?: string
    }
    expect(extractJson.skippedReason).toBeUndefined()
    expect(extractJson.turnsProcessed).toBe(1)
    expect(extractJson.factsPromoted).toBeGreaterThanOrEqual(1)
    expect(mockLlmCalls).toBe(1)
    expect(daemonEngine.turnQueue.getQueueStats().pending).toBe(0)

    // 3c. tail_logs stays local and returns audit entries
    const logsRes = await mcpClient.callTool({
      name: 'tail_logs',
      arguments: { lines: 20, target: 'audit' },
    })
    expect(logsRes.isError).not.toBe(true)
    const logsJson = JSON.parse((logsRes.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean
      count: number
    }
    expect(logsJson.ok).toBe(true)
    expect(logsJson.count).toBeGreaterThanOrEqual(1)

    // 4. Stop daemon and remove daemon.json -> same stdio MCP client transparently falls back to local MemoryEngine
    await stopDaemon()
    rmSync(statePath, { force: true })

    const fallbackWrite = await mcpClient.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'write',
        cwd: workspaceDir,
        category: 'CONSTRAINTS',
        content: 'Offline MCP fallback continues working transparently when daemon is stopped.',
        importance: 78,
      },
    })
    expect(fallbackWrite.isError).not.toBe(true)
    const fallbackJson = JSON.parse((fallbackWrite.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean
      memory: { id: number; sourceHarness: string }
    }
    expect(fallbackJson.ok).toBe(true)
    expect(fallbackJson.memory.sourceHarness).toBe('claude-code')

    const fallbackSearch = await mcpClient.callTool({
      name: 'ctx_search',
      arguments: {
        cwd: workspaceDir,
        query: 'Offline MCP fallback',
      },
    })
    expect(fallbackSearch.isError).not.toBe(true)
    const searchJson = JSON.parse((fallbackSearch.content as Array<{ text: string }>)[0]!.text) as {
      hits: Array<{ id: number }>
    }
    expect(searchJson.hits.some(h => h.id === fallbackJson.memory.id)).toBe(true)

    // 5. stageLaunchdRuntime stages cli.mjs, web-ui.html, and hook-claude.mjs into isolated <sharedHome>/runtime/
    const stageHome = makeTempDir('mm-stage-runtime-')
    const staged = stageLaunchdRuntime(stageHome)
    expect(staged.cliPath).toBe(join(stageHome, 'runtime', 'cli.mjs'))
    expect(staged.webUiPath).toBe(join(stageHome, 'runtime', 'web-ui.html'))
    expect(staged.hookClaudePath).toBe(join(stageHome, 'runtime', 'hook-claude.mjs'))
    expect(existsSync(staged.cliPath)).toBe(true)
    expect(existsSync(staged.webUiPath!)).toBe(true)
    expect(existsSync(staged.hookClaudePath!)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(staged.hookClaudePath!).mode & 0o777).toBe(0o755)
    }
  })
})
