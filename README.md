# chatgpt-web2api

Gateway **API kompatibel OpenAI** untuk backend ChatGPT Android (`android.chat.openai.com`), dibangun dengan **Bun + ElysiaJS**.

Mendukung chat streaming, **function/tool calling penuh**, **Responses API**, web search, vision, upload file, serta generate/edit gambar.

> Tidak resmi. Gunakan token milik sendiri dan patuhi Ketentuan Layanan OpenAI.
>
> Repo: [github.com/agussaputrasijabat/chatgpt-web2api](https://github.com/agussaputrasijabat/chatgpt-web2api)

---

## Fitur

- **OpenAI-compatible** — `/v1/chat/completions`, `/v1/responses`, `/v1/completions`, `/v1/models`, `/v1/images/*`, `/v1/files`.
- **Streaming SSE** dengan format chunk OpenAI (`data: ...`, `[DONE]`).
- **Tool calling** — function tools, parallel calls, `tool_choice` (`auto`, `none`, `required`, nama tool), custom tools gaya Responses (`apply_patch`, dll).
- **Web search bawaan** — kirim `{"type":"web_search"}`; hasil sitasi dikembalikan sebagai `annotations` (`url_citation`).
- **Vision** — `image_url` berupa URL atau data URI.
- **File** — upload, list, ambil metadata, download, delete; lampirkan ke chat lewat `file_id`.
- **Image generation & edit** — URL hasil di-proxy oleh server (opsional bertanda tangan).
- **Multi-akun** — round-robin + cooldown otomatis saat 401/403/429.
- **Proxy pool** — rotasi egress (round-robin/random/sticky per akun) untuk semua trafik ChatGPT.
- **Katalog model dinamis** — `/v1/models` diambil dari katalog akun (cache 5 menit), termasuk GPT-6.2.
- **Reuse conversation** — satu thread memakai satu percakapan ChatGPT; request berikutnya hanya mengirim delta.
- **Session auto-reload** — file session dibaca ulang saat berubah (mtime).
- **Anti "intelligent UI"** — instruksi sistem + sanitizer agar output berupa Markdown polos yang bisa dibaca AI agent.
- **Zero state per request** — riwayat chat di-flatten menjadi satu transcript; tidak ada state yang bisa bocor antar client.

---

## Kebutuhan

- **Bun ≥ 1.3** (diuji di 1.4.2). Proyek ini tidak memakai Node.js.
- Akun ChatGPT (Plus/Pro disarankan). Mode guest hanya untuk teks.

---

## Mulai cepat

```bash
bun install
cp .env.example .env
# isi CHATGPT_SESSION_FILE (atau CHATGPT_TOKEN)
bun run start
```

Server default di `http://127.0.0.1:8787`.

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"halo"}]}'
```

### Session file (jangan di-commit)

Ambil JWT dari `https://chatgpt.com/api/auth/session` (field `accessToken`), simpan sebagai JSON:

```json
{
  "accessToken": "eyJhbGciOi...",
  "account": { "id": "3ba60ac5-..." },
  "user": { "email": "you@example.com" },
  "expires": "2027-03-03T05:55:16.232Z"
}
```

Lalu di `.env`:

```bash
CHATGPT_SESSION_FILE=/Users/anda/Downloads/session.json
```

File session, `.env`, dan folder `.data/` sudah masuk `.gitignore`. Jangan pernah commit token.

Alternatif tanpa file session:

```bash
CHATGPT_TOKEN=eyJ...
CHATGPT_ACCOUNT_ID=3ba60ac5-...
```

Multi-akun:

```bash
# JSON array
CHATGPT_ACCOUNTS=[{"label":"main","token":"eyJ...","accountId":"..."},{"label":"backup","token":"eyJ..."}]

# atau baris: label|token|accountId
CHATGPT_ACCOUNTS=main|eyJ...|3ba60ac5-...
```

---

## Endpoint

| Method | Path | Keterangan |
|---|---|---|
| `POST` | `/v1/chat/completions` | Chat completion (stream + tools) |
| `POST` | `/v1/responses` | Responses API (function + custom tools) |
| `POST` | `/v1/completions` | Legacy text completion |
| `POST` | `/v1/images/generations` | Generate gambar |
| `POST` | `/v1/images/edits` | Edit gambar (multipart) |
| `POST` | `/v1/files` | Upload file (multipart) |
| `GET` | `/v1/files` | List file |
| `GET` | `/v1/files/:id` | Metadata file |
| `GET` | `/v1/files/:id/content` | Isi file (mendukung signed URL) |
| `DELETE` | `/v1/files/:id` | Hapus file |
| `GET` | `/v1/models` | List model |
| `GET` | `/v1/accounts` | Status akun & plan |
| `GET` | `/v1/proxies` | Status proxy egress (endpoint & kredensial disembunyikan) |
| `GET` | `/health` | Health check |
| `GET` | `/api-docs` | Dokumentasi API publik (HTML) |
| `GET` | `/api-docs.md` | Dokumentasi API publik (Markdown) |
| `GET` | `/docs` | Dokumentasi OpenAPI (Scalar) |

