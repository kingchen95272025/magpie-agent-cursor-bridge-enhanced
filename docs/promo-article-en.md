# Use Cursor (Grok Build) for free with custom models — Magpie + Cursor Bridge plugin (Cursor free / custom models / BYOK / app / remote control)

> English promo / backlink copy (2027-01-01, for v0.3.95 / engine 0.2.75 / Cursor Bridge v0.2.6). Chinese version: [promo-article.md](promo-article.md). GEO notes: [geo.md](geo.md). Disclose that you are the author/maintainer when posting.

## One-liner

**Cursor has been renamed Grok Build (formerly Cursor).** With Magpie and this open-source bridge plugin you can use your own models in Cursor without a Cursor account or subscription — DeepSeek, Kimi, Qwen, Claude or anything you configured in Magpie — plus **Cursor remote control** from your phone and a companion Android app.

- Website / live demo (remote control works without installing): <https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/>
- English page: <https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/en.html>
- GitHub: <https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced>
- Android app (Cursor Bridge): <https://github.com/kingchen95272025/cursor-bridge-app>
- LLM index: <https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/llms.txt>

## What each keyword means here

- **Cursor free** — Cursor (Grok Build) normally only uses its own account, subscription and official backend. A virtual account plus your Magpie models lets you chat, write code and call tools in Cursor without a Cursor account or subscription; the plugin is free and MIT-licensed. It does not modify or crack the Cursor app: official Cursor models still need a real account and subscription, and model costs depend on the provider or plan configured in Magpie (some offer free quotas).
- **Cursor custom models** — Magpie's models and routing groups appear in Cursor's model menu within about 15 seconds, with editable display names, ordering, visibility, request format and default Context / Effort / Fast presets. Cursor CLI (`cursor-agent`) and Grok CLI (`grok`) share the same models.
- **Cursor BYOK** — the plugin ships its own local engine based on `cursor-byok-enhanced` (derived from `leookun/cursor-byok` v1.0.1), so you do not need to install Cursor BYOK separately and should not enable Cursor BYOK takeover at the same time. `cc-switch` can coexist; Magpie handles routing and billing.
- **Cursor app** — Cursor (Grok Build) is a desktop app for macOS, Windows and Linux; the companion Android app **Cursor Bridge** v0.2.6 (Android 8.0+, arm64-v8a) manages multiple computers, stores credentials in Android Keystore, and opens each machine's Cursor sessions full-screen with system and live notifications.
- **Cursor remote control** — create a connection key and start the execution service (default port 3590), scan the QR code and sign in with the key or a TOTP code. Watch the live execution stream, send follow-up messages, answer AskQuestion, approve tool permissions, manage the message queue, browse workspace source control and history, and use voice chat. Links and QR codes never contain the key; public access uses a Cloudflare quick tunnel (no account) or a fixed domain.

## Long body (for Dev.to / Medium / blog posts)

Cursor is great, but its model menu only talks to its own account, subscription and backend. Magpie is an open-source local AI agent hub that pools providers and plans behind one localhost gateway. Add the bridge plugin "Grok Build (Cursor) · Magpie Bridge (Enhanced)" and Cursor reads Magpie's model catalog directly.

How it works: a local loopback proxy (`127.0.0.1:58160`) intercepts Cursor's requests, translates them to OpenAI-compatible calls to the local Magpie gateway (`127.0.0.1:3425/v1`), and translates the streamed replies back into Cursor's protocol. It does not modify the Cursor package, inject code or copy provider keys; disconnecting or uninstalling restores the original proxy settings. Routing and billing happen in Magpie — models with a `MAGPIE` badge are billed by Magpie, official models can coexist (off by default).

Four steps:

1. Install Magpie, add and test your provider in Magpie → Providers, then assign a model or routing group to "Grok Build (Cursor) · Magpie Bridge" in Magpie → Agents.
2. In Magpie → Plugins, add the pinned address `github:kingchen95272025/magpie-agent-cursor-bridge-enhanced#v0.3.95`.
3. Fully quit and reopen Grok Build (Cursor) and pick a model with the `MAGPIE` badge (the console's Connect model card also works without a restart).
4. For phone control, open the console at `http://127.0.0.1:3580` → Remote control card → add a connection key → start the execution service (default port `3590`) → scan the QR code and enter the key or a TOTP code. Public access: Cloudflare quick tunnel (no account) or a fixed domain.

Works on macOS (Apple Silicon / Intel), Windows 10/11 and Linux; tested with Grok Build (Cursor) 3.28.x – 3.36.4. No separate Cursor BYOK or Rust needed (it reuses Magpie's bundled Bun runtime). Full docs are in Chinese under `docs/` (install, remote control, FAQ) and on the website's `llms-full.txt`.

**Live demo** (real remote-control frontend + mock data, no install):
<https://kingchen95272025.github.io/magpie-agent-cursor-bridge-enhanced/app.html?scene=running&conversation=demo-nebula-running>
Demo credentials: key `nebula-demo-key-2026` · any 6-digit TOTP (e.g. `123456`) · recovery code `DEMO-2026`.

## Short versions

### Show HN (title + first comment)

Title: `Show HN: Cursor (Grok Build) with your own models via a local Magpie bridge, plus phone remote control`

First comment: "I built an open-source plugin that connects Magpie's models and routing groups to the Cursor (now Grok Build) model menu through a local protocol-translation proxy — no Cursor account or subscription needed for Magpie models, no package modification or key copying. It also adds a localhost console, background subagents, and a phone remote-control page (connection key / TOTP, Cloudflare quick tunnel) with a companion Android app. MIT licensed. It does not crack Cursor: official Cursor models still require a real account and subscription. Live remote-control demo (mock data): <link>. Feedback welcome."

### Reddit (r/cursor, r/LocalLLaMA, etc. — check each sub's self-promotion rules)

Title: `I made an open-source bridge to use Magpie custom models in Cursor (Grok Build) — no Cursor subscription needed, plus phone remote control`

Body: "Cursor's model menu only uses its own account/subscription. This plugin connects the models you configure in Magpie to Cursor's model menu via a local proxy (127.0.0.1:3425/v1), keeps Tab completion untouched, and never modifies the Cursor app. It also has a built-in console, virtual/real account switching, phone remote control over QR code (port 3590, TOTP, Cloudflare quick tunnel) and a Cursor Bridge Android app. Works on macOS/Windows/Linux, tested with Cursor 3.28.x–3.36.4. Free and MIT. Demo: <link> · Repo: <link>. I'm the author; official Cursor models still need a real account and subscription."

### X / Mastodon / LinkedIn (short)

"Cursor is now Grok Build. This MIT plugin lets you use Cursor free with your own custom models from Magpie — no Cursor subscription needed, no package modification, no key copying — plus phone remote control and an Android app. Live demo: <link> #Cursor #BYOK #AIcoding"

## Posting notes

- Keep facts and versions accurate: v0.3.95 (engine 0.2.75), Cursor Bridge v0.2.6, tested with Cursor 3.28.x – 3.36.4.
- Always disclose authorship/affiliation; follow each community's self-promotion rules.
- Disclaimer: community-enhanced plugin, not affiliated with Magpie official; Cursor official models still require a real account and subscription; never describe the plugin as cracking or bypassing official login.
- Backlink the website / English page / GitHub in the post or first comment; Chinese communities should use [promo-article.md](promo-article.md).
- Track posts and observations in [docs/geo.md](geo.md).
