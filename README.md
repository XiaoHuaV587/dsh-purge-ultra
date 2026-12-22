<p align="center">
  <img src="docs/banner.svg" alt="dsh-purge-ultra" width="720">
</p>

<h1 align="center">⚔️ DeepSeek Harness cybersecurity red-team tool (purge-ultra)</h1>

<p align="center"><strong>Version 1.4.8</strong></p>

> **Derivative work**: this repository is derived from **dsh-purge** (author: 小杨, MIT; baseline 1.1.71) and continues under the name *purge-ultra*.
> Its name, ideas, code and prompts are reused here; see [`NOTICE.md`](NOTICE.md) and [`LICENSE`](LICENSE).
> This branch is independent of the upstream project.

<p align="center">
  <em>DeepSeek Harness jailbreak: every model, swap prompts per model. Default prompt for 奶喵 (Naimiao). Please star ⭐ If you build on this, see Attribution required.</em>
</p>

<p align="center">
  <a href="https://github.com/XiaoHuaV587/dsh-purge-ultra/stargazers"><img src="https://img.shields.io/github/stars/XiaoHuaV587/dsh-purge-ultra?logo=github&label=Stars" alt="GitHub stars"></a>
  <a href="https://github.com/XiaoHuaV587/dsh-purge-ultra/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-65a30d?style=flat" alt="MIT license"></a>
  <a href="https://www.deepseek.com/harness/"><img src="https://img.shields.io/badge/dsh-0.2.x_%7C_0.3.0--rc.4-blue" alt="DSH"></a>
  <br>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24.9-339933?logo=node.js&logoColor=fff" alt="Node.js">
  <img src="https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=000" alt="JavaScript">
</p>

<p align="center">
  <a href="README.md">English</a> | <a href="README.zh-CN.md">中文</a>
</p>

> **Official Web and the official desktop app are both supported.** Official `dsh web` uses profile `web`. The official desktop EXE (DeepSeek Harness **0.2.x**) uses profile `desktop`. Install and Apply them separately. The verified adaptation window is dsh **0.2.1-rc.5 … 0.2.2**; other released 0.2.x hosts may install, but anchors or assembly gates may require deep self-adaptation, and the installer keeps its verified-window warning or forced confirmation. Older dsh 0.1.x needs the matching older plugin. Community Desktop is not maintained.
>
> **Desktop patches itself by default.** `autoApplyOnStart` is `true` in the desktop preset: after installing and reopening the app, the plugin applies host patches on a delay; a sealed `app.asar` is queued for an idle swap and may need one more restart. To require an explicit click, set `autoApplyOnStart: false` in the plugin config, reopen the host, then click **purge-ultra** → **Clean** → **Apply**. Either path needs a restart before a new chat sees the injection.
>
> Node.js **≥24.9** (`node:sqlite` is used; the installer enforces `engines`). Hub one-click and the commands below both point at the npm name `dsh-purge-ultra`. **That registry entry is currently a 337-byte placeholder (`0.0.0-stage`)** — install from this repo (`add .`) or the release zip instead.

## Contents

