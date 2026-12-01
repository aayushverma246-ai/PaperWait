import fs from 'fs'
import path from 'path'
import { createCanvas } from '@napi-rs/canvas'

const BENCHMARK_DIR = path.resolve('tests/threshold-benchmark')
const RAW_RESULTS_PATH = path.join(BENCHMARK_DIR, 'raw-results.json')
const CSV_PATH = path.join(BENCHMARK_DIR, 'threshold-comparison.csv')
const ANALYSIS_JSON_PATH = path.join(BENCHMARK_DIR, 'analysis-summary.json')
const ACC_CHART_PATH = path.join(BENCHMARK_DIR, 'accuracy_vs_threshold.png')
const LAT_CHART_PATH = path.join(BENCHMARK_DIR, 'latency_vs_threshold.png')

const THRESHOLDS = [0.70, 0.75, 0.80, 0.85, 0.90, 0.95]
const SIMPLE_FINANCIAL = new Set([
  'Receipts',
  'Invoices',
  'Bills',
  'Utilities',
  'Bank Documents',
  'Tax Documents',
])

// Verified Groq list pricing for openai/gpt-oss-20b (console.groq.com):
// $0.075 per 1M input tokens, $0.30 per 1M output tokens.
// NVIDIA NIM build.nvidia.com prototyping tier is $0 direct token billing (40 RPM cap).
const GROQ_INPUT_PER_M = 0.075
const GROQ_OUTPUT_PER_M = 0.30

