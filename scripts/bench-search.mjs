#!/usr/bin/env node
/**
 * Reproducible local latency & throughput benchmark for Magic Memory hot paths.
 *
 * Seeds an isolated temporary SQLite database matching production scale:
 * - 150 active + 150 archived memories across 3 projects + __global__
 * - 1,150 session episodes (1,300 total 3072-dim f32 vectors ~= 15.97 MB BLOBs)
 * - 2,000 session_highlights rows
 * - 500 processed turn_queue rows
 *
 * Never touches live ~/.magic-memory/memory.db or running daemons.
 * Usage: node scripts/bench-search.mjs [--json]
 */

import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  MemoryEngine,
  providerModelKey,
  serializeVector,
  tokenizeForSearch,
} from '../packages/core/dist/index.js'

const DIMS = 3072
const ACTIVE_MEMORIES = 150
const ARCHIVED_MEMORIES = 150
const EPISODES = 1150
const HIGHLIGHTS = 2000
const PROCESSED_TURNS = 500
const SEARCH_ITERS = 50
const EDIT_SLAB_ITERS = 20
const DEDUP_ITERS = 30

const JSON_OUT = process.argv.includes('--json')

function deterministicVector(seed, dims = DIMS) {
  const out = new Float32Array(dims)
  let x = (seed * 2654435761) >>> 0
  for (let i = 0; i < dims; i++) {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 3266489917) >>> 0
    out[i] = ((x & 0xffff) / 32768) - 1
  }
  return out
}

function stats(samples) {
  if (samples.length === 0) {
    return { p50: 0, p95: 0, p99: 0, mean: 0, max: 0, min: 0 }
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const at = pct => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * pct))]
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  return {
    p50: Number(at(0.5).toFixed(3)),
    p95: Number(at(0.95).toFixed(3)),
    p99: Number(at(0.99).toFixed(3)),
    mean: Number((sum / sorted.length).toFixed(3)),
    min: Number(sorted[0].toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
  }
}

const TOPICS = [
  'sqlite wal checkpoint mmap_size busy_timeout transaction isolation',
  'wasm simd f32x4 vector slab normalization dot product cosine similarity',
  'daemon http streamable mcp server sse revision broadcast bearer auth',
  'dreamer housekeep curate audit claim safety human approval gate',
  'launchagent tcc desktop permissions hook socket unix domain timeout',
]

