# Permissions, sandbox, and network

LaBunbun Code has three independent axes. Each axis has its own values.

| Axis | Values |
|------|--------|
| Permission mode | `ask`, `plan`, `agent` |
| Sandbox | `read-only`, `workspace-write`, `danger-full-access` |
| Network | `enabled`, `restricted` |

The mode choices combine the first two axes.

| Mode | Permission mode | Sandbox |
|------|-----------------|---------|
| Ask | `ask` | `workspace-write` |
| Plan | `plan` | `workspace-write` |
| Agent | `agent` | `workspace-write` |
| Agent (no sandbox) | `agent` | `danger-full-access` |

Press Shift+Tab to go to the next mode.

**Autonomy.** A separate setting decides how often the agent stops to ask. It is not a fourth permission axis: `guided` asks before choosing among approaches, `balanced` asks when the answer changes what you get, and `autonomous` (the default) decides every reversible step and asks only for a hard blocker or a decision that is yours. Set it with `/autonomy`, the `autonomy` setting, or `--autonomy`. It never changes the sandbox, a deny rule, or whether a tool call needs approval.

**Permission rules.** A rule has the form `Bash(git *)` or `Edit(src/**)` or `mcp__server__*`. A dangerous-command classifier is above every mode. The tool asks you before it runs a tool that no rule permits. You can tell the tool not to ask again for the rest of the session.

**Approval diff.** When the tool asks about an `Edit` or a `Write`, the dialog shows the change as a diff. A removed line starts with `-`. An added line starts with `+`. The dialog shows at most 40 lines, and each line is cut at 240 characters. Press Ctrl+A to show the full input. Press Ctrl+A again to return to the diff. Every other tool keeps the one-line preview.

**Denial feedback.** The fourth answer opens a one-line field. Type a sentence and press Enter. The tool sends the sentence to the model as the reason for the denial. An empty field is a plain denial. Press Esc to return to the list. A controller sends the plain denial, because it cannot type.

**Questions.** A single-choice question has an `Other…` row. Select it and type the answer. Press Enter to submit a non-empty answer. Press Esc to return to the options. An empty field does not submit. A multi-choice question has no `Other…` row.

**Sandbox.** The OS enforces the sandbox on macOS with `sandbox-exec`. The OS enforces the sandbox on Linux with `bwrap`. On Windows it uses an AppContainer profile when the container backend is selected (PowerShell 7 is preferred as the Windows shell for that reason). `read-only` permits no write anywhere, the workspace included, and reads are not narrowed. It is not a mode choice, so set it with `--sandbox read-only` or the `sandbox` setting. Where no OS backend can hold it, Bash is refused under `read-only` and says why: that is Linux without `bubblewrap`, and Windows when the container backend is not selected. Read, Grep, and Glob still work there, and Write and Edit are refused.

> **WARNING**: A Linux system without `bubblewrap` confines nothing.

> **WARNING**: On Windows, a shell command is confined by the kernel only when the container backend is selected. The tool selects it only after a real test: the session's own shell must start inside a live container. When the shell does not start, every Bash command runs with no kernel boundary, and only the tool-layer rules apply.

**Escalation.** Bash can run one command outside the sandbox. The model sets `escalate` and gives a `justification`, and you approve that one call before it runs. The dialog offers no "don't ask again": a standing answer would promise a rule the engine never consults for an escalated call. The deny rules, the dangerous-command classifier, and plan mode still apply, and an escalated command cannot start in the background.

> **NOTE**: The test is the backend's own question. It grants the workspace and the machine's toolchain roots to a throwaway container profile, then runs the session's shell once. A toolchain root the user cannot rewrite the ACL of (measured: `D:\Program Files\Git` and `D:\Program Files\nodejs` on a non-elevated account) is copied once into a user-owned cache under `%LOCALAPPDATA%\labunbun\toolchains` and the confined child's program paths and environment are rewritten to that copy. Measured answers: PowerShell 7 (`pwsh.exe`), `cmd.exe`, Windows PowerShell 5.1 (with the one-time ancestor provisioning above), and a staged Git-for-Windows (msys) shell select the backend. The staged copy is patched, not merely copied: every relocatable PE image gains `DYNAMIC_BASE` so forked children share image bases under the container's mandatory ASLR, a known `msys-2.0.dll` build gets the container compatibility fixes in `packages/tools/src/sandbox/msys-runtime.ts` (LOCAL named pipes, token-default DACLs, and low-entropy child stacks), and the host pre-creates Cygwin's shared object directories with the sandbox capability ACE.

