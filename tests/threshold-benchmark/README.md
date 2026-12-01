# PaperWait Dual-Model Classification Confidence Threshold Benchmark

> **Objective:** Empirically evaluate whether PaperWait's implemented early-exit confidence threshold of **`0.85`** in `classifyDocument` (`src/utils/ai.ts`) is justified across `0.70`, `0.75`, `0.80`, `0.85`, `0.90`, and `0.95` using live API calls, calibration analysis, and controlled ablations.

---

## Executive Verdict

**No — `0.85` is not empirically justified by confidence discrimination in the current production system.**

Across **180 paired live evaluations** (**3 independent trials × 60 synthetic documents = 360 primary live API calls**; 100% HTTP/JSON parse success across both branches), **all six tested thresholds (`0.70`, `0.75`, `0.80`, `0.85`, `0.90`, `0.95`) produced identical production race behavior**:

- **Pipeline Accuracy:** `76.11%` (`137/180`) | **Raw LLM Accuracy (pre-heuristic):** `80.00%` (`144/180`)
- **Macro-F1 / Weighted-F1:** `69.80%` / `72.44%` | **Gate F1:** `85.07%`
- **Incorrect Early-Accepts:** `20/180` (`11.11%`) | **Deep Selection Rate:** `57.22%` (`103/180`)
- **Replayed Parallel Race Latency:** Mean **`4,494 ms`**, P50 **`5,082 ms`**, P95 **`9,821 ms`**

### Three Verified Root Causes

