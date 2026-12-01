import fs from 'fs'
import path from 'path'
import Module from 'module'
import { createRequire } from 'module'
import ts from 'typescript'

const require = createRequire(import.meta.url)

// 1. Load environment variables from .env.local without altering app code
const envPath = path.resolve('.env.local')
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    if (!line || line.trim().startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx > 0) {
      const k = line.slice(0, idx).trim()
      const v = line.slice(idx + 1).trim()
      if (!process.env[k]) process.env[k] = v
    }
  }
}

// 2. Compile src/utils/ai.ts in memory so we reuse the EXACT production helper
//    functions (postProcessClassification, matchExistingFolder, etc.) and extract
//    the exact production systemPrompt without modifying production code.
const aiSourcePath = path.resolve('src/utils/ai.ts')
const aiSource = fs.readFileSync(aiSourcePath, 'utf8')
const transpiled = ts.transpileModule(aiSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  },
}).outputText

const aiMod = new Module(aiSourcePath)
aiMod.filename = aiSourcePath
aiMod.paths = Module._nodeModulePaths(process.cwd())
aiMod._compile(transpiled, aiSourcePath)
const aiHelpers = aiMod.exports

// Extract exact systemPrompt from classifyDocument in src/utils/ai.ts
const promptMatch = aiSource.match(/const systemPrompt = `([\s\S]*?)`\r?\n\r?\n\s*const userPrompt/)
if (!promptMatch) {
  throw new Error('Could not extract systemPrompt from src/utils/ai.ts')
}
const SYSTEM_PROMPT = promptMatch[1]

// Verify exact threshold constant in production code
const thresholdMatch = aiSource.match(/res\.confidence_score\s*>=\s*([0-9.]+)\s*&&\s*isSimpleFinancial/)
const IMPLEMENTED_THRESHOLD = thresholdMatch ? parseFloat(thresholdMatch[1]) : null

const BENCHMARK_DIR = path.resolve('tests/threshold-benchmark')
const DATASET_PATH = path.join(BENCHMARK_DIR, 'dataset.json')
const RAW_RESULTS_PATH = path.join(BENCHMARK_DIR, 'raw-results.json')

const args = process.argv.slice(2)
const getArg = (flag, def) => {
  const idx = args.indexOf(flag)
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : def
}
const TRIALS = parseInt(getArg('--trials', '3'), 10)
const LIMIT = parseInt(getArg('--limit', '60'), 10)
const RESET = args.includes('--reset')

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function parseDurationToMs(val) {
  if (!val) return 0
  let totalMs = 0
  const minMatch = val.match(/([0-9.]+)m(?!s)/)
  const secMatch = val.match(/([0-9.]+)s/)
  const msMatch = val.match(/([0-9.]+)ms/)
  if (minMatch) totalMs += parseFloat(minMatch[1]) * 60000
  if (secMatch) totalMs += parseFloat(secMatch[1]) * 1000
  if (msMatch) totalMs += parseFloat(msMatch[1])
  return Math.ceil(totalMs)
}

function extractJsonFromText(rawContent) {
  let jsonText = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
  jsonText = jsonText.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim()

  const startIdx = jsonText.indexOf('{')
  if (startIdx !== -1) {
    let braceCount = 0
    let inString = false
    let escape = false
    let endIdx = -1
    for (let i = startIdx; i < jsonText.length; i++) {
      const char = jsonText[i]
      if (escape) {
        escape = false
        continue
      }
      if (char === '\\') {
        escape = true
        continue
      }
      if (char === '"') {
        inString = !inString
        continue
      }
      if (!inString) {
        if (char === '{') braceCount++
        if (char === '}') braceCount--
        if (braceCount === 0) {
          endIdx = i
          break
        }
      }
    }
    if (endIdx !== -1) {
      jsonText = jsonText.slice(startIdx, endIdx + 1)
    } else {
      const lastBrace = jsonText.lastIndexOf('}')
      if (lastBrace > startIdx) {
        jsonText = jsonText.slice(startIdx, lastBrace + 1)
      }
    }
  }

  let parsed
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    const match = rawContent.match(/\{[\s\S]*\}/)
    if (match) {
      parsed = JSON.parse(match[0])
    } else {
      throw new Error('Could not parse JSON from model output')
    }
  }

  return {
    document_title: parsed.document_title || null,
    important_entities: {
      names: Array.isArray(parsed.important_entities?.names) ? parsed.important_entities.names : [],
      organizations: Array.isArray(parsed.important_entities?.organizations) ? parsed.important_entities.organizations : [],
      dates: Array.isArray(parsed.important_entities?.dates) ? parsed.important_entities.dates : [],
      ids: Array.isArray(parsed.important_entities?.ids) ? parsed.important_entities.ids : [],
    },
    primary_entity: parsed.primary_entity || null,
    suggested_folder: parsed.suggested_folder || 'Uncategorized',
    is_new_folder: typeof parsed.is_new_folder === 'boolean' ? parsed.is_new_folder : false,
    final_category: parsed.final_category || 'Miscellaneous',
    confidence_score: typeof parsed.confidence_score === 'number' ? parsed.confidence_score : 0.85,
    confidence_was_defaulted: typeof parsed.confidence_score !== 'number',
    short_summary: typeof parsed.short_summary === 'string' ? parsed.short_summary.trim() : '',
  }
}