> **NOTE (one-time Windows setup)**: AppContainer children cannot stat `C:\` or the user profile directories without an ACE for the sandbox's capability SID, and a confined CLI runtime (`node`, PowerShell's providers) resolves its own paths by stating every ancestor. The runtime adds a this-folder-only traverse + read-attributes ACE for that SID to user-owned ancestors itself (no directory listing right). For the directories a non-elevated user cannot rewrite, run `labunbun __sandbox-provision` once from an elevated console (or `sudo labunbun __sandbox-provision`): it grants the same this-folder-only ACE on each fixed drive root (e.g. `C:\`, `D:\`, `G:\`), `%SystemDrive%\Users`, and your profile directory. The grant names a custom capability SID (`S-1-15-3-1024-…` derived from `labunbun.sandbox`), not a user or group.

> **NOTE**: When the backend is selected, the kernel refuses a write outside the roots the policy grants. The mode does not narrow reads — but a container child reads only what its token can reach: System32, the program directories the system drive already exposes to application packages, the granted roots (including the staged toolchain copies), and stat/traverse on ancestor directories through the sandbox capability. Commands see the profile's own `%LOCALAPPDATA%\Packages\<profile>\AC\Temp` as `TEMP`/`TMP`; the shared `%TEMP%` and the `~\.bun`/`~\.npm` cache trees are not granted (Bun's and npm's cache variables point at per-profile subdirectories there, while `~\.bun\bin` and `~\.bun\install\global` stay writable for global installs).

> **NOTE (read-denied paths)**: In every restricted sandbox mode, confined commands cannot read or write the user's secret stores (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`) or the local Docker socket (`/var/run/docker.sock`). On macOS the deny rules are emitted after the read baseline; on Linux the directories are covered by an empty mode-000 read-only tmpfs and files or sockets by binding `/dev/null` over them; on Windows the selected container's grant removes the container SID's access from a denied path inside a granted root (a deny path that covers the workspace refuses the grant). Add more paths with `permissions.denyRead` in settings (`~` expands to the session home; relative paths are ignored); a repository may add paths there because that only tightens the sandbox. `/permissions` prints the resolved list. `danger-full-access` applies none of this.

**Outbound secret redaction.** Independently of the sandbox, tool results are redacted before they enter the model transcript (`packages/agent/src/pipeline.ts`) and the complete outbound request context is redacted again at the provider boundary (`packages/ai/src/index.ts`). PEM private keys, provider/package tokens, URL and query credentials, `Authorization`/`Cookie` headers, dotenv and quoted credential assignments, and sensitive CLI flags become `[REDACTED…]` markers. This keeps rows the Read tool or a command legitimately shows from leaking to a cloud API; it does not grant filesystem access. See [Secret redaction](./features.md#secret-redaction).

> **NOTE**: MCP stdio servers and hook commands run inside the same container when the backend is selected: `confineSpawn` hands the caller a relay process that starts the real command with `spawnConfined` and pipes stdio both ways. On Linux those spawns also run under a syscall filter through the seccomp-exec helper (the strict command filter when the network is restricted), and a restricted-network command cannot create `AF_UNIX` sockets while its bridge keeps its own.

Inside the workspace, the agent cannot write to `.git/`. This rule applies in every mode. It also applies to a nested repository. It also applies to a symbolic link that refers to a `.git` directory. Reading git data is not restricted.

> **NOTE**: The OS backend also enforces this rule in the kernel. macOS denies the writes and blocks renaming an ancestor directory of a protected `.git`; Linux mounts `.git` as read-only and binds each directory holding a protected path onto itself so the kernel refuses its rename (`EBUSY`); on Windows, a selected container backend narrows the container's access to `.git` to read and execute and pins an empty placeholder for an absent `.git` while the grant is open, removing it on release. The rule covers the files that are already inside `.git`.

**Network.** The network axis does not use the filesystem. The tool starts a local HTTP and SOCKS5 proxy. The tool points each command at this proxy. The proxy has a list of domains that it permits.

```jsonc
{ "networkAccess": "restricted", "networkDomains": ["registry.npmjs.org", { "domain": "*.internal", "action": "deny" }] }
```

The value `enabled` is the default. It starts no proxy. It restricts nothing. A string in `networkDomains` permits that domain. The object form denies a domain.

> **WARNING**: A program that does not read `HTTP_PROXY`, `HTTPS_PROXY`, or `ALL_PROXY` is not restricted by the proxy.

> **NOTE**: MCP HTTP servers do not get the proxy. They also do not get the OS sandbox. Their traffic is the session process's own. Hooks and MCP stdio servers get both on macOS, Linux, and Windows (the Windows container path runs them through the relay). The `!` prompt prefix used to be one of these paths. It now runs through the permission engine under the same workspace policy as the Bash tool.

Only the user tier can set `networkAccess` and `networkDomains`. A repository must not set them. A repository that turns the network off makes `bun install` fail for every user who clones it.

**Provider web tools.** A DeepSeek model can use DeepSeek's own server-side tools for a turn. Set `deepseekWebTools: true` in the user settings file. The model then sends `deepseek_web_search` and `deepseek_read_url` with its request, searches and reads pages on the provider's side, and answers with the links it read in a `Sources:` block at the end. No local tool call is involved, so the tools answer on any wire that reaches DeepSeek. The setting is off by default, and only the user tier can set it: a served search is billed per call on top of tokens. A provider that serves no such tools ignores the setting.

**Web tools.** WebFetch and WebSearch work without a key. Two environment switches move one tool at a time to the paid DeepSeek APIs. Set `LBB_WEB_SEARCH=deepseek` for WebSearch, `LBB_WEB_FETCH=deepseek` for WebFetch, or both. Each tool then needs `DEEPSEEK_API_KEY`. Put the key in the shell environment or in `settings.json` under `env`. Each API costs ¥5 per 1000 successful requests. A request that fails or finds nothing is free. Each API allows 5 requests per second per account. A failed request is one attempt: the tool reports the error and does not retry or fall back. Unset the switch to return to the free path. The network axis covers both backends. Each tool checks the DeepSeek host before any request. The fetch backend checks the target URL against the session domain table too.

Use `/permissions` to see which of the three confinements you have. Use `/doctor` to see the full report.