1. **Verbalized Confidence Saturation (`ECE = 0.13` raw / `0.17` pipeline on Fast; `0.16` / `0.20` on Deep):**  
   On **100% (`77/77`)** of Fast predictions eligible for early exit (`final_category` in `SIMPLE_FINANCIAL`), `openai/gpt-oss-20b` self-reported confidence **≥ `0.95`** (`0.95` × 68, `0.98` × 5, `0.99` × 4). On `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, **100% (`180/180`)** of outputs scored `0.95–0.99` (`mean = 0.96`). Tuning a cutoff anywhere inside `[0.70, 0.95]` filters **zero** financial decisions.
2. **Semantic Gating Dominates Numeric Gating:**  
   All `11/180` Fast predictions below `0.95` (`0.80–0.92`) fell in non-financial classes (`Miscellaneous`, `Personal`) and were already rejected by `isSimpleFinancial` before the `confidence_score >= threshold` comparison ran.
3. **Architecture & Post-Processing Bottlenecks Exceed Threshold Effects:**  
   - **Fast Outperformed Deep:** `openai/gpt-oss-20b` (`1,250 ms` mean, `1,749 ms` P95) achieved **`78.33%`** pipeline accuracy (`82.22%` raw, `74.04%` Macro-F1), outperforming `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` (`7,078 ms` mean, `10,998 ms` P95; **`75.56%`** pipeline accuracy, `79.44%` raw, `69.54%` Macro-F1).  
   - **`0.85` Default Collision (`src/utils/ai.ts:1504`):** `extractJsonFromText` sets `confidence_score = 0.85` whenever the model omits the field, colliding identically with `res.confidence_score >= 0.85` at line `1653`.  
   - **Deterministic Override Regressions (`-3.89 pp` drop):** `postProcessClassification` (`src/utils/ai.ts:1078-1335`) reduced race accuracy from `80.00%` raw to `76.11%` pipeline via reproducible substring/keyword collisions (e.g., `'end'` matching `"vENDor"` and `"WeekEND"`).

### Operational Recommendation

- **Recommended threshold among `[0.70..0.95]`:** **`0.90`** — under the untouched `isSimpleFinancial` pipeline it ties all other cutoffs (`76.11%` accuracy, `4,494 ms` avg latency) while avoiding the parser's `0.85` fallback collision (`line 1504`). More importantly, in the **No-Gate counterfactual ablation** (relaxing `isSimpleFinancial` so `Fast` handles all 18 classes unless low confidence), **`0.90` achieves the sole empirical peak (`78.89%` pipeline / `82.78%` raw accuracy, `74.98%` Macro-F1, `1,406 ms` mean latency, `2,276 ms` P95)** before tail latency spikes `+124%` (`5,089 ms` P95) and accuracy drops back to `78.33%` at `0.95`.
- **Do not raise threshold > `0.95`:** Counterfactual escalation above `0.95` (`0.96`, `0.99`, `1.00`) degrades pipeline accuracy (`76.11% -> 75.56%`) and increases mean latency by `+57.5%` (`4,494 ms -> 7,078 ms`).

---

## 1. Inspected Production Architecture

Verified directly from [`src/utils/ai.ts`](../../src/utils/ai.ts) without altering production code:

| Component | Exact Code Location | Verified Production Configuration |
| :--- | :--- | :--- |
| Confidence Gate Threshold | `src/utils/ai.ts:1653` (`handleFast`) | **`0.85`** (`if (res.confidence_score >= 0.85 && isSimpleFinancial)`) |
| Missing-Confidence Fallback | `src/utils/ai.ts:1504` (`extractJsonFromText`) | **`0.85`** default when `parsed.confidence_score` is non-numeric |
| Early-Exit Whitelist (`isSimpleFinancial`) | `src/utils/ai.ts:1652` (`handleFast`) | Raw pre-processed `res.final_category` in `['Receipts', 'Invoices', 'Bills', 'Utilities', 'Bank Documents', 'Tax Documents']` |
| Fast Model (`callFast`) | `src/utils/ai.ts:1510-1575` | Primary: Groq `openai/gpt-oss-20b` (`temp: 0.1`, `max_tokens: 1024`, `timeout: 6s`); Fallback: NVIDIA NIM `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` (`reasoning_budget: 0`, `max_tokens: 1024`, `timeout: 8s`) |
| Deep Model (`callDeepReasoning`) | `src/utils/ai.ts:1578-1610` | NVIDIA NIM `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` (`reasoning_budget: 512`, `temp: 0.1`, `max_tokens: 2048`, `timeout: 28s`) |
| Concurrent Dispatch & Arbitration | `src/utils/ai.ts:1615-1693` | Both branches launch simultaneously via `Promise` race **without `AbortController` cancellation**; if Deep finishes first (`handleDeep`), it resolves unconditionally regardless of confidence score |
| Post-Processing Heuristics | `src/utils/ai.ts:1078-1335` | `postProcessClassification(...)` runs **after** branch selection / `isSimpleFinancial` evaluation |
| Disaster Failover | `src/utils/ai.ts:1703-1765` | Cloudflare `@cf/zai-org/glm-4.7-flash` triggered only when both branches fail |

---

## 2. Dataset Design (`dataset.json`)

Created **`60` synthetic non-confidential documents** (`doc_001`–`doc_060`) in [`dataset.json`](./dataset.json) with pre-registered ground-truth categories prior to executing inference:

- **18 Categories Covered:** `Receipts`, `Invoices`, `Utilities`, `Bills`, `Bank Documents`, `Tax Documents`, `Identity Documents`, `Medical Records`, `Prescriptions`, `Lab Reports`, `Education`, `Certificates`, `Employment`, `Travel`, `Insurance`, `Legal Documents`, `Personal`, `Miscellaneous`.
- **Financial Gate Balance:** `26` `expectedIsSimpleFinancial = true` documents; `34` `expectedIsSimpleFinancial = false` documents.
- **7 Supported File Formats Represented:** `pdf` (`38`), `image` (`11`), `docx` (`3`), `txt` (`3`), `csv` (`2`), `xlsx` (`2`), `pptx` (`1`).
- **5 Difficulty Strata:**
  - `straightforward` (`25`) — clean canonical receipts, invoices, resumes, IDs, lab reports
  - `overlapping_financial_trap` (`14`; `17` total docs marked `isFinancialTrap = true` across the corpus) — non-financial docs carrying rupee/dollar totals, invoice/receipt tokens, taxes, or premiums (e.g., hotel/flight receipts, auto insurance cover notes, gym contracts, tuition receipts, pharmacy bills)
  - `ambiguous` (`9`) — edge-case utility notices, telecom vs utility bills, contractor 1099s, mixed folders
  - `noisy_ocr` (`6`) — blurred scans, thermal fade, skewed tables, OCR substitution errors (`l`→`1`, `S`→`5`)
  - `incomplete` (`6`) — truncated excerpts, partial headers, clipped footers
- **Folder Context:** Evaluated against the `16` default user folders in `metadata.default_existing_folders` (`Receipts`, `Invoices`, `Utility Bills`, `Bank Statements`, `Tax Documents`, `Education`, `Resume`, `Job Descriptions`, `Results`, `Government IDs`, `Medical Records`, `Insurance`, `Travel`, `Legal Documents`, `Certificates`, `Personal`).

---

## 3. Experimental Methodology & Latency Definitions

1. **Paired Live Recording (`run_benchmark.mjs`):**  
   Uses PaperWait's exact `systemPrompt` and `postProcessClassification` extracted/imported cleanly from `src/utils/ai.ts` (`extractJsonFromText` parity check with `confidence_was_defaulted` telemetry). Each `(trial, doc)` launches `callFastMeasured` and `callDeepMeasured` concurrently across **3 full trials** (`180` doc-trials = `360` primary HTTP calls), saving complete paired predictions and token usage incrementally to [`raw-results.json`](./raw-results.json).
2. **Respectful Quota Pacing:**  
   Live Groq inspection revealed an active workspace rate limit of **`8,000 TPM`** / **`1,000 RPD`** for `openai/gpt-oss-20b`. Because each Groq classification call averages `~2,007` tokens (`1,489` prompt + `517` completion), [`run_benchmark.mjs`](./run_benchmark.mjs) enforces dynamic `x-ratelimit-reset-tokens` token-bucket spacing between requests so latency reflects true inference latency rather than synthetic `429` storms. Across all `180` Fast calls, **176 (`97.8%`) succeeded directly on Groq** and **4 (`2.2%`) fell back cleanly to NVIDIA Fast** on Groq timeout/limit — accurately mirroring production behavior (`6s` fast timeout).
3. **Clear Distinction Between Measured vs. Replayed / Simulated Latencies:**
   - **Measured API Latencies (`fast.latency_ms`, `deep.latency_ms`):** Actual wall-clock HTTP round-trip timings recorded per request in `raw-results.json`.
   - **Replayed Parallel Race Latency:** Deterministic replay of PaperWait's concurrent race rules (`handleDeep` winning immediately if `t_deep < t_fast`; otherwise `fast` early-exiting iff `isSimpleFinancial && conf >= threshold`; else waiting for `t_deep`) over recorded paired response timings. This isolates threshold effects across all 6 thresholds cleanly on identical LLM outputs without cross-run temporal drift.
   - **Hypothetical Sequential Latency (Estimated):** Analytical model estimating latency if PaperWait waited for `Fast` (`t_fast`) before conditionally calling `Deep` (`t_fast + t_deep`) when gated out.

---

## 4. Results

### 4.1 Per-Branch Measured Baselines (`n = 180`, Threshold-Independent)

| Branch | Calls Completed | Provider Split | Mean Latency | P50 Latency | P95 Latency | Raw LLM Acc | Pipeline Acc | Macro-F1 | Weighted-F1 |
| :--- | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Fast (`gpt-oss-20b` + fallback)** | 180 / 180 (100%) | 176 Groq, 4 NVIDIA Fast | **1,250 ms** | **1,164 ms** | **1,749 ms** | **82.22%** (`148/180`) | **78.33%** (`141/180`) | **74.04%** | **75.96%** |
| **Deep (`Nemotron-30B-A3B`, budget=512)** | 180 / 180 (100%) | 180 NVIDIA Deep | 7,078 ms | 6,582 ms | 10,998 ms | 79.44% (`143/180`) | 75.56% (`136/180`) | 69.54% | 72.11% |

### 4.2 Comparative Threshold Table (`0.70` – `0.95`, `n = 180` Paired Evaluations)

Full columns exported in [`threshold-comparison.csv`](./threshold-comparison.csv).

| Threshold | Pipeline Acc | Raw Model Acc | Macro Prec | Macro Rec | Macro F1 | Weighted F1 | Gate F1 | Early-Accepts | Incorrect Early-Accepts | Secondary Selected | Avg Race Lat (Replayed) | P95 Race Lat (Replayed) | Avg Seq Lat (Est.) | Groq Cost (USD) |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **0.70** | 76.11% | 80.00% | 69.73% | 74.66% | 69.80% | 72.44% | 85.07% | 77 (42.78%) | 20 (11.11%) | 57.22% (103/180) | 4,494 ms | 9,821 ms | 5,204 ms | $0.046976 |
| **0.75** | 76.11% | 80.00% | 69.73% | 74.66% | 69.80% | 72.44% | 85.07% | 77 (42.78%) | 20 (11.11%) | 57.22% (103/180) | 4,494 ms | 9,821 ms | 5,204 ms | $0.046976 |
| **0.80** | 76.11% | 80.00% | 69.73% | 74.66% | 69.80% | 72.44% | 85.07% | 77 (42.78%) | 20 (11.11%) | 57.22% (103/180) | 4,494 ms | 9,821 ms | 5,204 ms | $0.046976 |
| **0.85** *(prod)* | **76.11%** | **80.00%** | **69.73%** | **74.66%** | **69.80%** | **72.44%** | **85.07%** | **77 (42.78%)** | **20 (11.11%)** | **57.22% (103/180)** | **4,494 ms** | **9,821 ms** | **5,204 ms** | **$0.046976** |
| **0.90** *(rec)* | 76.11% | 80.00% | 69.73% | 74.66% | 69.80% | 72.44% | 85.07% | 77 (42.78%) | 20 (11.11%) | 57.22% (103/180) | 4,494 ms | 9,821 ms | 5,204 ms | $0.046976 |
| **0.95** | 76.11% | 80.00% | 69.73% | 74.66% | 69.80% | 72.44% | 85.07% | 77 (42.78%) | 20 (11.11%) | 57.22% (103/180) | 4,494 ms | 9,821 ms | 5,204 ms | $0.046976 |

> **Trap Category Accuracy:** `84.31%` (`43/51` trap doc-trials) across all thresholds `0.70–0.95`, with only **`1`** incorrect trap early-accept (`doc_029` Trial 1: Auto Insurance misclassified as `Receipts` by Fast at `0.95` and rescued by Deep in Trials 1's pairwise comparison, whereas Fast got `doc_029` right directly in Trials 2 & 3).
> **Financial Document Accuracy:** `71.79%` across all thresholds (`doc_005`, `doc_007`, `doc_008`, `doc_012`, `doc_014`, `doc_021` accounting for repeating systematic errors).

### 4.3 Per-Trial Stability (`60` Docs / Trial)

| Trial | Fast Raw / Pipe Acc | Deep Raw / Pipe Acc | Race Raw / Pipe Acc (`0.70–0.95`) | Macro-F1 | Early-Accepts | Bad Accept | Fast Mean Lat | Deep Mean Lat | Race Mean Lat (P95) |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Trial 1** | 85.00% / 80.00% | 81.67% / 76.67% | 81.67% / 76.67% | 70.33% | 25 | 7 | 1,262 ms | 7,288 ms | 4,647 ms (9,518 ms) |
| **Trial 2** | 81.67% / 78.33% | 78.33% / 75.00% | 80.00% / 76.67% | 69.15% | 26 | 6 | 1,190 ms | 6,901 ms | 4,227 ms (8,641 ms) |
| **Trial 3** | 80.00% / 76.67% | 78.33% / 75.00% | 78.33% / 75.00% | 69.55% | 26 | 7 | 1,297 ms | 7,046 ms | 4,608 ms (10,695 ms) |
| **Aggregate / Mean** | **82.22% / 78.33%** | **79.44% / 75.56%** | **80.00% / 76.11%** | **69.80%** | **77 / 180** | **20 / 180** | **1,250 ms** | **7,078 ms** | **4,494 ms (9,821 ms)** |

### 4.4 Sensitivity Graphs

#### Accuracy, Macro-F1, and Incorrect Early-Accept Rate vs. Threshold
![Accuracy vs Threshold](./accuracy_vs_threshold.png)

#### Replayed Race Latency, Sequential Estimate, and Secondary Model Selection Rate vs. Threshold
![Latency vs Threshold](./latency_vs_threshold.png)

---

## 5. Confidence Calibration & Diminishing Returns Analysis

### 5.1 Reliability Diagram Data (Self-Reported Confidence vs. Empirical Accuracy)

- **Fast Branch (`openai/gpt-oss-20b` + 4 fallbacks):** **Raw ECE = `0.13`**, **Pipeline ECE = `0.17`**, **Raw Brier = `0.16`** (`Pipeline Brier = 0.20`).
- **Deep Branch (`Nemotron-30B-A3B`):** **Raw ECE = `0.16`**, **Pipeline ECE = `0.20`**, **Raw Brier = `0.19`** (`Pipeline Brier = 0.23`).

| Confidence Bin | Fast Count (`n=180`) | Fast Mean Conf | Fast Raw Acc | Fast Pipe Acc | Overconfidence Gap (Raw) | Deep Count (`n=180`) | Deep Mean Conf | Deep Raw Acc | Overconfidence Gap (Raw) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `< 0.70` | 0 | — | — | — | — | 0 | — | — | — |
| `0.70 – 0.75` | 0 | — | — | — | — | 0 | — | — | — |
| `0.75 – 0.80` | 0 | — | — | — | — | 0 | — | — | — |
| `0.80 – 0.85` | 1 | 0.80 | 100.00% | 100.00% | -0.20 | 0 | — | — | — |
| `0.85 – 0.90` | 4 *(2 defaulted)* | 0.85 | 25.00% | 25.00% | **+0.60** | 0 | — | — | — |
| `0.90 – 0.95` | 6 | 0.91 | 83.33% | 83.33% | +0.07 | 0 | — | — | — |
| **`0.95 – 1.00`** | **169 (93.9%)** | **0.95** | **83.43%** | **79.29%** | **+0.12** | **180 (100%)** | **0.96** | **79.44%** | **+0.16** |

> **Key Calibration Insight:** Modern instruction-tuned models exhibit severe **verbalized confidence bunching at `0.95–0.96`** (`147/180` Fast calls returned literally `0.95`; `162/180` Deep calls returned `0.95` or `0.96`). Furthermore, in the `0.85–0.90` bin, `2/4` occurrences came from the model omitting `confidence_score` and `extractJsonFromText` injecting `0.85`. Setting the production cutoff to `0.85` silently promotes missing-confidence JSON payloads right onto the acceptance boundary if the category happens to be financial.

### 5.2 Counterfactual Ablations (`n = 180`, Computed on Exact Recorded Responses)

To examine diminishing returns beyond the masked `0.70–0.95` plateau, two exact counterfactual sweeps were run on `raw-results.json`:

#### A. Removing the `isSimpleFinancial` Gate (`no_financial_gate` Ablation)
If PaperWait allowed `Fast` (`confidence_score >= threshold`) to early-exit across **all 18 categories**:

| Threshold | Early-Accept Rate | Pipeline Acc | Raw Acc | Macro-F1 | Bad Total Errors | Deep Selected | Avg Race Latency | P95 Race Latency |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `0.70` | 100.00% | 78.33% | 82.22% | 74.04% | 39 | 0.00% | 1,250 ms | 1,749 ms |
| `0.75` | 100.00% | 78.33% | 82.22% | 74.04% | 39 | 0.00% | 1,250 ms | 1,749 ms |
| `0.80` | 100.00% | 78.33% | 82.22% | 74.04% | 39 | 0.00% | 1,250 ms | 1,749 ms |
| `0.85` | 99.44% | 78.33% | 82.22% | 74.04% | 39 | 0.56% | 1,284 ms | 1,904 ms |
| **`0.90`** | **97.22%** | **78.89%** | **82.78%** | **74.98%** | **36** | **2.78%** | **1,406 ms** | **2,276 ms** |
| `0.95` | 93.89% | 78.33% | 82.22% | 74.40% | 35 | 6.11% | 1,632 ms | **5,089 ms** |

Notice the clear **diminishing/negative returns inflection after `0.90`**:
- Raising `0.85 -> 0.90` blocks ambiguous `0.85` guesses (`doc_015` T1 rescued by Deep), lifting Pipeline Accuracy to **`78.89%`** (`+0.56 pp`) and Macro-F1 to **`74.98%`**.
- Raising `0.90 -> 0.95` over-rejects `0.90–0.92` Fast predictions (`doc_058` T2 where Fast was correct at `0.92` and Deep was wrong), dropping accuracy back down (`78.89% -> 78.33%`) while exploding **P95 latency `+124%`** (`2,276 ms -> 5,089 ms`).

#### B. High-Threshold Tail (`> 0.95` Under Untouched `isSimpleFinancial` Gate)
| Threshold | Early-Accept Rate | Pipeline Acc | Raw Acc | Macro-F1 | Deep Selected | Avg Race Latency | P95 Race Latency |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `0.96` | 5.00% (`9/180`) | **75.56%** | 79.44% | 69.54% | 95.00% | 6,790 ms | 10,998 ms |
| `0.99` | 2.22% (`4/180`) | **75.56%** | 79.44% | 69.54% | 97.78% | 6,955 ms | 10,998 ms |
| `1.00` *(Deep-only)* | 0.00% | **75.56%** | 79.44% | 69.54% | 100.00% | **7,078 ms** | **10,998 ms** |

---

## 6. Root-Cause Error Attribution (`180` Paired Runs)

The benchmark uncovered three concrete, non-threshold bottlenecks directly explaining why accuracy plateaus below `80%`:

1. **`postProcessClassification` Substring Bug (`src/utils/ai.ts:1099`):**  
   `lowerFileName.includes('end')` (intended for end-term university exams) matched `"saas_vendor_oct.pdf"` (`vENDor`) and `"Weekend Checklist"`, overriding valid `Invoices` (`0.95–0.98`) and `Personal` (`0.95–0.96`) model predictions into **`Education`** on `6/6` paired runs (`doc_005` & `doc_050` across all 3 trials).
2. **`Form 16` vs. `PAN Card` Priority Collision (`src/utils/ai.ts:1191-1207, 1276` + Prompt Lines `1384` vs `1396`):**  
   `doc_012` (`form16_tds_fy26.pdf`) was correctly classified as **`Tax Documents`** by the raw LLMs (`3/3` Fast, `3/3` Deep), then deterministically forced into **`Identity Documents`** by employee PAN keyword matching. Combined with item #1, deterministic heuristics cut raw accuracy by **`-3.89 pp`** across all three regimes (`Fast: 82.22% -> 78.33%`; `Deep: 79.44% -> 75.56%`; `Race: 80.00% -> 76.11%`).
3. **`Bills` vs. `Utilities` & Medical Taxonomy Overlap (`src/utils/ai.ts:1385-1400`):**  
   - All `12/12` runs on `Utilities` docs (`doc_007`, `doc_008`, `doc_014`, `doc_021`) were classified as `Bills` (`0.95–0.99`) by both models because `systemPrompt` lists almost identical examples (`Electricity bills, water bills, gas bills, broadband bills`) under both `Bills` (`line 1388`, ordered first) and `Utilities` (`line 1400`).  
   - Similarly, `Medical Records` (`line 1385`: *"Medical prescription sheets..."*) directly overlaps `Prescriptions` (`line 1386`: *"Doctor prescription slips..."*). On `Prescriptions` and `Lab Reports` (`doc_030`, `doc_032`, `doc_049` Trial 1), Fast returned exact granular categories at `~1.1–1.4 s` while Deep collapsed them into generic `Medical Records` at `5.5–11.0 s` — yet `isSimpleFinancial` discarded Fast's correct answers cleanly every time.

---

## 7. API Consumption & Cost Measurement

- **Groq (`openai/gpt-oss-20b`, verified pricing `$0.075 / 1M` input tokens, `$0.30 / 1M` output tokens):**  
  - `176` successful Groq requests across 3 trials  
  - **`262,149`** input tokens (`$0.019661`) + **`91,050`** output tokens (`$0.027315`) = **`353,199` total Groq tokens**  
  - **Measured Groq Cost across full 180-run experiment:** **`$0.046976`** (~**`$0.26` per 1,000 documents**)
- **NVIDIA Fast Fallback (`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, `budget=0`):**  
  - `4` fallback triggers (`6,005` prompt + `801` completion = **`6,806` tokens**)