function buildUserPrompt(doc, existingFolders) {
  const lines = doc.ocrText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('--- Page'))
  const condensedOcrText = lines.slice(0, 30).join('\n').slice(0, 1800)
  const foldersList = existingFolders.length > 0 ? existingFolders.map((f) => `"${f}"`).join(', ') : 'None'

  const userPrompt = `Classify this document context and extract entities into a JSON object.\n\nFile Name: ${doc.fileName || 'unknown'}\nExisting Folders: [${foldersList}]\n\n\nFirst page of OCR text:\n${condensedOcrText}`
  return { condensedOcrText, userPrompt }
}

// Track live Groq TPM token budget cleanly to avoid artificial 429 overload
let nextGroqAvailableAt = 0

async function callFastMeasured(userPrompt, condensedOcrText, existingFolders, fileName) {
  const startWall = performance.now()
  let groqAttempt = null

  if (process.env.GROQ_API_KEY) {
    const tGroq0 = performance.now()
    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
        },
        body: JSON.stringify({
          model: 'openai/gpt-oss-20b',
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.1,
          max_tokens: 1024,
        }),
        signal: AbortSignal.timeout(6000),
      })
      const groqMs = Math.round(performance.now() - tGroq0)
      const remainingTokens = response.headers.get('x-ratelimit-remaining-tokens')
      const resetTokens = response.headers.get('x-ratelimit-reset-tokens')
      const retryAfter = response.headers.get('retry-after')

      // Compute clean token cooldown if remaining tokens < 2400 (1 full doc ~1850-2200 tokens)
      if (remainingTokens !== null && Number(remainingTokens) < 2400) {
        const needed = 2500 - Number(remainingTokens)
        const estimatedRefillMs = Math.ceil((needed / 8000) * 60000) + 750
        const waitMs = retryAfter
          ? parseInt(retryAfter, 10) * 1000
          : Math.min(parseDurationToMs(resetTokens) || estimatedRefillMs, Math.max(estimatedRefillMs, 3000))
        nextGroqAvailableAt = Date.now() + waitMs
      }

      if (response.ok) {
        const resJson = await response.json()
        const content = resJson.choices?.[0]?.message?.content?.trim()
        if (content) {
          const parsedRaw = extractJsonFromText(content)
          const postProcessed = aiHelpers.postProcessClassification(
            { ...parsedRaw, suggested_folder: aiHelpers.matchExistingFolder(parsedRaw.suggested_folder, existingFolders, fileName) },
            existingFolders,
            fileName,
            condensedOcrText
          )
          return {
            ok: true,
            provider: 'groq',
            model: 'openai/gpt-oss-20b',
            latency_ms: Math.round(performance.now() - startWall),
            groq_latency_ms: groqMs,
            http_status: response.status,
            usage: resJson.usage || null,
            rate_limit_remaining_tokens: remainingTokens !== null ? Number(remainingTokens) : null,
            rate_limit_reset_tokens: resetTokens,
            raw_classification: parsedRaw,
            post_processed: postProcessed,
          }
        }
      } else {
        const errBody = await response.text().catch(() => '')
        groqAttempt = { status: response.status, latency_ms: groqMs, error: errBody.slice(0, 300) }
        if (response.status === 429) {
          const waitMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : Math.max(parseDurationToMs(resetTokens), 15000)
          nextGroqAvailableAt = Date.now() + waitMs
        }
      }
    } catch (err) {
      groqAttempt = { status: 'ERR', latency_ms: Math.round(performance.now() - tGroq0), error: err.message }
    }
  }

  // Fallback inside callFast: NVIDIA fast path (reasoning_budget: 0)
  const tNv0 = performance.now()
  try {
    const response = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Authorization': `Bearer ${process.env.NVIDIA_API_KEY_LLM}`,
      },
      body: JSON.stringify({
        model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        reasoning_budget: 0,
        temperature: 0.1,
        max_tokens: 1024,
        stream: false,
      }),
      signal: AbortSignal.timeout(8000),
    })
    const nvMs = Math.round(performance.now() - tNv0)
    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      return {
        ok: false,
        provider: 'nvidia-fast-fallback',
        model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        latency_ms: Math.round(performance.now() - startWall),
        http_status: response.status,
        groq_attempt: groqAttempt,
        error: errText.slice(0, 300),
      }
    }
    const resJson = await response.json()
    const content = resJson.choices?.[0]?.message?.content?.trim()
    if (!content) {
      return {
        ok: false,
        provider: 'nvidia-fast-fallback',
        model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        latency_ms: Math.round(performance.now() - startWall),
        http_status: 200,
        groq_attempt: groqAttempt,
        error: 'Empty content from nvidia fast',
      }
    }
    const parsedRaw = extractJsonFromText(content)
    const postProcessed = aiHelpers.postProcessClassification(
      { ...parsedRaw, suggested_folder: aiHelpers.matchExistingFolder(parsedRaw.suggested_folder, existingFolders, fileName) },
      existingFolders,
      fileName,
      condensedOcrText
    )
    return {
      ok: true,
      provider: 'nvidia-fast-fallback',
      model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      latency_ms: Math.round(performance.now() - startWall),
      nv_fast_latency_ms: nvMs,
      http_status: 200,
      usage: resJson.usage || null,
      groq_attempt: groqAttempt,
      raw_classification: parsedRaw,
      post_processed: postProcessed,
    }
  } catch (err) {
    return {
      ok: false,
      provider: 'nvidia-fast-fallback',
      model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      latency_ms: Math.round(performance.now() - startWall),
      groq_attempt: groqAttempt,
      error: err.message,
    }
  }
}

