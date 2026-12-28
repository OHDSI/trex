---
sidebar_position: 9
---

# ai — In-Process LLM Inference

The `ai` extension runs LLM inference inside the Trex process via
[llama.cpp](https://github.com/ggml-org/llama.cpp). It supports text
generation, chat-format prompting, and embeddings, with optional GPU
offload. Models are loaded once and held in memory; subsequent calls reuse
the loaded weights.

Use it when you want LLM output to appear *inside* a SQL pipeline — alongside
analytical queries, transform models, or batch jobs — without round-tripping
to an external API. For interactive chat or production-scale traffic to a
managed model, prefer a dedicated inference server.

## How it works

```mermaid
flowchart TD
    SQL["SQL caller"]
    SQL -->|trex_ai_load_model| Mgr["Model manager"]
    Mgr -->|loads .gguf into RAM/VRAM| Mem["Loaded model"]
    SQL -->|trex_ai_generate / chat / embed| Ctx["Inference context"]
    Mem --> Ctx
    Ctx -->|tokens| SQL
```

Models are GGUF format — quantized weights compatible with llama.cpp. Smaller
quantizations (Q4_K_M) trade quality for speed and memory; Q8_0 sits in
between. Which GPU backends exist depends on the build (Vulkan on Linux,
Metal on Apple, CUDA in the CUDA image), but models run on the CPU unless you
offload layers with `n_gpu_layers` when loading.

All functions are scalar and return VARCHAR — usually a JSON string. Failures
are returned as a string starting with `Error:` (or a JSON object with an
`error` key for chat and batch) rather than raised as SQL errors, so check the
result.

## Typical workflow

```sql
-- One-time: download a model from Hugging Face (org/repo shorthand)
SELECT trex_ai_download_model(
  'aladar/TinyLLama-v0-GGUF',
  'TinyLLama-v0.Q8_0.gguf',
  '/models'
);

-- Load into memory under an alias (path first, alias second)
SELECT trex_ai_load_model('/models/TinyLLama-v0.Q8_0.gguf', 'chat');

-- Generate text
SELECT trex_ai_generate(
  'chat',
  'Summarize the OMOP CDM in two sentences.',
  '{"temperature": 0.8, "max_tokens": 100}'
);

-- For embeddings, load a separate embedding model
SELECT trex_ai_load_model_for_embeddings('/models/all-MiniLM-L6-v2.gguf', 'embed');
SELECT trex_ai_embed('embed', 'patient note about diabetes diagnosis');

-- What is loaded?
SELECT trex_ai_list_loaded();
```

## Functions

### Model management

#### `trex_ai_download_model(source, filename, output_dir)`

Download a GGUF file. `source` is either a full `http(s)://` URL or an
`<org>/<repo>` Hugging Face shorthand, which expands to
`https://huggingface.co/<org>/<repo>/resolve/main/<filename>` (the filename is
then required). `.gguf` is appended to the filename if missing. If
`output_dir` is empty or starts with `{` (the legacy options argument), the
file goes to `./models`.

**Returns:** JSON — `{"status": "success", "filename": ..., "size": ..., "validated": true}`
(`validated` is `false` with a warning when the file lacks the GGUF magic
bytes), or `{"status": "already_exists", ...}` when the target file already
exists (it is not re-downloaded or size-checked).

```sql
SELECT trex_ai_download_model(
  'aladar/TinyLLama-v0-GGUF',
  'TinyLLama-v0.Q8_0.gguf',
  '/models'
);
```

#### `trex_ai_load_model(model_path, alias_or_config)`

Load a model into memory. The second argument is either the alias that
subsequent inference calls reference, or a JSON config object — in which case
the alias is the file name without extension. Loading is synchronous and can
take seconds for large models.

Config keys: `n_ctx` (default 2048), `n_gpu_layers` (default 0 = CPU only),
`num_threads` (default 4), `batch_size` (default 512), `memory_f16`,
`use_mlock`, `flash_attn` (`true`/`false` or -1/0/1), `pooling_type`
(`auto`, `none`, `mean`, `cls`, `last`).

**Returns:** JSON — `{"status": "success", "model_name": ..., "path": ...}`.

```sql
SELECT trex_ai_load_model('/models/llama-2-7b.Q4_K_M.gguf', 'llama2');

-- With a config instead of an alias (alias becomes 'llama-2-7b.Q4_K_M')
SELECT trex_ai_load_model('/models/llama-2-7b.Q4_K_M.gguf',
                          '{"n_ctx": 4096, "n_gpu_layers": 99}');
```

#### `trex_ai_load_model_for_embeddings(model_path, alias_or_config)`

Same as `trex_ai_load_model` but with embedding output enabled. Pooling
defaults to the model architecture's own (CLS for BERT, mean for
nomic-embed, …); override with `pooling_type` in the config. Use with
embedding models such as MiniLM or `nomic-embed-text`.

```sql
SELECT trex_ai_load_model_for_embeddings('/models/nomic-embed.gguf', 'embed-model');
```

A model loaded for embeddings is a separate load from a generation model —
load the file twice under different aliases if you need both.

#### `trex_ai_unload_model(model_name)`

Free the model's memory. Returns `{"status": "success", "model_name": ...}`.

```sql
SELECT trex_ai_unload_model('llama2');
```

