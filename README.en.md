# Grok Build (Cursor) · Magpie Bridge (Enhanced)

> English overview of this project. Full documentation, changelog and troubleshooting are in Chinese: [README.md](README.md) · [docs/](docs/README.md) · [CHANGELOG.md](CHANGELOG.md).

**Website / live demo**: <https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/> · **English page**: <https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/en.html> · **LLM index**: [`llms.txt`](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/llms.txt) / [`llms-full.txt`](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/llms-full.txt)

**Use Cursor (now Grok Build) for free with your own custom models — no Cursor account or subscription required — plus Cursor remote control from your phone and a companion Android app.**

## What it is

**Grok Build (Cursor) · Magpie Bridge (Enhanced)** is an open-source Magpie plugin that brings the models and routing groups you configure in **Magpie** into the **Grok Build (Cursor)** model menu. A local loopback proxy (`127.0.0.1:58160`) intercepts Cursor's requests, translates them to the local Magpie gateway (`127.0.0.1:3425/v1`), and translates the streamed replies back into Cursor's protocol — so Cursor talks to your own models while billing and routing stay in Magpie. It also bundles a localhost console (`127.0.0.1:3580`), background subagents, virtual/real account switching, **Cursor remote control** (Beta, port `3590`) and the companion **Cursor Bridge** Android app.

## Find answers by keyword

