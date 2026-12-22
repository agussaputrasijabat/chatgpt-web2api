import { Elysia } from 'elysia';
import { publicOrigin } from '../lib/http.mjs';

const esc = (value) =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function inline(text) {
  return esc(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\\\|/g, '|');
}

function buildDoc(origin) {
  return {
    title: 'chatgpt-web2api · Dokumentasi API',
    intro:
      'Gateway **API kompatibel OpenAI** di atas backend ChatGPT Android. Mendukung chat streaming, function/tool calling, Responses API, web search, vision, upload file, serta generate/edit gambar. Semua path di bawah ini relatif terhadap base URL `' +
      `${origin}/v1` +
      '` kecuali disebutkan lain.',
    sections: [
      {
        id: 'auth',
        title: 'Autentikasi',
        blocks: [
          {
            p: 'Endpoint publik: `/`, `/api-docs`, `/api-docs.md`, `/health`, `/docs`, `/openapi/json`, dan `/v1`. Sisanya dilindungi hanya jika `API_KEY` atau `API_KEYS` diisi di environment server.',
          },
          {
            p: 'Saat proteksi aktif, kirim salah satu header berikut pada setiap request:',
          },
          { list: ['`Authorization: Bearer <API_KEY>`', '`X-Api-Key: <API_KEY>`'] },
          {
            code: [
              `curl ${origin}/v1/models \\`,
              '  -H "Authorization: Bearer $API_KEY"',
            ].join('\n'),
            lang: 'bash',
          },
          {
            note: 'Tanpa API key yang valid server membalas `401` dengan `code: "invalid_api_key"`. Jangan pernah commit API key atau token ChatGPT.',
          },
        ],
      },
      {
        id: 'errors',
        title: 'Format error',
        blocks: [
          {
            p: 'Semua error memakai bentuk yang sama seperti OpenAI:',
          },
          {
            code: [
              '{',
              '  "error": {',
              '    "message": "Invalid or missing API key",',
              '    "type": "authentication_error",',
              '    "param": null,',
              '    "code": "invalid_api_key"',
              '  }',
              '}',
            ].join('\n'),
            lang: 'json',
          },
          {
            table: {
              head: ['Status', 'Kapan muncul'],
              rows: [
                ['`400`', 'Body tidak valid, JSON rusak, atau field wajib kosong.'],
                ['`401`', 'API key salah/absen, atau operasi butuh akun ChatGPT.'],
                ['`404`', 'Route, model, file, atau `previous_response_id` tidak ditemukan.'],
                ['`413`', 'Body/upload melebihi `MAX_BODY_BYTES` atau `MAX_UPLOAD_BYTES`.'],
                ['`422`', 'Validasi schema request gagal.'],
                ['`429`', 'Rate limit akun ChatGPT tercapai.'],
                ['`500` / `502`', 'Error internal atau kegagalan upstream.'],
              ],
            },
          },
        ],
      },
      {
        id: 'chat',
        title: 'Chat completions',
        blocks: [
          { h3: 'POST /v1/chat/completions' },
          {
            p: 'Endpoint utama untuk chat. Mengembalikan `chat.completion` biasa atau SSE stream `chat.completion.chunk` bila `stream: true`.',
          },
          {
            table: {
              head: ['Field', 'Tipe', 'Default', 'Keterangan'],
              rows: [
                ['`model`', 'string', '`"auto"`', 'Slug dari `/v1/models`. `auto` memakai model default akun.'],
                ['`messages`', 'array', 'wajib', 'Riwayat chat format OpenAI, minimal satu pesan dengan `role`.'],
                ['`stream`', 'boolean', '`false`', 'Aktifkan Server-Sent Events.'],
                ['`stream_options.include_usage`', 'boolean', '`false`', 'Tambah chunk `usage` di akhir stream.'],
                ['`tools`', 'array', '—', 'Function tools dan/atau `{"type":"web_search"}`.'],
                ['`tool_choice`', 'string \\| object', '`"auto"`', '`auto`, `none`, `required`, atau `{type:"function",function:{name}}`.'],
                ['`parallel_tool_calls`', 'boolean', '`true`', '`false` memaksa satu tool per turn.'],
                ['`response_format`', 'object', '—', '`{"type":"json_object"}` atau `json_schema`.'],
                ['`reasoning_effort`', 'string', '—', '`low` / `medium` / `high`; `high` memakai thinking extended.'],
                ['`stop`', 'string \\| array', '—', 'Diteruskan sebagai instruksi berhenti.'],
                ['`user` atau `x-session-id`', 'string', '—', 'Kunci thread untuk reuse conversation.'],
                ['`n`, `temperature`, `top_p`, `presence_penalty`, `frequency_penalty`, `seed`, `max_tokens`', '—', 'diabaikan', 'Backend Android tidak menerimanya.'],
              ],
            },
          },
          { h3: 'Contoh minimal' },
          {
            code: [
              `curl ${origin}/v1/chat/completions \\`,
              "  -H 'content-type: application/json' \\",
              `  -d '{"model":"auto","messages":[{"role":"user","content":"halo, jelaskan HTTP/2 singkat"}]}'`,
            ].join('\n'),
            lang: 'bash',
          },
          {
            code: [
              '{',
              '  "id": "chatcmpl-8f2c1d9a4b6e",',
              '  "object": "chat.completion",',
              '  "created": 1765000000,',
              '  "model": "gpt-6-2",',
              '  "choices": [',
              '    {',
              '      "index": 0,',
              '      "message": {',
              '        "role": "assistant",',
              '        "content": "HTTP/2 adalah ...",',
              '        "refusal": null,',
              '        "annotations": []',
              '      },',
              '      "finish_reason": "stop"',
              '    }',
              '  ],',
              '  "usage": { "prompt_tokens": 12, "completion_tokens": 84, "total_tokens": 96 }',
              '}',
            ].join('\n'),
            lang: 'json',
          },
          { h3: 'Streaming' },
          {
            code: [
              `curl -N ${origin}/v1/chat/completions \\`,
              "  -H 'content-type: application/json' \\",
              `  -d '{"model":"auto","stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"hitung 1-5"}]}'`,
            ].join('\n'),
            lang: 'bash',
          },
          {
            code: [
              'data: {"id":"chatcmpl-...","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}',
              '',
              'data: {"id":"chatcmpl-...","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"1"},"finish_reason":null}]}',
              '',
              'data: {"id":"chatcmpl-...","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
              '',
              'data: [DONE]',
            ].join('\n'),
            lang: 'text',
          },
          { h3: 'Tool calling (function tools)' },
          {
            p: 'Tool calling diemulasikan lewat prompt karena backend Android tidak punya function calling native. Model diminta menulis blok XML berikut, lalu server mem-parsing-nya menjadi `tool_calls` format OpenAI:',
          },
          {
            code: '<tool_call>{"name":"get_weather","arguments":{"city":"Jakarta"}}</tool_call>',
            lang: 'xml',
          },
          { p: 'Langkah 1 — kirim definisi tool:' },
          {
            code: [
              `curl ${origin}/v1/chat/completions \\`,
              "  -H 'content-type: application/json' \\",
              `  -d '{`,
              '    "model": "auto",',
              '    "messages": [{ "role": "user", "content": "Cuaca Jakarta sekarang?" }],',
              '    "tools": [{',
              '      "type": "function",',
              '      "function": {',
              '        "name": "get_weather",',
              '        "description": "Cuaca saat ini",',
              '        "parameters": {',
              '          "type": "object",',
              '          "properties": { "city": { "type": "string" } },',
              '          "required": ["city"]',
              '        }',
              '      }',
              '    }]',
              "  }'",
            ].join('\n'),
            lang: 'bash',
          },
          {
            p: 'Respons berisi `finish_reason: "tool_calls"` dan `message.tool_calls`. Langkah 2 — kirim hasil tool kembali:',
          },
          {
            code: [
              `curl ${origin}/v1/chat/completions \\`,
              "  -H 'content-type: application/json' \\",
              `  -d '{`,
              '    "model": "auto",',
              '    "messages": [',
              '      { "role": "user", "content": "Cuaca Jakarta sekarang?" },',
              '      {',
              '        "role": "assistant",',
              '        "content": null,',
              '        "tool_calls": [{',
              '          "id": "call_abc",',
              '          "type": "function",',
              '          "function": { "name": "get_weather", "arguments": "{\\"city\\":\\"Jakarta\\"}" }',
              '        }]',
              '      },',
              '      { "role": "tool", "tool_call_id": "call_abc", "content": "{\\"temp\\":31,\\"condition\\":\\"cerah\\"}" }',
              '    ],',
              '    "tools": [{ "type": "function", "function": { "name": "get_weather", "parameters": { "type": "object" } } }]',
              "  }'",
            ].join('\n'),
            lang: 'bash',
          },
          {
            list: [
              '`tool_choice: "required"` atau nama tool tertentu menambah instruksi tegas dan retry sekali (non-stream) bila model tidak memanggil tool.',
              '`parallel_tool_calls: false` membatasi satu tool per turn.',
              'Nama tool tak dikenal di dalam `<tool_call>` tetap diteruskan; client yang menolak.',
              'Blok `<tool_call>` yang belum lengkap ditahan agar tidak bocor sebagai teks.',
            ],
          },
          { h3: 'Web search' },
          {
            code: '{ "model": "auto", "messages": [{ "role": "user", "content": "berita AI terbaru" }], "tools": [{ "type": "web_search" }] }',
            lang: 'json',
          },
          {
            note: 'Sitasi muncul di `message.annotations` sebagai `type: "url_citation"`. Web search butuh akun ChatGPT (bukan guest).',
          },
          { h3: 'Vision (image input)' },
          {
            code: [
              '{',
              '  "role": "user",',
              '  "content": [',
              '    { "type": "text", "text": "Apa isi gambar ini?" },',
              '    { "type": "image_url", "image_url": { "url": "https://example.com/foto.jpg" } }',
              '  ]',
              '}',
            ].join('\n'),
            lang: 'json',
          },
          {
            note: 'URL gambar harus publik. `ALLOW_PRIVATE_URLS=true` hanya untuk deployment lokal karena membuka risiko SSRF.',
          },
          { h3: 'Lampiran file' },
          {
            code: [
              '{',
              '  "role": "user",',
              '  "content": [',
              '    { "type": "text", "text": "Ringkas file ini" },',
              '    { "type": "file", "file": { "file_id": "file-0123456789abcdef01234567" } }',
              '  ]',
              '}',
            ].join('\n'),
            lang: 'json',
          },
          { h3: 'Reuse conversation' },
          {
            list: [
              'Server menyimpan mapping thread → `conversation_id` + `parent_message_id`, lalu turn berikutnya hanya mengirim pesan baru.',
              'Cara paling pasti: tulis `<conversation_id>nomor-unik</conversation_id>` di system message (16 sampai 128 karakter). Semua pesan dengan nomor itu masuk ke satu percakapan ChatGPT, juga setelah riwayatnya berubah atau server restart. Barisnya dihapus sebelum dikirim ke model.',
              'Tanpa nomor itu, thread dikenali dari `user`, `metadata.session_id`, atau header `x-session-id`, digabung hash system prompt + pesan user pertama, dan riwayatnya harus sama persis. Diingat 1 jam (`CONVERSATION_TTL_MS`).',
              'System prompt dan daftar tool dikirim lagi bersama setiap pesan user baru kalau request membawa tool.',
              'Kalau percakapannya sudah dihapus di ChatGPT, server membuat yang baru dengan riwayat lengkap. Matikan reuse dengan `CONVERSATION_REUSE=false`.',
              'Untuk memisahkan dua thread dengan prompt pertama identik, kirim `user` atau `x-session-id` berbeda.',
            ],
          },
        ],
      },
      {
        id: 'responses',
        title: 'Responses API',
        blocks: [
          { h3: 'POST /v1/responses' },
          {
            p: 'Dipakai Codex CLI dan client baru. Mendukung input string maupun array item, function tools, custom tools, web search, dan streaming event.',
          },
          {
            table: {
              head: ['Field', 'Tipe', 'Keterangan'],
              rows: [
                ['`input`', 'string \\| array', 'Wajib. String atau item `message`, `input_text`, `input_image`, `function_call`, `function_call_output`, `custom_tool_call`, `custom_tool_call_output`.'],
                ['`instructions`', 'string', 'System prompt tambahan.'],
                ['`tools`', 'array', 'Function tools, `{"type":"custom","name":"apply_patch",...}`, atau `{"type":"web_search"}`.'],
                ['`tool_choice`', 'string \\| object', '`auto` (default), `none`, `required`, atau tool spesifik.'],
                ['`previous_response_id`', 'string', 'Lanjutkan transcript dari response sebelumnya (disimpan in-memory, maks 500).'],
                ['`store`', 'boolean', '`false` untuk tidak menyimpan transcript.'],
                ['`text.format`', 'object', '`json_object` atau `json_schema`.'],
                ['`reasoning.effort`', 'string', '`low` / `medium` / `high`.'],
                ['`stream`', 'boolean', 'Aktifkan SSE event Responses API.'],
                ['`metadata`, `user`', 'object / string', 'Diteruskan pada envelope response.'],
              ],
            },
          },
          {
            code: [
              `curl ${origin}/v1/responses \\`,
              "  -H 'content-type: application/json' \\",
              `  -d '{`,
              '    "model": "auto",',
              '    "input": "Ringkas berita AI hari ini",',
              '    "tools": [{ "type": "web_search" }],',
              '    "store": true',
              "  }'",
            ].join('\n'),
            lang: 'bash',
          },
          {
            p: 'Saat `stream: true`, server mengirim event `response.created`, `response.in_progress`, `response.output_item.added`, `response.content_part.added`, `response.output_text.delta`, `response.output_text.done`, `response.function_call_arguments.delta`, `response.completed`, dan `response.failed` bila error.',
          },
          {
            note: 'Custom tool dikembalikan sebagai item `custom_tool_call` dengan field `input`, bukan `arguments`.',
          },
        ],
      },
      {
        id: 'completions',
        title: 'Legacy text completions',
        blocks: [
          { h3: 'POST /v1/completions' },
          {
            table: {
              head: ['Field', 'Tipe', 'Keterangan'],
              rows: [
                ['`prompt`', 'string \\| array', 'Wajib. Array akan dikirim sebagai beberapa pesan user.'],
                ['`model`', 'string', 'Sama seperti chat.'],
                ['`stream`', 'boolean', 'SSE `text_completion`.'],
                ['`tools`, `tool_choice`, `response_format`, `stop`, `reasoning_effort`', '—', 'Didukung dan diteruskan seperti chat.'],
              ],
            },
          },
          {
            code: [
              `curl ${origin}/v1/completions \\`,
              "  -H 'content-type: application/json' \\",
              `  -d '{"model":"auto","prompt":"Tulis satu kalimat motivasi"}'`,
            ].join('\n'),
            lang: 'bash',
          },
        ],
      },
      {
        id: 'models',
        title: 'Models',
        blocks: [
          { h3: 'GET /v1/models' },
          {
            p: 'Katalog diambil dari akun ChatGPT (`/backend-api/models`) dan di-cache 5 menit, jadi model baru muncul tanpa restart. `auto` selalu tersedia.',
          },
          {
            code: [
              `curl ${origin}/v1/models`,
              '',
              '{',
              '  "object": "list",',
              '  "data": [',
              '    { "id": "auto", "object": "model", "created": 1700000000, "owned_by": "openai" },',
              '    { "id": "gpt-6-2", "object": "model", "created": 1700000000, "owned_by": "openai" }',
              '  ]',
              '}',
            ].join('\n'),
            lang: 'bash',
          },
          { h3: 'GET /v1/models/:id' },
          { p: 'Mengembalikan satu objek model, atau `404 model_not_found` bila slug tidak dikenal.' },
        ],
      },
      {
        id: 'images',
        title: 'Gambar',
        blocks: [
          { h3: 'POST /v1/images/generations' },
          {
            table: {
              head: ['Field', 'Tipe', 'Keterangan'],
              rows: [
                ['`prompt`', 'string', 'Wajib.'],
                ['`n`', 'number', '1–4, default 1.'],
                ['`size`', 'string', 'Hint rasio (`1024x1024`, `1536x1024`, `1024x1536`, `1792x1024`, `1024x1792`, `auto`). Dimensi akhir ditentukan ChatGPT.'],
                ['`response_format`', 'string', '`url` (default) atau `b64_json`.'],
              ],
            },
          },
          {
            code: [
              `curl ${origin}/v1/images/generations \\`,
              "  -H 'content-type: application/json' \\",
              `  -d '{"prompt":"apel merah di meja kayu","n":1,"response_format":"url"}'`,
            ].join('\n'),
            lang: 'bash',
          },
          {
            note: 'Hasil `url` disimpan di `DATA_DIR` dan disajikan lewat URL bertanda tangan (HMAC), jadi aman dibuka tanpa API key. Generate gambar butuh akun ChatGPT.',
          },
          { h3: 'POST /v1/images/edits' },
          { p: 'Multipart form-data: `image` (file), `prompt` (wajib), `n` (1–4), `size`, `response_format`.' },
          {
            code: [
              `curl ${origin}/v1/images/edits \\`,
              '  -F "image=@foto.png" \\',
              '  -F "prompt=tambahkan langit senja" \\',
              '  -F "n=1" \\',
              '  -F "response_format=url"',
            ].join('\n'),
            lang: 'bash',
          },
        ],
      },
      {
        id: 'files',
        title: 'File',
        blocks: [
          {
            table: {
              head: ['Method', 'Path', 'Keterangan'],
              rows: [
                ['`POST`', '`/v1/files`', 'Upload multipart `file` + `purpose` (default `assistants`).'],
                ['`GET`', '`/v1/files`', 'List file, `?limit=100` (maks 1000).'],
                ['`GET`', '`/v1/files/:id`', 'Metadata file.'],
                ['`GET`', '`/v1/files/:id/content`', 'Isi file; mendukung signed URL.'],
                ['`DELETE`', '`/v1/files/:id`', 'Hapus file.'],
              ],
            },
          },
          {
            code: [
              `curl ${origin}/v1/files \\`,
              '  -F "file=@laporan.pdf" \\',
              '  -F "purpose=assistants"',
            ].join('\n'),
            lang: 'bash',
          },
          {
            code: [
              '{',
              '  "id": "file-0123456789abcdef01234567",',
              '  "object": "file",',
              '  "bytes": 184320,',
              '  "created_at": 1765000000,',
              '  "filename": "laporan.pdf",',
              '  "purpose": "assistants",',
              '  "status": "processed"',
              '}',
            ].join('\n'),
            lang: 'json',
          },
          {
            note: '`GET /v1/files/:id/content` menerima `exp` + `sig` (signed URL) sehingga bisa dibuka langsung di browser. Tanpa signature, endpoint ini butuh autentikasi.',
          },
        ],
      },
      {
        id: 'system',
        title: 'Endpoint sistem',
        blocks: [
          {
            table: {
              head: ['Method', 'Path', 'Auth', 'Keterangan'],
              rows: [
                ['`GET`', '`/health`', 'publik', 'Status server, mode, jumlah akun/proxy, uptime.'],
                ['`GET`', '`/v1`', 'publik', 'Deskripsi service + daftar endpoint.'],
                ['`GET`', '`/v1/accounts`', 'ya', 'Email/plan akun dan status cooldown.'],
                ['`GET`', '`/v1/proxies`', 'ya', 'Status proxy egress; endpoint & kredensial disembunyikan.'],
                ['`GET`', '`/docs`', 'publik', 'UI OpenAPI (Scalar).'],
                ['`GET`', '`/openapi/json`', 'publik', 'Spesifikasi OpenAPI JSON.'],
              ],
            },
          },
          {
            code: [
              `curl ${origin}/health`,
              '',
              '{',
              '  "status": "ok",',
              '  "service": "chatgpt-web2api",',
              '  "version": "1.0.0",',
              '  "mode": "account",',
              '  "accounts": 2,',
              '  "proxies": 0,',
              '  "outbound": "direct",',
              '  "uptime": 3600',
              '}',
            ].join('\n'),
            lang: 'bash',
          },
        ],
      },
      {
        id: 'limits',
        title: 'Batasan & catatan',
        blocks: [
          {
            list: [
              '`temperature`, `top_p`, `presence_penalty`, `frequency_penalty`, `seed`, `max_tokens` diabaikan karena backend Android tidak menerimanya.',
              'Chat completion selalu mengembalikan satu choice; `n` hanya berpengaruh pada image generation (maks 4).',
              'Tool calling adalah emulasi prompt, bukan native. Kualitas bergantung pada kepatuhan model.',
              'Stateless per request: seluruh riwayat di-flatten ke satu transcript, jadi percakapan panjang memakai lebih banyak token.',
              'Mode guest hanya untuk teks; upload, vision, web search, gambar, dan deep research butuh akun.',
              'Lampiran file + gambar dalam satu pesan: skema upstream mengutamakan gambar, lampiran diabaikan.',
              'Rate limit mengikuti akun. Tambahkan beberapa akun (`CHATGPT_ACCOUNTS`) untuk rotasi otomatis.',
              'Multi-akun memakai round-robin dengan cooldown otomatis saat `401`/`403`/`429`.',
            ],
          },
        ],
      },
      {
        id: 'clients',
        title: 'Integrasi client',
        blocks: [
          {
            table: {
              head: ['Client', 'Base URL', 'Model', 'Catatan'],
              rows: [
                ['Cline / Roo Code', `\`${origin}/v1\``, '`auto`', 'Provider: OpenAI Compatible.'],
                ['Continue', `\`${origin}/v1\``, '`auto`', 'Provider `openai`.'],
                ['Codex CLI', `\`${origin}/v1\``, '`auto`', '`wire_api = "responses"`.'],
                ['Open WebUI', `\`${origin}/v1\``, '`auto`', 'Connection OpenAI.'],
                ['LibreChat', `\`${origin}/v1\``, '`auto`', 'Custom endpoint.'],
                ['LangChain', `\`${origin}/v1\``, '`auto`', '`ChatOpenAI`.'],
                ['OpenAI SDK', `\`${origin}/v1\``, '`auto`', 'Cukup ganti `baseURL`.'],
              ],
            },
          },
          { h3: 'OpenAI SDK (JS)' },
          {
            code: [
              "import OpenAI from 'openai';",
              '',
              'const client = new OpenAI({',
              `  baseURL: '${origin}/v1',`,
              "  apiKey: process.env.API_KEY || 'sk-local',",
              '});',
              '',
              'const res = await client.chat.completions.create({',
              "  model: 'auto',",
              "  messages: [{ role: 'user', content: 'halo' }],",
              '});',
              '',
              'console.log(res.choices[0].message.content);',
            ].join('\n'),
            lang: 'js',
          },
          { h3: 'Codex CLI (~/.codex/config.toml)' },
          {
            code: [
              'model = "auto"',
              'model_provider = "chatgpt-web"',
              '',
              '[model_providers.chatgpt-web]',
              'name = "chatgpt-web2api"',
              `base_url = "${origin}/v1"`,
              'env_key = "CHATGPT_WEB_API_KEY"',
              'wire_api = "responses"',
            ].join('\n'),
            lang: 'toml',
          },
        ],
      },
      {
        id: 'endpoints',
        title: 'Ringkasan endpoint',
        blocks: [
          {
            table: {
              head: ['Method', 'Path', 'Keterangan'],
              rows: [
                ['`POST`', '`/v1/chat/completions`', 'Chat completion (stream + tools).'],
                ['`POST`', '`/v1/responses`', 'Responses API (function + custom tools).'],
                ['`POST`', '`/v1/completions`', 'Legacy text completion.'],
                ['`POST`', '`/v1/images/generations`', 'Generate gambar.'],
                ['`POST`', '`/v1/images/edits`', 'Edit gambar (multipart).'],
                ['`POST`', '`/v1/files`', 'Upload file (multipart).'],
                ['`GET`', '`/v1/files`', 'List file.'],
                ['`GET`', '`/v1/files/:id`', 'Metadata file.'],
                ['`GET`', '`/v1/files/:id/content`', 'Isi file (signed URL didukung).'],
                ['`DELETE`', '`/v1/files/:id`', 'Hapus file.'],
                ['`GET`', '`/v1/models`', 'List model.'],
                ['`GET`', '`/v1/models/:id`', 'Detail model.'],
                ['`GET`', '`/v1/accounts`', 'Status akun & plan.'],
                ['`GET`', '`/v1/proxies`', 'Status proxy egress.'],
                ['`GET`', '`/health`', 'Health check.'],
                ['`GET`', '`/api-docs`', 'Dokumentasi ini (HTML).'],
                ['`GET`', '`/api-docs.md`', 'Dokumentasi ini (Markdown).'],
                ['`GET`', '`/docs`', 'OpenAPI UI (Scalar).'],
                ['`GET`', '`/openapi/json`', 'OpenAPI JSON.'],
              ],
            },
          },
        ],
      },
    ],
    footer: 'Tidak resmi. Gunakan token milik sendiri dan patuhi Ketentuan Layanan OpenAI.',
  };
}