function seedRealisticDb(engine, embCfg, modelKey) {
  const now = Date.now()
  const projects = ['git:alpha1111111111', 'git:beta2222222222', 'git:gamma3333333333']
  const categories = ['PROJECT_RULES', 'ARCHITECTURE', 'CONSTRAINTS', 'CONFIG_VALUES', 'NAMING']

  for (let p = 0; p < projects.length; p++) {
    engine.upsertProject(projects[p], `BenchRepo${p}`, `/tmp/bench-repo-${p}`)
  }

  const db = engine.storage.db
  const hasMemoryFts = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_fts'").get(),
  )
  const hasEpisodeFts = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'episode_fts'").get(),
  )

  const insMem = db.prepare(
    `INSERT INTO memories (
       project_id, category, content, content_hash, search_tokens, importance,
       scope, status, source_kind, source_harness, approval_state, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'project', ?, 'agent', 'agy', 'approved', ?, ?)`,
  )
  const insMemFts = hasMemoryFts
    ? db.prepare('INSERT INTO memory_fts (rowid, search_tokens, category, project_id) VALUES (?, ?, ?, ?)')
    : null
  const insEp = db.prepare(
    `INSERT INTO session_episodes (
       session_id, project_id, source_harness, status, start_seq, end_seq,
       episode_type, importance, title, summary, key_decisions_json, search_tokens, created_at
     ) VALUES (?, ?, 'agy', 'active', 1, 8, 'work', 65, ?, ?, '[]', ?, ?)`,
  )
  const insEpFts = hasEpisodeFts
    ? db.prepare('INSERT INTO episode_fts (rowid, search_tokens, project_id) VALUES (?, ?, ?)')
    : null
  const insHl = db.prepare(
    `INSERT INTO session_highlights (session_id, project_id, source_harness, seq, role, content, search_tokens, created_at)
     VALUES (?, ?, 'agy', ?, ?, ?, ?, ?)`,
  )
  const insHlFts = db.prepare(
    'INSERT INTO session_highlights_fts (rowid, search_tokens, project_id) VALUES (?, ?, ?)',
  )
  const insEmb = db.prepare(
    `INSERT INTO memory_embeddings (target_kind, target_id, provider_model, content_hash, dims, vector_blob, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  const insTurn = db.prepare(
    `INSERT INTO turn_queue (
       content_hash, source_harness, project_id, session_id, user_prompt,
       assistant_response, tool_summary, status, extracted_summary, created_at, processed_at
     ) VALUES (?, 'agy', ?, ?, ?, ?, ?, 'processed', 'Extracted summary', ?, ?)`,
  )

  const activeMemoryIds = []
  engine.storage.transaction(() => {
    for (let i = 0; i < ACTIVE_MEMORIES + ARCHIVED_MEMORIES; i++) {
      const pid = projects[i % projects.length]
      const cat = categories[i % categories.length]
      const topic = TOPICS[i % TOPICS.length]
      const status = i < ACTIVE_MEMORIES ? 'active' : 'archived'
      const content = `Benchmark rule #${i} for ${pid}: enforce ${topic} invariants across module_${i % 23}.`
      const tokens = tokenizeForSearch(content)
      const hash = `bench-mem-hash-${i}`
      const res = insMem.run(pid, cat, content, hash, tokens, 55 + (i % 40), status, now - i * 1000, now - i * 500)
      const id = Number(res.lastInsertRowid)
      if (status === 'active') {
        activeMemoryIds.push(id)
        if (insMemFts) insMemFts.run(id, tokens, cat, pid)
        const vec = deterministicVector(1000 + i)
        insEmb.run('memory', id, modelKey, hash, DIMS, serializeVector(vec), now - i * 100)
      }
    }

    for (let i = 0; i < EPISODES; i++) {
      const pid = projects[i % projects.length]
      const topic = TOPICS[i % TOPICS.length]
      const title = `Episode #${i}: tuned ${topic.split(' ')[0]} path`
      const summary = `Completed work item #${i} covering ${topic} with verified unit tests in worker_${i % 19}.`
      const tokens = tokenizeForSearch(`${title}\n${summary}`)
      const res = insEp.run(`sess-ep-${i % 120}`, pid, title, summary, tokens, now - i * 10_000)
      const id = Number(res.lastInsertRowid)
      if (insEpFts) insEpFts.run(id, tokens, pid)
      const vec = deterministicVector(50_000 + i)
      insEmb.run('episode', id, modelKey, `bench-ep-hash-${i}`, DIMS, serializeVector(vec), now - i * 100)
    }

    for (let i = 0; i < HIGHLIGHTS; i++) {
      const pid = projects[i % projects.length]
      const topic = TOPICS[i % TOPICS.length]
      const content = `Session highlight #${i} discussing ${topic} diagnostics and query behavior in detail.`.repeat(3)
      const tokens = tokenizeForSearch(content)
      const res = insHl.run(`sess-hl-${Math.floor(i / 20)}`, pid, i % 20, i % 2 === 0 ? 'user' : 'assistant', content, tokens, now - i * 5000)
      insHlFts.run(Number(res.lastInsertRowid), tokens, pid)
    }

    const fillerPrompt = 'User prompt context discussing system architecture and performance tuning. '.repeat(25)
    const fillerReply = 'Assistant detailed technical response explaining SQLite WAL and indexing behavior. '.repeat(35)
    for (let i = 0; i < PROCESSED_TURNS; i++) {
      const ts = now - (20 * 86_400_000) - i * 1000
      insTurn.run(
        `bench-turn-hash-${i}`,
        projects[i % projects.length],
        `sess-turn-${i % 50}`,
        `Turn ${i}: ${fillerPrompt}`,
        `Reply ${i}: ${fillerReply}`,
        `tool_call_${i}`,
        ts,
        ts + 1000,
      )
    }
  })

  return { projects, activeMemoryIds }
}