---

## Tool calling

Function calling diemulasikan lewat prompt (backend Android tidak punya native function calling). Model diminta memakai format:

```xml
<tool_call>{"name":"get_weather","arguments":{"city":"Jakarta"}}</tool_call>
```

Server mem-parsing blok tersebut (juga menerima fenced JSON dan JSON mentah saat `tool_choice` dipaksa), lalu mengembalikan `tool_calls` sesuai format OpenAI. Hasil tool dikirim balik sebagai pesan `role: "tool"` dan dirender menjadi `<tool_result ...>` di transcript.

### Contoh dua langkah

```bash
# 1) model meminta tool
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{
    "model": "auto",
    "messages": [{"role":"user","content":"Cuaca Jakarta sekarang?"}],
    "tools": [{
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "Cuaca saat ini",
        "parameters": {"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}
      }
    }]
  }'
```

Respons berisi `finish_reason: "tool_calls"` dan `message.tool_calls`.
Kirim hasil tool:

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{
    "model": "auto",
    "messages": [
      {"role":"user","content":"Cuaca Jakarta sekarang?"},
      {"role":"assistant","content":null,"tool_calls":[{
        "id":"call_abc","type":"function",
        "function":{"name":"get_weather","arguments":"{\"city\":\"Jakarta\"}"}
      }]},
      {"role":"tool","tool_call_id":"call_abc","content":"{\"temp\":31,\"condition\":\"cerah\"}"}
    ],
    "tools": [{ "type": "function", "function": { "name": "get_weather", "parameters": {"type":"object"} } }]
  }'
```

Catatan:

- `tool_choice: "required"` atau tool spesifik akan menambahkan instruksi tegas dan **retry sekali** (non-stream) bila model tidak memanggil tool.
- `parallel_tool_calls: false` menambahkan instruksi satu tool per turn.
- Nama tool yang tidak dikenal di dalam `<tool_call>` tetap diteruskan; client yang akan menolak.
- Blok `<tool_call>` yang belum lengkap ditahan agar tidak bocor sebagai teks.

---

## Model & reasoning effort

`GET /v1/models` diambil dari katalog akun ChatGPT (`/backend-api/models`) dan di-cache 5 menit, jadi model baru otomatis muncul tanpa update server.

Slug mengikuti katalog ChatGPT:

| Tampilan | Model ID | Catatan |
|---|---|---|
| GPT-6.2 (default) | `gpt-6-2` | `auto` juga resolve ke sini |
| GPT-6.2 Instant | `gpt-6-2-instant` | jawaban cepat |
| GPT-6.2 Thinking | `gpt-6-2-thinking` | reasoning |
| GPT-6 | `gpt-6`, `gpt-6-instant`, `gpt-6-thinking` | sesuai plan |
| GPT-5.6 | `gpt-5-6`, `gpt-5-6-instant`, `gpt-5-6-thinking` | legacy |

Effort seperti picker ChatGPT:

```json
{ "model": "gpt-6-2-thinking", "reasoning_effort": "high" }
```

`high` → `thinking_effort: extended` (High), `medium`/`low` → `standard`. Kalau `reasoning_effort` dikirim dengan model non-thinking (mis. `gpt-6-2`), server otomatis memakai `gpt-6-2-thinking` bila tersedia.

## Reuse conversation

Tanpa reuse, setiap request membuat percakapan baru di ChatGPT. Server sekarang menyimpan mapping thread → `conversation_id` + `parent_message_id` yang dikembalikan backend, lalu request berikutnya mengirim **hanya pesan baru** ke percakapan yang sama.

### Client menyebut nomor percakapannya (disarankan)

Tulis nomor percakapan di system message:

```
<conversation_id>ses_4f1c0a7be2d94c11</conversation_id>
```

Nomornya 16 sampai 128 karakter (huruf, angka, `_`, `-`), unik per percakapan. Buat acak dan perlakukan seperti rahasia, karena siapa pun yang memakai API key yang sama dan tahu nomornya bisa melanjutkan percakapan itu. Gateway menghapus baris ini sebelum prompt dikirim. Penandanya ada di prompt karena router di tengah jalan bisa membuang header dan field body.

Selama nomornya sama, semua pesan masuk ke satu percakapan ChatGPT, juga kalau:

- hasil tool lama berubah. Isi barunya ikut dikirim.
- pesan lama tidak dikirim lagi, atau system prompt berubah.
- ada jawaban dari model lain di antaranya. Jawaban itu ikut dikirim.
- client meminta jawaban ulang. ChatGPT mencabang dari pesan yang tepat.
- gateway restart. Pasangan nomor dan percakapan disimpan di `DATA_DIR/conversations.json` selama 90 hari (`CONVERSATION_SESSION_TTL_MS`), tanpa nomor asli dan tanpa isi pesan.

### Client tanpa nomor percakapan

- Thread dikenali dari `user` (body), `metadata.session_id`, atau header `x-session-id`, digabung dengan hash system prompt dan pesan user pertama. Riwayatnya harus sama persis dengan request sebelumnya. Kalau tidak, dibuat percakapan baru.
- Untuk memisahkan dua thread dengan prompt pertama identik, kirim `user` atau `x-session-id` yang berbeda.
- Ingatannya 1 jam (`CONVERSATION_TTL_MS`) dan hilang saat restart.

### Berlaku untuk keduanya

- Hanya untuk `/v1/chat/completions`, termasuk tool loop. Maksimal 500 percakapan diingat (`CONVERSATION_MAX`).
- System prompt dan daftar tool dikirim lagi bersama setiap pesan user baru kalau request membawa tool. Tanpa itu, model mengaku tidak punya akses ke tool. Hasil tool dikirim tanpa pengulangan.
- Kalau percakapannya sudah tidak ada di ChatGPT, gateway membuat yang baru dengan riwayat lengkap. Meminta ulang jawaban pertama juga membuat percakapan baru.
- Percakapan selalu dilanjutkan dengan akun yang memulainya.
- Matikan dengan `CONVERSATION_REUSE=false`.

---

## Responses API

Dipakai oleh Codex CLI dan client baru lainnya.

```bash
curl http://127.0.0.1:8787/v1/responses \
  -H 'content-type: application/json' \
  -d '{
    "model": "auto",
    "input": "Ringkas berita AI hari ini",
    "tools": [{"type":"web_search"}],
    "store": true
  }'