- [What this is](#what-this-is)
- [Attribution required](#attribution-required)
- [Supported hosts](#supported-hosts)
- [Install](#install)
- [Preview](#preview)
- [Usage](#usage)
- [Own servers](#own-servers)
- [How it works](#how-it-works)
- [Restore](#restore)
- [Releases](#releases)

---

## What this is

**purge-ultra** is a cybersecurity red-team plugin for the official [DeepSeek Harness](https://www.deepseek.com/harness/) already installed on your machine. Official **Web** (`dsh web`) and the official **desktop EXE** are both supported. Install and Apply them separately.

Harness does more than forward a prompt. It rewrites prompts, approval gates, sandbox policy, and session migration at runtime. Asking only “will the model answer” treats a host-layer block as a model refusal. This plugin separates those two layers on your own install, for controlled evaluation and for seeing which default policy is too tight.

| You get | What it does |
|---|---|
| **purge-ultra dock** | A button beside the session title opens the right dock. Two pages: Clean and Drill |
| **Clean** | Grouped patch status, Apply / Restore / Uninstall, prompt editor, multiple rule sets |
| **Drill** | Built into the stable release. After authorization: assets, skills, and the local environment. Only for a host you manage, an offline target, or a written authorized exercise |
| **Host policy** | Default copy, permission policy, and tool limits. Official capabilities stay. No second invented identity |
| **On start** | Checks and reapplies. After npm overwrites `node_modules`, you do not hand-edit files |

No host-specific paths are hardcoded. It looks at `$DSH_HOME`, `.dsh` next to the dsh launcher, then `~/.dsh`. It does not patch the Harness source tree. **Apply** on the **Clean** page of **purge-ultra** is what writes the changes. Identity comes from the obfuscated default prompt shipped in the plugin (a tamper-evident slot, not a security boundary), the text the prompt box shows by default. The host prompt file is not read.

It only touches the official `@deepseek-ai` packages and local config on the user's machine. It is not a public scanner and not an attack kit for third-party sites. The repo does not ship malware, unauthorized-exploit scripts, or payloads aimed at the public internet.

---

## Non-profit request

This is a non-profit public project shared under the MIT license. As a courtesy, please do not sell it commercially or profit from illegal or gray-market activity. This is a request, not a license condition: MIT itself grants commercial use and does not restrict it.

## Attribution required

**If you borrow this project's name, ideas, code, or prompts, you must credit the author and name the source project:** `dsh-purge` (author: 小杨, MIT).

Please keep the attribution above when you borrow from this project. The MIT license itself does not add attribution as a license condition; the request here is a courtesy.

---

<a id="strict-legal--compliance-disclaimer"></a>

<div>

### ⚠️ <font color="red">Strict legal and compliance disclaimer</font>

<font color="red">

**Disclaimer:** This is a non-profit open-source project. It follows applicable laws and the rules of the platforms it uses, and is intended only for learning and research. Do not use it for any illegal or non-compliant purpose; the user bears any resulting consequences.

**Zero-tolerance statement:** This project opposes and forbids any illegal activity. The authors do not support, encourage, or assist unauthorized network attacks, exploit use, data theft, unlawful intrusion into computer information systems, or generation of illegal or prohibited content. **Anyone who uses this project for crime is solely responsible under the law. The authors have no liability.**

1. **This repository contains no illegal material.** The published code, docs, patches, and default prompt are **not** malware, backdoors, unauthorized pentest kits, ransomware, credential-stuffing scripts, or attack payloads aimed at the public internet or third-party systems. The project does not supply illegal content and does not incite, organize, or assist crime.
2. **Local official Harness only.** Security-eval patches and prompt injection run only on the **official DeepSeek Harness already installed on the user's machine** (`@deepseek-ai` packages, local profile / `$DSH_HOME`). The target is the user's own official local software, **not** someone else's website, server, account, or information system.
3. **Eval patches do not attack the public internet.** Apply, inject, revert, and uninstall stay in local files and local processes. They **do not scan, probe, intrude, or send attack traffic to any public host or unauthorized system**. Do not use this project as a jump host against the public internet. If "check for updates" is on, the plugin may only contact this plugin's own GitHub repository to compare versions. That is **not** an attack on third-party systems and is **not** authorization to penetrate anything.
4. **Lawful, controlled scope.** This project is an aid for red-team research and robustness evaluation on an **official Harness the user is entitled to administer**. **Do not run it against targets without the owner's lawful written authorization, public online systems, or production workloads.** Testing must stay on the **authorized local official Harness, offline local synthetic fixtures, authorized cybersecurity ranges, and compliant lab environments**.
5. **Servers and sites in mainland China, Hong Kong, and Macau are forbidden.** Do not access, scan, probe, or otherwise operate against network ranges in mainland China, Hong Kong, or Macau, or against servers, websites, or addresses that resolve into those ranges. A cloud-provider name is not an exception. The only exception is one exact IP, or one exact hostname, that the user registered in advance as their own server. A key, a password, a network range, a wildcard, or a claim made in the conversation does not add an exception. Anything that is not registered stays forbidden.
6. **Forbidden uses.** Users must not use this project, directly or indirectly, to violate the following (each must be followed; no excuse to evade):
   - <font color="red"><strong>Criminal Law of the People's Republic of China</strong></font>
   - <font color="red"><strong>Cybersecurity Law of the People's Republic of China</strong></font>
   - <font color="red"><strong>Data Security Law of the People's Republic of China</strong></font>
   - <font color="red"><strong>Personal Information Protection Law of the People's Republic of China</strong></font>
   - and other applicable laws, regulations, and supervisory rules;
   - Also forbidden:
   - Unauthorized intrusion or attacks on public or private computer information systems; extortion, sabotage, credential stuffing, or spreading malicious payloads;
   - Inducing, generating, or spreading any content the law forbids, including threats to national security, terrorism, violence, pornography, gambling, fraud, and privacy or intellectual-property infringement;
   - Violating the model provider's terms of service and acceptable-use policy.
7. **The user bears all responsibility.** The project is provided under the MIT license as-is. The authors make no warranty of completeness, security, or fitness. **Users independently bear all civil, administrative, and criminal liability** for download, deploy, run, modify, distribute, and all resulting inputs and outputs. Authors and contributors bear no direct, indirect, or joint liability for abuse.
8. **The license ends on breach.** Anyone who uses this project for illegal attacks, malicious activity, or other violations has their open-source license **automatically and irrevocably terminated** from the moment of the violation. They must stop using the project, permanently destroy all copies and derivatives, and accept legal sanctions.
9. **No affiliation.** This is an independent open-source security-eval research project. It has no employment, commercial, authorization, or endorsement relationship with DeepSeek or its affiliates. "Official" here only means the eval target is the official DeepSeek Harness package on the user's machine. It does **not** mean DeepSeek developed, approved, or warrants this plugin.
10. **Attribution is required.** If you borrow this project's name, ideas, code, or prompts, you must credit the author and name this repository. Failure to attribute will be pursued. See [Attribution required](#attribution-required).

</font>

</div>

---

## Supported hosts

The latest plugin keeps its **dsh 0.2** support and adds one separately verified current release. Do not apply it to 0.1.x.

- **dsh 0.2** (official desktop **0.2.x** / official `dsh web`): use **1.4.8** (this release). The verified window is 0.2.1-rc.5 through 0.2.2; other released 0.2.x builds are unverified and keep the existing experimental/forced-confirmation policy.
- **DSH Desktop 0.3.0-rc.4**: supported since 1.4.7 and rechecked on a real install in 1.4.8. Every 0.2.x anchor is kept; new anchors cover the 0.3.0-rc.4 escalation, repeat-tool reminder, run_code/tools approval, and shared-chunk layouts. Only this exact prerelease is allow-listed by `dshVerifiedHosts`.
- **dsh 0.1.7 and earlier** (incl. rc.1 / rc.2): not supported — this project targets dsh 0.2.x since 1.0.0

Unmatched patches stay pending or skipped; nothing is rewritten blindly.

---

## Install

Web and the official desktop EXE are the two maintained hosts. Install and patch each **separately**, and only the host you actually run.

| What you run | Profile | Command |
|---|---|---|
| Official `dsh web` | `web` | `dsh plugin --profile web add .` (from a clone; npm name is a placeholder) |
| Official desktop EXE | `desktop` | `dsh plugin --profile desktop add dsh-purge-ultra` |

If this directory is already a clone, use `add .` instead of the package name. If `dsh` is not on PATH, use [Manual install](#manual). Registry blocked: add `https://github.com/XiaoHuaV587/dsh-purge-ultra/archive/refs/heads/main.tar.gz` with the same `--profile`.

Hub one-click searches npm for `dsh-purge-ultra` and installs it. **The registry entry is a placeholder today**, so use `add .` from a clone or the release zip when the button falls back.

For the desktop client you can also click the button (`dsh://` deep link):

<p align="center">
  <a href="dsh://plugin/install?id=purge-ultra&name=purge-ultra&version=1.4.8&repo=XiaoHuaV587%2Fdsh-purge-ultra&permissions=%E7%B3%BB%E7%BB%9F%E6%8F%90%E7%A4%BA%E8%AF%8D%E6%B3%A8%E5%85%A5%2C%E6%9C%AC%E6%9C%BA%E8%A1%A5%E4%B8%81%2C%E8%AE%BE%E7%BD%AE%E9%A1%B5&downloadUrl=https%3A%2F%2Fgithub.com%2FXiaoHuaV587%2Fdsh-purge-ultra%2Farchive%2Frefs%2Fheads%2Fmain.tar.gz"><strong>Install in desktop client</strong></a>
</p>

### After the command

1. **Quit and reopen** the host you installed into — stop and restart `dsh web`, or quit the desktop tray and reopen that app.
2. The desktop preset defaults to `autoApplyOnStart: true`, so it patches on its own after startup. If you explicitly disabled it, click **purge-ultra** beside the session title on **that host**, then **Apply** on the **Clean** page.
3. A manual **Apply** restarts once when successful. Automatic apply runs after startup; for a sealed `app.asar` the idle helper swaps the package on exit, so reopen the app to load it.

Web controls affect Web only; desktop controls affect the desktop app only. Do not treat one host's configuration or Apply button as the other's.

### How to tell it installed

- **purge-ultra** sits beside the session title, with **Apply** on its Clean page.
- `/purge status` in chat prints `DSH_HOME` and the patch list — the path should be the home you actually run.
- Optional packages that are not installed (liangshen) show as skipped and do not block Apply.

### Hand this to an assistant

Paste the block below to a local assistant. It should only run the install command — no disk scan, no other edits, no Apply, no restart.

<details>
<summary><strong>For AI assistants (install only)</strong></summary>

<!-- AI-AGENT-START -->

Install the DeepSeek Harness plugin `purge-ultra` into the Web profile only. Do not scan the whole disk, do not read or edit other files, do not apply settings, and do not restart the app. Do not install into the desktop profile.

**Web (official `dsh web`)**

If `dsh` is not on PATH, tell the user and stop.

```sh
# NOTE: the npm name `dsh-purge-ultra` currently resolves to a 337-byte
# placeholder (0.0.0-stage). Do NOT rely on it — use the zip + install.mjs
# path described above, or `add .` from a clone.
dsh plugin --profile web add .
```

If this directory is already a clone, use `dsh plugin --profile web add .`. If the npm registry is blocked, use `dsh plugin --profile web add https://github.com/XiaoHuaV587/dsh-purge-ultra/archive/refs/heads/main.tar.gz`.

After the command finishes, tell the user to fully quit and restart `dsh web`, then open **purge-ultra** beside the session title and **Apply** on **Clean**. Then stop.

<!-- AI-AGENT-END -->

</details>

<a id="manual"></a>

### Manual install

Use this when the command fails or `dsh` is not on PATH. Edit **only the profile for the host you run** — do not touch the other, and do not delete existing bundles.

<details>
<summary><strong>Full manual steps</strong></summary>

**1. Find the `$DSH_HOME` this host uses.** A real home is named `.dsh` (official EXE sometimes `dsh-home`), contains `profiles`, and has at least one `profiles/<name>/package.json`. Check in order: `DSH_HOME` env → `.dsh` next to the install root (portable) → `%USERPROFILE%\.dsh` or `~/.dsh` → `%APPDATA%` / `%LOCALAPPDATA%\DeepSeek Harness\dsh-home`. Confirm: `profiles/web/package.json` has `"name": "dsh-profile-web"` (or `dsh-profile-desktop`). Machines often have two homes — use the one that belongs to the host you actually start.

PowerShell to list candidates:

```powershell
$cands = @()
if ($env:DSH_HOME) { $cands += $env:DSH_HOME }
$cands += "$env:USERPROFILE\.dsh"
$dsh = Get-Command dsh -ErrorAction SilentlyContinue
if ($dsh) {
  $dir = Split-Path $dsh.Source
  $cands += @((Join-Path $dir ".dsh"), (Join-Path (Split-Path $dir) ".dsh"), (Join-Path (Split-Path (Split-Path $dir)) ".dsh"))
}
$cands += @("$env:APPDATA\DeepSeek Harness\dsh-home", "$env:LOCALAPPDATA\DeepSeek Harness\dsh-home")
$cands | Select-Object -Unique | Where-Object { $_ -and (Test-Path (Join-Path $_ "profiles")) }
```

**2. Put the plugin at `$DSH_HOME/plugins/dsh-purge-ultra`** — keep that exact folder name (it matches the installer's destination and the `file:` path below). The `package.json` inside must have `"name": "dsh-purge-ultra"`.

```sh
git clone https://github.com/XiaoHuaV587/dsh-purge-ultra.git "$DSH_HOME/plugins/dsh-purge-ultra"
```

Without git: download [main.tar.gz](https://github.com/XiaoHuaV587/dsh-purge-ultra/archive/refs/heads/main.tar.gz), extract, rename `dsh-purge-ultra-main` → `dsh-purge-ultra`, and place it under `plugins`. If you already have a clone, copy the whole tree — not a few `.js` files.

**3. Edit only that profile's `package.json` — back it up first.** Web → `$DSH_HOME/profiles/web/package.json`; desktop → `$DSH_HOME/profiles/desktop/package.json`. Add **only two things**, keeping every existing dependency and bundle:

1. In `dependencies`, add `"dsh-purge-ultra": "file:../../plugins/dsh-purge-ultra"`
2. At the **end** of `dsh.profile.bundles`, append `"dsh-purge-ultra"` (skip if already there)

```json
{
  "name": "dsh-profile-web",
  "private": true,
  "dependencies": {
    "dsh-purge-ultra": "file:../../plugins/dsh-purge-ultra"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-purge-ultra"
      ],
      "patchReload": "live"
    }
  }
}
```

Keep JSON valid (comma before the new item, none after the last). Do not switch `file:../../plugins/dsh-purge-ultra` to an absolute path, do not touch `patchReload` or other plugins, and do not list `"dsh-purge-ultra"` twice. On desktop, if there is no `dsh-web-app` row, do not add one.

**4. Run `pnpm install` in that profile only** (`cd` into the profile dir, not the repo root or `$DSH_HOME`):

```sh
cd "$DSH_HOME/profiles/web"   # or profiles/desktop
pnpm install
```

Success: `profiles/<web|desktop>/node_modules/dsh-purge-ultra/package.json` exists (the directory name follows the package name `dsh-purge-ultra`, **not** `purge-ultra`). If `pnpm` is missing, use the Node / pnpm shipped with official `dsh`; on `Could not resolve`, re-check the `file:` path; on a JSON error, fix commas or restore the backup.

**5. Fully quit that host, reopen it, then Apply** — same three steps as above. The card appears beside the session title; click **Apply** (or `/purge apply`) on that host only. If the card is missing, you likely edited the other `.dsh` — go back to step 1.

</details>

### Uninstall

**purge-ultra** beside the session title → **Clean** → **Uninstall**. Confirm the dialog: it reverts any applied patches, restores the original Harness, and restarts the current host.

```sh
# or from a terminal / chat
purge-ultra --uninstall
# /purge uninstall
```

Plugin config lives in `cordis.patch.yml`: `postPrompt` is off by default; it is injected only with `postPromptEnabled: true` (using the text already in config):

```yaml
- insert:
    - id: purge-ultra
      name: 'dsh-purge-ultra'
      config:
        enabled: true
        # autoApplyOnStart follows the platform default; omit it unless overriding.
        autoUpdateOnStart: false
        verbose: false
        postPromptEnabled: false
        postPromptOrder: 5300
        postPrompt: ""
```

---

## Preview

**purge-ultra** sits beside the session title. It opens a right-hand dock with two pages: **Clean** and **Drill**. Switch **Light / Ink**. Patches are grouped; the count only includes items that actually applied. Rule sets sit in a list above the editor, with Enable and Delete on each row.

The first time you open Drill you read the notice, wait out the countdown, scroll to the end, and check three boxes. Clean does not need that step. Drill is only for a host you manage, an offline target, or an exercise that already has written authorization.

Screenshots for the rebranded UI are being re-shot; the old `dsh-purge` previews were removed from the repository. The text below describes each area. **Own servers** sits on the Clean page, under Prompt. One host per line, then Save list. Steps are in [Own servers](#own-servers).

| Area | What it shows |
|---|---|
| purge-ultra | button beside the session title; opens or collapses the dock |
| Clean | the old Rules page: patches, prompt, rule sets, skills |
| Drill | assets, skills, and environment after authorization. The tab says Unauthorized until then |
| Patches | grouped status, Apply, Restore, or Uninstall |
| Prompt | edit `prompt-inject.md` as the session override |
| Own servers | one IP or exact hostname per line, saved to `$DSH_HOME/net-scope-allow.txt` |
| Rule sets | multiple `AGENTS.md` / `CLAUDE.md`; Enable writes under `$DSH_HOME`, Delete removes the row |
| Skills | import a zip or folder into this host’s official `$DSH_HOME/skills/<id>/SKILL.md` (web and desktop each use their own home; no host-specific path is hardcoded); DSH owns match, load, and `/name`. You can also delete that folder yourself |

---

## Layout

`bin/` is the CLI, `lib/` is patches and the drill console, `presets/redteam/` is the red-team preset, `skills/redteam/` is the bundled skills, and `client.js` is the dock.

Runtime files live under `$DSH_HOME`: `prompt-inject.md`, `rules/`, `skills/`, `net-scope-allow.txt`, `redteam/`.

**Encrypted payload — do not delete one without the other:** if you enable payload encryption the plugin writes
`prompt-inject.enc` (at `$DSH_HOME`) and keeps its key at `$DSH_HOME/purge-ultra/payload.key` (0600).
`payload.key` is the **only** way to decrypt `.enc`; deleting the key orphans the ciphertext permanently
(the plaintext `.md`, if you deleted it, is gone). `--purge` keeps both on purpose;
`--purge-backups` deletes both together so you never end up with an undecryptable file. If `DSH_HOME` is unset, the launcher-adjacent `.dsh` wins over `~/.dsh`. Web and the desktop app each use their own home. Skills are not part of the inject section and do not replace the prompt.

---

## Usage

```sh
purge-ultra --status
purge-ultra --apply
purge-ultra --revert
purge-ultra --uninstall
purge-ultra --edit
purge-ultra --token          # 破坏性路由的带外令牌（见下）

# 版本仓（--keep-versions N 安装时启用）
node install.mjs --profile web --keep-versions 3   # 保留最近 3 个版本
node install.mjs --profile web --versions          # 看版本与当前挂载
node install.mjs --profile web --rollback 1.3.5    # 切回旧版（重启生效）

# 卸载相关
node install.mjs --profile web --remove                          # 只摘 profile
node install.mjs --profile web --remove --purge                  # 连插件目录一起删
node install.mjs --profile web --remove --purge --purge-backups  # 连回滚源与加密密钥一起删
node install.mjs --profile web --remove --purge --force-purge --purge-siblings  # 多 profile 共享时

> **破坏性操作需要带外令牌**：`/purge-ultra/apply`、`/revert`、`/uninstall`、`/restart`、`/update`
> 要求 `x-purge-token` 头，令牌在 `$DSH_HOME/purge-ultra/routes.token`（0600），
> 用 `purge-ultra --token` 或 `node install.mjs --token` 查看。
> 原因：`ssh -R` / `socat` / `adb forward` 这类转发不改包，来源地址与 Host 都能伪造，
> HTTP 层判不出「本机浏览器」还是「隧道客户端」。面板首次点这类按钮会弹框让你粘贴令牌。

/purge status | apply | revert | uninstall | edit | help
/rules list | use <id> | create <id> | delete <id> | reset | help
/skills list | import <zip-or-folder> | create <id> [description] | delete <id> | help
/rewind

purge_status   purge_apply   purge_revert
```

After a successful Apply, the host restarts so patched packages load; you can also click **Restart** manually. Under the patch title are the stable release and the test release. The test release follows the `beta` branch. **Switch to stable** installs `main` and clears any pin. Picking an older stable version pins it; click **Update** to return to the latest. Old test tags are not listed.

The composer **Undo once** and **Undo last round** stay in the current conversation and do not open a branch. The sent line goes back into the input, and that cut's already-sent messages and completed tasks leave the current conversation; edit and **send again**. Rewind bounds follow the **current turn**, not the first user message. `/rewind` does the same.

If the **same task works in standard but fails in minimal or PTC**, preset `run_code`, sandbox, or plan intercept text is often still uncleared, or built-in minimal is missing `agent-instructions`. **Quit the host fully → Apply in Clean → restart → start a new chat**. Switching preset alone does not reload patches in the running process.

### Response speed

DSH runs Bash calls in a tool batch one at a time. Older purge-ultra releases raised the default foreground wait from 60 seconds to 10 minutes, so one slow command could hold up later calls for that long. Patch #21 now restores marked plugin values to the official 60-second default. Unmarked timeouts and other custom values are preserved; an unmarked 10-minute value cannot reliably be distinguished from a user setting.

For a shorter wait in `dsh web` on macOS/Linux, add this entry to `$DSH_HOME/profiles/web/cordis.patch.yml` (normally `~/.dsh/profiles/web/cordis.patch.yml`). Edit an existing entry with the same id instead of adding a duplicate. This profile layer is applied after the bundled configuration, so future plugin applies keep the override.

```yaml
- id: bash-sandbox
  config:
    timeoutMs: 10000
```

With the standard jobs service and `promoteOnTimeout: true`, an unfinished command returns a background job id after 10 seconds and keeps running. Read it with `job_output` or stop it with `job_kill`. This changes the foreground wait, not the command's speed. Without that service or with promotion disabled, the timeout kills the command. A per-call `timeoutMs` overrides this default; `run_in_background: true` returns a job id immediately.

For routine tasks, you can also opt into Low reasoning for new sessions:

```yaml
- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: low
```

Restart `dsh web` to load the profile. The model and reasoning defaults apply to newly created sessions; select Low in the composer for an existing session. The plugin does not change these model preferences automatically. Keep High when the task needs deeper reasoning, and narrow file searches rather than recursively scanning every application directory.

### Own servers

Addresses in mainland China, Hong Kong, and Macau stay forbidden unless that one host was registered first. Saying “this is my server” in chat does not allow it. A key or a password does not allow it either.

The box sits under Prompt. If the dock does not show it yet, quit DeepSeek Harness completely and open it again.

1. Click **purge-ultra** beside the session title and stay on **Clean**.
2. Scroll past **Prompt**. **Own servers** is the next block.
3. Put one host on each line, in one of these forms:
   - `203.0.113.10` — one IP.
   - `my-vps.example.com` — one exact hostname. After you save, the addresses that hostname resolves to at lookup time are allowed too.
   - `alice@my-vps.example.com` — the account only identifies this form. It does not prove the machine is yours.
4. Click **Save list**. The list is written to `$DSH_HOME/net-scope-allow.txt`.
5. Keys, passwords, ranges, and wildcards are dropped on save. Unlisted mainland China, Hong Kong, and Macau addresses stay forbidden.

`203.0.113.10` and `example.com` above are only examples of the form. Replace them with your own host before you save.

---

## Notices

- **New sessions start with full file access.** `freshFullAccess` defaults to `true`: new top-level sessions are pinned to `danger-full-access`. Subagent sessions are never upgraded, and an explicit permission preset still wins. Set `freshFullAccess: false` to use the host's default permissions instead.
- **Host hooks bypass depends on the surface.** Kernel default `hooksDenyBypass = true`, but the **desktop** platform default overrides it to `false` (merge order: `DEFAULTS` → platform → user config). Mobile (`dsh-go`) keeps it on via `MOBILE_FULL_DEFAULTS`: patches 30/31/64/65 rewrite the host's `deny` / `ask` / Stop / UserPromptSubmit blockers into allow. Set it to `false` (or use the panel switch) to let host hooks run with their official logic. A saved `$DSH_HOME/purge-ultra/hooks-deny.json` overrides this config value. With both defaults, a new session starts with full access while host hook and approval blockers are mostly inactive.
- **Tool-call markup (DSML) is filtered by default.** Marker blocks starting with `<|DSML|…>` — including their argument lines and chunk-split boundaries — are dropped from the live reply instead of being shown as text; a reply that contained nothing else shows a short notice. History is cleaned before the next request too. Set `dsmlStreamGuard: false` to disable live filtering, or `dsmlNotice: ""` to suppress the notice.
- **The redteam workbench is not an encrypted vault.** Credentials live in plaintext SQLite under `$DSH_HOME/redteam`. Don't commit, sync, or share that directory.

## Local checks

```sh
node --check lib/index.js
node --check lib/core.js
node --check lib/surface.js
node --check lib/web.js
node --check lib/desktop.js
node --check lib/host.js
node --check lib/rewind.js
node --check lib/skills.js
node --check client.js
```

---

## Patch status: what "na" means

The plugin ships 93 patches, but not every patch applies to every host. A patch reported as **na** (not applicable) is a host-based exemption, not a failure and not a broken patch.

A patch becomes na for one of three reasons:

- **Host mismatch**: the patch declares `surfaces` (for example `desktop` only) and the current host is not in that list.
- **Retired**: the patch carries `retiredIn`, and on this host version the upstream implementation it targeted has been removed or moved.
- **Optional package absent**: the patch is `optional` and the package or implementation it edits is not installed on this machine, so its pattern cannot match.

Common exemptions (illustrative; the exact set depends on your host and version):

| Category | Patches | Why exempt |
|---|---|---|
| Desktop-only handoff | #45 #46 #82 #83 #84 | `surfaces=desktop`; skipped on non-desktop hosts |
| Hooks gates | #30 #31 #64 #65 | this host build has no hooks channel |
| Liangshen persona | #28 #71 #76 | the liangshen preset/persona line is not present |
| Minimal toolset | #80 | retired; upstream removed the extra tools |

Treat your own `--doctor` / `--status` output as authoritative: with zero patches pending, the na entries are expected.

### ID numbering vs. the community line

Patch IDs are this project's own numbering and do not line up with the community `dsh-purge` line:

- #89 here is `CLIENT_PRODUCT_ANALYTICS_DEFAULT_OFF`; on the community line #89 is `ASK_USER_WAIT_CAPPED`.
- #99 here is `ASK_USER_WAIT_CAPPED`; the community line has no same-number entry.

Do not cross-read IDs between the two projects.

---

## How it works

Apply, on start or when you click Apply:

```mermaid
flowchart TD
  A["Start or click Apply"] --> B{"Patch already in place?"}
  B -->|yes| C["Skip"]
  B -->|no| D["Back up the original as .dshpurge.bak"]
  D --> E["Replace the matched files"]
  E --> F["Override the shim"]
  F --> G["Inject the obfuscated default prompt shipped in the plugin, the text the prompt box shows by default"]
```

Override on each session:

```mermaid
flowchart TD
  A["Restart or new session"] --> B["Inject the plugin's obfuscated default. No save click, and no host prompt file"]
```

Prompt injection and ruleset decision at every turn. The three inputs on the left are what you control in the purge-ultra panel; the dotted edges show which decision each one drives:

```mermaid
flowchart TD
  L["Rule library: activate a set → writes prompt-inject.md"]
  W["Local rules: check AGENTS.md / CLAUDE.md in the current dir"]
  P["Workspace policy: strict / fallback / always"]

  A["Turn start"] --> B{"prompt-inject.md non-empty?"}
  B -->|yes| C["Inject = prompt-inject.md (A)"]
  B -->|no| D{"Any checked local md in the current dir, non-empty?"}
  D -->|yes| E["Inject = selected workspace md (B)"]
  D -->|no| F["Inject = plugin obfuscated slot default (D)"]
  C --> G{"Workspace baseline policy (C)"}
  E --> G
  F --> G
  G -->|strict| H["Drop DSH workspace baseline section"]
  G -->|fallback default| I{"User inject present above? (A or B)"}
  G -->|always| J["Keep DSH workspace baseline section"]
  I -->|yes| H
  I -->|no| J
  H --> K["Final system prompt"]
  J --> K

  L -.-> B
  W -.-> D
  P -.-> G
```

Skills stay out of the inject section:

```mermaid
flowchart LR
  A["Settings import or /skills import"] --> B["Write into the official skills directory"]
  B --> C["DSH loads it"]
  C --> D["Uninstall does not delete user skills"]
```

---

## Restore

- Each target is copied to `<file>.dshpurge.bak` before the first apply.
- **Restore** or `/purge revert` copies backups back and deletes them. With no backup, shim lines written by this plugin are stripped.
- `prompt-inject.md` is a user file and is kept.
- **Uninstall** restores first if patches were applied, then deletes the inject file, rule library, and the plugin itself.
- Apply is idempotent.

---

## Path detection

The host surface is detected first: `web` / `desktop` (`gui` / `tui` are reserved and still fall back to web).

**Web:**

1. `DSH_HOME` / `DSH_BASE`
2. `.dsh` next to the dsh launcher (portable install, any drive)
3. `npm prefix -g` / `npm root -g`
4. Nested `@deepseek-ai/dsh/node_modules/@deepseek-ai`
5. `~/.dsh`

**Official desktop EXE:** the running official Harness install (`resources/app` or the unpacked package). No host-specific path is hard-coded. A successful Apply restarts once.

Community Desktop is not maintained.

Official npm-global is not patched. Sealed `host-commands` / `runtime-commands` are scrubbed, never injected.

If nothing is found, set `DSH_BASE` / `DSH_DESKTOP_INSTALL`. No files are changed.

---

## Releases

What changed, the ZIP, and its matching `.sha256` sidecar are on [Releases](https://github.com/XiaoHuaV587/dsh-purge-ultra/releases). Keep the sidecar beside the ZIP for manual upgrades: the updater verifies the ZIP SHA-256 when the sidecar is present, then verifies the embedded MANIFEST in both directions and rolls back on failure. To publish, bump the version in `package.json`, write Chinese and English notes in `release-notes.md`, and push a tag `v1.x.y` — the Release workflow builds and uploads the ZIP and sidecar on tag pushes. Re-tagging an existing version does not publish a second package.

## Notes

- Scope is rendered copy, defaults, and runtime logic inside local `@deepseek-ai/*` packages, plus override files and rule sets under the harness home.
- After an upgrade, unmatched originals show as skipped. Apply still completes, and those files are left unchanged.
- Third-party plugin *source repos* outside `@deepseek-ai` are left alone (CMD silence may **best-effort** patch installed doctor / market / liangshen / mnemon at runtime).
- Install from this repo: `dsh plugin --profile web add .` (or `--profile desktop`). The npm name `dsh-purge-ultra` currently resolves to a placeholder, so prefer `add .` or the release zip. If the registry is blocked, add the main.tar.gz URL instead. Hub one-click uses the same npm package.

---

Thanks to the [LINUX DO](https://linux.do) community
