<div align="center">

# PaperWait

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Next.js](https://img.shields.io/badge/Next.js-16.2.10-09090b.svg?logo=next.js&logoColor=white)](https://nextjs.org/)
[![React](https://img.shields.io/badge/React-19-20232a.svg?logo=react&logoColor=61dafb)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-v4-0F172A.svg?logo=tailwind-css&logoColor=38BDF8)](https://tailwindcss.com/)
[![Supabase](https://img.shields.io/badge/Supabase-Postgres%20%2B%20pgvector-1C1C1C.svg?logo=supabase&logoColor=3ECF8E)](https://supabase.com/)
[![NVIDIA NIM](https://img.shields.io/badge/NVIDIA-NIM_APIs-1A1A1A.svg?logo=nvidia&logoColor=76B900)](https://build.nvidia.com/)
[![Groq](https://img.shields.io/badge/Groq-Fast_Inference-F55036.svg)](https://groq.com/)
[![Cloudflare Workers AI](https://img.shields.io/badge/Cloudflare-Workers_AI-1C1C1C.svg?logo=cloudflare&logoColor=F38020)](https://developers.cloudflare.com/workers-ai/)

**"Because waiting to find it isn't an option."**

_An AI-powered personal document vault built with Next.js, Supabase (`pgvector`), NVIDIA NIM, Groq, and Cloudflare Workers AI — featuring multi-format ingestion, dual-model racing classification, vision-language photo understanding, 1024-dimensional hybrid semantic search, and grounded RAG chat with page-level citations._

**[Live App (`paperwait.me`)](https://paperwait.me)** · **[Watch Demo](https://drive.google.com/file/d/1K95xMwCEcmCGVs2hF9aCWnMDlrArQdOy/view?usp=sharing)**

[Core Capabilities](#core-capabilities) · [System Architecture](#system-architecture) · [AI Models & Bounds](#ai-models-and-pipeline-configuration) · [Project Structure](#project-structure) · [API Reference](#api-reference) · [Getting Started](#getting-started) · [Security](#security-specifications)

</div>

---

## Core Capabilities

### Multi-Format Ingestion & Visual Previews
- **7 Document Families Supported**: Ingests **PDF**, **Images** (`PNG`, `JPG`, `JPEG` — plus client camera capture via **Take Photo**), **Word** (`.docx`, `.doc`), **Excel** (`.xlsx`), **PowerPoint** (`.pptx`, `.ppt`), **CSV** (`.csv`), and **Plain Text** (`.txt`) up to `50 MB` per file.
- **Direct + OCR Extraction Pipeline**:
  - **PDFs** use `pdfjs-dist` to extract digital text directly when a page yields more than `30` characters, and fall back selectively to `@napi-rs/canvas` rasterization (`scale: 1.5`, JPEG quality `80`) paired with NVIDIA Nemotron OCR (`nvidia/nemotron-ocr-v2`) under a `5`-worker concurrency ceiling.
  - **Images** larger than `1.5 MB` are downscaled cleanly (`maxDim: 1800px`, JPEG quality `85`) before OCR/vision inference; smaller images preserve raw bytes while detecting true MIME headers (`PNG`, `JPEG`, `WebP`, `GIF`) from buffer magic bytes.
  - **Office & Text** formats extract text server-side via `mammoth` (Word), `xlsx` (Excel sheets), `officeparser` (PowerPoint slides), and UTF-8 decoding (CSV/TXT), then render `1600x1200` HiDPI (`2x`) visual preview cards via `@napi-rs/canvas` (`Inter` and `Roboto Mono` fonts).
- **Preloaded Zero-Spinner Viewer**: Thumbnail previews on the dashboard and folders, page-1 previews, and CSV/TXT contents are preloaded and decoded with `img.decode()` prior to dismissing `VelocityLoader`, eliminating secondary in-pane preview loaders.
- **Duplicate Conflict Handling & Smart Photo Naming**: Detects existing filenames via modal prompt (`Replace Existing` or `Keep Both`), extracts batch filename hints across multi-file drops (`>= 50%` shared terms), and automatically renames generic camera/image filenames (`camera_capture_*`, `image_*`, `image.png`) into descriptive titles.

### Dual-Model Racing Classification & Summary Recovery
- **Fast Path vs. Deep Reasoning**: Dispatches Groq (`openai/gpt-oss-20b`, `6s` timeout with NVIDIA Nemotron `reasoning_budget: 0` failover) in parallel with NVIDIA Nemotron (`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, `reasoning_budget: 512`, `28s` timeout).
- **Early Financial Resolution**: Resolves early on the fast path strictly for transactional financial documents (`Receipts`, `Invoices`, `Bills`, `Utilities`, `Bank Documents`, `Tax Documents`) when confidence is `>= 0.85`; academic, identity, and employment files await deep reasoning.
- **Resilient Summary & Vision Pipeline**:
  - Camera photos and uploaded images receive direct visual descriptions from `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` with `nvidia/nemotron-3.5-super-vl-120b-a12b` fallback (`chat_template_kwargs: { enable_thinking: false }`).
  - Failed vision calls never overwrite valid OCR summaries with placeholders; text documents and fallback paths recover concise summaries via `generateSummary` (`qwen/qwen3.8-27b` → `openai/gpt-oss-20b` → NVIDIA Nemotron → Cloudflare `@cf/zai-org/glm-4.7-flash`) and first-page visual fallback for scanned PDFs.
- **Smart Folder Matching**: Resolves existing folders using filename keyword checks, case-insensitive exact match, plural/singular normalization, category synonyms, substring overlap, Levenshtein edit distance, and strict cross-category guards (for example preventing utility bills or IDs from routing into `Job Descriptions`, `Resume`, or `Government IDs`).

### Hybrid 1024-Dimensional Vector Semantic Search
- **Automatic Background Indexing**: Immediately after ingestion completes inside Next.js `after()`, `chunkDocument` splits text into `2000`-character chunks (`300`-character overlap, max `50` chunks per document) while preserving `--- Page N ---` and `--- Sheet: Name ---` boundaries.
- **Dense Embeddings + HNSW Index**: Generates `1024`-dimensional vectors with Cloudflare Workers AI (`@cf/qwen/qwen3-embedding-0.6b`) stored in PostgreSQL `public.document_chunks` with an HNSW cosine index (`m = 16`, `ef_construction = 64`).
- **Hybrid Scoring Engine**: Pools dense vector candidates (`match_threshold: 0.25`) alongside title and folder-name matches via joined `folders:folder_id(id, name)`, applies capped relevance boosts (exact title phrase `+0.35`, title keywords `+0.12`, folder match `+0.20`, chunk term `+0.05`), enforces a noise gate (`similarity >= 0.52` when zero keywords match), and filters results against a `0.42` floor and dynamic `topScore - 0.25` cutoff.

### Grounded RAG Document Chat Assistant
- **Strict Grounded Retrieval**: Embeds user queries with `@cf/qwen/qwen3-embedding-0.6b`, retrieves the top `15` chunks (`match_threshold: 0.2`, `16,000`-char context budget, up to `6` history messages), and synthesizes answers using Groq `openai/gpt-oss-120b` with automated failover to Cloudflare `@cf/zai-org/glm-4.7-flash`.
- **Interactive Rich UI**: Floating responsive panel (`DocumentChat`) with auto-focus on open, automatic background indexing trigger for unindexed files, custom Markdown rendering (tables, lists, headings, copyable code blocks, citation chips), verified `[Document: ..., Page N]` links that auto-dismiss the chat overlay on navigation, confirmation modal before clearing chat history, and synchronized persistence in `public.chat_messages` + client `localStorage`.

---

## System Architecture

### 1. Ingestion, Classification & Indexing Pipeline

```mermaid
flowchart TD
    User(["Browser / Camera"]) -->|"1. Direct Upload"| Bucket[("Storage: documents")]
    User -->|"2. POST /api/upload"| Upload["Auth + DB Row (status = processing)"]
    Upload -->|"Next.js after() Job"| Router{"File Format"}

    Router -->|"PDF"| Pdf["PDF.js Extract / Nemotron OCR"]
    Router -->|"Image"| Img["MIME Detect + OCR + Vision Summary"]
    Router -->|"Office / CSV / TXT"| Office["mammoth / xlsx / officeparser / UTF-8"]

    Pdf --> Race["Dual-Model Racing Classifier"]
    Img --> Race
    Office --> Race

    Race -->|"Fast Path (6-8s)"| Fast["Groq gpt-oss-20b / Nemotron"]
    Race -->|"Deep Path (28s)"| Deep["NVIDIA Nemotron-3-Nano (budget 512)"]
    Fast -->|"Financial & conf >= 0.85"| Post["Folder Match & Summary Recovery"]
    Fast -->|"Complex / Low Conf"| Deep
    Deep --> Post
    Deep -->|"Primary Failed"| Cf["Cloudflare glm-4.7-flash Failover"]
    Cf --> Post

    Post --> Done["Save Preview (.png) + DB status = done"]
    Done --> Idx["indexDocument(): 2k Chunks -> Qwen3 1024-d -> pgvector"]
```

### 2. Hybrid Search & Grounded RAG Chat Pipeline

```mermaid
flowchart LR
    Query(["Query / Chat Prompt"]) --> Auth{"Authenticated?"}
    Auth -->|"No"| Err["401 Unauthorized"]
    Auth -->|"Yes"| Embed["Qwen3 1024-d Embedding"]
    Embed --> RPC["RPC: match_document_chunks"]

    subgraph Search["POST /api/ai/search"]
        Score["Hybrid Boost + Noise Gate (>= 0.42)"] --> Snip["Deduplicate + Cleaned Snippets"]
    end

    subgraph Chat["POST /api/ai/chat"]
        Groq["Primary: Groq gpt-oss-120b"] -->|"Failover"| CfChat["Cloudflare glm-4.7-flash"]
        Groq --> Save["Persist public.chat_messages"]
        CfChat --> Save
    end

    RPC -->|"Threshold 0.25 + Title/Folder Pool"| Score
    RPC -->|"Top 15 Chunks + 6 Turns"| Groq
```

### 3. Dual-Model Racing Decision Flow

```text
                    Condensed OCR / Visual Context + Existing Folders
                                           |
                       +-------------------+-------------------+
                       | (Parallel Race)                       |
                       v                                       v
            [Fast Path Classifier]                 [Deep Reasoning Classifier]
      Groq openai/gpt-oss-20b (6s ceiling)     NVIDIA Nemotron-3-Nano (budget: 512)
      or Nemotron (budget: 0, 8s ceiling)               (28s ceiling)
                       |                                       |
                       v                                       |
        Simple Financial Category AND                          |
            Confidence >= 0.85?                                |
            /                \                                 |
          YES                 NO                               |
           |                   \---------\                     |
           v                              v                    v
   Early Fast Resolve               Await Deep Reasoning Winner
                                    (Failover -> Cloudflare GLM-4.7-Flash)
                                                  |
                                                  v
                           postProcessClassification + Cross-Category Guards
                           + Summary Recovery Check -> Folder Placement
```

---

## AI Models and Pipeline Configuration

### Model Registry (Verified Against Source)

| Pipeline Stage | Primary Model | Fallback Chain | Runtime Settings | Source |
| :--- | :--- | :--- | :--- | :--- |
| **OCR Ingestion** | NVIDIA `nvidia/nemotron-ocr-v2` | Retries `1x` with backoff | `15s` timeout, concurrency limit `5` (PDF) | [src/utils/ai.ts](src/utils/ai.ts) |
| **Image Vision Summary** | NVIDIA `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | NVIDIA `nvidia/nemotron-3.5-super-vl-120b-a12b` → OCR `generateSummary` | `enable_thinking: false`, `max_tokens: 256` | [src/utils/ai.ts](src/utils/ai.ts) |
| **Fast Classification** | Groq `openai/gpt-oss-20b` | NVIDIA `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` (`reasoning_budget: 0`) | JSON mode, `6s` Groq / `8s` NVIDIA timeout | [src/utils/ai.ts](src/utils/ai.ts) |
| **Deep Classification** | NVIDIA `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | Fast Path result → Cloudflare `@cf/zai-org/glm-4.7-flash` | `reasoning_budget: 512`, `max_tokens: 2048`, `28s` timeout | [src/utils/ai.ts](src/utils/ai.ts) |
| **Text Summary Recovery** | Groq `qwen/qwen3.8-27b` | Groq `openai/gpt-oss-20b` → NVIDIA Nemotron → Cloudflare `@cf/zai-org/glm-4.7-flash` | `<think>` stripped, `max_tokens: 256` | [src/utils/ai.ts](src/utils/ai.ts) |
| **Vector Embeddings** | Cloudflare `@cf/qwen/qwen3-embedding-0.6b` | None (required for search/indexing) | `1024` dimensions, batch size `15`/`20`, `30s` timeout | [src/utils/semantic/embeddings.ts](src/utils/semantic/embeddings.ts) |
| **RAG Chat Synthesis** | Groq `openai/gpt-oss-120b` | Cloudflare `@cf/zai-org/glm-4.7-flash` | `max_tokens: 1500` (Groq) / `1200` (CF), `45s` timeout | [src/app/api/ai/chat/route.ts](src/app/api/ai/chat/route.ts) |

### Configured Pipeline Bounds & Thresholds

| Parameter | Configured Value | Source File |
| :--- | :--- | :--- |
| **Maximum Upload Size** | `50 MB` (`52,428,800` bytes bucket limit) | [20260715000000_init.sql](supabase/migrations/20260715000000_init.sql) |
| **OCR Image Compression Trigger** | Buffers `> 1,500,000` bytes scaled to max `1800px` JPEG | [src/app/api/upload/route.ts](src/app/api/upload/route.ts) |
| **Chunk Size / Overlap / Cap** | `2,000` chars / `300` overlap / max `50` chunks per document | [chunker.ts](src/utils/semantic/chunker.ts), [indexer.ts](src/utils/semantic/indexer.ts) |
| **Vector Index Configuration** | `extensions.vector(1024)`, HNSW cosine (`m = 16`, `ef_construction = 64`) | [20261019000000_document_embeddings.sql](supabase/migrations/20261019000000_document_embeddings.sql) |
| **Hybrid Search Floors** | Vector threshold `0.25`, no-keyword floor `0.52`, output floor `0.42` | [src/app/api/ai/search/route.ts](src/app/api/ai/search/route.ts) |
| **RAG Context Window** | Top `15` chunks (`match_threshold: 0.2`), max `16,000` context chars, `6` history turns | [src/app/api/ai/chat/route.ts](src/app/api/ai/chat/route.ts) |
| **Serverless Route Ceilings** | Upload `60s`, Chat `55s`, Index `55s`, Search `30s` | `src/app/api/**/route.ts` |

### Folder Auto-Routing Rules Matrix

| Document Type | Content & Filename Signals | Resolved Folder | Category |
| :--- | :--- | :--- | :--- |
| **Resumes / CVs** | `resume`, `cv`, `curriculum vitae`, `professional summary` + `education` | `Resume` | `Employment` |
| **Job Descriptions** | `jd`, `jaf`, `job description`, `job announcement form`, `stipend`/`ctc` | `Job Descriptions` | `Employment` |
| **Exams & Admit Cards** | `admit card`, `hall ticket`, `question paper`, `midsem`/`endsem` | `Education` | `Education` |
| **Study Material & Notes** | `lecture`, `notes`, `study material`, `module`, `interview guide` | `Education` | `Education` |
| **Marksheets & Results** | `marksheet`, `grade card`, `statement of marks`, `transcript`, `cbse`/`icse` | Matched candidate folder or `Results` | `Education` |
| **Government IDs** | `aadhaar`, `pan`, `passport`, `voter`, `driving license`, `unique identification` | `Government IDs` | `Identity Documents` |
| **Transport & MV Tax** | `transport department`, `goods carrier`, `mv tax`, `rto` | Matched owner folder or `Transport Department Jharkhand` | `Bills` |
| **Photos without Heavy Text** | Visual summary present and OCR text `< 150` chars under `Personal`/`Misc` | `Photos` | `Photos` |
| **Existing User Folders** | Word match in filename, plural normalization, substring, or Levenshtein match | Preserves matched folder | Dynamic |

---

## Project Structure

```text
PaperWeight/
├── supabase/migrations/
│   ├── 20260715000000_init.sql                    # Core folders, documents, RLS & private storage bucket
│   ├── 20261019000000_document_embeddings.sql     # pgvector HNSW chunks, index status & match_document_chunks RPC
│   └── 20261019010000_chat_history.sql            # Persistent chat_messages table & RLS policies
├── src/
│   ├── proxy.ts                                   # Next.js 16 session refresh proxy middleware
│   ├── utils/
│   │   ├── ai.ts                                  # PDF/image OCR, dual-model racing, vision/text summaries, Canvas cards
│   │   ├── semantic/
│   │   │   ├── chunker.ts                         # Page/sheet-aware 2000-char chunker & fingerprint hashing
│   │   │   ├── embeddings.ts                      # Cloudflare Qwen3 1024-d batched & query embeddings
│   │   │   └── indexer.ts                         # Idempotent pgvector indexer & backfill selector
│   │   └── supabase/                              # Client, Server (cookie-aware), and Proxy Supabase helpers
│   ├── components/
│   │   ├── DocumentChat.tsx                       # Floating RAG assistant with Markdown renderer & auto-dismiss
│   │   ├── SemanticSearch.tsx                     # Live hybrid search UI with snippet cleaner & highlights
│   │   ├── DocumentRow.tsx                        # Document list item with eager thumbnail badge fallback
│   │   ├── GlobalRouteLoader.tsx                  # Route navigation overlay controller (app-loading-start/stop)
│   │   ├── VelocityLoader.tsx                     # Fullscreen loading transition component
│   │   ├── SearchInput.tsx                        # Debounced / Enter-ready search input
│   │   └── ConfirmModal.tsx                       # Shared destructive action confirmation dialog
│   └── app/
│       ├── page.tsx                               # Public landing page with interactive pipeline sandbox
│       ├── login/, signup/, forgot-password/, reset-password/, auth/callback/
│       ├── dashboard/
│       │   ├── layout.tsx                         # Dashboard shell, UploadProvider, chat mount, duplicate conflict modal
│       │   ├── UploadContext.tsx                  # Direct storage upload queue, batch hints, polling
│       │   ├── page.tsx                           # Folder grid, drag/drop uploader, live camera capture, search view
│       │   ├── folder/[id]/page.tsx               # Folder & uncategorized view with bulk delete & preloaded thumbnails
│       │   └── document/[id]/page.tsx             # Split viewer (PDF/image/CSV/TXT/Office) & AI Analysis Insight card
│       └── api/                                   # Next.js App Router backend endpoints
└── .env.local.example                             # Environment template
```

---

## API Reference

All endpoints enforce authenticated Supabase user sessions (`supabase.auth.getUser()`) and row-level ownership.

### Documents & Folders

| Method | Endpoint | Purpose | Source |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/upload` | Creates/resets DB doc row and triggers `after()` OCR, vision/classification, preview upload, and semantic indexing (`maxDuration: 60s`). | [src/app/api/upload/route.ts](src/app/api/upload/route.ts) |
| `GET` | `/api/documents/[id]` | Streams raw document text content from Supabase Storage (used by CSV/TXT viewers). | [src/app/api/documents/[id]/route.ts](src/app/api/documents/[id]/route.ts) |
| `PATCH` | `/api/documents/[id]` | Moves a document to a validated user folder or `null` (Uncategorized). | [src/app/api/documents/[id]/route.ts](src/app/api/documents/[id]/route.ts) |
| `DELETE` | `/api/documents/[id]` | Permanently removes the storage file, generated preview thumbnail, and DB record. | [src/app/api/documents/[id]/route.ts](src/app/api/documents/[id]/route.ts) |
| `POST` | `/api/documents/[id]/preview` | Regenerates the `.png` visual preview card on demand and returns a `3600s` signed URL. | [src/app/api/documents/[id]/preview/route.ts](src/app/api/documents/[id]/preview/route.ts) |
| `POST` | `/api/folders` | Creates a sanitized user folder (unique name per user, max `100` chars). | [src/app/api/folders/route.ts](src/app/api/folders/route.ts) |
| `PATCH` | `/api/folders/[id]` | Renames an existing user-owned folder. | [src/app/api/folders/[id]/route.ts](src/app/api/folders/[id]/route.ts) |
| `DELETE` | `/api/folders/[id]` | Deletes a folder alongside all contained documents, storage objects, and previews. | [src/app/api/folders/[id]/route.ts](src/app/api/folders/[id]/route.ts) |
| `DELETE` | `/api/folders/[id]/documents` | Purges all documents inside a folder (or `uncategorized` where `folder_id IS NULL`). | [src/app/api/folders/[id]/documents/route.ts](src/app/api/folders/[id]/documents/route.ts) |

### Semantic Search, Indexing & RAG Chat

| Method | Endpoint | Purpose | Source |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/ai/search` | 1024-d hybrid semantic search with keyword/title/folder scoring and snippet extraction (`limit` clamped `1..30`, `maxDuration: 30s`). | [src/app/api/ai/search/route.ts](src/app/api/ai/search/route.ts) |
| `POST` | `/api/ai/index` | Indexes provided `documentIds` or backfills unindexed `done` docs (bounded to `2` documents per call, `maxDuration: 55s`). | [src/app/api/ai/index/route.ts](src/app/api/ai/index/route.ts) |
| `GET` | `/api/ai/index-status` | Returns counts for `total`, `indexed`, `unindexed`, `pending`, `failed`, `indexing`, and `isFullyIndexed`. | [src/app/api/ai/index-status/route.ts](src/app/api/ai/index-status/route.ts) |
| `POST` | `/api/ai/chat` | Grounded multi-turn RAG Q&A against top-15 retrieved chunks with Groq primary, Cloudflare fallback, and history persistence (`maxDuration: 55s`). | [src/app/api/ai/chat/route.ts](src/app/api/ai/chat/route.ts) |
| `GET` | `/api/ai/chat/history` | Fetches up to `100` chronological chat turns with cited `sources` for the authenticated user. | [src/app/api/ai/chat/history/route.ts](src/app/api/ai/chat/history/route.ts) |
| `DELETE` | `/api/ai/chat/history` | Clears all stored chat turns in `public.chat_messages` for the authenticated user. | [src/app/api/ai/chat/history/route.ts](src/app/api/ai/chat/history/route.ts) |

---

## Getting Started

### 1. Prerequisites
- **Node.js 20+** and `npm`
- A **Supabase** project (Auth, PostgreSQL with `pgvector`, and Storage)
- API keys for **NVIDIA NIM**, **Groq**, and **Cloudflare Workers AI**

### 2. Install Dependencies & Configure Environment

```bash
git clone https://github.com/aayushverma246-ai/PaperWait.git
cd PaperWait
npm install
cp .env.local.example .env.local
```

Configure `.env.local`:

| Variable | Usage | Required |
| :--- | :--- | :---: |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL | **Yes** |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Public anon key used by browser/SSR clients & proxy middleware | **Yes** |
| `SUPABASE_SERVICE_ROLE_KEY` | Service role key used strictly inside `after()` background jobs & `indexer.ts` | **Yes** |
| `NVIDIA_API_KEY_OCR` | NVIDIA NIM credential for `nvidia/nemotron-ocr-v2` | **Yes** |
| `NVIDIA_API_KEY_LLM` | NVIDIA NIM credential for Nemotron reasoning & vision models | **Yes** |
| `GROQ_API_KEY` | Groq API credential (`gpt-oss-20b`, `gpt-oss-120b`, `qwen3.8-27b`) | **Yes** |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID for Qwen3 embeddings & `@cf/zai-org/glm-4.7-flash` failover | **Yes** |
| `CLOUDFLARE_API_TOKEN` | Cloudflare Workers AI bearer token | **Yes** |
| `GOTENBERG_URL` | Present in `.env.local.example`; currently unused in runtime handlers | _No_ |

### 3. Apply Database & Storage Migrations

Execute the three migration files in `supabase/migrations/` in chronological order in your Supabase SQL Editor or via Supabase CLI (`supabase db push`):

1. `supabase/migrations/20260715000000_init.sql` — creates `public.folders`, `public.documents`, RLS policies, private `documents` bucket (`50 MB`), and storage object policies.
2. `supabase/migrations/20261019000000_document_embeddings.sql` — enables `vector`, creates `public.document_chunks`, `public.document_index_status`, the HNSW cosine index (`m = 16`, `ef_construction = 64`), and `public.match_document_chunks`.
3. `supabase/migrations/20261019010000_chat_history.sql` — creates `public.chat_messages` with RLS policies.

<details>
<summary><strong>View exact pgvector search RPC and Storage RLS policies from migrations</strong></summary>

```sql
CREATE INDEX IF NOT EXISTS idx_document_chunks_embedding_hnsw
  ON public.document_chunks
  USING hnsw (embedding extensions.vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE OR REPLACE FUNCTION public.match_document_chunks(
  query_embedding extensions.vector(1024),
  match_user_id UUID,
  match_threshold FLOAT DEFAULT 0.3,
  match_count INT DEFAULT 10
)
RETURNS TABLE (
  id UUID,
  document_id UUID,
  chunk_index INTEGER,
  chunk_text TEXT,
  page_number INTEGER,
  source_metadata JSONB,
  similarity FLOAT
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, extensions
AS $$
BEGIN
  RETURN QUERY
  SELECT
    dc.id,
    dc.document_id,
    dc.chunk_index,
    dc.chunk_text,
    dc.page_number,
    dc.source_metadata,
    1 - (dc.embedding <=> query_embedding) AS similarity
  FROM public.document_chunks dc
  WHERE dc.user_id = match_user_id
    AND dc.embedding IS NOT NULL
    AND 1 - (dc.embedding <=> query_embedding) > match_threshold
  ORDER BY dc.embedding <=> query_embedding
  LIMIT match_count;
END;
$$;
```

```sql
CREATE POLICY "Allow users to read their own folder"
  ON storage.objects FOR SELECT
  USING ( bucket_id = 'documents' AND (auth.uid()::text = (storage.foldername(name))[1]) );

CREATE POLICY "Allow users to insert into their own folder"
  ON storage.objects FOR INSERT
  WITH CHECK ( bucket_id = 'documents' AND (auth.uid()::text = (storage.foldername(name))[1]) );

CREATE POLICY "Allow users to update their own folder"
  ON storage.objects FOR UPDATE
  USING ( bucket_id = 'documents' AND (auth.uid()::text = (storage.foldername(name))[1]) );

CREATE POLICY "Allow users to delete their own folder"
  ON storage.objects FOR DELETE
  USING ( bucket_id = 'documents' AND (auth.uid()::text = (storage.foldername(name))[1]) );
```

</details>

### 4. Run Locally or Build for Production

```bash
# Development server (http://localhost:3000)
npm run dev

# Production TypeScript & Turbopack build
npm run build

# ESLint check
npm run lint
```

> Note: Next.js 16 configures `serverExternalPackages` in [next.config.ts](next.config.ts) for `@napi-rs/canvas`, `pdfjs-dist`, `mammoth`, `xlsx`, and `officeparser`, and uses `src/proxy.ts` instead of legacy `middleware.ts`.

---

## Security Specifications

1. **Zero Client Secret Exposure**: All LLM, vision, OCR, embedding, and Supabase service-role credentials execute strictly in server route handlers and `src/utils/`.
2. **PostgreSQL Row Level Security (RLS)**: All five application tables (`folders`, `documents`, `document_chunks`, `document_index_status`, `chat_messages`) enforce `auth.uid() = user_id` policies. Vector similarity search (`public.match_document_chunks`) executes with `SECURITY INVOKER` and fixed `search_path = public, extensions`.
3. **Private Storage Path Isolation**: Supabase Storage objects reside in the non-public `documents` bucket scoped under each user's UUID prefix (`storage.foldername(name)[1]`), accessed via time-bounded (`3600s`) signed URLs.
4. **PostgreSQL Control-Char & Tag Sanitization**: Extracted OCR text and descriptions pass through `sanitizePostgresString` (stripping null bytes and invalid control sequences), and folder inputs strip HTML tags before insertion.
5. **Grounded RAG Prompt Boundaries**: System prompts instruct models to treat retrieved chunks strictly as untrusted data and cite sources explicitly without inventing facts outside retrieved excerpts.

---

## License

This project is licensed under the [MIT License](LICENSE).
