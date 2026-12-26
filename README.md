# LaBunbun Code

<p align="center">
  <img src="docs/assets/labunbun-logo.png" alt="LaBunbun Code" width="200">
</p>

[![CI](https://github.com/zayokami/labunbun-code/actions/workflows/ci.yml/badge.svg)](https://github.com/zayokami/labunbun-code/actions/workflows/ci.yml)
[![X](https://img.shields.io/badge/X-@LaBunbunCode-000000?logo=x&logoColor=white)](https://x.com/LaBunbunCode)

> [!WARNING]
> **Warning! This project is in an early Alpha stage and may undergo substantial changes or breaking changes. Backward compatibility is not guaranteed — use with caution.**

LaBunbun Code is an open-source (MIT) terminal coding agent with direct multi-model and subscription access, OS-level sandboxing on macOS/Linux/Windows, and a deterministic blackboard multi-agent band.

```bash
labunbun                              # start the interactive session
labunbun -p "fix the failing tests"   # run one prompt, print the result
```

<p align="center">
  <img src="docs/assets/screenshot.png" alt="LaBunbun Code showing a diff, test results, holiday snowfall, and prompt" width="820">
</p>

## Install

### Prebuilt binaries

Download the latest packages from [GitHub Releases](https://github.com/zayokami/labunbun-code/releases). Every binary is self-contained: no Node.js or Bun is required.

| Platform | Package |
|----------|---------|
| Windows | `LaBunbun-Code-<version>-<alpha>-x64-setup.exe` |
| macOS | `labunbun-<version>-<alpha>-darwin-arm64.zip`, `labunbun-<version>-<alpha>-darwin-x64.zip` |
| Linux | `.deb` (amd64/arm64), `.rpm` (x86_64/aarch64), and `-x86_64.AppImage` / `-aarch64.AppImage` |

### From source

Requires Bun 1.5.0 or later.

```bash
git clone https://github.com/zayokami/labunbun-code.git
cd labunbun-code
bun install
bun run dev
```

## Quick Start & Migrate

```bash
labunbun                                   # first start runs the setup wizard
labunbun login chatgpt                     # or login gemini / login claude; or set DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / use Ollama
labunbun yoshi --from claude-code --apply  # keep CLAUDE.md, MCP servers, skills, agents, and history
```

The first-run wizard shows what the machine already holds, asks how to pay for the model, can import another agent tool's setup, and shows the full plan before writing anything. Subscriptions store their credential in the OS keychain (or a private fallback file under `~/.labunbun`); API keys can come from the environment or `settings.json` under `env`. See [docs/configuration.md](docs/configuration.md) for all provider options and [docs/yoshi.md](docs/yoshi.md) for migration.

## Why LaBunbun?

### Swarm Agent Cluster (`/swarm`)

`/swarm <task>` or typing `swarm it` starts a dynamic team led by `[lead]`, with configurable seats (`swarm.agents`, 2–30) and tagged agents (`[w1]`, `[w2]`, …) shown in distinct theme colors. Every seat defaults to the current session model (the default API connection's model); with a configured `roles.light`, `swarm.modelPolicy: "auto"` routes routine worker roles to that cheaper seat while lead and verifier stay on the session model, `/swarm models` assigns models per role, and `/swarm agents` changes the count. Up to `swarm.maxConcurrent` (default 8) seats run at once and the rest queue in priority order, while each seat scales its thinking effort from task complexity (trivial low, complex high, standard the model's sweet spot). A deterministic dispatcher keeps the shared task board serialized by files and wakes owners with bounded task cards. Agents can message each other directly with `SwarmMessage`, leave lightweight `SwarmNote` reminders that ride into the next request without waking anyone, and the board still closes clean `build`/`verify` runs from exit codes and manages bounded fix/verify loops. `/swarm status` shows a compact card (up to 10 seat rows, lead and busy seats first) and `/swarm status full` lists every seat, plus board readiness, notes and per-seat cost:

```text
Swarm: 4/4 running · 12 turns · $0.1842 · 2 note(s)
[lead] (lead) · anthropic/claude-sonnet-5 · live · 4 turns · $0.0800
[w1] (implementer) · live · 5 turns · $0.0710
[w2] (verifier) · idle · 1 turn · $0.0200
[w3] (builder) · live · 2 turns · $0.0132
Board: 6 tasks · in_progress: #4 fix parser ([w1]), #7 build ([w3]) · 1 pending · 4 completed
```

Read the full model, protocol and settings in [docs/swarm.md](docs/swarm.md).

### Transparent Cost & Prompt Cache

Anthropic requests carry explicit cache breakpoints; OpenAI-compatible endpoints cache automatically. `/cache` reports the hit rate, its ceiling, and every undeclared rewrite of the prompt prefix — a rewrite is treated as a defect. `/trim` replaces old tool results with previews for zero model calls, `/compact` summarizes only when that is not enough, and `roles.*.budgetUSD` refuses a request before it can exceed a hard budget. See [docs/features.md](docs/features.md#prompt-cache) and [docs/configuration.md](docs/configuration.md#settings-keys).

### Real Local Confinement

OS-enforced sandboxes run on all three platforms: `sandbox-exec` on macOS, `bwrap` on Linux (plus the syscall filter for restricted commands), and a Windows AppContainer when its live shell probe succeeds. Inside the workspace, `.git/` is protected in every mode; network access uses a local HTTP/SOCKS5 proxy with an explicit domain allowlist; and repository-tier settings cannot choose the model, sandbox, or network policy. Hooks and MCP stdio servers are confined too; the one command path outside that boundary is MCP HTTP servers, which run with the session process's network and no OS sandbox. Details, warnings, and Windows provisioning are in [docs/security.md](docs/security.md).

### Deep Inspection & Extras

Built-in forensic tools — `InspectBinary`, `InspectArtifact`, `InspectWebCapture`, `InspectSqlite`, `InspectSourceMap`, and `CompareArtifacts` — report executables, archives/ASAR, HAR/SAZ captures, databases, and source maps without unpacking or leaking secrets. `--acp` / `acp` serves the Agent Client Protocol for editors (including Zed), Vim and Emacs editing modes are built in, DualShock 4 and Xbox controllers work on Windows and beyond, and `/theme christmas` brings its own snowfall (`/snow`). See [docs/tools.md](docs/tools.md), [docs/commands.md](docs/commands.md), and [docs/gamepad-and-editors.md](docs/gamepad-and-editors.md).

## Documentation

| Document | What it covers |
|----------|----------------|
| [Commands and keyboard](docs/commands.md) | CLI options, slash commands, keyboard shortcuts, headless output, ACP sessions, running from source |
| [Configuration](docs/configuration.md) | Files and folders, settings tiers and keys, provider JSON, memory files, themes, output styles |
| [Features and runtime](docs/features.md) | Model providers and subscriptions, sessions, context window, prompt cache, hooks, MCP, subagents, skills, plan mode, task scale |
| [Swarm](docs/swarm.md) | `/swarm` usage, dynamic seats and tags, task board, messages, notes, settings and cost |
| [Security](docs/security.md) | Permission modes, sandbox backends, `.git/` protection, network proxy, `denyRead` |
| [Import with yoshi](docs/yoshi.md) | Supported source tools, options, what is copied, credential handling |
| [Gamepad and editors](docs/gamepad-and-editors.md) | Vim/Emacs editing, the Emacs key map, controller buttons, touchpad, rumble signals |
| [Tools](docs/tools.md) | Built-in tools, including the Inspect* forensic suite |
| [Developer notes](docs/dev/README.md) | Long-form design notes for contributors |

## Development & Packages

```bash
bun run typecheck     # tsc over all packages
bun run test          # bun test, no network
bun run lint          # biome check
bun run bin:build     # standalone executable with bun build --compile
```

CI runs these gates on Linux, Windows, and macOS, and requires all of them for each pull request. The suite uses no secrets and needs no key or network.

| Package | Purpose |
|---------|---------|
| `@labunbun/ai` | Message model, stream protocol, provider adapters, model catalog, cache policy, cost accounting |
| `@labunbun/agent` | Agent loop, tool interface, permission engine, session files, compaction |
| `@labunbun/tools` | Coding tools and the operations layer |
| `@labunbun/mcp` | MCP client |
| `@labunbun/tui` | Terminal interface (React + Ink) |
| `@labunbun/gamepad` | DualShock 4 and Xbox controller support |
| `@labunbun/coding-agent` | CLI, settings, commands, hooks, subagents, skills |

Dependency direction is one way: `ai` → `agent` → `tools`, `mcp`, `tui` → `coding-agent`; `gamepad` has no dependency. Scripts and CI caveats are in [docs/dev/README.md](docs/dev/README.md).

## Sponsor

If LaBunbun Code saves you time, you can support the development. Scan a code with a wallet app, or copy the address. For card payments or other sponsorship routes, email [labunbun@zayoka.com](mailto:labunbun@zayoka.com).

| Network | Address | QR code |
|---------|---------|---------|
| BTC | `bc1qv9zhpzzdddyakzsetgwr4tkznl4ycsuxn7d00g` | ![QR code for the BTC address](./docs/assets/sponsor-btc.svg) |
| ETH (ERC-20) | `0x8dFB632F494C694a1a0Ff4CC2566617230530020` | ![QR code for the ETH address](./docs/assets/sponsor-eth.svg) |
| SOL (SPL) | `AdryGzPCKyH5PPzEmZ9ZxW77A5kCbBuapmrqeYFGcPna` | ![QR code for the SOL address](./docs/assets/sponsor-sol.svg) |

The ETH and SOL routes also accept stablecoins: **USDT** and **USDC** on Ethereum (ERC-20) or Solana (SPL). Use the matching network address above.

## License

MIT © 2026 zayoka. Read [LICENSE](./LICENSE).

LaBunbun Code's source code and text documentation are free software licensed under the MIT License. The LaBunbun name, wordmarks, and logo artwork (`docs/assets/labunbun-logo.png`) are not covered by the MIT License and remain © 2026 zayoka, all rights reserved. See [TRADEMARKS.md](./TRADEMARKS.md) for the brand and trademark policy.

## Contact

Questions and bug reports: labunbun@zayoka.com

<details>
<summary>Charity support and disclaimer</summary>

If you enjoy this software, please consider supporting organizations that help children living in war zones, people affected by disasters, persons with disabilities, and individuals coping with mental health challenges and psychological trauma. Children are the future and hope of our world, and every child deserves the chance to grow up healthy, safe, and strong. Every person, regardless of ability, mental well-being, or circumstance, deserves dignity, psychological safety, equal opportunities, and the freedom to pursue their dreams.

To all the children of the world:

The world needs you to help create a better tomorrow. Whatever your dream may be, if you believe in it and work toward it, you can make a difference. Believe in yourself.

We encourage you to donate through the official donation pages of [UNICEF](https://www.unicef.org/), your national Red Cross or Red Crescent society, [Doctors Without Borders](https://www.doctorswithoutborders.org/), global mental health initiatives such as [StrongMinds](https://strongminds.org/), [United for Global Mental Health](https://unitedgmh.org/), and the [World Federation for Mental Health](https://wfmh.global/), the [Heal Los Angeles Foundation](https://www.heallosangeles.org/), [Leonard Cheshire](https://www.leonardcheshire.org/get-involved/support-our-work/thank-you-visiting-us), or the [Disability Rights Fund](https://www.disabilityrightsfund.org/donate/). You can also learn more about disability-inclusive development through [CBM Global](https://cbm-global.org/).

LaBunbun thanks everyone working to create a better future. You are all true heroes. We Are The World.

> **Disclaimer:** The charitable organizations and donation links listed above are independent third parties. Mentioning or linking to them is solely a personal, non-binding suggestion and does not imply any official affiliation, partnership, sponsorship, or endorsement between those organizations and LaBunbun Code or zayoka. LaBunbun Code does not collect, handle, or process any charitable funds. Any donation is strictly voluntary and is not a condition, requirement, or restriction under the [MIT License](./LICENSE).

</details>
