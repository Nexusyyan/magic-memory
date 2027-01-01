import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { MemoryEngine } from '@magic-memory/core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, describe, expect, it } from 'vitest'
import { CORE_VERSION, DAEMON_VERSION, DaemonServer } from '../src/index.js'
import { buildBrowserLaunchCommand } from '../src/cli/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CLI_BUNDLE = resolve(__dirname, '../dist/cli.mjs')

const tempDirs: string[] = []
const disposers: Array<() => Promise<void>> = []

function makeTempDir(prefix = 'mm-ai-contract-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function runBuiltCli(
  args: readonly string[],
  envOverrides: Record<string, string | undefined> = {},
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['MAGIC_MEMORY_PROFILE']
  delete env['MAGIC_MEMORY_HOME']
  delete env['MAGIC_MEMORY_DB']
  delete env['MAGIC_MEMORY_HOOK_SOCK']
  delete env['MAGIC_MEMORY_LOG']
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  const res = spawnSync(process.execPath, [CLI_BUNDLE, ...args], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
  })
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

function runBuiltCliAsync(
  args: readonly string[],
  envOverrides: Record<string, string | undefined> = {},
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['MAGIC_MEMORY_PROFILE']
  delete env['MAGIC_MEMORY_HOME']
  delete env['MAGIC_MEMORY_DB']
  delete env['MAGIC_MEMORY_HOOK_SOCK']
  delete env['MAGIC_MEMORY_LOG']
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_BUNDLE, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      rejectRun(new Error(`CLI timed out: ${args.join(' ')}`))
    }, 15_000)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', chunk => { stdout += chunk })
    child.stderr?.on('data', chunk => { stderr += chunk })
    child.once('error', err => {
      clearTimeout(timer)
      rejectRun(err)
    })
    child.once('close', code => {
      clearTimeout(timer)
      resolveRun({ status: code, stdout, stderr })
    })
  })
}

/** Minimal PKZIP reader to verify real compressed entries in debug-bundle ZIP archives. */
function readZipEntries(zipPath: string): Map<string, string> {
  const buf = readFileSync(zipPath)
  const out = new Map<string, string>()
  let offset = 0
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const compressionMethod = buf.readUInt16LE(offset + 8)
    const compressedSize = buf.readUInt32LE(offset + 18)
    const nameLen = buf.readUInt16LE(offset + 26)
    const extraLen = buf.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const name = buf.subarray(nameStart, nameStart + nameLen).toString('utf8')
    const dataStart = nameStart + nameLen + extraLen
    const rawData = buf.subarray(dataStart, dataStart + compressedSize)
    const decoded = compressionMethod === 8 ? inflateRawSync(rawData).toString('utf8') : rawData.toString('utf8')
    out.set(name, decoded)
    offset = dataStart + compressedSize
  }
  return out
}