async function callDeepMeasured(userPrompt, condensedOcrText, existingFolders, fileName) {
  const startWall = performance.now()
  try {
    const response = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Authorization': `Bearer ${process.env.NVIDIA_API_KEY_LLM}`,
      },
      body: JSON.stringify({
        model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        reasoning_budget: 512,
        temperature: 0.1,
        max_tokens: 2048,
        stream: false,
      }),
      signal: AbortSignal.timeout(28000),
    })

    const deepMs = Math.round(performance.now() - startWall)
    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      return {
        ok: false,
        provider: 'nvidia-deep',
        model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        latency_ms: deepMs,
        http_status: response.status,
        error: errText.slice(0, 300),
      }
    }

    const resJson = await response.json()
    const content = resJson.choices?.[0]?.message?.content?.trim()
    if (!content) {
      return {
        ok: false,
        provider: 'nvidia-deep',
        model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
        latency_ms: deepMs,
        http_status: 200,
        usage: resJson.usage || null,
        error: 'Empty content from nvidia deep',
      }
    }

    const parsedRaw = extractJsonFromText(content)
    const postProcessed = aiHelpers.postProcessClassification(
      { ...parsedRaw, suggested_folder: aiHelpers.matchExistingFolder(parsedRaw.suggested_folder, existingFolders, fileName) },
      existingFolders,
      fileName,
      condensedOcrText
    )

    return {
      ok: true,
      provider: 'nvidia-deep',
      model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      latency_ms: deepMs,
      http_status: 200,
      usage: resJson.usage || null,
      raw_classification: parsedRaw,
      post_processed: postProcessed,
    }
  } catch (err) {
    return {
      ok: false,
      provider: 'nvidia-deep',
      model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
      latency_ms: Math.round(performance.now() - startWall),
      error: err.message,
    }
  }
}

