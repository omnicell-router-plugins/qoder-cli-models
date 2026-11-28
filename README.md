# qoder-cli-models

Outbound model plugin. Wire id: `qoder-cli`. It can be installed next to `qoder-models`.

The calling harness owns the agent loop, the tool schemas, skills, and MCP. Claude Code, Codex, Cursor, OpenCode, Pi, and any other harness OCR already routes all use the same chat completion. This plugin does not run a second loop and does not special-case one of them. One OCR session maps to one Qoder session. The binding is the Qoder session UUID, stored at `<ocrHome>/plugins/qoder-cli-models-sessions.json` (10,000 newest rows; a new or resumed row moves to the head and the oldest row past the cap is dropped). A gateway restart resumes that UUID. The CLI reloads the stored transcript, and OCR sends only the new user message. If that UUID cannot be resumed, the new session is seeded with the transcript on the request, not with the last line alone. A UUID whose last turn still has unanswered tool calls is not resumed — that transcript is parked inside handlers only the old process owned, so the request seeds instead. Later requests on a live query send the next user message, or the tool results the harness just produced. A byte-identical repeat of the previous request replays its step, so a retry never pushes the same turn into the transcript twice. A harness that aborts a turn (Esc / stop) never produces the results for tool calls Qoder already returned; the next user message therefore closes that parked query, drops its stored UUID, and seeds a new session from the client transcript rather than failing every later turn. A user message queued in the same request as the results (an interjection) takes the same path, so the text is never dropped. Results that arrive after such a rebuild are handed to the new query as context instead of being refused. A live query is closed after 30 minutes idle and the process keeps at most 256 of them; both are a cache over the stored UUID, so eviction loses no transcript. Tool names are returned as the harness declared them.

Two presets share this wire. `qoder-cli` launches `qodercli` from `~/.qoder`. `qoder-cli-cn` launches `qoderclicn` from `~/.qoder-cn`. Each preset has its own daemon and its own login. A missing China binary is an error; it does not fall back to the international CLI.

Qoder's own tools and skills are off (`tools: []`, an explicit built-in deny list, `skills: []`, `strictMcpConfig: true`). The harness schemas are mounted as one in-process MCP server. When the model calls one, the handler promise stays pending and the chat completion returns `finish_reason: tool_calls`. Parallel calls in the same model turn are returned together. A builtin the CLI runs itself is not handed to the harness. The harness executes the calls and posts the results on the next request, which resolves those promises in the same Qoder session.

## Auth

Each daemon reuses the login of its own CLI (`qodercliAuth()` on that binary). There is no device-code flow and no pasted key. One daemon means one Qoder account for every harness session on that preset. If that CLI is not logged in, pull, probe, and inference surface that failure.

International path: plugin `cliPath`, then `QODERCLI_PATH`, then `~/.qoder/bin/qodercli/`. China path: plugin `cliPathCn`, then `QODERCLICN_PATH`, then `~/.qoder-cn/bin/qoderclicn/`. A daemon keeps the path it started with; changing it needs a gateway restart.

A developer install of the SDK should set `QODER_SKIP_DOWNLOAD=1` when the CLI is already on the machine, so the package postinstall does not download a second binary.

## Limits

- A user turn carries text and images: an `image_url` part (base64 data URL or http(s) URL) becomes a Claude-compatible image block the SDK forwards to qodercli. Any other non-text part (audio/video/pdf) is refused, never dropped. Whether the model itself accepts the image stays the provider's own judgement.
- The provider timeout bounds a model step. It does not bound how long a parked tool waits for the harness. Whether the CLI itself cancels a parked MCP handler is not verified against a live `qodercli`. An aborted turn is not a timeout: the client's next user message rebuilds the Qoder session from the client transcript, and late tool results are delivered to that rebuilt session as context.
- A live query is closed after 30 minutes idle, unless a tool call is parked or a step is in flight. The process keeps at most 256; past the cap the least recently used query is released even with a parked call, and that request seeds from the client transcript instead. The stored UUID survives a release, so an answered transcript still resumes.
- `price_factor` is stored under `vendor`. It is a credit multiplier, not a USD price, so the def has no `cost`.
- A resumed Qoder session already holds its transcript, so only the new user message is sent. A session with nothing to resume is seeded from the client messages on that request.
- Quota is the machine CLI login (`daemon.getUsageInfo()`). The provider stores no OCR key, so the quota page shows one `cli-login` pair per preset.