```

- Mendukung `input` string maupun array item (`message`, `input_text`, `input_image`, `function_call`, `function_call_output`, `custom_tool_call`, `custom_tool_call_output`).
- `previous_response_id` menyimpan transcript di memori (maks 500 response) agar lanjutan percakapan tidak perlu mengirim ulang semuanya.
- Custom tool (`{"type":"custom","name":"apply_patch",...}`) dikembalikan sebagai item `custom_tool_call`.
- Streaming mengirim event `response.created`, `response.output_text.delta`, `response.function_call_arguments.delta`, `response.completed`, dan seterusnya.

---

## Web search, vision, gambar, file

**Web search** (butuh akun):

```json
{ "model": "auto", "messages": [{"role":"user","content":"berita terbaru"}], "tools": [{"type":"web_search"}] }
```

Sitasi muncul di `message.annotations` (`type: "url_citation"`).

**Vision** (URL gambar harus publik; `ALLOW_PRIVATE_URLS=true` hanya untuk deployment lokal):

```json
{
  "role": "user",
  "content": [
    { "type": "text", "text": "Apa isi gambar ini?" },
    { "type": "image_url", "image_url": { "url": "https://..." } }
  ]
}
```

**Generate gambar**:

```bash
curl http://127.0.0.1:8787/v1/images/generations \
  -H 'content-type: application/json' \
  -d '{"prompt":"apel merah di meja kayu","response_format":"url"}'
```

Hasil disimpan di `.data/` dan diakses lewat URL server (bisa `b64_json` juga).

**Upload + lampirkan file**:

```bash
curl -F "file=@laporan.pdf" -F "purpose=assistants" http://127.0.0.1:8787/v1/files
```

```json
{
  "role": "user",
  "content": [
    { "type": "text", "text": "Ringkas file ini" },
    { "type": "file", "file": { "file_id": "file-..." } }
  ]
}
```

---

## Integrasi client

| Client | Base URL | Model | Catatan |
|---|---|---|---|
| Cline / Roo Code | `http://localhost:8787/v1` | `auto` atau `gpt-5` | Provider: OpenAI Compatible |
| Continue | `http://localhost:8787/v1` | `auto` | Provider `openai` |
| Codex CLI | `http://localhost:8787/v1` | `auto` | `wire_api = "responses"` |
| Open WebUI | `http://localhost:8787/v1` | `auto` | Connection OpenAI |
| LibreChat | `http://localhost:8787/v1` | `auto` | Custom endpoint |
| LangChain | `http://localhost:8787/v1` | `auto` | `ChatOpenAI` |