async function measureSnapshotLag(engine) {
  let maxLagMs = 0
  let ticks = 0
  let lastTick = performance.now()
  const probeIntervalMs = 5

  const timer = setInterval(() => {
    const now = performance.now()
    const lag = Math.max(0, (now - lastTick) - probeIntervalMs)
    if (lag > maxLagMs) maxLagMs = lag
    lastTick = now
    ticks += 1
  }, probeIntervalMs)

  // Give timer one tick to settle
  await new Promise(r => setTimeout(r, 15))
  lastTick = performance.now()
  const startedAt = performance.now()

  const hasAsync = typeof engine.snapshots.createSnapshotAsync === 'function'
  let snap
  if (hasAsync) {
    snap = await engine.snapshots.createSnapshotAsync('bench', 4)
  } else {
    snap = engine.snapshots.createSnapshot('bench', 4)
  }
  const durationMs = performance.now() - startedAt

  await new Promise(r => setTimeout(r, 15))
  clearInterval(timer)

  return {
    mode: hasAsync ? 'async-worker' : 'sync-main-thread',
    durationMs: Number(durationMs.toFixed(2)),
    maxEventLoopLagMs: Number(maxLagMs.toFixed(2)),
    probeTicksDuringSnap: ticks,
    snapshotBytes: snap.sizeBytes,
  }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'mm-bench-'))
  const dbPath = join(dir, 'memory.db')

  const embCfg = {
    provider: 'gemini',
    endpoint: 'http://bench-mock.local:8080',
    model: 'gemini-embedding-2',
    apiKey: 'bench-key',
    apiKeyEnv: 'GEMINI_API_KEY',
    timeoutMs: 5000,
  }
  const modelKey = providerModelKey(embCfg)

  const queryVecCache = new Map()
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    const text = body?.content?.parts?.[0]?.text ?? 'default'
    let arr = queryVecCache.get(text)
    if (!arr) {
      let seed = 7
      for (let i = 0; i < text.length; i++) seed = (seed * 31 + text.charCodeAt(i)) | 0
      arr = Array.from(deterministicVector(Math.abs(seed) + 1))
      queryVecCache.set(text, arr)
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ embedding: { values: arr } }),
      text: async () => '',
    }
  }

  const engine = new MemoryEngine(
    { dbPath, embedding: embCfg },
    { fetchImpl: mockFetch, defaultHarness: 'agy' },
  )

  try {
    const seedStart = performance.now()
    const { projects, activeMemoryIds } = seedRealisticDb(engine, embCfg, modelKey)
    const seedMs = performance.now() - seedStart
    const targetProject = projects[0]

    // Ensure WAL is checkpointed before measuring DB size so file size reflects real pages
    engine.storage.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const dbSizeBytes = statSync(dbPath).size

    // 1. Hot ctx_search / UnifiedSearchEngine.search with recordRetrieval: true
    const queries = [
      'sqlite wal checkpoint mmap_size transaction',
      'wasm simd vector slab cosine dot product',
      'daemon http mcp sse revision broadcast',
      'dreamer housekeep curate audit approval gate',
      'launchagent tcc permissions unix hook socket',
    ]

    const revBeforeSearch = engine.storage.getDataRevision()
    let prevMemSlab = null
    let prevEpSlab = null
    let coldSearchMs = 0
    const warmSearchLatencies = []
    let warmMemSlabRebuilds = 0
    let warmEpSlabRebuilds = 0
    let currentIter = 0

    // Spy on getSlab without triggering extra calls outside engine.search()
    const origGetSlab = engine.embeddings.vectorIndex.getSlab.bind(engine.embeddings.vectorIndex)
    engine.embeddings.vectorIndex.getSlab = (kind, key, ...rest) => {
      const slab = origGetSlab(kind, key, ...rest)
      if (kind === 'memory') {
        if (currentIter > 0 && prevMemSlab !== null && slab !== prevMemSlab) warmMemSlabRebuilds += 1
        prevMemSlab = slab
      } else if (kind === 'episode') {
        if (currentIter > 0 && prevEpSlab !== null && slab !== prevEpSlab) warmEpSlabRebuilds += 1
        prevEpSlab = slab
      }
      return slab
    }

    for (let i = 0; i < SEARCH_ITERS; i++) {
      currentIter = i
      const q = queries[i % queries.length]
      const t0 = performance.now()
      const res = await engine.search({
        query: q,
        projectId: targetProject,
        sources: ['memory', 'episode'],
        limit: 10,
        recordRetrieval: true,
      })
      const elapsed = performance.now() - t0
      if (res.hits.length === 0) throw new Error(`Expected hits for query "${q}"`)

      if (i === 0) {
        coldSearchMs = elapsed
      } else {
        warmSearchLatencies.push(elapsed)
      }
    }
    engine.embeddings.vectorIndex.getSlab = origGetSlab
    const revAfterSearch = engine.storage.getDataRevision()

    // 2. getSlab after non-embedding memory edit (tests fingerprint comparison + covering index!)
    const memEditSlabMs = []
    const epEditSlabMs = []
    let memEditRebuilds = 0
    let epEditRebuilds = 0
    let baseMemSlab = engine.embeddings.vectorIndex.getSlab('memory', modelKey)
    let baseEpSlab = engine.embeddings.vectorIndex.getSlab('episode', modelKey)
    const editMemId = activeMemoryIds[0]

    for (let i = 0; i < EDIT_SLAB_ITERS; i++) {
      engine.updateMemoryMetadata(editMemId, { importance: 60 + (i % 30) })
      const tM0 = performance.now()
      const nextMemSlab = engine.embeddings.vectorIndex.getSlab('memory', modelKey)
      memEditSlabMs.push(performance.now() - tM0)
      if (nextMemSlab !== baseMemSlab) memEditRebuilds += 1
      baseMemSlab = nextMemSlab

      const tE0 = performance.now()
      const nextEpSlab = engine.embeddings.vectorIndex.getSlab('episode', modelKey)
      epEditSlabMs.push(performance.now() - tE0)
      if (nextEpSlab !== baseEpSlab) epEditRebuilds += 1
      baseEpSlab = nextEpSlab
    }

    // 3. findNearDuplicate semantic dedup (passing candidateVector to isolate local vector scan)
    const dedupLatencies = []
    const probeVec = deterministicVector(1000) // matches memory #0 closely
    for (let i = 0; i < DEDUP_ITERS; i++) {
      const t0 = performance.now()
      const dup = await engine.findNearDuplicate({
        projectId: targetProject,
        category: 'PROJECT_RULES',
        content: `Distinct wording probe number ${i} checking semantic duplicate detection latency.`,
        candidateVector: probeVec,
      })
      dedupLatencies.push(performance.now() - t0)
      if (!dup || dup.matchKind !== 'semantic') {
        throw new Error(`Expected semantic near-duplicate hit, got ${JSON.stringify(dup)}`)
      }
    }

    // 4. Snapshot event loop lag
    const snapshot = await measureSnapshotLag(engine)

    const report = {
      corpus: {
        dims: DIMS,
        activeMemories: ACTIVE_MEMORIES,
        archivedMemories: ARCHIVED_MEMORIES,
        episodes: EPISODES,
        totalVectors: ACTIVE_MEMORIES + EPISODES,
        highlights: HIGHLIGHTS,
        processedTurns: PROCESSED_TURNS,
        seedMs: Number(seedMs.toFixed(1)),
        dbSizeBytes,
        dbSizeMiB: Number((dbSizeBytes / (1024 * 1024)).toFixed(2)),
      },
      searchWithRecordRetrieval: {
        iterations: SEARCH_ITERS,
        coldMs: Number(coldSearchMs.toFixed(3)),
        warm: stats(warmSearchLatencies),
        warmMemSlabRebuilds,
        warmEpSlabRebuilds,
        dataRevisionDelta: revAfterSearch - revBeforeSearch,
      },
      slabAfterNonEmbeddingMemoryEdit: {
        iterations: EDIT_SLAB_ITERS,
        memorySlab: { ...stats(memEditSlabMs), rebuilds: memEditRebuilds },
        episodeSlab: { ...stats(epEditSlabMs), rebuilds: epEditRebuilds },
      },
      findNearDuplicateSemantic: {
        iterations: DEDUP_ITERS,
        ...stats(dedupLatencies),
      },
      snapshot,
    }

    if (JSON_OUT) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      console.log('=== Magic Memory Hot-Path Benchmark ===')
      console.log(`Corpus: ${report.corpus.totalVectors} vectors (${DIMS}d), ${ACTIVE_MEMORIES} active mems, ${EPISODES} eps, ${HIGHLIGHTS} highlights, DB=${report.corpus.dbSizeMiB} MiB`)
      console.log('')
      console.log(`1. ctx_search (recordRetrieval=true, n=${SEARCH_ITERS}):`)
      console.log(`   Cold: ${report.searchWithRecordRetrieval.coldMs} ms`)
      console.log(`   Warm: P50=${report.searchWithRecordRetrieval.warm.p50} ms | P95=${report.searchWithRecordRetrieval.warm.p95} ms | Mean=${report.searchWithRecordRetrieval.warm.mean} ms | Max=${report.searchWithRecordRetrieval.warm.max} ms`)
      console.log(`   Warm Slab Rebuilds: memory=${warmMemSlabRebuilds}/${SEARCH_ITERS - 1}, episode=${warmEpSlabRebuilds}/${SEARCH_ITERS - 1} | data_revision delta=${report.searchWithRecordRetrieval.dataRevisionDelta}`)
      console.log('')
      console.log(`2. getSlab after non-embedding memory edit (n=${EDIT_SLAB_ITERS}):`)
      console.log(`   Memory Slab : P50=${report.slabAfterNonEmbeddingMemoryEdit.memorySlab.p50} ms | P95=${report.slabAfterNonEmbeddingMemoryEdit.memorySlab.p95} ms | rebuilds=${memEditRebuilds}/${EDIT_SLAB_ITERS}`)
      console.log(`   Episode Slab: P50=${report.slabAfterNonEmbeddingMemoryEdit.episodeSlab.p50} ms | P95=${report.slabAfterNonEmbeddingMemoryEdit.episodeSlab.p95} ms | rebuilds=${epEditRebuilds}/${EDIT_SLAB_ITERS}`)
      console.log('')
      console.log(`3. findNearDuplicate semantic dedup (n=${DEDUP_ITERS}):`)
      console.log(`   P50=${report.findNearDuplicateSemantic.p50} ms | P95=${report.findNearDuplicateSemantic.p95} ms | Mean=${report.findNearDuplicateSemantic.mean} ms`)
      console.log('')
      console.log(`4. Snapshot (${snapshot.mode}):`)
      console.log(`   Duration=${snapshot.durationMs} ms | Max Event-Loop Lag=${snapshot.maxEventLoopLagMs} ms | Size=${(snapshot.snapshotBytes / (1024 * 1024)).toFixed(2)} MiB`)
    }
  } finally {
    engine.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}

await main()
