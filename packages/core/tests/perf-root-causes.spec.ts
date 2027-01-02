import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryEngine } from '../src/engine/memory-engine.js'
import { handleAgyHookEvent } from '../src/hooks/agy-hook-handler.js'
import { providerModelKey, serializeVector, type FetchLike } from '../src/search/embedding.js'
import { LATEST_SUPPORTED_VERSION } from '../src/storage/migrations.js'
import { DEFAULT_MAX_SNAPSHOTS } from '../src/storage/snapshots.js'
import { PROCESSED_PROMPT_PREVIEW_CHARS } from '../src/storage/turn-queue.js'

const tempDirs: string[] = []
const engines: MemoryEngine[] = []

function makeTempDir(prefix = 'mm-perf-rc-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeEngine(
  config: ConstructorParameters<typeof MemoryEngine>[0] = { dbPath: ':memory:' },
  deps: ConstructorParameters<typeof MemoryEngine>[1] = {},
): MemoryEngine {
  const engine = new MemoryEngine(config, deps)
  engines.push(engine)
  return engine
}

afterEach(() => {
  while (engines.length > 0) {
    try { engines.pop()!.dispose() } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('P0 root-cause performance fixes (v8 migration, slab reuse, covering index, async snapshots, SIMD dedup)', () => {
  it('migrates a populated v7 database to v8, narrows trg_memories_rev_upd, adds covering fp index, drops dead FTS tables, and compacts processed turns', () => {
    const dir = makeTempDir('mm-v7-v8-')
    const dbPath = join(dir, 'v7.db')
    const now = Date.now()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE schema_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE projects (project_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, canonical_root TEXT NOT NULL, last_active_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, category TEXT NOT NULL, content TEXT NOT NULL,
        content_hash TEXT NOT NULL, search_tokens TEXT NOT NULL, importance INTEGER NOT NULL DEFAULT 50,
        scope TEXT NOT NULL DEFAULT 'project', status TEXT NOT NULL DEFAULT 'active', source_kind TEXT NOT NULL DEFAULT 'agent',
        source_session_id TEXT, source_harness TEXT NOT NULL DEFAULT 'dsh', backing_files_json TEXT NOT NULL DEFAULT '[]',
        mapping_origin TEXT NOT NULL DEFAULT 'unmapped', verification_state TEXT NOT NULL DEFAULT 'unverified',
        last_verified_at INTEGER, retrieval_count INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        superseded_by_id INTEGER, conflict_with_id INTEGER, conflict_reason TEXT,
        approval_state TEXT NOT NULL DEFAULT 'pending', approved_at INTEGER, approved_by TEXT,
        proposal_op TEXT, proposal_content TEXT, proposal_reason TEXT, proposal_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE memory_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id INTEGER NOT NULL, project_id TEXT NOT NULL, version INTEGER NOT NULL,
        op TEXT NOT NULL, prev_content TEXT, next_content TEXT, prev_category TEXT, next_category TEXT, prev_importance INTEGER,
        next_importance INTEGER, prev_pinned INTEGER, next_pinned INTEGER, prev_status TEXT, next_status TEXT,
        actor_kind TEXT NOT NULL DEFAULT 'agent', actor_harness TEXT NOT NULL DEFAULT 'unknown', actor_model TEXT,
        session_id TEXT, dream_run_id INTEGER, source_ids_json TEXT NOT NULL DEFAULT '[]', reason TEXT, created_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE memory_fts USING fts5(search_tokens, category UNINDEXED, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE session_episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL, source_harness TEXT NOT NULL DEFAULT 'dsh',
        status TEXT NOT NULL DEFAULT 'active', start_seq INTEGER NOT NULL, end_seq INTEGER NOT NULL, episode_type TEXT NOT NULL DEFAULT 'work',
        importance INTEGER NOT NULL DEFAULT 50, title TEXT NOT NULL, summary TEXT NOT NULL, key_decisions_json TEXT NOT NULL DEFAULT '[]',
        search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE episode_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE session_highlights (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, project_id TEXT NOT NULL, source_harness TEXT NOT NULL DEFAULT 'dsh',
        seq INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, search_tokens TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(session_id, seq)
      );
      CREATE VIRTUAL TABLE session_highlights_fts USING fts5(search_tokens, project_id UNINDEXED, tokenize = 'unicode61');
      CREATE TABLE memory_embeddings (
        target_kind TEXT NOT NULL, target_id INTEGER NOT NULL, provider_model TEXT NOT NULL, content_hash TEXT NOT NULL,
        dims INTEGER NOT NULL, vector_blob BLOB NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (target_kind, target_id)
      );
      CREATE INDEX idx_embeddings_model ON memory_embeddings(provider_model);
      CREATE TABLE vector_index_jobs (
        target_kind TEXT NOT NULL, target_id INTEGER NOT NULL, op TEXT NOT NULL DEFAULT 'upsert', content_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL,
        last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (target_kind, target_id)
      );
      CREATE TABLE session_memory_state (
        session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, source_harness TEXT NOT NULL DEFAULT 'dsh', is_subagent INTEGER NOT NULL DEFAULT 0,
        baseline_injected_at INTEGER, baseline_max_memory_id INTEGER NOT NULL DEFAULT 0, injected_memory_ids_json TEXT NOT NULL DEFAULT '[]',
        hinted_keys_json TEXT NOT NULL DEFAULT '[]', last_compaction_seq INTEGER NOT NULL DEFAULT -1, last_extracted_seq INTEGER NOT NULL DEFAULT -1,
        last_user_input_hash TEXT, last_transcript_line INTEGER NOT NULL DEFAULT 0, total_steps INTEGER NOT NULL DEFAULT 0,
        defer_steps INTEGER NOT NULL DEFAULT 0, reanchor_count INTEGER NOT NULL DEFAULT 0, auto_search_hits INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      );
      CREATE TABLE turn_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, content_hash TEXT NOT NULL UNIQUE, source_harness TEXT NOT NULL, project_id TEXT NOT NULL,
        session_id TEXT NOT NULL, event_id TEXT, user_prompt TEXT NOT NULL, assistant_response TEXT NOT NULL, tool_summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending', batch_id TEXT, lease_token TEXT, lease_expires_at INTEGER, attempt_count INTEGER NOT NULL DEFAULT 0,
        error TEXT, extracted_summary TEXT, created_at INTEGER NOT NULL, processed_at INTEGER
      );
      CREATE TABLE leases (lease_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, owner_pid INTEGER NOT NULL, expires_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL);
      CREATE TABLE dream_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, task_name TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL,
        summary TEXT NOT NULL, items_processed INTEGER NOT NULL DEFAULT 0, mutations_applied INTEGER NOT NULL DEFAULT 0, model_used TEXT,
        failure_class TEXT, error_message TEXT, duration_ms INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL
      );
      CREATE TABLE dream_task_schedule (
        project_id TEXT NOT NULL, task_name TEXT NOT NULL, last_run_at INTEGER, next_due_at INTEGER, consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_status TEXT NOT NULL DEFAULT 'never', last_error TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, task_name)
      );
      CREATE TABLE plugin_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE db_runtime_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE memory_tombstones (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, category TEXT NOT NULL, content_hash TEXT NOT NULL,
        content_preview TEXT NOT NULL, reason TEXT, rejection_kind TEXT NOT NULL DEFAULT 'archive',
        search_tokens TEXT NOT NULL DEFAULT '', embedding BLOB, created_at INTEGER NOT NULL,
        UNIQUE(project_id, category, content_hash)
      );
      CREATE TRIGGER trg_memories_rev_upd AFTER UPDATE ON memories
      BEGIN
        UPDATE db_runtime_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'data_revision';
      END;
    `)
    raw.prepare('INSERT INTO schema_meta VALUES (1, 7, ?)').run(now)
    raw.prepare("INSERT INTO db_runtime_meta VALUES ('data_revision', '10', ?), ('db_epoch', 'v7-epoch', ?)").run(now, now)
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('__global__', 'Global', '', now, now)
    raw.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?)').run('p-v7', 'V7Repo', '/v7', now, now)
    raw.prepare(
      `INSERT INTO memories (project_id, category, content, content_hash, search_tokens, importance, scope, status, source_kind, approval_state, created_at, updated_at)
       VALUES ('p-v7', 'ARCHITECTURE', 'Existing v7 architecture rule survives upgrade cleanly.', 'v7-h1', 'existing v7 architecture rule survives upgrade cleanly', 80, 'project', 'active', 'user', 'approved', ?, ?)`,
    ).run(now, now)
    raw.prepare("INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (1, 'existing v7 architecture rule', 'ARCHITECTURE', 'p-v7')").run()
    raw.prepare(
      `INSERT INTO turn_queue (content_hash, source_harness, project_id, session_id, user_prompt, assistant_response, tool_summary, status, extracted_summary, created_at, processed_at)
       VALUES ('th-1', 'agy', 'p-v7', 's1', ?, ?, ?, 'processed', 'Summary kept', ?, ?)`,
    ).run('P'.repeat(1000), 'R'.repeat(4000), 'T'.repeat(500), now - 1000, now)
    raw.prepare(
      'INSERT INTO memory_embeddings VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('memory', 1, 'gemini:gemini-embedding-2', 'v7-h1', 4, serializeVector(new Float32Array([1, 0, 0, 0])), now)
    raw.close()

    const engine = makeEngine({ dbPath })
    expect(engine.storage.schemaVersion).toBe(LATEST_SUPPORTED_VERSION)
    expect(engine.storage.schemaVersion).toBe(8)

    // Dead FTS tables are gone and covering index exists
    const tables = engine.storage.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map(r => String(r['name']))
    expect(tables).not.toContain('memory_fts')
    expect(tables).not.toContain('episode_fts')

    const planRows = engine.storage.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT COUNT(*), MAX(updated_at), SUM(target_id) FROM memory_embeddings WHERE target_kind = 'memory' AND provider_model = ?",
      )
      .all('gemini:gemini-embedding-2') as Array<{ detail?: string }>
    expect(planRows.some(r => String(r.detail ?? '').includes('COVERING INDEX idx_embeddings_kind_model_fp'))).toBe(true)

    // retrieval_count updates MUST NOT bump data_revision or memories_rev
    const revBefore = engine.storage.getRevisionSnapshot()
    engine.storage.db.prepare('UPDATE memories SET retrieval_count = retrieval_count + 1 WHERE id = 1').run()
    const revAfter = engine.storage.getRevisionSnapshot()
    expect(revAfter.dataRevision).toBe(revBefore.dataRevision)
    expect(revAfter.memoriesRevision).toBe(revBefore.memoriesRevision)

    // Processed turn_queue payload compacted during migration
    const turnRow = engine.storage.db
      .prepare('SELECT user_prompt, assistant_response, tool_summary, extracted_summary FROM turn_queue WHERE content_hash = ?')
      .get('th-1') as { user_prompt: string; assistant_response: string; tool_summary: string; extracted_summary: string }
    expect(turnRow.user_prompt.length).toBe(PROCESSED_PROMPT_PREVIEW_CHARS)
    expect(turnRow.assistant_response).toBe('')
    expect(turnRow.tool_summary).toBe('')
    expect(turnRow.extracted_summary).toBe('Summary kept')

    expect(engine.runDoctor().ok).toBe(true)
  })

  it('keeps vector slabs warm across recordRetrieval searches and non-embedding memory edits via fingerprint match', async () => {
    const embCfg = {
      provider: 'gemini' as const,
      endpoint: 'http://mock.local',
      model: 'gemini-embedding-2',
      apiKey: 'k',
      apiKeyEnv: 'GEMINI_API_KEY',
      timeoutMs: 3000,
    }
    const mockFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ embedding: { values: [1, 0, 0, 0] } }),
      text: async () => '',
    })

    const engine = makeEngine({ dbPath: ':memory:', embedding: embCfg }, { fetchImpl: mockFetch })
    const pid = 'p-slab-reuse'
    engine.upsertProject(pid, 'SlabRepo', '/slab')
    const m1 = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'WASM SIMD slab stays cached across retrieval_count updates and metadata edits.',
      importance: 80,
    }).memory
    const ep1 = engine.recordEpisode({
      sessionId: 's-1',
      projectId: pid,
      startSeq: 1,
      endSeq: 2,
      title: 'Slab caching test',
      summary: 'Verified WASM vector slab stays cached when retrieval_count increments.',
    })

    const modelKey = providerModelKey(embCfg)
    await engine.flushPendingEmbeddings()
    engine.embeddings.saveEmbeddingIfHashMatches('memory', m1.id, m1.contentHash, embCfg, new Float32Array([1, 0, 0, 0]))
    const epJobHash = String(
      (engine.storage.db.prepare("SELECT content_hash FROM vector_index_jobs WHERE target_kind = 'episode' AND target_id = ?").get(ep1.id) as { content_hash: string } | undefined)?.content_hash
        ?? 'ep-hash',
    )
    engine.embeddings.saveEmbeddingIfHashMatches('episode', ep1.id, epJobHash, embCfg, new Float32Array([0.9, 0.1, 0, 0]))

    // First search builds slabs
    const revBefore = engine.storage.getDataRevision()
    const res1 = await engine.search({
      query: 'WASM SIMD slab cached',
      projectId: pid,
      sources: ['memory', 'episode'],
      recordRetrieval: true,
    })
    expect(res1.hits.some(h => h.source === 'memory' && h.id === m1.id)).toBe(true)
    expect(engine.getMemory(m1.id)?.retrievalCount).toBe(1)
    expect(engine.storage.getDataRevision()).toBe(revBefore)

    const memSlab1 = engine.embeddings.vectorIndex.getSlab('memory', modelKey, 4)
    const epSlab1 = engine.embeddings.vectorIndex.getSlab('episode', modelKey, 4)

    // Second search with recordRetrieval: true reuses exact same slabs with 0 rebuilds
    await engine.search({
      query: 'WASM SIMD slab cached',
      projectId: pid,
      sources: ['memory', 'episode'],
      recordRetrieval: true,
    })
    expect(engine.getMemory(m1.id)?.retrievalCount).toBe(2)
    expect(engine.storage.getDataRevision()).toBe(revBefore)
    expect(engine.embeddings.vectorIndex.getSlab('memory', modelKey, 4)).toBe(memSlab1)
    expect(engine.embeddings.vectorIndex.getSlab('episode', modelKey, 4)).toBe(epSlab1)

    // Non-embedding memory metadata edit bumps data_revision & memories_rev,
    // yet BOTH memory slab (fingerprint match) and episode slab (scoped stamp) are reused without rebuilding!
    engine.updateMemoryMetadata(m1.id, { importance: 95 })
    expect(engine.storage.getDataRevision()).toBeGreaterThan(revBefore)
    expect(engine.embeddings.vectorIndex.getSlab('memory', modelKey, 4)).toBe(memSlab1)
    expect(engine.embeddings.vectorIndex.getSlab('episode', modelKey, 4)).toBe(epSlab1)

    // Archiving an embedded memory invalidates fingerprint and rebuilds slab without it
    engine.archiveMemory(m1.id, pid, 'no longer needed')
    const memSlabAfterArchive = engine.embeddings.vectorIndex.getSlab('memory', modelKey, 4)
    expect(memSlabAfterArchive).not.toBe(memSlab1)
    expect(memSlabAfterArchive.count).toBe(0)
  })

  it('supports optional outputDimensionality cleanly without breaking mixed-dimension queries', async () => {
    const capturedBodies: Record<string, unknown>[] = []
    const mockFetch: FetchLike = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      capturedBodies.push(parsed)
      const dims = Number(parsed['outputDimensionality'] ?? parsed['dimensions'] ?? 8)
      const vec = Array.from({ length: dims }, (_, i) => (i === 0 ? 1 : 0))
      if (parsed['content']) {
        return { ok: true, status: 200, json: async () => ({ embedding: { values: vec } }), text: async () => '' }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ index: 0, embedding: vec }] }),
        text: async () => '',
      }
    }

    const engine = makeEngine({ dbPath: ':memory:' }, { fetchImpl: mockFetch })
    const gemini768 = {
      provider: 'gemini' as const,
      endpoint: 'https://generativelanguage.googleapis.com',
      model: 'gemini-embedding-2',
      apiKey: 'gem-k',
      apiKeyEnv: 'GEMINI_API_KEY',
      timeoutMs: 3000,
      outputDimensionality: 768,
    }
    const openai512 = {
      provider: 'openai-compatible' as const,
      endpoint: 'https://api.example.com/v1',
      model: 'text-embedding-3-small',
      apiKey: 'oa-k',
      apiKeyEnv: 'OPENAI_API_KEY',
      timeoutMs: 3000,
      outputDimensionality: 512,
    }

    expect(providerModelKey(gemini768)).toBe('gemini:gemini-embedding-2@768d')
    expect(providerModelKey({ ...gemini768, outputDimensionality: undefined })).toBe('gemini:gemini-embedding-2')

    const vGem = await engine.embeddings.embedItems([{ text: 'hello gemini' }], gemini768, { purpose: 'query' })
    expect(vGem?.[0]?.length).toBe(768)
    expect(capturedBodies[0]?.['outputDimensionality']).toBe(768)

    const vOa = await engine.embeddings.embedItems([{ text: 'hello openai' }], openai512, { purpose: 'query' })
    expect(vOa?.[0]?.length).toBe(512)
    expect(capturedBodies[1]?.['dimensions']).toBe(512)

    // Mixed-dimension rows stored under the same provider_model remain queryable per dimension
    const pid = 'p-mix'
    engine.upsertProject(pid, 'MixRepo', '/mix')
    const m3072 = engine.writeMemory({ projectId: pid, category: 'ARCHITECTURE', content: 'Legacy 3072-dim item.' }).memory
    const m768 = engine.writeMemory({ projectId: pid, category: 'ARCHITECTURE', content: 'Compact 768-dim item.' }).memory
    const sameModelCfg = { ...gemini768, outputDimensionality: undefined }
    const vec3072 = new Float32Array(3072)
    vec3072[0] = 1
    const vec768 = new Float32Array(768)
    vec768[0] = 1
    engine.embeddings.saveEmbeddingIfHashMatches('memory', m3072.id, m3072.contentHash, sameModelCfg, vec3072)
    engine.embeddings.saveEmbeddingIfHashMatches('memory', m768.id, m768.contentHash, sameModelCfg, vec768)

    const slab3072 = engine.embeddings.vectorIndex.getSlab('memory', 'gemini:gemini-embedding-2', 3072)
    const slab768 = engine.embeddings.vectorIndex.getSlab('memory', 'gemini:gemini-embedding-2', 768)
    expect(slab3072.count).toBe(1)
    expect(slab3072.dims).toBe(3072)
    expect(slab3072.idToSlot.has(m3072.id)).toBe(true)
    expect(slab768.count).toBe(1)
    expect(slab768.dims).toBe(768)
    expect(slab768.idToSlot.has(m768.id)).toBe(true)
  })

  it('offloads createSnapshotAsync to worker_threads and enforces default maxKeep=4', async () => {
    expect(DEFAULT_MAX_SNAPSHOTS).toBe(4)
    const dir = makeTempDir('mm-snap-async-')
    const dbPath = join(dir, 'memory.db')
    const engine = makeEngine({ dbPath })
    engine.upsertProject('p-s', 'SnapAsync', dir)
    engine.writeMemory({ projectId: 'p-s', category: 'PROJECT_RULES', content: 'Snapshots run off the main event loop.' })

    for (let i = 0; i < 6; i++) {
      const snap = await engine.snapshots.createSnapshotAsync(`run-${i}`)
      expect(snap.sizeBytes).toBeGreaterThan(0)
      expect(snap.schemaVersion).toBe(LATEST_SUPPORTED_VERSION)
    }
    expect(engine.snapshots.listSnapshots()).toHaveLength(DEFAULT_MAX_SNAPSHOTS)
  })

  it('reuses InMemoryVectorIndex in findNearDuplicate without calling loadEmbeddingsForKind', async () => {
    const embCfg = {
      provider: 'openai-compatible' as const,
      endpoint: 'http://mock.local/v1',
      model: 'emb-simd',
      apiKey: 'k',
      apiKeyEnv: 'OPENAI_API_KEY',
      timeoutMs: 3000,
    }
    const engine = makeEngine({ dbPath: ':memory:', embedding: embCfg })
    const pid = 'p-dedup-simd'
    engine.upsertProject(pid, 'DedupSimd', '/dedup')
    const m = engine.writeMemory({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Backend gateway proxies RPC messages over authenticated loopback HTTP.',
    }).memory
    const vec = new Float32Array([0.6, 0.8, 0, 0])
    engine.embeddings.saveEmbeddingIfHashMatches('memory', m.id, m.contentHash, embCfg, vec)

    const loadSpy = vi.spyOn(engine.embeddings, 'loadEmbeddingsForKind')
    const dup = await engine.findNearDuplicate({
      projectId: pid,
      category: 'ARCHITECTURE',
      content: 'Completely different wording expressing identical semantic vector.',
      candidateVector: new Float32Array([0.61, 0.79, 0.01, 0]),
    })
    expect(loadSpy).not.toHaveBeenCalled()
    expect(dup?.matchKind).toBe('semantic')
    expect(dup?.memory.id).toBe(m.id)
    expect(dup?.similarity).toBeGreaterThan(0.95)
  })

  it('skips SQLite hook_resp lookup on in-process tool-loop invocationNum advances while preserving cross-process replay', async () => {
    const dir = makeTempDir('mm-hook-zero-sql-')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const dbPath = join(dir, 'memory.db')
    const engine = makeEngine({ dbPath }, { defaultHarness: 'agy' })
    const proj = await engine.resolveAndRegisterProject(repo)
    engine.writeMemory({
      projectId: proj.projectId,
      category: 'CONFIG_VALUES',
      content: 'Internal telemetry collector listens on port 31999.',
      importance: 55,
    })
    await engine.updateSettings({
      autoSearch: { enabled: true, scoreThreshold: 0.3, maxHints: 3, minPromptChars: 8 },
    })

    const prompt = 'Which port does the internal telemetry collector listen on?'
    const now = 5_000_000
    await handleAgyHookEvent(
      { hookEventName: 'SessionStart', conversationId: 'conv-z1', cwd: repo, lastUserInput: prompt },
      { engine, now: () => now },
    )
    const first = await handleAgyHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv-z1', cwd: repo, lastUserInput: prompt, invocationNum: 0 },
      { engine, now: () => now },
    )
    expect(first.injectSteps).toHaveLength(1)

    const prepSpy = vi.spyOn(engine.storage, 'prepareCached')
    const step1 = await handleAgyHookEvent(
      { hookEventName: 'PreInvocation', conversationId: 'conv-z1', cwd: repo, lastUserInput: prompt, invocationNum: 1 },
      { engine, now: () => now + 1000 },
    )
    expect(step1).toEqual({})
    // Must NOT have queried db_runtime_meta for hook_resp on tool-loop invocationNum advance!
    const hookRespReads = prepSpy.mock.calls.filter(([sql]) => sql.includes('SELECT value FROM db_runtime_meta WHERE key = ?'))
    expect(hookRespReads).toHaveLength(0)
  })
})