#### `trex_ai_list_loaded()` and `trex_ai_list_models(path)`

Both return a JSON array of the aliases currently loaded, e.g.
`["llama2", "embed-model"]`. `trex_ai_list_models` ignores its argument; it does
not scan a directory.

```sql
SELECT trex_ai_list_loaded();
```

#### `trex_ai_model_info(model_name)`

Return `{"name": ..., "status": "loaded", "memory_usage": 0}` for a loaded
model, or `Error: Model not found`.

```sql
SELECT trex_ai_model_info('llama2');
```

### Inference

#### `trex_ai_generate(model_name, prompt, options)`

Single-prompt text completion. Returns the generated text. `options` is a
JSON object (may be `'{}'`):

| Option | Default | Description |
|--------|---------|-------------|
| `temperature` | 0.8 | Sampling temperature. Lower = more deterministic. |
| `top_p` | 0.9 | Nucleus sampling cutoff. |
| `top_k` | 40 | Top-k sampling. |
| `max_tokens` | 100 | Output length cap. |

Only these four keys are honored; any other keys are ignored.

```sql
SELECT trex_ai_generate(
  'llama2',
  'Explain SQL joins in one paragraph.',
  '{"temperature": 0.3, "max_tokens": 200}'
);
```

#### `trex_ai_chat(model_name, messages, options)`

Chat-format inference. `messages` is a JSON array of `{role, content}`
objects with roles `system`, `user` and `assistant`. The messages are
rendered as a plain `System: … / User: … / Assistant: …` transcript (not the
model's own chat template) and completed with the same options as
`trex_ai_generate`.

**Returns:** JSON — `{"content": ..., "role": "assistant", "model": ...}`.

```sql
SELECT trex_ai_chat(
  'llama2',
  '[
    {"role":"system","content":"You are a SQL expert."},
    {"role":"user","content":"What is trexsql?"}
  ]',
  '{"temperature": 0.5}'
);
```

#### `trex_ai_embed(model_name, text)`

Generate an embedding vector with a model loaded via
`trex_ai_load_model_for_embeddings`.

**Returns:** JSON — `{"embeddings": [0.012, -0.034, ...]}` (e.g. 384 floats
for MiniLM-L6).

```sql
SELECT trex_ai_embed('embed-model', 'patient diagnosis note');

-- As a FLOAT[] for similarity functions
SELECT (json_extract(trex_ai_embed('embed-model', 'note'), '$.embeddings'))::FLOAT[];
```

### Batch processing

#### `trex_ai_batch_process(request_json)` and `trex_ai_batch_result(request_id)`

`trex_ai_batch_process` queues a single prompt —
`{"model": ..., "prompt": ..., "max_tokens": ..., "temperature": ..., "top_p": ..., "top_k": ...}` —
and returns `{"request_id": "batch_<n>", "status": "queued"}`.
`trex_ai_batch_result` returns
`{"request_id", "success", "response", "error_message"}`.

:::warning
No worker drains the batch queue in the current build, so
`trex_ai_batch_result` reports `success: false` with `Request not found`. Call
`trex_ai_generate` per row instead.
:::

### System status

The status functions return JSON strings; cast to `JSON` for ergonomics in
SQL.

| Function | Returns |
|----------|---------|
| `trex_ai_status()` | `{"backend": "llama.cpp", "models_loaded": N}` |
| `trex_ai_gpu_info()` | `gpu_available` (whether the build supports GPU offload) plus a placeholder device entry. |
| `trex_ai_metrics()` | `total_requests`, `total_tokens_generated`, `total_generation_time_ms`, `memory_usage_mb`, `peak_memory_mb`, `active_contexts`, `pool_size`, `avg_tokens_per_second`, `avg_latency_ms`. |
| `trex_ai_memory_status()` | `{"memory_used_mb": ..., "memory_limit_ok": ...}` |
| `trex_ai_context_pool_status()` | `{"loaded_models": N, "status": "operational"}` |
| `trex_ai_cleanup_contexts()` | Stops streaming sessions, **unloads every model**, frees the backend and resets metrics. |

`trex_ai(name)` and `trex_ai_openssl_version(name)` are load checks that echo
a fixed greeting; they do not run a model.

## Operational notes

- **Pick the right quantization.** Q4_K_M is the sweet spot for most
  consumer GPUs and CPU inference. Q8_0 doubles memory but tightens
  generation quality. F16 is generally not worth it on CPU.
- **GPU is opt-in per model.** Pass `n_gpu_layers` in the load config to
  offload layers; the default of 0 runs on the CPU even on GPU builds.
- **Memory accounting.** Loaded models consume RAM (or VRAM) outside the
  Trex catalog allocator. Account for this in pod sizing — a 7B Q4_K_M model
  is ~4 GB on disk and ~5 GB resident.
- **Context length matters.** The default context is 2048 tokens; raise
  `n_ctx` at load time for longer prompts. Generation cost scales with
  context, so trim history in chat workflows.

## Next steps

- [SQL Reference → fhir](fhir) — common pairing: pull clinical text out of
  FHIR resources, embed with `trex_ai_embed`, semantic-search.
- [Concepts → Query Pipeline](../concepts/query-pipeline) — how `ai`
  inference sits in a query plan (every `ai` function is a regular scalar — the
  planner doesn't reorder around it).