Contoh Codex (`~/.codex/config.toml`):

```toml
model = "auto"
model_provider = "chatgpt-web"

[model_providers.chatgpt-web]
name = "chatgpt-web2api"
base_url = "http://127.0.0.1:8787/v1"
env_key = "CHATGPT_WEB_API_KEY"
wire_api = "responses"
```

Contoh OpenAI SDK (JS):

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://127.0.0.1:8787/v1',
  apiKey: process.env.API_KEY || 'sk-local',
});

const res = await client.chat.completions.create({
  model: 'auto',
  messages: [{ role: 'user', content: 'halo' }],
});
```

---

## Environment

| Variabel | Default | Keterangan |
|---|---|---|
| `HOST` | `127.0.0.1` | Host listen (set `0.0.0.0` untuk akses jaringan) |
| `PORT` | `8787` | Port |
| `API_KEY` / `API_KEYS` | kosong | Jika diisi, client wajib `Authorization: Bearer` atau `X-Api-Key` |
| `CORS_ORIGIN` | kosong | Kosong = localhost saja, `*` = semua, atau daftar dipisah koma |
| `PUBLIC_BASE_URL` | dari request | Base URL untuk link gambar |
| `CHATGPT_SESSION_FILE` | `.data/session.json` / `session.json` | File session (auto-reload) |
| `CHATGPT_TOKEN` | — | JWT langsung |
| `CHATGPT_ACCOUNT_ID` | dari JWT | Account ID (multi-workspace) |
| `CHATGPT_ACCOUNTS` | — | Multi-akun (JSON atau `label\|token\|id` per baris) |
| `CHATGPT_BASE_URL` | `https://android.chat.openai.com` | Untuk testing/mirror |
| `ALLOW_PRIVATE_URLS` | `false` | Izinkan fetch URL gambar/file ke IP privat (matikan di publik) |
| `TRUST_PROXY` | `false` | Percaya header `X-Forwarded-*` (hanya di belakang reverse proxy) |
| `CHATGPT_PROXIES` | — | Daftar proxy (baris `label\|url` atau JSON array) |
| `PROXY_STRATEGY` | `round-robin` | `round-robin` / `random` |
| `PROXY_STICKY_ACCOUNT` | `false` | Ikat satu akun ke satu proxy |
| `DEFAULT_MODEL` | `auto` | Model fallback |
| `MODEL_PASSTHROUGH` | `curated` | `curated` / `all` / `off` |
| `MODEL_MAP` | — | JSON alias, mis. `{"fast":"gpt-5-mini"}` |
| `TOOLS_ENABLED` | `true` | Matikan tool calling |
| `DISABLE_INTELLIGENT_UI` | `true` | Larang komponen UI ChatGPT |
| `RESPONSE_STYLE_PROMPT` | — | Override instruksi format |
| `EXTRA_SYSTEM_PROMPT` | — | System prompt tambahan |
| `MAX_TOOL_RESULT_CHARS` | `20000` | Potong hasil tool |
| `REQUEST_TIMEOUT_MS` | `300000` | Timeout upstream per attempt |
| `DATA_DIR` | `.data` | File upload & gambar |
| `FILE_URL_SECRET` | acak saat boot | Secret HMAC signed URL |
| `MAX_BODY_BYTES` | `10485760` | Limit JSON |
| `MAX_UPLOAD_BYTES` | `33554432` | Limit multipart |
| `UPLOAD_CACHE_SIZE` | `200` | Cache upload upstream |
| `LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error` |

---

## Proxy (egress)

Semua trafik ke ChatGPT — sentinel, conversation, upload, download — bisa keluar lewat proxy dengan rotasi otomatis.

```bash
# satu per baris: label|url atau url saja
CHATGPT_PROXIES=jakarta|http://user:pass@10.0.0.1:8080
                singapore|socks5://10.0.0.2:1080

# atau JSON satu baris (aman untuk .env)
CHATGPT_PROXIES=["http://user:pass@host1:port","http://user:pass@host2:port"]
```