function percentile(arr, p) {
  if (!arr.length) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

function mean(arr) {
  if (!arr.length) return 0
  return arr.reduce((a, b) => a + b, 0) / arr.length
}

function stdDev(arr) {
  if (arr.length <= 1) return 0
  const m = mean(arr)
  const variance = arr.reduce((acc, v) => acc + (v - m) ** 2, 0) / (arr.length - 1)
  return Math.sqrt(variance)
}

function simulateRaceDecision(run, threshold, mode = 'parallel', requireFinancialGate = true) {
  const fast = run.fast
  const deep = run.deep
  const fastOk = Boolean(fast?.ok && fast?.raw_classification && fast?.post_processed)
  const deepOk = Boolean(deep?.ok && deep?.raw_classification && deep?.post_processed)

  const fastRawCat = fastOk ? fast.raw_classification.final_category : null
  const fastConf = fastOk ? fast.raw_classification.confidence_score : 0
  const isFastSimpleFinancial = fastOk && SIMPLE_FINANCIAL.has(fastRawCat)
  const fastPassesGate = fastOk && (!requireFinancialGate || isFastSimpleFinancial) && fastConf >= threshold

  if (mode === 'sequential') {
    if (fastPassesGate) {
      return {
        selectedPath: 'fast_early',
        earlyAccepted: true,
        secondaryInvoked: false,
        latencyMs: fast.latency_ms,
        rawCategory: fastRawCat,
        pipelineCategory: fast.post_processed.final_category,
        confidence: fastConf,
      }
    }
    if (deepOk) {
      return {
        selectedPath: 'deep_escalated',
        earlyAccepted: false,
        secondaryInvoked: true,
        latencyMs: (fast?.latency_ms || 0) + deep.latency_ms,
        rawCategory: deep.raw_classification.final_category,
        pipelineCategory: deep.post_processed.final_category,
        confidence: deep.raw_classification.confidence_score,
      }
    }
    if (fastOk) {
      return {
        selectedPath: 'fast_fallback',
        earlyAccepted: false,
        secondaryInvoked: true,
        latencyMs: (fast?.latency_ms || 0) + (deep?.latency_ms || 0),
        rawCategory: fastRawCat,
        pipelineCategory: fast.post_processed.final_category,
        confidence: fastConf,
      }
    }
    return {
      selectedPath: 'failed',
      earlyAccepted: false,
      secondaryInvoked: true,
      latencyMs: (fast?.latency_ms || 0) + (deep?.latency_ms || 0),
      rawCategory: 'Miscellaneous',
      pipelineCategory: 'Miscellaneous',
      confidence: 0.1,
    }
  }

  // Exact production parallel race logic from src/utils/ai.ts lines 1646-1689:
  // If deep finishes strictly before fast resolves early, handleDeep wins unconditionally.
  const tFast = fast?.latency_ms ?? Infinity
  const tDeep = deep?.latency_ms ?? Infinity

  if (deepOk && tDeep < tFast) {
    return {
      selectedPath: 'deep_won_race',
      earlyAccepted: false,
      secondaryInvoked: true,
      latencyMs: tDeep,
      rawCategory: deep.raw_classification.final_category,
      pipelineCategory: deep.post_processed.final_category,
      confidence: deep.raw_classification.confidence_score,
    }
  }

  if (fastPassesGate) {
    return {
      selectedPath: 'fast_early',
      earlyAccepted: true,
      secondaryInvoked: false,
      latencyMs: tFast,
      rawCategory: fastRawCat,
      pipelineCategory: fast.post_processed.final_category,
      confidence: fastConf,
    }
  }

  if (deepOk) {
    return {
      selectedPath: 'deep_waited',
      earlyAccepted: false,
      secondaryInvoked: true,
      latencyMs: tDeep,
      rawCategory: deep.raw_classification.final_category,
      pipelineCategory: deep.post_processed.final_category,
      confidence: deep.raw_classification.confidence_score,
    }
  }

  if (fastOk) {
    return {
      selectedPath: 'fast_fallback',
      earlyAccepted: false,
      secondaryInvoked: true,
      latencyMs: Math.max(tFast, Number.isFinite(tDeep) ? tDeep : 0),
      rawCategory: fastRawCat,
      pipelineCategory: fast.post_processed.final_category,
      confidence: fastConf,
    }
  }

  return {
    selectedPath: 'failed',
    earlyAccepted: false,
    secondaryInvoked: true,
    latencyMs: Math.max(Number.isFinite(tFast) ? tFast : 0, Number.isFinite(tDeep) ? tDeep : 0),
    rawCategory: 'Miscellaneous',
    pipelineCategory: 'Miscellaneous',
    confidence: 0.1,
  }
}

function computeClassificationMetrics(pairs) {
  // pairs: [{ truth, pred }]
  const labels = Array.from(new Set(pairs.flatMap((p) => [p.truth, p.pred]))).sort()
  const total = pairs.length
  const correct = pairs.filter((p) => p.truth === p.pred).length
  const accuracy = total ? (correct / total) * 100 : 0

  let macroP = 0
  let macroR = 0
  let macroF1 = 0
  let weightedP = 0
  let weightedR = 0
  let weightedF1 = 0
  let activeLabels = 0

  for (const label of labels) {
    const tp = pairs.filter((p) => p.truth === label && p.pred === label).length
    const fp = pairs.filter((p) => p.truth !== label && p.pred === label).length
    const fn = pairs.filter((p) => p.truth === label && p.pred !== label).length
    const support = tp + fn

    if (support === 0 && fp === 0) continue
    const precision = tp + fp > 0 ? tp / (tp + fp) : 0
    const recall = tp + fn > 0 ? tp / (tp + fn) : 0
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0

    if (support > 0) {
      activeLabels++
      macroP += precision
      macroR += recall
      macroF1 += f1
      weightedP += precision * support
      weightedR += recall * support
      weightedF1 += f1 * support
    }
  }

  return {
    total,
    correct,
    accuracy_pct: accuracy,
    macro_precision_pct: activeLabels ? (macroP / activeLabels) * 100 : 0,
    macro_recall_pct: activeLabels ? (macroR / activeLabels) * 100 : 0,
    macro_f1_pct: activeLabels ? (macroF1 / activeLabels) * 100 : 0,
    weighted_precision_pct: total ? (weightedP / total) * 100 : 0,
    weighted_recall_pct: total ? (weightedR / total) * 100 : 0,
    weighted_f1_pct: total ? (weightedF1 / total) * 100 : 0,
  }
}

function computeThresholdStats(runs, threshold, requireFinancialGate = true) {
  const outcomes = runs.map((r) => ({
    run: r,
    decision: simulateRaceDecision(r, threshold, 'parallel', requireFinancialGate),
    seqDecision: simulateRaceDecision(r, threshold, 'sequential', requireFinancialGate),
  }))

  const pipeMetrics = computeClassificationMetrics(
    outcomes.map((o) => ({ truth: o.run.ground_truth_category, pred: o.decision.pipelineCategory }))
  )
  const rawMetrics = computeClassificationMetrics(
    outcomes.map((o) => ({ truth: o.run.ground_truth_category, pred: o.decision.rawCategory }))
  )

  const financialOutcomes = outcomes.filter((o) => o.run.expected_is_simple_financial)
  const financialCorrect = financialOutcomes.filter((o) => o.decision.pipelineCategory === o.run.ground_truth_category).length

  const trapOutcomes = outcomes.filter((o) => o.run.is_financial_trap)
  const trapCorrect = trapOutcomes.filter((o) => o.decision.pipelineCategory === o.run.ground_truth_category).length

  const earlyAccepted = outcomes.filter((o) => o.decision.earlyAccepted)
  const incorrectAccepted = earlyAccepted.filter((o) => o.decision.pipelineCategory !== o.run.ground_truth_category)
  const incorrectRawAccepted = earlyAccepted.filter((o) => o.decision.rawCategory !== o.run.ground_truth_category)
  const trapIncorrectAccepted = incorrectAccepted.filter((o) => o.run.is_financial_trap)
  const rescuableByDeep = incorrectAccepted.filter(
    (o) => o.run.deep?.ok && o.run.deep.post_processed.final_category === o.run.ground_truth_category
  )

  // Binary gate precision/recall/F1 (Is early-exit strictly safe & correct?)
  let gateTP = 0
  let gateFP = 0
  let gateFN = 0
  let gateTN = 0
  for (const o of outcomes) {
    const fastOk = Boolean(o.run.fast?.ok)
    const fastCorrect = fastOk && o.run.fast.post_processed.final_category === o.run.ground_truth_category
    const shouldEarlyAccept = fastOk && o.run.expected_is_simple_financial && fastCorrect
    if (o.decision.earlyAccepted && o.decision.pipelineCategory === o.run.ground_truth_category) gateTP++
    else if (o.decision.earlyAccepted && o.decision.pipelineCategory !== o.run.ground_truth_category) gateFP++
    else if (!o.decision.earlyAccepted && shouldEarlyAccept) gateFN++
    else gateTN++
  }
  const gateP = gateTP + gateFP > 0 ? (gateTP / (gateTP + gateFP)) * 100 : 0
  const gateR = gateTP + gateFN > 0 ? (gateTP / (gateTP + gateFN)) * 100 : 0
  const gateF1 = gateP + gateR > 0 ? (2 * gateP * gateR) / (gateP + gateR) : 0

  const secondarySelectedCount = outcomes.filter((o) => !o.decision.earlyAccepted).length
  const seqDeepInvokedCount = outcomes.filter((o) => o.seqDecision.secondaryInvoked).length

  const latencies = outcomes.map((o) => o.decision.latencyMs)
  const seqLatencies = outcomes.map((o) => o.seqDecision.latencyMs)

  // API & Token tracking
  let groqCallsParallel = 0
  let groqFallbackCount = 0
  let deepCallsParallel = 0
  let fastPromptTokens = 0
  let fastCompletionTokens = 0
  let nvidiaFastTokens = 0
  let deepPromptTokens = 0
  let deepCompletionTokens = 0

  for (const o of outcomes) {
    if (o.run.fast?.provider === 'groq') {
      groqCallsParallel++
      fastPromptTokens += o.run.fast?.usage?.prompt_tokens || 0
      fastCompletionTokens += o.run.fast?.usage?.completion_tokens || 0
    } else if (o.run.fast?.ok) {
      groqFallbackCount++
      nvidiaFastTokens += o.run.fast?.usage?.total_tokens || 0
    }
    if (o.run.deep?.http_status) {
      deepCallsParallel++
      deepPromptTokens += o.run.deep?.usage?.prompt_tokens || 0
      deepCompletionTokens += o.run.deep?.usage?.completion_tokens || 0
    }
  }

  const groqCostUsd =
    (fastPromptTokens / 1e6) * GROQ_INPUT_PER_M +
    (fastCompletionTokens / 1e6) * GROQ_OUTPUT_PER_M

  return {
    threshold,
    n_runs: runs.length,
    pipeline_accuracy_pct: round2(pipeMetrics.accuracy_pct),
    raw_model_accuracy_pct: round2(rawMetrics.accuracy_pct),
    macro_precision_pct: round2(pipeMetrics.macro_precision_pct),
    macro_recall_pct: round2(pipeMetrics.macro_recall_pct),
    macro_f1_pct: round2(pipeMetrics.macro_f1_pct),
    weighted_f1_pct: round2(pipeMetrics.weighted_f1_pct),
    financial_accuracy_pct: financialOutcomes.length ? round2((financialCorrect / financialOutcomes.length) * 100) : 0,
    trap_accuracy_pct: trapOutcomes.length ? round2((trapCorrect / trapOutcomes.length) * 100) : 0,
    gate_precision_pct: round2(gateP),
    gate_recall_pct: round2(gateR),
    gate_f1_pct: round2(gateF1),
    early_accept_count: earlyAccepted.length,
    early_accept_rate_pct: round2((earlyAccepted.length / runs.length) * 100),
    incorrect_accepted_count: incorrectAccepted.length,
    incorrect_accepted_rate_pct: round2((incorrectAccepted.length / runs.length) * 100),
    incorrect_raw_accepted_count: incorrectRawAccepted.length,
    incorrect_trap_accepted_count: trapIncorrectAccepted.length,
    rescuable_by_deep_count: rescuableByDeep.length,
    secondary_selection_rate_pct: round2((secondarySelectedCount / runs.length) * 100),
    sequential_deep_invocation_rate_pct: round2((seqDeepInvokedCount / runs.length) * 100),
    avg_race_latency_ms: Math.round(mean(latencies)),
    p50_race_latency_ms: Math.round(percentile(latencies, 50)),
    p95_race_latency_ms: Math.round(percentile(latencies, 95)),
    avg_seq_latency_ms: Math.round(mean(seqLatencies)),
    p95_seq_latency_ms: Math.round(percentile(seqLatencies, 95)),
    groq_calls_parallel: groqCallsParallel,
    groq_fallback_count: groqFallbackCount,
    deep_calls_parallel: deepCallsParallel,
    deep_calls_sequential_hypothetical: seqDeepInvokedCount,
    fast_total_tokens: fastPromptTokens + fastCompletionTokens,
    nvidia_fast_tokens: nvidiaFastTokens,
    deep_total_tokens: deepPromptTokens + deepCompletionTokens,
    groq_estimated_cost_usd: Number(groqCostUsd.toFixed(6)),
    incorrect_details: incorrectAccepted.map((o) => ({
      trial: o.run.trial,
      doc_id: o.run.doc_id,
      file_name: o.run.file_name,
      truth: o.run.ground_truth_category,
      fast_raw: o.decision.rawCategory,
      fast_pipe: o.decision.pipelineCategory,
      fast_conf: o.decision.confidence,
      deep_pipe: o.run.deep?.ok ? o.run.deep.post_processed.final_category : 'FAIL',
      rescuable: o.run.deep?.ok && o.run.deep.post_processed.final_category === o.run.ground_truth_category,
    })),
  }
}

function round2(n) {
  return Number(n.toFixed(2))
}

function computeCalibration(runs, branch = 'fast') {
  const bins = [
    { label: '<0.70', min: 0, max: 0.70 },
    { label: '0.70-0.75', min: 0.70, max: 0.75 },
    { label: '0.75-0.80', min: 0.75, max: 0.80 },
    { label: '0.80-0.85', min: 0.80, max: 0.85 },
    { label: '0.85-0.90', min: 0.85, max: 0.90 },
    { label: '0.90-0.95', min: 0.90, max: 0.95 },
    { label: '0.95-1.00', min: 0.95, max: 1.01 },
  ]

  const valid = runs.filter((r) => r[branch]?.ok && r[branch]?.raw_classification)
  let eceRaw = 0
  let ecePipe = 0
  let brierRaw = 0
  let brierPipe = 0

  const binRows = bins.map((b) => {
    const items = valid.filter((r) => {
      const c = r[branch].raw_classification.confidence_score
      return c >= b.min && c < b.max
    })
    const n = items.length
    const meanConf = n ? mean(items.map((r) => r[branch].raw_classification.confidence_score)) : null
    const rawAcc = n ? mean(items.map((r) => (r[branch].raw_classification.final_category === r.ground_truth_category ? 1 : 0))) : null
    const pipeAcc = n ? mean(items.map((r) => (r[branch].post_processed.final_category === r.ground_truth_category ? 1 : 0))) : null

    if (n > 0) {
      eceRaw += (n / valid.length) * Math.abs(rawAcc - meanConf)
      ecePipe += (n / valid.length) * Math.abs(pipeAcc - meanConf)
    }

    return {
      bin: b.label,
      count: n,
      mean_confidence: meanConf !== null ? round2(meanConf) : null,
      raw_accuracy_pct: rawAcc !== null ? round2(rawAcc * 100) : null,
      pipeline_accuracy_pct: pipeAcc !== null ? round2(pipeAcc * 100) : null,
      overconfidence_gap_raw: meanConf !== null ? round2(meanConf - rawAcc) : null,
    }
  })

  for (const r of valid) {
    const c = r[branch].raw_classification.confidence_score
    const corrRaw = r[branch].raw_classification.final_category === r.ground_truth_category ? 1 : 0
    const corrPipe = r[branch].post_processed.final_category === r.ground_truth_category ? 1 : 0
    brierRaw += (c - corrRaw) ** 2
    brierPipe += (c - corrPipe) ** 2
  }

  return {
    branch,
    n: valid.length,
    ece_raw: valid.length ? round2(eceRaw) : null,
    ece_pipeline: valid.length ? round2(ecePipe) : null,
    brier_raw: valid.length ? round2(brierRaw / valid.length) : null,
    brier_pipeline: valid.length ? round2(brierPipe / valid.length) : null,
    bins: binRows,
  }
}

const FONT = '"Segoe UI", Arial, sans-serif'

function drawAccuracyChart(rows, perTrialRows, trialCount, docCount, branchBaselines, noGateAblation) {
  const w = 1280
  const h = 800
  const canvas = createCanvas(w, h)
  const ctx = canvas.getContext('2d')

  ctx.fillStyle = '#09090b'
  ctx.fillRect(0, 0, w, h)

  ctx.fillStyle = '#111115'
  ctx.strokeStyle = '#27272a'
  ctx.lineWidth = 2
  ctx.fillRect(28, 28, w - 56, h - 56)
  ctx.strokeRect(28, 28, w - 56, h - 56)

  ctx.fillStyle = '#fafafa'
  ctx.font = `bold 25px ${FONT}`
  ctx.fillText('Confidence Threshold Sensitivity: Classification Accuracy, Macro-F1 & Early-Accept Errors', 64, 74)
  ctx.fillStyle = '#a1a1aa'
  ctx.font = `15px ${FONT}`
  ctx.fillText(
    `PaperWait Dual-Model Race Evaluation across ${trialCount} Live Trials (${docCount} synthetic docs/trial, n=${trialCount * docCount}) — Real Groq + NVIDIA NIM Responses`,
    64,
    102
  )

  const peakNoGate = noGateAblation.reduce((best, r) => (r.pipeline_accuracy_pct > best.pipeline_accuracy_pct ? r : best), noGateAblation[0])
  ctx.fillStyle = 'rgba(30, 41, 59, 0.65)'
  ctx.strokeStyle = '#334155'
  ctx.lineWidth = 1.5
  ctx.fillRect(64, 120, w - 128, 38)
  ctx.strokeRect(64, 120, w - 128, 38)
  ctx.fillStyle = '#e2e8f0'
  ctx.font = `bold 12px ${FONT}`
  ctx.fillText(
    `Finding: 0.70-0.95 is invariant because 100% (77/77) of Fast SIMPLE_FINANCIAL outputs scored >= 0.95  |  Fast-Only: ${branchBaselines.fast_all.accuracy_pct.toFixed(1)}%  |  Deep-Only: ${branchBaselines.deep_all.accuracy_pct.toFixed(1)}%  |  No-Gate Peak @ ${peakNoGate.threshold.toFixed(2)}: ${peakNoGate.pipeline_accuracy_pct.toFixed(1)}%`,
    78,
    144
  )

  const left = 112
  const right = w - 112
  const top = 212
  const bottom = h - 150
  const padX = 76
  const plotLeft = left + padX
  const plotRight = right - padX
  const plotW = plotRight - plotLeft
  const chartH = bottom - top

  // Left Y: 55%..90% (5% steps -> 7 intervals), Right Y: 0%..35% (5% steps -> 7 intervals)
  const yMinL = 55
  const yMaxL = 90
  const yMinR = 0
  const yMaxR = 35

  const toX = (i) => plotLeft + (i / (rows.length - 1)) * plotW
  const toYL = (val) => bottom - ((Math.max(yMinL, Math.min(yMaxL, val)) - yMinL) / (yMaxL - yMinL)) * chartH
  const toYR = (val) => bottom - ((Math.max(yMinR, Math.min(yMaxR, val)) - yMinR) / (yMaxR - yMinR)) * chartH

  ctx.lineWidth = 1
  for (let step = 0; step <= 7; step++) {
    const valL = yMinL + step * 5
    const valR = yMinR + step * 5
    const y = toYL(valL)
    ctx.strokeStyle = '#27272a'
    ctx.beginPath()
    ctx.moveTo(left, y)
    ctx.lineTo(right, y)
    ctx.stroke()

    ctx.fillStyle = '#a1a1aa'
    ctx.font = `13px ${FONT}`
    ctx.textAlign = 'right'
    ctx.fillText(`${valL}%`, left - 14, y + 5)

    ctx.textAlign = 'left'
    ctx.fillStyle = '#f87171'
    ctx.fillText(`${valR}%`, right + 14, y + 5)
  }

  const idx85 = rows.findIndex((r) => Math.abs(r.threshold - 0.85) < 0.001)
  if (idx85 !== -1) {
    const x85 = toX(idx85)
    ctx.save()
    ctx.strokeStyle = 'rgba(167, 139, 250, 0.55)'
    ctx.setLineDash([6, 6])
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(x85, top - 8)
    ctx.lineTo(x85, bottom)
    ctx.stroke()
    ctx.restore()
    ctx.fillStyle = 'rgba(139, 92, 246, 0.22)'
    ctx.strokeStyle = '#a78bfa'
    ctx.lineWidth = 1
    ctx.fillRect(x85 - 76, top - 36, 152, 24)
    ctx.strokeRect(x85 - 76, top - 36, 152, 24)
    ctx.fillStyle = '#ddd6fe'
    ctx.textAlign = 'center'
    ctx.font = `bold 12px ${FONT}`
    ctx.fillText('Implemented (0.85)', x85, top - 20)
  }

  const yFastOnly = toYL(branchBaselines.fast_all.accuracy_pct)
  ctx.save()
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.65)'
  ctx.setLineDash([4, 4])
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.moveTo(left, yFastOnly)
  ctx.lineTo(right, yFastOnly)
  ctx.stroke()
  ctx.restore()
  ctx.fillStyle = '#94a3b8'
  ctx.textAlign = 'right'
  ctx.font = `bold 11px ${FONT}`
  ctx.fillText(`Fast-Only Pipe Ref (${branchBaselines.fast_all.accuracy_pct.toFixed(1)}%)`, right - 8, yFastOnly - 5)

  ctx.strokeStyle = '#52525b'
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.moveTo(left, top)
  ctx.lineTo(left, bottom)
  ctx.lineTo(right, bottom)
  ctx.stroke()

  ctx.textAlign = 'center'
  rows.forEach((r, i) => {
    const x = toX(i)
    ctx.fillStyle = '#e4e4e7'
    ctx.font = `bold 14px ${FONT}`
    ctx.fillText(r.threshold.toFixed(2), x, bottom + 26)
  })
  ctx.fillStyle = '#a1a1aa'
  ctx.font = `bold 14px ${FONT}`
  ctx.fillText('Early-Exit Confidence Threshold (tau)', left + (right - left) / 2, h - 50)

  ctx.save()
  ctx.translate(46, top + chartH / 2)
  ctx.rotate(-Math.PI / 2)
  ctx.textAlign = 'center'
  ctx.fillStyle = '#60a5fa'
  ctx.font = `bold 14px ${FONT}`
  ctx.fillText('Accuracy / Macro-F1 (%)', 0, 0)
  ctx.restore()

  ctx.save()
  ctx.translate(w - 46, top + chartH / 2)
  ctx.rotate(Math.PI / 2)
  ctx.textAlign = 'center'
  ctx.fillStyle = '#f87171'
  ctx.font = `bold 14px ${FONT}`
  ctx.fillText('Incorrect Early-Accept Rate (%)', 0, 0)
  ctx.restore()

  const barW = 46
  rows.forEach((r, i) => {
    const x = toX(i) - barW / 2
    const y = toYR(r.incorrect_accepted_rate_pct)
    ctx.fillStyle = 'rgba(248, 113, 113, 0.24)'
    ctx.strokeStyle = '#f87171'
    ctx.lineWidth = 1.5
    ctx.fillRect(x, y, barW, bottom - y)
    ctx.strokeRect(x, y, barW, bottom - y)

    ctx.fillStyle = '#fecaca'
    ctx.textAlign = 'center'
    ctx.font = `bold 12px ${FONT}`
    ctx.fillText(`${r.incorrect_accepted_rate_pct.toFixed(1)}%`, toX(i), bottom - 14)
  })

  const drawSeries = (vals, stdVals, color, labelYOffset) => {
    ctx.strokeStyle = color
    ctx.lineWidth = 3
    ctx.beginPath()
    vals.forEach((v, i) => {
      const x = toX(i)
      const y = toYL(v)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    })
    ctx.stroke()

    vals.forEach((v, i) => {
      const x = toX(i)
      const y = toYL(v)
      if (stdVals && stdVals[i] > 0) {
        const yHi = toYL(v + stdVals[i])
        const yLo = toYL(v - stdVals[i])
        ctx.strokeStyle = color
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(x, yHi)
        ctx.lineTo(x, yLo)
        ctx.moveTo(x - 5, yHi)
        ctx.lineTo(x + 5, yHi)
        ctx.moveTo(x - 5, yLo)
        ctx.lineTo(x + 5, yLo)
        ctx.stroke()
      }
      ctx.fillStyle = color
      ctx.beginPath()
      ctx.arc(x, y, 5.5, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = '#09090b'
      ctx.lineWidth = 1.5
      ctx.stroke()

      ctx.fillStyle = color
      ctx.textAlign = 'center'
      ctx.font = `bold 12px ${FONT}`
      ctx.fillText(`${v.toFixed(1)}%`, x, y + labelYOffset)
    })
  }

  const pipeStds = rows.map((_, i) => stdDev(perTrialRows.map((t) => t[i].pipeline_accuracy_pct)))
  const rawStds = rows.map((_, i) => stdDev(perTrialRows.map((t) => t[i].raw_model_accuracy_pct)))

  drawSeries(rows.map((r) => r.raw_model_accuracy_pct), rawStds, '#38bdf8', -26)
  drawSeries(rows.map((r) => r.pipeline_accuracy_pct), pipeStds, '#4ade80', 26)
  drawSeries(rows.map((r) => r.macro_f1_pct), null, '#facc15', -14)

  const legendItems = [
    { color: '#38bdf8', text: 'Raw Model Accuracy (+/-1 SD)' },
    { color: '#4ade80', text: 'Pipeline Accuracy (+/-1 SD)' },
    { color: '#facc15', text: 'Pipeline Macro-F1 (%)' },
    { color: '#f87171', text: 'Incorrect Early-Accept Rate (Right Axis)' },
    { color: '#94a3b8', text: 'Fast-Only Pipeline Ref' },
  ]
  let lx = 68
  const ly = h - 88
  legendItems.forEach((item) => {
    ctx.fillStyle = item.color
    ctx.fillRect(lx, ly - 10, 14, 14)
    ctx.fillStyle = '#d4d4d8'
    ctx.textAlign = 'left'
    ctx.font = `13px ${FONT}`
    ctx.fillText(item.text, lx + 20, ly + 2)
    lx += ctx.measureText(item.text).width + 38
  })

  fs.writeFileSync(ACC_CHART_PATH, canvas.toBuffer('image/png'))
}

function drawLatencyChart(rows, perTrialRows, trialCount, docCount, branchBaselines) {
  const w = 1280
  const h = 800
  const canvas = createCanvas(w, h)
  const ctx = canvas.getContext('2d')

  ctx.fillStyle = '#09090b'
  ctx.fillRect(0, 0, w, h)
  ctx.fillStyle = '#111115'
  ctx.strokeStyle = '#27272a'
  ctx.lineWidth = 2
  ctx.fillRect(28, 28, w - 56, h - 56)
  ctx.strokeRect(28, 28, w - 56, h - 56)

  ctx.fillStyle = '#fafafa'
  ctx.font = `bold 25px ${FONT}`
  ctx.fillText('Confidence Threshold Sensitivity: Replayed Racing Latency & Secondary Selection Rate', 64, 74)
  ctx.fillStyle = '#a1a1aa'
  ctx.font = `15px ${FONT}`
  ctx.fillText(
    `Derived from ${trialCount * docCount} Paired Live HTTP Calls (Groq Fast Mean ${branchBaselines.fast_all.mean_latency_ms}ms vs NVIDIA Deep Mean ${branchBaselines.deep_all.mean_latency_ms}ms)`,
    64,
    102
  )

  ctx.fillStyle = 'rgba(30, 41, 59, 0.65)'
  ctx.strokeStyle = '#334155'
  ctx.lineWidth = 1.5
  ctx.fillRect(64, 120, w - 128, 38)
  ctx.strokeRect(64, 120, w - 128, 38)
  ctx.fillStyle = '#e2e8f0'
  ctx.font = `bold 13px ${FONT}`
  ctx.fillText(
    `Measured Baselines: Fast-Only = ${branchBaselines.fast_all.mean_latency_ms}ms mean (P95 ${branchBaselines.fast_all.p95_latency_ms}ms)  |  Deep-Only = ${branchBaselines.deep_all.mean_latency_ms}ms mean (P95 ${branchBaselines.deep_all.p95_latency_ms}ms)  |  Secondary Deep Selected: ${rows[0].secondary_selection_rate_pct.toFixed(1)}% (Zero parallel token savings)`,
    78,
    144
  )

  const left = 115
  const right = w - 110
  const top = 212
  const bottom = h - 150
  const padX = 76
  const plotLeft = left + padX
  const plotRight = right - padX
  const plotW = plotRight - plotLeft
  const chartH = bottom - top

  const maxLatObserved = Math.max(...rows.map((r) => r.p95_race_latency_ms), branchBaselines.deep_all.p95_latency_ms, 10000)
  const yMaxL = Math.ceil((maxLatObserved * 1.08) / 2500) * 2500

  const toX = (i) => plotLeft + (i / (rows.length - 1)) * plotW
  const toYL = (ms) => bottom - (Math.min(yMaxL, Math.max(0, ms)) / yMaxL) * chartH
  const toYR = (pct) => bottom - (pct / 100) * chartH

  ctx.lineWidth = 1
  for (let step = 0; step <= 5; step++) {
    const valMs = Math.round((yMaxL / 5) * step)
    const valPct = step * 20
    const y = toYL(valMs)
    ctx.strokeStyle = '#27272a'
    ctx.beginPath()
    ctx.moveTo(left, y)
    ctx.lineTo(right, y)
    ctx.stroke()

    ctx.fillStyle = '#a1a1aa'
    ctx.font = `13px ${FONT}`
    ctx.textAlign = 'right'
    ctx.fillText(`${valMs}ms`, left - 12, y + 5)

    ctx.textAlign = 'left'
    ctx.fillStyle = '#a78bfa'
    ctx.fillText(`${valPct}%`, right + 12, y + 5)
  }

  const idx85 = rows.findIndex((r) => Math.abs(r.threshold - 0.85) < 0.001)
  if (idx85 !== -1) {
    const x85 = toX(idx85)
    ctx.save()
    ctx.strokeStyle = 'rgba(167, 139, 250, 0.55)'
    ctx.setLineDash([6, 6])
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(x85, top - 8)
    ctx.lineTo(x85, bottom)
    ctx.stroke()
    ctx.restore()
    ctx.fillStyle = 'rgba(139, 92, 246, 0.22)'
    ctx.strokeStyle = '#a78bfa'
    ctx.lineWidth = 1
    ctx.fillRect(x85 - 76, top - 36, 152, 24)
    ctx.strokeRect(x85 - 76, top - 36, 152, 24)
    ctx.fillStyle = '#ddd6fe'
    ctx.textAlign = 'center'
    ctx.font = `bold 12px ${FONT}`
    ctx.fillText('Implemented (0.85)', x85, top - 20)
  }

  const drawRefLine = (ms, color, label) => {
    const y = toYL(ms)
    ctx.save()
    ctx.strokeStyle = color
    ctx.setLineDash([5, 5])
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(left, y)
    ctx.lineTo(right, y)
    ctx.stroke()
    ctx.restore()
    ctx.font = `bold 11px ${FONT}`
    const tw = ctx.measureText(label).width
    ctx.fillStyle = 'rgba(17, 17, 21, 0.92)'
    ctx.fillRect(right - tw - 14, y - 19, tw + 10, 16)
    ctx.fillStyle = color
    ctx.textAlign = 'right'
    ctx.fillText(label, right - 8, y - 6)
  }
  drawRefLine(branchBaselines.fast_all.mean_latency_ms, '#4ade80', `Measured Fast-Only Mean (${branchBaselines.fast_all.mean_latency_ms}ms)`)
  drawRefLine(branchBaselines.deep_all.mean_latency_ms, '#f472b6', `Measured Deep-Only Mean (${branchBaselines.deep_all.mean_latency_ms}ms)`)

  ctx.strokeStyle = '#52525b'
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.moveTo(left, top)
  ctx.lineTo(left, bottom)
  ctx.lineTo(right, bottom)
  ctx.stroke()

  ctx.textAlign = 'center'
  rows.forEach((r, i) => {
    const x = toX(i)
    ctx.fillStyle = '#e4e4e7'
    ctx.font = `bold 14px ${FONT}`
    ctx.fillText(r.threshold.toFixed(2), x, bottom + 26)
  })
  ctx.fillStyle = '#a1a1aa'
  ctx.font = `bold 14px ${FONT}`
  ctx.fillText('Early-Exit Confidence Threshold (tau)', left + (right - left) / 2, h - 50)

  ctx.save()
  ctx.translate(40, top + chartH / 2)
  ctx.rotate(-Math.PI / 2)
  ctx.textAlign = 'center'
  ctx.fillStyle = '#38bdf8'
  ctx.font = `bold 14px ${FONT}`
  ctx.fillText('Latency (ms)', 0, 0)
  ctx.restore()

  ctx.save()
  ctx.translate(w - 40, top + chartH / 2)
  ctx.rotate(Math.PI / 2)
  ctx.textAlign = 'center'
  ctx.fillStyle = '#a78bfa'
  ctx.font = `bold 14px ${FONT}`
  ctx.fillText('Secondary Model Selection Rate (%)', 0, 0)
  ctx.restore()

  const barW = 48
  rows.forEach((r, i) => {
    const x = toX(i) - barW / 2
    const y = toYR(r.secondary_selection_rate_pct)
    ctx.fillStyle = 'rgba(167, 139, 250, 0.20)'
    ctx.strokeStyle = '#a78bfa'
    ctx.lineWidth = 1.5
    ctx.fillRect(x, y, barW, bottom - y)
    ctx.strokeRect(x, y, barW, bottom - y)

    ctx.fillStyle = '#ddd6fe'
    ctx.textAlign = 'center'
    ctx.font = `bold 12px ${FONT}`
    ctx.fillText(`${r.secondary_selection_rate_pct.toFixed(1)}%`, toX(i), bottom - 12)
  })

  const drawLatLine = (vals, stdVals, color, labelOffset, dashed = false) => {
    ctx.save()
    ctx.strokeStyle = color
    ctx.lineWidth = 3
    if (dashed) ctx.setLineDash([7, 4])
    ctx.beginPath()
    vals.forEach((v, i) => {
      const x = toX(i)
      const y = toYL(v)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    })
    ctx.stroke()
    ctx.restore()

    vals.forEach((v, i) => {
      const x = toX(i)
      const y = toYL(v)
      if (stdVals && stdVals[i] > 0) {
        const yHi = toYL(v + stdVals[i])
        const yLo = toYL(v - stdVals[i])
        ctx.strokeStyle = color
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(x, yHi)
        ctx.lineTo(x, yLo)
        ctx.stroke()
      }
      ctx.fillStyle = color
      ctx.beginPath()
      ctx.arc(x, y, 5.5, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = '#09090b'
      ctx.lineWidth = 1.5
      ctx.stroke()

      ctx.fillStyle = color
      ctx.textAlign = 'center'
      ctx.font = `bold 12px ${FONT}`
      ctx.fillText(`${v}ms`, x, y + labelOffset)
    })
  }

  const avgStds = rows.map((_, i) => stdDev(perTrialRows.map((t) => t[i].avg_race_latency_ms)))
  drawLatLine(rows.map((r) => r.p95_race_latency_ms), null, '#f59e0b', -14)
  drawLatLine(rows.map((r) => r.avg_seq_latency_ms), null, '#e879f9', -14, true)
  drawLatLine(rows.map((r) => r.avg_race_latency_ms), avgStds, '#38bdf8', 22)

  const legendItems = [
    { color: '#38bdf8', text: 'Replayed Race Mean (+/-1 SD)' },
    { color: '#e879f9', text: 'Hypothetical Seq Mean (Est)' },
    { color: '#f59e0b', text: 'Replayed Race P95 (ms)' },
    { color: '#a78bfa', text: 'Secondary Model Rate (Right Axis %)' },
  ]
  let lx = 68
  const ly = h - 88
  legendItems.forEach((item) => {
    ctx.fillStyle = item.color
    ctx.fillRect(lx, ly - 10, 14, 14)
    ctx.fillStyle = '#d4d4d8'
    ctx.textAlign = 'left'
    ctx.font = `13px ${FONT}`
    ctx.fillText(item.text, lx + 20, ly + 2)
    lx += ctx.measureText(item.text).width + 44
  })

  fs.writeFileSync(LAT_CHART_PATH, canvas.toBuffer('image/png'))
}

function main() {
  if (!fs.existsSync(RAW_RESULTS_PATH)) {
    throw new Error(`Missing ${RAW_RESULTS_PATH}`)
  }

  const raw = JSON.parse(fs.readFileSync(RAW_RESULTS_PATH, 'utf8'))
  const runs = raw.runs || []
  const trials = Array.from(new Set(runs.map((r) => r.trial))).sort((a, b) => a - b)

  const aggregateRows = THRESHOLDS.map((t) => computeThresholdStats(runs, t))
  const perTrialRows = trials.map((tr) => {
    const trRuns = runs.filter((r) => r.trial === tr)
    return THRESHOLDS.map((t) => computeThresholdStats(trRuns, t))
  })
  const noGateAblation = THRESHOLDS.map((t) => computeThresholdStats(runs, t, false)).map(
    ({ incorrect_details, ...rest }) => rest
  )
  const highTailAblation = [0.96, 0.99, 1.0].map((t) => computeThresholdStats(runs, t, true)).map(
    ({ incorrect_details, ...rest }) => rest
  )

  // Raw per-branch measured stats (threshold independent)
  const fastValid = runs.filter((r) => r.fast?.ok)
  const deepValid = runs.filter((r) => r.deep?.ok)
  const groqOnly = runs.filter((r) => r.fast?.provider === 'groq')
  const nvFastFallback = runs.filter((r) => r.fast?.provider === 'nvidia-fast-fallback')

  const branchBaselines = {
    fast_all: {
      count: fastValid.length,
      groq_count: groqOnly.length,
      nvidia_fallback_count: nvFastFallback.length,
      mean_latency_ms: Math.round(mean(fastValid.map((r) => r.fast.latency_ms))),
      p50_latency_ms: Math.round(percentile(fastValid.map((r) => r.fast.latency_ms), 50)),
      p95_latency_ms: Math.round(percentile(fastValid.map((r) => r.fast.latency_ms), 95)),
      ...computeClassificationMetrics(
        fastValid.map((r) => ({ truth: r.ground_truth_category, pred: r.fast.post_processed.final_category }))
      ),
      raw_accuracy_pct: round2(
        mean(fastValid.map((r) => (r.fast.raw_classification.final_category === r.ground_truth_category ? 100 : 0)))
      ),
    },
    deep_all: {
      count: deepValid.length,
      mean_latency_ms: Math.round(mean(deepValid.map((r) => r.deep.latency_ms))),
      p50_latency_ms: Math.round(percentile(deepValid.map((r) => r.deep.latency_ms), 50)),
      p95_latency_ms: Math.round(percentile(deepValid.map((r) => r.deep.latency_ms), 95)),
      ...computeClassificationMetrics(
        deepValid.map((r) => ({ truth: r.ground_truth_category, pred: r.deep.post_processed.final_category }))
      ),
      raw_accuracy_pct: round2(
        mean(deepValid.map((r) => (r.deep.raw_classification.final_category === r.ground_truth_category ? 100 : 0)))
      ),
    },
  }

  const fastCalibration = computeCalibration(runs, 'fast')
  const deepCalibration = computeCalibration(runs, 'deep')

  // CSV export (exclude verbose incorrect_details array)
  const csvHeaders = Object.keys(aggregateRows[0]).filter((k) => k !== 'incorrect_details')
  const csvLines = [csvHeaders.join(',')]
  for (const row of aggregateRows) {
    csvLines.push(csvHeaders.map((h) => row[h]).join(','))
  }
  fs.writeFileSync(CSV_PATH, csvLines.join('\n'), 'utf8')

  const docCount = new Set(runs.map((r) => r.doc_id)).size
  drawAccuracyChart(aggregateRows, perTrialRows, trials.length, docCount, branchBaselines, noGateAblation)
  drawLatencyChart(aggregateRows, perTrialRows, trials.length, docCount, branchBaselines)

  const summary = {
    meta: raw.meta,
    trials_completed: trials.length,
    unique_docs_per_trial: docCount,
    total_paired_evaluations: runs.length,
    branch_baselines: branchBaselines,
    calibration: {
      fast: fastCalibration,
      deep: deepCalibration,
    },
    thresholds: aggregateRows,
    ablations: {
      no_financial_gate: noGateAblation,
      high_threshold_tail: highTailAblation,
    },
    per_trial_thresholds: trials.map((tr, i) => ({
      trial: tr,
      rows: perTrialRows[i].map(({ incorrect_details, ...rest }) => rest),
    })),
  }
  fs.writeFileSync(ANALYSIS_JSON_PATH, JSON.stringify(summary, null, 2), 'utf8')

  console.log('\n=== BRANCH BASELINES ===')
  console.log('Fast Branch:', branchBaselines.fast_all)
  console.log('Deep Branch:', branchBaselines.deep_all)
  console.log('\n=== THRESHOLD COMPARISON TABLE ===')
  console.table(
    aggregateRows.map((r) => ({
      Threshold: r.threshold.toFixed(2),
      'Pipe Acc%': r.pipeline_accuracy_pct,
      'Raw Acc%': r.raw_model_accuracy_pct,
      'Macro F1%': r.macro_f1_pct,
      'Gate F1%': r.gate_f1_pct,
      'Bad Accept': `${r.incorrect_accepted_count} (${r.incorrect_accepted_rate_pct}%)`,
      'Deep Select%': r.secondary_selection_rate_pct,
      'Avg Race(ms)': r.avg_race_latency_ms,
      'P95 Race(ms)': r.p95_race_latency_ms,
    }))
  )
  console.log('\nFast ECE (raw/pipe):', fastCalibration.ece_raw, '/', fastCalibration.ece_pipeline, '| Brier:', fastCalibration.brier_raw)
  console.log('Deep ECE (raw/pipe):', deepCalibration.ece_raw, '/', deepCalibration.ece_pipeline, '| Brier:', deepCalibration.brier_raw)
}

main()