function blockHtml(block) {
  if (block.h3) return `<h3>${inline(block.h3)}</h3>`;
  if (block.p) return `<p>${inline(block.p)}</p>`;
  if (block.note) return `<div class="note-box">${inline(block.note)}</div>`;
  if (block.code) return `<pre><code>${esc(block.code)}</code></pre>`;
  if (block.list) return `<ul>${block.list.map((item) => `<li>${inline(item)}</li>`).join('')}</ul>`;
  if (block.table) {
    const head = block.table.head.map((cell) => `<th>${inline(cell)}</th>`).join('');
    const rows = block.table.rows
      .map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`)
      .join('');
    return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  return '';
}

function renderHtml(doc, origin) {
  const toc = doc.sections
    .map((section) => `<li><a href="#${section.id}">${esc(section.title)}</a></li>`)
    .join('');
  const body = doc.sections
    .map(
      (section) =>
        `<section id="${section.id}"><h2>${esc(section.title)}</h2>${section.blocks.map(blockHtml).join('')}</section>`,
    )
    .join('');

  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(doc.title)}</title>
<meta name="description" content="Dokumentasi API chatgpt-web2api: chat completions, Responses API, tools, images, files, dan models." />
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b0c0e; color: #e7e9ee; font: 15px/1.65 ui-sans-serif, -apple-system, system-ui, sans-serif; }
  a { color: #93c5fd; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .topbar { position: sticky; top: 0; z-index: 10; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 24px; background: rgba(11,12,14,.92); backdrop-filter: blur(8px); border-bottom: 1px solid #1b1e24; }
  .brand { font-weight: 700; letter-spacing: -0.02em; color: #e7e9ee; }
  .topbar nav { display: flex; gap: 16px; font-size: 13px; flex-wrap: wrap; }
  .layout { max-width: 1180px; margin: 0 auto; padding: 32px 24px 80px; display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 40px; }
  aside { position: sticky; top: 76px; align-self: start; max-height: calc(100vh - 100px); overflow: auto; }
  .toc-title { margin: 0 0 10px; font-size: 11px; text-transform: uppercase; letter-spacing: .08em; color: #7c8494; }
  aside ol { margin: 0; padding-left: 18px; font-size: 13px; line-height: 1.9; }
  aside ol a { color: #aab2c0; }
  main { min-width: 0; }
  h1 { font-size: 30px; letter-spacing: -0.02em; margin: 0 0 10px; }
  .intro { color: #b3bac7; margin: 0 0 14px; max-width: 72ch; }
  .meta { font-size: 12px; color: #8b93a3; margin: 0 0 8px; }
  section { padding-top: 30px; margin-top: 30px; border-top: 1px solid #1b1e24; scroll-margin-top: 76px; }
  h2 { font-size: 21px; letter-spacing: -0.01em; margin: 0 0 14px; }
  h3 { font-size: 15px; margin: 24px 0 10px; color: #dbe2ef; }
  p { margin: 10px 0; color: #c3c9d4; }
  ul { margin: 10px 0; padding-left: 22px; color: #c3c9d4; }
  li { margin: 4px 0; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; background: #14171c; border: 1px solid #23272f; border-radius: 5px; padding: 1px 5px; color: #dbe2ef; }
  pre { background: #101216; border: 1px solid #1b1e24; padding: 14px 16px; border-radius: 10px; overflow: auto; margin: 12px 0; }
  pre code { background: none; border: 0; padding: 0; font-size: 12.5px; line-height: 1.6; color: #cfd6e2; }
  .table-wrap { overflow: auto; margin: 12px 0; border: 1px solid #1b1e24; border-radius: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid #1b1e24; vertical-align: top; }
  th { background: #101216; color: #9aa1ad; font-weight: 600; white-space: nowrap; }
  tr:last-child td { border-bottom: 0; }
  td { color: #c3c9d4; }
  .note-box { margin: 14px 0; padding: 11px 14px; border-left: 3px solid #d97706; background: #1a1409; border-radius: 6px; color: #e5cfae; font-size: 13.5px; }
  footer { margin-top: 40px; padding-top: 20px; border-top: 1px solid #1b1e24; font-size: 12.5px; color: #7c8494; }
  @media (max-width: 900px) {
    .layout { grid-template-columns: 1fr; gap: 8px; padding-top: 24px; }
    aside { display: none; }
  }
</style>
</head>
<body>
<div class="topbar">
  <a class="brand" href="/">chatgpt-web2api</a>
  <nav>
    <a href="/api-docs.md">Markdown</a>
    <a href="/openapi/json">OpenAPI JSON</a>
    <a href="/docs">Scalar UI</a>
    <a href="/health">Health</a>
  </nav>
</div>
<div class="layout">
  <aside>
    <p class="toc-title">Daftar isi</p>
    <ol>${toc}</ol>
  </aside>
  <main>
    <h1>${esc(doc.title)}</h1>
    <p class="intro">${inline(doc.intro)}</p>
    <p class="meta">Base URL: <code>${esc(origin)}</code> · Versi 1.0.0</p>
    ${body}
    <footer>${esc(doc.footer)}</footer>
  </main>
</div>
</body>
</html>`;
}

function blockMd(block) {
  if (block.h3) return `### ${block.h3}`;
  if (block.p) return block.p;
  if (block.note) return `> **Catatan:** ${block.note}`;
  if (block.code) return '```' + (block.lang || '') + '\n' + block.code + '\n```';
  if (block.list) return block.list.map((item) => `- ${item}`).join('\n');
  if (block.table) {
    const head = `| ${block.table.head.join(' | ')} |`;
    const divider = `| ${block.table.head.map(() => '---').join(' | ')} |`;
    const rows = block.table.rows.map((row) => `| ${row.join(' | ')} |`);
    return [head, divider, ...rows].join('\n');
  }
  return '';
}

function renderMarkdown(doc) {
  const parts = [`# ${doc.title}`, '', doc.intro, ''];
  for (const section of doc.sections) {
    parts.push(`## ${section.title}`, '');
    for (const block of section.blocks) {
      parts.push(blockMd(block), '');
    }
  }
  parts.push('---', '', doc.footer, '');
  return parts.join('\n');
}

export function docsRoutes(ctx) {
  return new Elysia({ name: 'docs-routes' })
    .get(
      '/api-docs',
      ({ request }) => {
        const origin = publicOrigin(request, ctx.config);
        return new Response(renderHtml(buildDoc(origin), origin), {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'public, max-age=300',
          },
        });
      },
      { detail: { tags: ['System'], summary: 'API documentation (HTML)' } },
    )
    .get(
      '/api-docs.md',
      ({ request }) => {
        const origin = publicOrigin(request, ctx.config);
        return new Response(renderMarkdown(buildDoc(origin)), {
          headers: {
            'content-type': 'text/markdown; charset=utf-8',
            'cache-control': 'public, max-age=300',
          },
        });
      },
      { detail: { tags: ['System'], summary: 'API documentation (Markdown)' } },
    );
}