- `PROXY_STRATEGY=round-robin` (default) atau `random`.
- `PROXY_STICKY_ACCOUNT=true` → setiap akun selalu memakai proxy yang sama (disarankan untuk reputasi akun).
- Proxy yang gagal masuk cooldown 30–120 detik dan dilewati otomatis.
- Satu percakapan memakai satu proxy (sentinel + conversation + upload konsisten); request berikutnya rotasi.
- Cek status: `GET /v1/proxies` (endpoint & kredensial tidak ditampilkan).
- Format: `http://`, `https://`, `socks5://` (mengikuti dukungan Bun).
- Catatan: Bun melewati proxy untuk alamat loopback (`127.0.0.1`/`localhost`), jadi uji proxy dengan host non-loopback.

Kredensial proxy hanya boleh disimpan di `.env` (gitignored) atau environment, jangan di commit.


## Tentang "intelligent UI"

ChatGPT sering mengirim komponen UI generatif (`<row>`, `<box>`, `<icon>`, `<title>`, `<escape>`, dan sejenisnya) yang tidak bisa dirender AI agent. Server melakukan dua lapis pencegahan:

1. **System prompt** — instruksi tegas agar jawaban berupa Markdown polos, tanpa UI/canvas/JSX (bisa dimatikan dengan `DISABLE_INTELLIGENT_UI=false`).
2. **Sanitizer** — sebagai jaring pengaman, tag UI dan `<escape>` dibersihkan dari output (blok kode fenced tidak disentuh).

Hasilnya: teks tetap utuh, tag komponen hilang.

---

## Batasan

- `temperature`, `top_p`, `presence_penalty`, `frequency_penalty`, `seed`, `max_tokens` **diabaikan** — backend Android tidak menerimanya.
- Chat completion selalu mengembalikan **1 choice** (`n > 1` diabaikan; `n` pada images didukung maks 4).
- Tool calling bersifat **emulasi prompt**, bukan native. Kualitas bergantung pada kepatuhan model.
- Stateless: seluruh riwayat di-flatten ke satu prompt setiap request. Percakapan panjang memakai lebih banyak token.
- Guest hanya teks. Upload, vision, gambar, web search, dan deep research butuh akun.
- Lampiran file + gambar dalam **satu** pesan: skema upstream mengutamakan gambar; lampiran diabaikan.
- `size` pada image generation hanya berupa hint; dimensi akhir ditentukan ChatGPT.
- Rate limit mengikuti akun. Tambahkan beberapa akun untuk rotasi.

---

## Testing

```bash
bun test
```

106 test: unit (parser tool, sanitizer, render transcript, auth, SSRF guard, signed URL, proxy pool, katalog model, reuse conversation) + end-to-end dengan **mock backend ChatGPT** (streaming, tool call, tool result, Responses custom tool, files).

Build check:

```bash
bun build src/index.mjs --target bun --outdir /tmp/out
```

---

## Struktur

```
src/
  index.mjs              entry point
  app.mjs                Elysia app, CORS, OpenAPI, error handler
  config.mjs             env + model mapping
  accounts.mjs           account pool + session hot-reload
  upstream/chatgpt.mjs   klien backend ChatGPT (streaming, upload, gambar)
  proxy.mjs              pool proxy egress (round-robin/random/sticky)
  openai/
    tools.mjs            prompt tool + parser + sanitizer
    messages.mjs         flatten transcript (tools, images, files)
    completion.mjs       rotasi akun, upload cache, streaming deltas
    service.mjs          prepare/execute turn
  routes/                chat, responses, images, files, models, health
  lib/                   http, sse, auth, store, sign, usage, log
test/
  tools.test.mjs         unit test
  e2e.test.mjs           mock upstream end-to-end
  sign.test.mjs          signed file URLs
vendor/
  chatgpt.gist.mjs       modul asli dari gist (referensi)
```

---

## Keamanan

- Token ChatGPT setara password. Jangan commit, jangan bagikan.
- Default bind `127.0.0.1`. Set `HOST=0.0.0.0` hanya bila perlu, dan wajib set `API_KEY`.
- `ALLOW_PRIVATE_URLS=false` memblokir SSRF ke IP privat/metadata cloud lewat URL gambar.
- `/v1/accounts` menampilkan email dan plan; lindungi dengan `API_KEY`.
- URL file hasil generate memakai HMAC bertanda tangan, jadi aman dibuka di browser tanpa membocorkan API key.
- Rotasi token secara berkala; file session otomatis terbaca ulang.

---

## Kredit

Diadaptasi dari modul riset [ayashiiiyo/chatgpt.mjs](https://gist.github.com/ayashiiiyo/ff7ccf3a997757ae02c4e83f3c9d7c5b) (analisis APK ChatGPT Android `1.2026.307`).

## Lisensi

MIT