async function run() {
  if (!process.env.GROQ_API_KEY || !process.env.NVIDIA_API_KEY_LLM) {
    throw new Error('Missing GROQ_API_KEY or NVIDIA_API_KEY_LLM in environment')
  }

  const dataset = JSON.parse(fs.readFileSync(DATASET_PATH, 'utf8'))
  const existingFolders = dataset.metadata.default_existing_folders
  const docs = dataset.documents.slice(0, LIMIT)

  let state = {
    meta: {
      implemented_threshold: IMPLEMENTED_THRESHOLD,
      fast_model: 'openai/gpt-oss-20b (fallback: nvidia/nemotron-3-nano-omni-30b-a3b-reasoning budget=0)',
      deep_model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning (budget=512)',
      dataset_count: docs.length,
      trials_target: TRIALS,
      started_at: new Date().toISOString(),
    },
    runs: [],
  }

  if (!RESET && fs.existsSync(RAW_RESULTS_PATH)) {
    state = JSON.parse(fs.readFileSync(RAW_RESULTS_PATH, 'utf8'))
    console.log(`Resuming from ${RAW_RESULTS_PATH}: ${state.runs.length} recorded doc-trials loaded.`)
  }

  const completedKeys = new Set(state.runs.map((r) => `${r.trial}:${r.doc_id}`))

  for (let trial = 1; trial <= TRIALS; trial++) {
    console.log(`\n=== Starting Trial ${trial}/${TRIALS} (${docs.length} documents) ===`)
    for (let idx = 0; idx < docs.length; idx++) {
      const doc = docs[idx]
      const key = `${trial}:${doc.id}`
      if (completedKeys.has(key)) {
        continue
      }

      // Wait respectfully for Groq token bucket refill so fast path tests real Groq gpt-oss-20b reliably
      const now = Date.now()
      if (nextGroqAvailableAt > now) {
        const waitMs = nextGroqAvailableAt - now
        console.log(`  [Quota Pacing] Waiting ${Math.ceil(waitMs / 1000)}s for Groq token bucket refill...`)
        await sleep(waitMs)
      }

      const { condensedOcrText, userPrompt } = buildUserPrompt(doc, existingFolders)
      const [fastRes, deepRes] = await Promise.all([
        callFastMeasured(userPrompt, condensedOcrText, existingFolders, doc.fileName),
        callDeepMeasured(userPrompt, condensedOcrText, existingFolders, doc.fileName),
      ])

      const record = {
        trial,
        index: idx,
        doc_id: doc.id,
        file_name: doc.fileName,
        format: doc.format,
        difficulty: doc.difficulty,
        is_financial_trap: doc.isFinancialTrap,
        ground_truth_category: doc.groundTruthCategory,
        expected_is_simple_financial: doc.expectedIsSimpleFinancial,
        timestamp: new Date().toISOString(),
        fast: fastRes,
        deep: deepRes,
      }

      state.runs.push(record)
      completedKeys.add(key)
      fs.writeFileSync(RAW_RESULTS_PATH, JSON.stringify(state, null, 2), 'utf8')

      const fCat = fastRes.ok ? `${fastRes.post_processed.final_category}(${fastRes.raw_classification.confidence_score})` : `FAIL(${fastRes.error})`
      const dCat = deepRes.ok ? `${deepRes.post_processed.final_category}(${deepRes.raw_classification.confidence_score})` : `FAIL(${deepRes.error})`
      console.log(
        `[T${trial} ${idx + 1}/${docs.length}] ${doc.id} (${doc.groundTruthCategory}) | Fast[${fastRes.provider} ${fastRes.latency_ms}ms]: ${fCat} | Deep[${deepRes.latency_ms}ms]: ${dCat}`
      )

      // Minimum 1.6s spacing between requests to stay cleanly under NVIDIA's 40 RPM limit even when bursting
      await sleep(1600)
    }
  }

  state.meta.finished_at = new Date().toISOString()
  state.meta.total_runs = state.runs.length
  fs.writeFileSync(RAW_RESULTS_PATH, JSON.stringify(state, null, 2), 'utf8')
  console.log(`\nCompleted! Saved ${state.runs.length} live paired evaluations to ${RAW_RESULTS_PATH}`)
}

run().catch((err) => {
  console.error('Benchmark failed:', err)
  process.exit(1)
})