- **NVIDIA Deep Reasoning (`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, `budget=512`):**  
  - `180` concurrent calls executed (`271,755` prompt + `127,224` completion = **`398,979` tokens**) at **`$0`** direct token billing under `build.nvidia.com` prototyping tier (`40 RPM` limit)
- **Critical Parallel-Race Architectural Note:** Because `classifyDocument` fires both Fast and Deep concurrently with **no abort signal**, all `180` Deep calls still execute server-side across every threshold (`0.70–0.95`). Converting to **sequential gating at `0.90` (with No-Gate ablation)** would cut Deep backend token invocations by **`97.2%`** (`180 -> 5` calls) at `~156 ms` average latency overhead (`1,250 ms -> 1,406 ms`), whereas **sequential gating WITH `isSimpleFinancial`** would still invoke Deep on `57.22%` (`103/180`) of requests while worsening mean latency from `4,494 ms` to `5,204 ms` (`P95: 9,821 ms -> 11,309 ms`).

---

## 8. Experimental Limitations

1. **Synthetic Text-Injected Prompt Inputs:** To test the LLM router deterministically and rapidly without OCR variance or private user files, documents simulate condensed first-page OCR strings (including `[Visual Description]: ...` prefixes matching PaperWait's vision caption flow) rather than binary PDF/image byte extraction.
2. **Groq Free/Dev Tier Rate-Limit Pacing:** Active `GROQ_API_KEY` had an `8,000 TPM` ceiling, requiring dynamic inter-document backoff inside [`run_benchmark.mjs`](./run_benchmark.mjs) to avoid synthetic `429` saturation on Groq (`2.2%` natural fallback rate observed).
3. **Replayed Threshold Sweep Over Paired Live Runs:** Rather than spending `6 × 360 = 2,160` redundant live API calls, all 6 thresholds were evaluated against the exact `180` paired HTTP response traces (`n=60` docs × 3 trials) under comparable provider conditions (`temperature: 0.1`).
4. **Cloudflare Failover Not Exercised:** Both Groq/NVIDIA fallback paths resolved `180/180` (`100%`) requests within timeouts, so Cloudflare Workers AI failover latency (`@cf/zai-org/glm-4.7-flash`) was never triggered or billed.

---

## 9. Files & Reproduction

```
tests/threshold-benchmark/
├── dataset.json                 # 60 pre-labeled synthetic documents across 18 categories & 7 formats
├── run_benchmark.mjs            # Resumable live runner importing production prompt & postProcessClassification
├── analyze_results.mjs          # Threshold sweep, F1/ECE/Brier calibration, counterfactuals, PNG & CSV export
├── raw-results.json             # Complete 180 paired live Fast + Deep API responses & latencies
├── threshold-comparison.csv     # Side-by-side tabular comparison for 0.70..0.95
├── analysis-summary.json        # Full statistical breakdown, calibration bins, ablations & error details
├── accuracy_vs_threshold.png    # Generated Accuracy / Macro-F1 / Early-Accept Error graph
├── latency_vs_threshold.png     # Generated Replayed Latency / Sequential Estimate / Secondary Rate graph
└── README.md                    # This report
```

### Reproduce / Re-analyze Locally
```bash
# Recompute metrics, ablations, CSV, JSON summary, and regenerate PNG charts from saved live runs:
node tests/threshold-benchmark/analyze_results.mjs

# Execute live API trials from scratch (requires GROQ_API_KEY and NVIDIA_API_KEY_LLM in .env.local):
node tests/threshold-benchmark/run_benchmark.mjs --trials 3 --reset
```