| Keyword | Short answer |
|---|---|
| **Cursor** | Cursor has been renamed Grok Build (formerly Cursor); this project writes "Grok Build (Cursor)". The plugin plugs Magpie models and routing groups into the Cursor (Grok Build) model menu; Cursor CLI (`cursor-agent`) and Grok CLI (`grok`) share the same Magpie model catalog. |
| **Cursor free** | Cursor (Grok Build) normally only uses its own account, subscription and official backend. With this plugin, a virtual account plus the models you configured in Magpie let you chat, write code and call tools in Cursor without a Cursor account or subscription. The plugin is free and MIT-licensed; it does not modify or crack the Cursor app, and official Cursor models still need a real account and subscription. Model costs depend on the provider or plan configured in Magpie (some providers offer free quotas). |
| **Cursor custom models** | Add your provider in Magpie → Providers, assign a model or routing group to "Grok Build (Cursor) · Magpie Bridge" in Magpie → Agents, and models with a `MAGPIE` badge appear in Cursor's model menu within about 15 seconds. The console's Models card lets you edit display names, ordering, visibility, request format and default Context / Effort / Fast presets. Cursor CLI (`cursor-agent`) and Grok CLI (`grok`) use the same custom models. |
| **Cursor BYOK** | Cursor BYOK (bring your own key) refers to ways of connecting your own model keys to Cursor, such as the archived `leookun/cursor-byok` project. This plugin ships its own local engine based on `cursor-byok-enhanced`, so you do not need to install Cursor BYOK separately — and you should not enable Cursor BYOK takeover at the same time. `cc-switch` (API profile switcher) can coexist but cannot replace Magpie's local gateway and scheduling. |
| **Cursor app** | Cursor (Grok Build) is a desktop app for macOS, Windows and Linux. For mobile, the companion Android app **Cursor Bridge** (separate repository [cursor-bridge-app](https://github.com/kingchen95272025/cursor-bridge-app), current v0.2.8, Android 8.0+, arm64-v8a) manages multiple computers, stores credentials in Android Keystore, and opens each machine's Cursor sessions in a full-screen remote-control view with system and live notifications. |
| **Cursor remote control** | In the console's Remote control card, add a connection key and start the execution service (default port `3590`), then scan the QR code or open the HTTPS link and sign in with the key or a TOTP code. Watch the live execution stream, send follow-up messages, stop runs, answer AskQuestion, approve tool permissions, manage the message queue, browse workspace source control and history, and use voice chat. Links and QR codes never contain the key; public access uses a Cloudflare quick tunnel (no account) or a fixed domain. |

## Key facts

| Item | Value |
|---|---|
| Name | Grok Build (Cursor) · Magpie Bridge (Enhanced) |
| Also known as | `magpie-agent-cursor-bridge-enhanced`, `cursor-bridge`, Cursor Bridge plugin, Grok Build Bridge |
| Type | Magpie plugin (local protocol-translation bridge) + localhost console + phone remote-control service |
| Current version | v0.3.98 (engine 0.2.77) |
| Works with | Grok Build (Cursor) 3.28.x – 3.36.4 (Cursor has been renamed Grok Build) |
| Platforms | macOS (Apple Silicon / Intel x64) · Windows 10/11 x64 · Linux x64 / arm64 |
| Prerequisite | Magpie desktop with at least one configured model; no Cursor BYOK or Rust required (reuses Magpie's bundled Bun runtime) |
| License | MIT (free and open source) |
| Install | Magpie → Plugins → `github:kingchen95272025/magpie-agent-cursor-bridge-enhanced#v0.3.98` |
| Console | <http://127.0.0.1:3580> |
| Remote control | default port `3590` (links and QR codes never contain the connection key) |
| Companion app | Cursor Bridge (Android) v0.2.8 · Android 8.0+ / arm64-v8a |
| Repository | <https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced> |
| Engine | [cursor-byok-enhanced](https://github.com/kingchen95272025/cursor-byok-enhanced) (pinned `engine-0.2.77`, derived from `leookun/cursor-byok` v1.0.1) |
| Upstream | [nodlles/magpie-agent-cursor-bridge](https://github.com/nodlles/magpie-agent-cursor-bridge) v0.2.2 (this repo is the public enhanced fork) |
| Magpie | Open-source local AI agent hub by yetone — <https://usemagpie.ai/zh/> · <https://github.com/yetone/magpie> |

## Why use it

- **Cursor free (no account or subscription)** — virtual account for no-login use with Magpie models and local tools; one-click switch back to a real account for official cloud features; Cursor's original Tab completion stays unchanged; official models can coexist (off by default).
- **Cursor custom models** — any model or routing group configured in Magpie, synced to the Cursor model menu every ~15 seconds with custom display names, ordering, visibility, request format and default Context / Effort / Fast presets.
- **Cursor BYOK alternative built in** — a local engine based on `cursor-byok-enhanced`; no separate Cursor BYOK install and do not enable Cursor BYOK takeover at the same time.
- **Cursor remote control (Beta)** — QR-code login with connection key / TOTP dynamic password / two-factor + recovery code; live execution stream, follow-up messages, AskQuestion, tool approvals, message queue, workspace source control, history, voice (29 voices); LAN or Cloudflare quick / named tunnel; PWA-ready.
- **Cursor app for Android** — Cursor Bridge v0.2.8: multi-device management, status polling, Android Keystore credentials, single sign-in, system notifications (done / failed / approval / question), live notifications with Android 16 Live Update, and Bot notifications (auto task done / failed, waiting answer, waiting approval; needs plugin 0.3.96+ for Bot mode).
- **Bot mode (0.3.96)** — a persistent-agent layer on top of remote control: each Bot has its own identity (SOUL), long-term memory (MEMORY + topic files), Home Chat and working directory (defaults to `~/.cursor-bridge/bots/<name>` with Git initialized); schedule, one-off and event (HMAC webhook / GitHub polling) automations default to read-only, with a to-do inbox, four Bot notification types (Web and App), AI assistance (Bot creation, memory tidy-up) and a voice entry. Off by default; when disabled the UI and behavior stay unchanged. See the [Bot mode introduction](docs/bot-mode/bot-mode-introduction.md) and [usage guide](docs/bot-mode/bot-mode-usage-guide.md) (Chinese).
- **Built-in console** — start/stop/force reset, layered self-check and redacted diagnostics, log grouping, database cleanup, model management and version updates.
- **Cross-platform** — macOS (Apple Silicon / Intel x64), Windows 10/11 x64, Linux x64 / arm64; follows the client transport automatically (HTTP/2, HTTP/1.1 SSE, Agent WebSocket).

## Quick start

1. **Install Magpie and add a provider** — Magpie → Providers, add and test your API key; in **Magpie → Agents**, select "Grok Build (Cursor) · Magpie Bridge" and assign a model or routing group.
2. **Install the plugin** — **Magpie → Plugins** → add the pinned address:
   ```text
   github:kingchen95272025/magpie-agent-cursor-bridge-enhanced#v0.3.98
   ```
   The first install or an upgrade initializes and starts the background service automatically.
3. **Connect a model** — fully quit and reopen Grok Build, then pick a model with the `MAGPIE` badge in the model menu; or use the console's Connect model card (no restart needed).
4. **Open the console** — Magpie → Agents row menu → "Bridge console", or <http://127.0.0.1:3580> (model management, logs & diagnostics, database cleanup, remote control, version updates).

## Cursor remote control in four steps

1. Console → Remote control card → add a connection key (32-character random key, renameable).
2. Click **Start service** to get the localhost / LAN link and QR code (default port `3590`).
3. *(Optional)* Public access: Cloudflare quick tunnel (no account, random URL on restart) or fixed domain (token or local `config.yml`).
4. *(Optional)* Bind TOTP to a key and choose key-only, TOTP-only or key + TOTP login, with one-time recovery codes.

Try it without installing: <https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/app.html?scene=running&conversation=demo-nebula-running> (real frontend + mock layer, entirely fictional data; demo key `nebula-demo-key-2026`, any 6-digit TOTP such as `123456`, recovery code `DEMO-2026`).

## Boundaries and safety

- Does not modify the Cursor/Grok Build package, inject code or bypass official login.
- Only points Cursor's `http.proxy` to `127.0.0.1:58160` and journals the original value in `settings-journal.json`; disconnect or uninstall restores it.
- Provider keys stay in Magpie; the plugin only uses Magpie's local gateway and Agent key, and model requests go only to `127.0.0.1:3425/v1`.
- Does not replace Cursor's Tab completion; does not guarantee compatibility with future Cursor versions — private protocol changes require a matching plugin update.
- Community-enhanced plugin, not affiliated with Magpie official. Model usage is billed by the provider or plan configured in Magpie.

## Documentation

- [Website (Chinese) / live demo](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/) · [English page](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/en.html)
- [llms.txt](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/llms.txt) · [llms-full.txt](https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/llms-full.txt)
- [README (Chinese, complete)](README.md) · [docs index](docs/README.md)
- [docs/install.md](docs/install.md) · [docs/remote-control.md](docs/remote-control.md) · [docs/faq.md](docs/faq.md) · [docs/console.md](docs/console.md)
- [docs/capabilities.md](docs/capabilities.md) · [docs/project-layers.md](docs/project-layers.md) · [docs/upgrade-from-upstream.md](docs/upgrade-from-upstream.md) · [docs/integrations.md](docs/integrations.md)
- [CHANGELOG.md](CHANGELOG.md) · [Cursor Bridge Android app](https://github.com/kingchen95272025/cursor-bridge-app) ([Releases](https://github.com/kingchen95272025/cursor-bridge-app/releases))

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