afterEach(async () => {
  while (disposers.length > 0) {
    const fn = disposers.pop()
    if (fn) await fn()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('AI-First Real-Process CLI & MCP Contract (dist/cli.mjs)', () => {
  it('enforces --profile isolation, --json envelopes, exit codes 0/1/2, JSONL logs, audit events, and redacted debug-bundle', () => {
    expect(existsSync(CLI_BUNDLE), 'dist/cli.mjs must be built before running contract tests').toBe(true)

    const profileDir = makeTempDir('mm-profile-')
    const workspaceDir = makeTempDir('mm-work-')

    // Seed a config.json containing a synthetic secret to verify redaction in status/debug-bundle
    const fakeSecret = 'sk-testsecretvalue1234567890abcdef'
    writeFileSync(
      join(profileDir, 'config.json'),
      JSON.stringify({
        llm: {
          mode: 'http-only',
          endpoint: 'http://127.0.0.1:11434/v1',
          model: 'test-model',
          apiKey: fakeSecret,
        },
      }, null, 2),
      'utf8',
    )

    // 1. doctor --json in isolated profile -> exit 0, structured checks + healthy + version
    const docRes = runBuiltCli(['--profile', profileDir, 'doctor', '--json'])
    expect(docRes.status).toBe(0)
    const docEnv = JSON.parse(docRes.stdout) as {
      ok: boolean
      data: {
        healthy: boolean
        version: string
        dbPath: string
        checks: Array<{ id: string; ok: boolean; detail: string; hint: string }>
      }
    }
    expect(docEnv.ok).toBe(true)
    expect(docEnv.data.healthy).toBe(true)
    expect(docEnv.data.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(docEnv.data.dbPath).toBe(join(profileDir, 'memory.db'))
    expect(docEnv.data.checks.map(c => c.id)).toEqual(
      expect.arrayContaining([
        'storage.sqlite',
        'storage.fts5',
        'storage.leases',
        'config.shared',
        'config.embedding',
        'config.llm',
        'daemon.connectivity',
        'logs.directory',
      ]),
    )

    // 2. status --json -> redacted config, isolated paths, zero secret leaks
    const statusRes = runBuiltCli(['--profile', profileDir, 'status', '--json'])
    expect(statusRes.status).toBe(0)
    expect(statusRes.stdout).not.toContain(fakeSecret)
    const statusEnv = JSON.parse(statusRes.stdout) as {
      ok: boolean
      data: {
        profileDir: string
        dbPath: string
        logsDir: string
        config: {
          baselineBudgetTokens: number
          llm?: { hasApiKey: boolean; apiKeyEnv: string }
        }
        storage: { schemaVersion: number; activeMemories: number }
        daemon: { running: boolean }
      }
    }
    expect(statusEnv.ok).toBe(true)
    expect(statusEnv.data.profileDir).toBe(profileDir)
    expect(statusEnv.data.dbPath).toBe(join(profileDir, 'memory.db'))
    expect(statusEnv.data.logsDir).toBe(join(profileDir, 'logs'))
    expect(statusEnv.data.config.baselineBudgetTokens).toBe(1000)
    expect(statusEnv.data.config.llm?.hasApiKey).toBe(true)
    expect(statusEnv.data.config.llm?.apiKeyEnv).toBe('OPENAI_API_KEY')
    expect(statusEnv.data.daemon.running).toBe(false)

    // 3. mcp --print-config (raw & --json)
    const cfgRaw = runBuiltCli(['mcp', '--print-config', '--profile', profileDir])
    expect(cfgRaw.status).toBe(0)
    const parsedRaw = JSON.parse(cfgRaw.stdout) as {
      mcpServers: { 'magic-memory': { command: string; args: string[] } }
    }
    expect([process.execPath, '/opt/homebrew/bin/node', '/usr/local/bin/node']).toContain(
      parsedRaw.mcpServers['magic-memory'].command,
    )
    expect(parsedRaw.mcpServers['magic-memory'].args).toContain('mcp')
    expect(parsedRaw.mcpServers['magic-memory'].args).toContain(profileDir)

    const cfgEnvRes = runBuiltCli(['mcp', '--print-config', '--profile', profileDir, '--json'])
    expect(cfgEnvRes.status).toBe(0)
    const cfgEnv = JSON.parse(cfgEnvRes.stdout) as { ok: boolean; data: { mcpServers: Record<string, unknown> } }
    expect(cfgEnv.ok).toBe(true)
    expect(cfgEnv.data.mcpServers['magic-memory']).toBeDefined()

    // 4. Usage errors return exit code 2 with INVALID_ARGUMENT envelope
    const badFlag = runBuiltCli(['--profile', profileDir, '--definitely-unknown-flag', 'status', '--json'])
    expect(badFlag.status).toBe(2)
    const badFlagEnv = JSON.parse(badFlag.stdout) as { ok: boolean; error: { code: string; message: string; hint: string } }
    expect(badFlagEnv.ok).toBe(false)
    expect(badFlagEnv.error.code).toBe('INVALID_ARGUMENT')
    expect(badFlagEnv.error.hint.length).toBeGreaterThan(0)

    const badCmd = runBuiltCli(['--profile', profileDir, 'nonexistent-command', '--json'])
    expect(badCmd.status).toBe(2)
    expect((JSON.parse(badCmd.stdout) as { error: { code: string } }).error.code).toBe('INVALID_ARGUMENT')

    // 5. Domain error returns exit code 1 with NOT_FOUND envelope (--json) and stderr error/hint (human)
    const notFoundJson = runBuiltCli(['--profile', profileDir, 'memory', 'get', '99999', '--json'])
    expect(notFoundJson.status).toBe(1)
    const notFoundEnv = JSON.parse(notFoundJson.stdout) as { ok: boolean; error: { code: string; hint: string } }
    expect(notFoundEnv.ok).toBe(false)
    expect(notFoundEnv.error.code).toBe('NOT_FOUND')
    expect(notFoundEnv.error.hint.length).toBeGreaterThan(0)

    const notFoundHuman = runBuiltCli(['--profile', profileDir, 'memory', 'get', '99999'])
    expect(notFoundHuman.status).toBe(1)
    expect(notFoundHuman.stdout).toBe('')
    expect(notFoundHuman.stderr).toContain('error [NOT_FOUND]:')
    expect(notFoundHuman.stderr).toContain('hint:')

    // 6. CLI memory dry-run + real write + search + audit log verification
    const dryWrite = runBuiltCli([
      '--profile', profileDir,
      'memory', 'write',
      '--cwd', workspaceDir,
      '--category', 'PROJECT_RULES',
      '--content', 'Always run pure ASCII checks before committing.',
      '--dry-run',
      '--json',
    ])
    expect(dryWrite.status).toBe(0)
    expect((JSON.parse(dryWrite.stdout) as { ok: boolean; data: { dryRun: boolean } }).data.dryRun).toBe(true)

    const listAfterDry = runBuiltCli(['--profile', profileDir, 'memory', 'list', '--cwd', workspaceDir, '--json'])
    expect((JSON.parse(listAfterDry.stdout) as { data: { count: number } }).data.count).toBe(0)

    const realWrite = runBuiltCli([
      '--profile', profileDir,
      'memory', 'write',
      '--cwd', workspaceDir,
      '--category', 'PROJECT_RULES',
      '--content', 'Always run pure ASCII checks before committing.',
      '--json',
    ])
    expect(realWrite.status).toBe(0)
    const writtenId = (JSON.parse(realWrite.stdout) as { data: { memory: { id: number } } }).data.memory.id
    expect(writtenId).toBeGreaterThan(0)

    const searchRes = runBuiltCli([
      '--profile', profileDir,
      'search', 'ASCII checks',
      '--cwd', workspaceDir,
      '--json',
    ])
    expect(searchRes.status).toBe(0)
    const searchHits = (JSON.parse(searchRes.stdout) as { data: { hits: Array<{ id: number }> } }).data.hits
    expect(searchHits.some(h => h.id === writtenId)).toBe(true)

    // 7. Rolling JSONL log file exists under <profile>/logs/app.jsonl.YYYY-MM-DD and logs --json reads audit event
    const logFiles = readdirSync(join(profileDir, 'logs')).filter(f => /^app\.jsonl\.\d{4}-\d{2}-\d{2}$/.test(f))
    expect(logFiles.length).toBeGreaterThanOrEqual(1)

    const logsRes = runBuiltCli(['--profile', profileDir, 'logs', '--lines', '50', '--target', 'audit', '--json'])
    expect(logsRes.status).toBe(0)
    const logsEnv = JSON.parse(logsRes.stdout) as {
      ok: boolean
      data: { count: number; lines: Array<{ target: string; action?: string; source?: string }> }
    }
    expect(logsEnv.ok).toBe(true)
    expect(logsEnv.data.count).toBeGreaterThanOrEqual(1)
    expect(logsEnv.data.lines.some(l => l.target === 'audit' && l.source === 'cli' && l.action === 'memory.created')).toBe(true)

    // 8. debug-bundle creates a valid ZIP with redacted contents (zero raw secret values)
    const bundlePath = join(profileDir, 'out', 'debug.zip')
    const bundleRes = runBuiltCli(['--profile', profileDir, 'debug-bundle', '--out', bundlePath, '--json'])
    expect(bundleRes.status).toBe(0)
    const bundleEnv = JSON.parse(bundleRes.stdout) as {
      ok: boolean
      data: { outPath: string; sizeBytes: number; entries: string[] }
    }
    expect(bundleEnv.ok).toBe(true)
    expect(existsSync(bundlePath)).toBe(true)
    expect(bundleEnv.data.sizeBytes).toBeGreaterThan(100)

    const zipEntries = readZipEntries(bundlePath)
    expect(Array.from(zipEntries.keys())).toEqual(
      expect.arrayContaining(['meta.json', 'status.json', 'doctor.json', 'config-redacted.json', 'logs/recent.jsonl']),
    )
    for (const [entryName, content] of zipEntries.entries()) {
      expect(content, `debug-bundle entry ${entryName} must not leak raw API keys`).not.toContain(fakeSecret)
    }
    expect(JSON.parse(zipEntries.get('doctor.json')!).healthy).toBe(true)
  })

  it('spawns built dist/cli.mjs mcp over stdio with instructions, tool annotations, dry_run/confirm guards, tail_logs, and zero stdout noise', async () => {
    const profileDir = makeTempDir('mm-mcp-profile-')
    const workspaceDir = makeTempDir('mm-mcp-work-')

    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v
    }
    delete env['MAGIC_MEMORY_HOME']
    delete env['MAGIC_MEMORY_DB']
    delete env['MAGIC_MEMORY_HOOK_SOCK']
    env['MAGIC_MEMORY_PROFILE'] = profileDir

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_BUNDLE, 'mcp', '--profile', profileDir, '--cwd', workspaceDir],
      env,
      stderr: 'pipe',
    })
    const client = new Client({ name: 'ai-first-contract-client', version: '1.0.0' })
    await client.connect(transport)
    disposers.push(async () => {
      await client.close()
    })

    // 1. Server instructions guide troubleshooting via ctx_status / doctor / tail_logs
    const instructions = client.getInstructions() ?? ''
    expect(instructions).toContain('ctx_status')
    expect(instructions).toContain('tail_logs')

    // 2. tools/list returns all canonical tools with explicit annotations
    const toolsRes = await client.listTools()
    const byName = new Map(toolsRes.tools.map(t => [t.name, t]))
    const expectedTools = [
      'ctx_memory',
      'ctx_search',
      'ctx_bootstrap',
      'ctx_status',
      'ctx_extract',
      'ctx_dream',
      'tail_logs',
    ]
    for (const name of expectedTools) {
      const tool = byName.get(name)
      expect(tool, `missing MCP tool ${name}`).toBeDefined()
      expect(tool?.annotations, `missing annotations on ${name}`).toBeDefined()
      expect(typeof tool?.annotations?.readOnlyHint).toBe('boolean')
      expect(typeof tool?.annotations?.destructiveHint).toBe('boolean')
      expect(typeof tool?.annotations?.idempotentHint).toBe('boolean')
    }
    expect(byName.get('ctx_search')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('ctx_status')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('tail_logs')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('ctx_memory')?.annotations?.readOnlyHint).toBe(false)
    expect(byName.get('ctx_memory')?.annotations?.destructiveHint).toBe(true)
    expect(byName.get('ctx_dream')?.annotations?.destructiveHint).toBe(true)

    // 3. Dry-run write previews without persisting
    const dryRes = await client.callTool({
      name: 'ctx_memory',
      arguments: {
        action: 'write',
        cwd: workspaceDir,
        category: 'ARCHITECTURE',
        content: 'Contract dry-run preview must not be written to SQLite.',
        dry_run: true,
      },
    })
    expect(dryRes.isError).not.toBe(true)
    const dryJson = JSON.parse((dryRes.content as Array<{ text: string }>)[0]!.text) as { ok: boolean; dryRun: boolean }
    expect(dryJson.ok).toBe(true)
    expect(dryJson.dryRun).toBe(true)

    // 4. Write 5 distinct memories so we can verify bulk archive confirm: true guard
    const createdIds: number[] = []
    for (let i = 1; i <= 5; i++) {
      const w = await client.callTool({
        name: 'ctx_memory',
        arguments: {
          action: 'write',
          cwd: workspaceDir,
          category: 'CONFIG_VALUES',
          content: `Unique contract service node-${i} listens on port ${4100 + i} using protocol rev-${i}.`,
          force: true,
        },
      })
      expect(w.isError).not.toBe(true)
      const wJson = JSON.parse((w.content as Array<{ text: string }>)[0]!.text) as { memory: { id: number } }
      createdIds.push(wJson.memory.id)
    }

    // 5. Destructive bulk archive (>=5 ids) refuses without confirm: true, returns structured error envelope
    const bulkRefused = await client.callTool({
      name: 'ctx_memory',
      arguments: { action: 'archive', cwd: workspaceDir, ids: createdIds },
    })
    expect(bulkRefused.isError).toBe(true)
    const bulkRefusedJson = JSON.parse((bulkRefused.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean
      error: { code: string; message: string; hint: string }
    }
    expect(bulkRefusedJson.ok).toBe(false)
    expect(bulkRefusedJson.error.code).toBe('CONFIRMATION_REQUIRED')
    expect(bulkRefusedJson.error.hint).toContain('confirm: true')

    // Bulk archive succeeds once confirm: true is explicitly provided
    const bulkConfirmed = await client.callTool({
      name: 'ctx_memory',
      arguments: { action: 'archive', cwd: workspaceDir, ids: createdIds, confirm: true },
    })
    expect(bulkConfirmed.isError).not.toBe(true)

    // 6. Wildcard ctx_dream refuses without confirm: true, previews cleanly with dry_run: true
    const dreamDry = await client.callTool({
      name: 'ctx_dream',
      arguments: { all_projects: true, task: 'housekeep', dry_run: true },
    })
    expect(dreamDry.isError).not.toBe(true)
    expect((JSON.parse((dreamDry.content as Array<{ text: string }>)[0]!.text) as { dryRun: boolean }).dryRun).toBe(true)

    const dreamRefused = await client.callTool({
      name: 'ctx_dream',
      arguments: { all_projects: true, task: 'housekeep' },
    })
    expect(dreamRefused.isError).toBe(true)
    const dreamRefusedJson = JSON.parse((dreamRefused.content as Array<{ text: string }>)[0]!.text) as {
      error: { code: string }
    }
    expect(dreamRefusedJson.error.code).toBe('CONFIRMATION_REQUIRED')

    // 7. Read-only tools (ctx_search, ctx_bootstrap, ctx_status, ctx_extract dry_run, tail_logs) all succeed
    const statusRes = await client.callTool({ name: 'ctx_status', arguments: { cwd: workspaceDir, runDoctor: true } })
    expect(statusRes.isError).not.toBe(true)
    const statusJson = JSON.parse((statusRes.content as Array<{ text: string }>)[0]!.text) as {
      doctor: { healthy: boolean; checks: unknown[] }
    }
    expect(statusJson.doctor.healthy).toBe(true)
    expect(statusJson.doctor.checks.length).toBeGreaterThan(0)

    const extractDry = await client.callTool({ name: 'ctx_extract', arguments: { cwd: workspaceDir, dry_run: true } })
    expect(extractDry.isError).not.toBe(true)

    const logsRes = await client.callTool({ name: 'tail_logs', arguments: { lines: 20, target: 'audit' } })
    expect(logsRes.isError).not.toBe(true)
    const logsJson = JSON.parse((logsRes.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean
      count: number
      lines: Array<{ target: string; source?: string; action?: string }>
    }
    expect(logsJson.ok).toBe(true)
    expect(logsJson.count).toBeGreaterThanOrEqual(5)
    expect(logsJson.lines.some(l => l.target === 'audit' && l.source === 'mcp' && l.action === 'memory.archive')).toBe(true)
  })

  it('exercises real-process CLI review suite (list/baseline/approve/demote/reject/proposal/suppressions), memory write approval/policy, and memory list --approval with exit codes 0/1/2', async () => {
    expect(existsSync(CLI_BUNDLE), 'dist/cli.mjs must be built before running contract tests').toBe(true)

    const profileDir = makeTempDir('mm-review-cli-')
    const workspaceDir = makeTempDir('mm-review-work-')
    const dbPath = join(profileDir, 'memory.db')

    // 1. Human CLI memory write starts approvalState="approved" & enforces 280/400 char cap with policy hint
    const tooLongRes = runBuiltCli([
      '--profile', profileDir,
      'memory', 'write',
      '--cwd', workspaceDir,
      '--category', 'PROJECT_RULES',
      '--content', 'A'.repeat(285),
      '--json',
    ])
    expect(tooLongRes.status).toBe(1)
    const tooLongEnv = JSON.parse(tooLongRes.stdout) as { ok: boolean; error: { code: string; message: string; hint: string } }
    expect(tooLongEnv.ok).toBe(false)
    expect(tooLongEnv.error.code).toBe('INVALID_ARGUMENT')
    expect(tooLongEnv.error.message).toContain('280')
    expect(tooLongEnv.error.hint).toContain('280')

    const humanWriteRes = runBuiltCli([
      '--profile', profileDir,
      'memory', 'write',
      '--cwd', workspaceDir,
      '--category', 'PROJECT_RULES',
      '--content', 'Human CLI writes start approved immediately.',
      '--importance', '90',
      '--json',
    ])
    expect(humanWriteRes.status).toBe(0)
    const humanWriteEnv = JSON.parse(humanWriteRes.stdout) as {
      ok: boolean
      data: { approvalState: string; memory: { id: number; projectId: string; approvalState: string; approvedBy: string | null } }
    }
    expect(humanWriteEnv.ok).toBe(true)
    expect(humanWriteEnv.data.approvalState).toBe('approved')
    expect(humanWriteEnv.data.memory.approvalState).toBe('approved')
    expect(humanWriteEnv.data.memory.approvedBy).toBe('user')
    const humanMemId = humanWriteEnv.data.memory.id
    const projectId = humanWriteEnv.data.memory.projectId

    // Seed pending AI memories & AI proposals directly in the isolated DB
    const seed = new MemoryEngine({ dbPath }, { defaultHarness: 'agy' })
    const aiPendingA = seed.writeMemory({
      projectId,
      category: 'CONSTRAINTS',
      content: 'Pending AI constraint A waiting for approval.',
      importance: 85,
      sourceKind: 'agent',
    }).memory
    const aiPendingB = seed.writeMemory({
      projectId,
      category: 'CONSTRAINTS',
      content: 'Pending AI constraint B to demote to search-only.',
      importance: 80,
      sourceKind: 'agent',
    }).memory
    const aiPendingC = seed.writeMemory({
      projectId,
      category: 'PROJECT_RULES',
      content: 'Pending AI rule C to reject and suppress.',
      importance: 80,
      sourceKind: 'agent',
    }).memory
    const propAcceptTarget = seed.writeMemory({
      projectId,
      category: 'ARCHITECTURE',
      content: 'Initial architecture note for proposal accept.',
      importance: 85,
      sourceKind: 'user',
    }).memory
    seed.proposeMemoryChange({
      id: propAcceptTarget.id,
      projectId,
      op: 'update',
      content: 'Refined architecture note proposed by Dreamer curate.',
      reason: 'clarify subsystem boundary',
      actor: { actorKind: 'dreamer', actorHarness: 'agy' },
    })
    const propDismissTarget = seed.writeMemory({
      projectId,
      category: 'ARCHITECTURE',
      content: 'Approved architecture note for proposal dismiss.',
      importance: 85,
      sourceKind: 'user',
    }).memory
    seed.proposeMemoryChange({
      id: propDismissTarget.id,
      projectId,
      op: 'archive',
      reason: 'suspected unused module',
      actor: { actorKind: 'dreamer', actorHarness: 'agy' },
    })
    seed.dispose()

    // 2. memory list --approval pending|approved|demoted|all (+ exit 2 on invalid value)
    const badApproval = runBuiltCli(['--profile', profileDir, 'memory', 'list', '--cwd', workspaceDir, '--approval', 'bogus', '--json'])
    expect(badApproval.status).toBe(2)
    expect((JSON.parse(badApproval.stdout) as { error: { code: string } }).error.code).toBe('INVALID_ARGUMENT')

    const listPending = runBuiltCli(['--profile', profileDir, 'memory', 'list', '--cwd', workspaceDir, '--approval', 'pending', '--json'])
    expect(listPending.status).toBe(0)
    const pendingIds = (JSON.parse(listPending.stdout) as { data: { memories: Array<{ id: number }> } }).data.memories.map(m => m.id)
    expect(pendingIds).toEqual(expect.arrayContaining([aiPendingA.id, aiPendingB.id, aiPendingC.id]))
    expect(pendingIds).not.toContain(humanMemId)

    const listApproved = runBuiltCli(['--profile', profileDir, 'memory', 'list', '--cwd', workspaceDir, '--approval', 'approved', '--json'])
    expect(listApproved.status).toBe(0)
    const approvedIds = (JSON.parse(listApproved.stdout) as { data: { memories: Array<{ id: number }> } }).data.memories.map(m => m.id)
    expect(approvedIds).toContain(humanMemId)
    expect(approvedIds).not.toContain(aiPendingA.id)

    // 3. review list (all / pending / proposals + human output + exit 2 on invalid bucket/limit)
    const revListAll = runBuiltCli(['--profile', profileDir, 'review', 'list', '--bucket', 'all', '--json'])
    expect(revListAll.status).toBe(0)
    const revAllData = (JSON.parse(revListAll.stdout) as {
      ok: boolean
      data: { counts: { all: number; pending: number; proposals: number }; items: Array<{ memory: { id: number } }> }
    }).data
    expect(revAllData.counts.pending).toBe(3)
    expect(revAllData.counts.proposals).toBe(2)
    expect(revAllData.counts.all).toBe(5)

    const revListHuman = runBuiltCli(['--profile', profileDir, 'review', 'list', '--bucket', 'proposals'])
    expect(revListHuman.status).toBe(0)
    expect(revListHuman.stdout).toContain('Review queue')
    expect(revListHuman.stdout).toContain('proposal(update)')

    const badBucket = runBuiltCli(['--profile', profileDir, 'review', 'list', '--bucket', 'invalid', '--json'])
    expect(badBucket.status).toBe(2)
    const badLimit = runBuiltCli(['--profile', profileDir, 'review', 'list', '--limit', '0', '--json'])
    expect(badLimit.status).toBe(2)

    // 4. review baseline excludes pending AI memories and includes approved memories
    const baseBefore = runBuiltCli(['--profile', profileDir, 'review', 'baseline', '--cwd', workspaceDir, '--json'])
    expect(baseBefore.status).toBe(0)
    const baseBeforeIds = (JSON.parse(baseBefore.stdout) as {
      data: { projectMemories: Array<{ memory: { id: number } }> }
    }).data.projectMemories.map(item => item.memory.id)
    expect(baseBeforeIds).toContain(humanMemId)
    expect(baseBeforeIds).not.toContain(aiPendingA.id)

    const baseHuman = runBuiltCli(['--profile', profileDir, 'review', 'baseline', '--project', projectId])
    expect(baseHuman.status).toBe(0)
    expect(baseHuman.stdout).toContain('Baseline preview for')

    // 5. review approve (--dry-run, real approve, usage exit 2, NOT_FOUND exit 1)
    expect(runBuiltCli(['--profile', profileDir, 'review', 'approve', '--json']).status).toBe(2)
    expect(runBuiltCli(['--profile', profileDir, 'review', 'approve', 'not-an-id', '--json']).status).toBe(2)
    expect(runBuiltCli(['--profile', profileDir, 'review', 'approve', '999999', '--json']).status).toBe(1)

    const dryApprove = runBuiltCli(['--profile', profileDir, 'review', 'approve', String(aiPendingA.id), '--dry-run', '--json'])
    expect(dryApprove.status).toBe(0)
    expect((JSON.parse(dryApprove.stdout) as { data: { dryRun: boolean; count: number } }).data.dryRun).toBe(true)

    const realApprove = runBuiltCli(['--profile', profileDir, 'review', 'approve', String(aiPendingA.id), '--json'])
    expect(realApprove.status).toBe(0)
    expect((JSON.parse(realApprove.stdout) as { data: { memory: { approvalState: string } } }).data.memory.approvalState).toBe('approved')

    const baseAfterApprove = runBuiltCli(['--profile', profileDir, 'review', 'baseline', '--project', projectId, '--json'])
    const baseAfterIds = (JSON.parse(baseAfterApprove.stdout) as {
      data: { projectMemories: Array<{ memory: { id: number } }> }
    }).data.projectMemories.map(item => item.memory.id)
    expect(baseAfterIds).toContain(aiPendingA.id)

    // 6. review demote (--dry-run + real demote -> approvalState="demoted")
    const dryDemote = runBuiltCli(['--profile', profileDir, 'review', 'demote', String(aiPendingB.id), '--dry-run', '--json'])
    expect(dryDemote.status).toBe(0)
    expect((JSON.parse(dryDemote.stdout) as { data: { dryRun: boolean } }).data.dryRun).toBe(true)

    const realDemote = runBuiltCli(['--profile', profileDir, 'review', 'demote', String(aiPendingB.id), '--json'])
    expect(realDemote.status).toBe(0)
    expect((JSON.parse(realDemote.stdout) as { data: { memory: { approvalState: string } } }).data.memory.approvalState).toBe('demoted')

    const listDemoted = runBuiltCli(['--profile', profileDir, 'memory', 'list', '--project', projectId, '--approval', 'demoted', '--json'])
    expect((JSON.parse(listDemoted.stdout) as { data: { memories: Array<{ id: number }> } }).data.memories.map(m => m.id)).toContain(aiPendingB.id)

    // 7. review reject (--dry-run + real reject with --reason -> archives + creates suppression)
    const dryReject = runBuiltCli([
      '--profile', profileDir,
      'review', 'reject', String(aiPendingC.id),
      '--reason', 'not durable policy',
      '--dry-run',
      '--json',
    ])
    expect(dryReject.status).toBe(0)
    expect((JSON.parse(dryReject.stdout) as { data: { dryRun: boolean } }).data.dryRun).toBe(true)

    const realReject = runBuiltCli([
      '--profile', profileDir,
      'review', 'reject', String(aiPendingC.id),
      '--reason', 'not durable policy',
      '--json',
    ])
    expect(realReject.status).toBe(0)
    expect((JSON.parse(realReject.stdout) as { data: { memory: { status: string } } }).data.memory.status).toBe('archived')

    // 8. review proposal accept|dismiss (--dry-run, real, CONFLICT exit 1, bad subcommand exit 2)
    expect(runBuiltCli(['--profile', profileDir, 'review', 'proposal', 'bogus', String(propAcceptTarget.id), '--json']).status).toBe(2)
    expect(runBuiltCli(['--profile', profileDir, 'review', 'proposal', 'accept', 'abc', '--json']).status).toBe(2)

    const dryAcceptProp = runBuiltCli(['--profile', profileDir, 'review', 'proposal', 'accept', String(propAcceptTarget.id), '--dry-run', '--json'])
    expect(dryAcceptProp.status).toBe(0)
    expect((JSON.parse(dryAcceptProp.stdout) as { data: { dryRun: boolean; proposalOp: string } }).data.proposalOp).toBe('update')

    const acceptProp = runBuiltCli(['--profile', profileDir, 'review', 'proposal', 'accept', String(propAcceptTarget.id), '--json'])
    expect(acceptProp.status).toBe(0)
    expect((JSON.parse(acceptProp.stdout) as { data: { memory: { content: string; proposalOp: string | null } } }).data.memory.content).toContain('Refined architecture note')
    expect((JSON.parse(acceptProp.stdout) as { data: { memory: { proposalOp: string | null } } }).data.memory.proposalOp).toBeNull()

    // Re-accepting after cleared proposal -> exit code 1 CONFLICT
    const acceptAgain = runBuiltCli(['--profile', profileDir, 'review', 'proposal', 'accept', String(propAcceptTarget.id), '--json'])
    expect(acceptAgain.status).toBe(1)

    const dismissProp = runBuiltCli(['--profile', profileDir, 'review', 'proposal', 'dismiss', String(propDismissTarget.id), '--json'])
    expect(dismissProp.status).toBe(0)
    const dismissedMem = (JSON.parse(dismissProp.stdout) as { data: { memory: { status: string; proposalOp: string | null } } }).data.memory
    expect(dismissedMem.status).toBe('active')
    expect(dismissedMem.proposalOp).toBeNull()

    // 9. review suppressions list|remove (--dry-run, real remove, NOT_FOUND exit 1, bad action exit 2)
    expect(runBuiltCli(['--profile', profileDir, 'review', 'suppressions', 'bogus', '--json']).status).toBe(2)
    expect(runBuiltCli(['--profile', profileDir, 'review', 'suppressions', 'remove', '--json']).status).toBe(2)

    const supList = runBuiltCli(['--profile', profileDir, 'review', 'suppressions', 'list', '--project', projectId, '--json'])
    expect(supList.status).toBe(0)
    const supData = (JSON.parse(supList.stdout) as {
      data: { count: number; suppressions: Array<{ id: number; reason: string | null }> }
    }).data
    expect(supData.count).toBe(1)
    expect(supData.suppressions[0]?.reason).toBe('not durable policy')
    const supId = supData.suppressions[0]!.id

    const dryRemoveSup = runBuiltCli(['--profile', profileDir, 'review', 'suppressions', 'remove', String(supId), '--dry-run', '--json'])
    expect(dryRemoveSup.status).toBe(0)
    expect((JSON.parse(dryRemoveSup.stdout) as { data: { dryRun: boolean } }).data.dryRun).toBe(true)

    const removeSup = runBuiltCli(['--profile', profileDir, 'review', 'suppressions', 'remove', String(supId), '--json'])
    expect(removeSup.status).toBe(0)
    expect((JSON.parse(removeSup.stdout) as { data: { removed: boolean; id: number } }).data.removed).toBe(true)

    const removeAgain = runBuiltCli(['--profile', profileDir, 'review', 'suppressions', 'remove', String(supId), '--json'])
    expect(removeAgain.status).toBe(1)
    expect((JSON.parse(removeAgain.stdout) as { error: { code: string } }).error.code).toBe('NOT_FOUND')

    // 10. Verify active daemon HTTP RPC routing for CLI review commands
    const daemonEngine = new MemoryEngine({ dbPath }, { defaultHarness: 'cli' })
    const daemonServer = new DaemonServer({
      engine: daemonEngine,
      host: '127.0.0.1',
      port: 0,
      tokenPath: join(profileDir, 'daemon.token'),
      env: { ...process.env, MAGIC_MEMORY_PROFILE: profileDir, MAGIC_MEMORY_HOME: profileDir },
    })
    const addr = await daemonServer.start()
    disposers.push(async () => {
      await daemonServer.stop()
      daemonEngine.dispose()
    })
    writeFileSync(
      join(profileDir, 'daemon.json'),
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

    const daemonPending = daemonEngine.writeMemory({
      projectId,
      category: 'PROJECT_RULES',
      content: 'Pending rule approved through active daemon HTTP RPC.',
      importance: 88,
      sourceKind: 'agent',
    }).memory

    const viaDaemonList = runBuiltCli(['--profile', profileDir, 'review', 'list', '--bucket', 'pending', '--json'])
    expect(viaDaemonList.status).toBe(0)
    expect((JSON.parse(viaDaemonList.stdout) as { data: { items: Array<{ memory: { id: number } }> } }).data.items.some(i => i.memory.id === daemonPending.id)).toBe(true)

    const viaDaemonApprove = runBuiltCli(['--profile', profileDir, 'review', 'approve', String(daemonPending.id), '--json'])
    expect(viaDaemonApprove.status).toBe(0)
    expect((JSON.parse(viaDaemonApprove.stdout) as { data: { memory: { approvalState: string } } }).data.memory.approvalState).toBe('approved')
    expect(daemonEngine.getMemory(daemonPending.id)?.approvalState).toBe('approved')
  })

  it('supports `magic-memory ui` with offline exit code 1, live temp-profile discovery, --print-url auth, and zero token leaks in --json or JSONL logs', async () => {
    expect(existsSync(CLI_BUNDLE), 'dist/cli.mjs must be built before running contract tests').toBe(true)

    // 1. Help outputs document `ui` and OS browser launch commands match darwin/win32/linux contracts
    expect(buildBrowserLaunchCommand('http://127.0.0.1:19456/?token=abc', 'darwin')).toEqual({
      command: 'open',
      args: ['http://127.0.0.1:19456/?token=abc'],
    })
    expect(buildBrowserLaunchCommand('http://127.0.0.1:19456/?token=abc', 'win32')).toEqual({
      command: 'cmd',
      args: ['/c', 'start', '', 'http://127.0.0.1:19456/?token=abc'],
    })
    expect(buildBrowserLaunchCommand('http://127.0.0.1:19456/?token=abc', 'linux')).toEqual({
      command: 'xdg-open',
      args: ['http://127.0.0.1:19456/?token=abc'],
    })

    const helpJsonRes = runBuiltCli(['help', '--json'])
    expect(helpJsonRes.status).toBe(0)
    const helpCommands = (JSON.parse(helpJsonRes.stdout) as { ok: boolean; data: { commands: string[] } }).data.commands
    expect(helpCommands).toContain('ui')

    const helpTextRes = runBuiltCli(['--help'])
    expect(helpTextRes.status).toBe(0)
    expect(helpTextRes.stdout).toContain('magic-memory ui')

    // 2. Usage validation returns exit code 2
    const offlineProfileDir = makeTempDir('mm-ui-offline-')
    const badPortRes = runBuiltCli(['--profile', offlineProfileDir, 'ui', '--port', '0', '--no-open', '--json'])
    expect(badPortRes.status).toBe(2)
    expect((JSON.parse(badPortRes.stdout) as { ok: boolean; error: { code: string } }).error.code).toBe('INVALID_ARGUMENT')

    const badHostRes = runBuiltCli(['--profile', offlineProfileDir, 'ui', '--host', 'example.com', '--no-open', '--json'])
    expect(badHostRes.status).toBe(2)
    expect((JSON.parse(badHostRes.stdout) as { ok: boolean; error: { code: string } }).error.code).toBe('INVALID_ARGUMENT')

    // 3. Offline isolated profile returns exit code 1 with actionable hint (never probes default live daemon)
    const offlineJsonRes = runBuiltCli(['--profile', offlineProfileDir, 'ui', '--no-open', '--json'])
    expect(offlineJsonRes.status).toBe(1)
    const offlineEnv = JSON.parse(offlineJsonRes.stdout) as {
      ok: boolean
      error: { code: string; message: string; hint: string }
    }
    expect(offlineEnv.ok).toBe(false)
    expect(offlineEnv.error.code).toBe('DAEMON_UNAVAILABLE')
    expect(offlineEnv.error.hint).toContain('magic-memory daemon start')
    expect(offlineEnv.error.hint).toContain('LaunchAgent')

    const offlineHumanRes = runBuiltCli(['--profile', offlineProfileDir, 'ui', '--no-open'])
    expect(offlineHumanRes.status).toBe(1)
    expect(offlineHumanRes.stdout).toBe('')
    expect(offlineHumanRes.stderr).toContain('error [DAEMON_UNAVAILABLE]:')
    expect(offlineHumanRes.stderr).toContain('magic-memory daemon start')

    // 4. Live temp-profile daemon discovery via daemon.json + daemon.token
    const profileDir = makeTempDir('mm-ui-live-')
    const dbPath = join(profileDir, 'memory.db')
    const tokenPath = join(profileDir, 'daemon.token')
    const statePath = join(profileDir, 'daemon.json')

    const engine = new MemoryEngine({ dbPath }, { defaultHarness: 'cli' })
    const daemonServer = new DaemonServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      tokenPath,
      env: { ...process.env, MAGIC_MEMORY_PROFILE: profileDir, MAGIC_MEMORY_HOME: profileDir },
    })
    const addr = await daemonServer.start()
    disposers.push(async () => {
      await daemonServer.stop()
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

    const rawToken = readFileSync(tokenPath, 'utf8').trim()
    expect(rawToken.length).toBeGreaterThanOrEqual(32)
    const expectedConsoleUrl = `${addr.url}/`

    // 4a. `ui --no-open --json` succeeds without exposing raw token
    const uiJsonRes = await runBuiltCliAsync(['--profile', profileDir, 'ui', '--no-open', '--json'])
    expect(uiJsonRes.status).toBe(0)
    expect(uiJsonRes.stderr).toBe('')
    expect(uiJsonRes.stdout).not.toContain(rawToken)
    const uiEnv = JSON.parse(uiJsonRes.stdout) as {
      ok: boolean
      data: {
        url: string
        opened: boolean
        daemonRunning: boolean
        pid: number | null
        tokenConfigured: boolean
      }
    }
    expect(uiEnv).toEqual({
      ok: true,
      data: {
        url: expectedConsoleUrl,
        opened: false,
        daemonRunning: true,
        pid: process.pid,
        tokenConfigured: true,
      },
    })

    // 4b. `--print-url --json` STILL never exposes raw token in JSON output
    const uiPrintJsonRes = await runBuiltCliAsync(['--profile', profileDir, 'ui', '--no-open', '--print-url', '--json'])
    expect(uiPrintJsonRes.status).toBe(0)
    expect(uiPrintJsonRes.stdout).not.toContain(rawToken)

    // 4c. Default non-JSON `--no-open` prints clean URL without raw token
    const uiHumanRes = await runBuiltCliAsync(['--profile', profileDir, 'ui', '--no-open'])
    expect(uiHumanRes.status).toBe(0)
    expect(uiHumanRes.stdout).toContain(expectedConsoleUrl)
    expect(uiHumanRes.stdout).not.toContain(rawToken)

    // 4d. Explicit `--print-url` (non-JSON) prints authenticated URL that actually authenticates GET /
    const uiPrintUrlRes = await runBuiltCliAsync(['--profile', profileDir, 'ui', '--no-open', '--print-url'])
    expect(uiPrintUrlRes.status).toBe(0)
    const printedUrl = uiPrintUrlRes.stdout.trim()
    expect(printedUrl).toBe(`${expectedConsoleUrl}?token=${encodeURIComponent(rawToken)}`)
    const authResp = await fetch(printedUrl)
    expect(authResp.status).toBe(200)
    expect(authResp.headers.get('set-cookie')).toContain('mm_ui_session=')

    // 4e. JSONL logs exist and NEVER contain raw token or `?token=`
    const logsDir = join(profileDir, 'logs')
    expect(existsSync(logsDir)).toBe(true)
    const logFiles = readdirSync(logsDir).filter(f => /^app\.jsonl\.\d{4}-\d{2}-\d{2}$/.test(f))
    expect(logFiles.length).toBeGreaterThanOrEqual(1)
    for (const file of logFiles) {
      const content = readFileSync(join(logsDir, file), 'utf8')
      expect(content, `log file ${file} must never leak raw daemon token`).not.toContain(rawToken)
      expect(content, `log file ${file} must never log ?token= query string`).not.toContain('?token=')
    }

    // 5. Explicit --host/--port works without daemon.json, and reflects missing daemon.token via tokenConfigured=false
    rmSync(statePath, { force: true })
    const explicitRes = await runBuiltCliAsync([
      '--profile', profileDir,
      'ui',
      '--host', addr.host,
      '--port', String(addr.port),
      '--no-open',
      '--json',
    ])
    expect(explicitRes.status).toBe(0)
    expect(explicitRes.stdout).not.toContain(rawToken)
    expect((JSON.parse(explicitRes.stdout) as { data: { url: string; tokenConfigured: boolean } }).data).toMatchObject({
      url: expectedConsoleUrl,
      tokenConfigured: true,
    })

    rmSync(tokenPath, { force: true })
    const noTokenRes = await runBuiltCliAsync([
      '--profile', profileDir,
      'ui',
      '--host', addr.host,
      '--port', String(addr.port),
      '--no-open',
      '--json',
    ])
    expect(noTokenRes.status).toBe(0)
    expect((JSON.parse(noTokenRes.stdout) as { data: { url: string; tokenConfigured: boolean; pid: number | null } }).data).toMatchObject({
      url: expectedConsoleUrl,
      tokenConfigured: false,
      pid: null,
    })
  })
})
