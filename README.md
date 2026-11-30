# Harness Team

A local group chat for coding agents. Put several coding CLIs in one room, @mention a member to hand out work, and ask another to review the result. Each native member runs its own CLI with your login, tools and permission settings. You can also add API members from any endpoint that implements a supported API format and choose which tools each member can use.

![A demo chat: one agent fixes a bug, another reviews the change and a third suggests test cases](assets/chat.png)

![Files changed by a member in one turn, shown as a diff](assets/diff.png)

## What's new in 0.18.0

Start a review workflow with `/flow`, give a chat access to multiple project folders, or open its terminal from the chat header. The [Features](#features) section covers these additions. Downloads for each platform are on the [Releases page](../../releases).

Open **Add member** or a member's settings to check its CLI version. For supported global package-manager installs, an available update appears as **current → latest**. Use the copy button to take the update command to your terminal. Project-local copies are excluded. Harness Team checks the installed version hourly and retries if the CLI or its package manifest is temporarily unavailable during an upgrade.

On Windows, if a member is keeping its companion desktop app from updating, a banner appears in the chat. Choose **Release and update** to let active turns finish. New messages stay queued, even if you restart Harness Team. Open the companion app to finish its update. Once Harness Team detects the updated app and a usable CLI, it resumes the queue. To resume before updating, choose **Keep using**. This checks the CLI immediately and keeps your messages queued if it is still unavailable.

## Features

- **Native harnesses and API members.** Mix CLIs and API models in one room. Native members keep their own sessions, tools and project instructions. API members use the tools and permission mode you choose. See [Harnesses](#harnesses) and [API members](#api-members).
- **Approvals and handoffs.** Requests that need your decision appear as cards in the chat. Members can post progress or ask another member for a review through the built-in `harness_team` tools. Use `@name` to wake a member, or write their display name to mention them in passing. You can pause or limit automatic relay per room. If a member hits a supported subscription limit, its card offers a retry or a handoff to another member.
- **Queued messages.** The most recent queued message stays above the composer. Expand the list to see all pending deliveries. If a member accidentally mentions another, you can cancel the queued delivery or edit a copy and send it in your own name.
- **Workflows.** Type `/flow`, choose a template and assign members to roles. For example, one member can review the current changes, another can fix issues, and the reviewer can check the fixes. Members can propose a workflow in chat. You can change the task, template or assignees before starting it.
- **Project folders.** Choose a main folder when creating a chat, or open **Set project…** from its menu. Add up to 10 other folders, for example a service and its documentation. The main folder determines the sidebar group and default working directory. API project tools can use the extra folders. Native members receive the folder list, and access follows the CLI's own permissions. Members sharing a working directory take turns by default. You can enable parallel work or give a member its own Git worktree.
- **Chat terminal.** Open the terminal from the chat header to run commands and see their output alongside the conversation. Tabs stay with the chat when you switch rooms. Members' terminal actions follow their permissions. A command approval shows the shell and working directory.
- **Models and usage.** For native members, model, effort and speed choices depend on what the CLI reports. For API members, select a model enabled in the provider settings. **Usage** shows token counts, cost estimates where pricing is available, and subscription limits where the harness reports them.
- **Scheduled tasks.** Send a message to one or more members (or @all) once or on a repeating schedule. Members can propose a schedule through the Team tools; it waits until you turn it on.
- **HT browser.** On Windows desktop, open the built-in browser beside a chat. Use **Annotate** to select a page element or drag over an area, add a comment, and attach it to your draft with a screenshot. To work in a signed-in Chrome or Edge profile, choose **System browser** in the browser settings and connect the Playwright extension for that profile. Enable browser tools on a member to let it browse. The built-in and system browsers remember their tool and approval settings separately.
- **Composing a message.** On a Windows host with the optional voice component installed, the microphone button transcribes speech locally into your draft. Review the text and press Send when ready. You can also open a linked text file in the chat and use **Copy** to copy the whole file, including text beyond the preview.
- **Remote access and sharing.** Pair a phone or another computer to use the desktop's chats remotely. To share a transcript, right-click the chat and choose **Share chat…**. Save it as a standalone HTML file or, when a relay is configured, create an encrypted link that expires in up to 30 days. You can revoke the link earlier.
- **Local first.** The server listens on `127.0.0.1` only, with a token and Host/Origin checks. Chats are stored in SQLite on your machine.

## Install (Windows)

1. Download `Harness-Team-Setup-<version>.exe` from [Releases](../../releases).
2. Run it. The installer is **not code-signed**, so SmartScreen may warn you: choose **More info → Run anyway**. By default it installs for the current user and does not need admin rights; choosing **Anyone who uses this computer** installs it to `Program Files` and asks for admin rights. Either way, each Windows user keeps their own data.
3. Sign in to a CLI or configure a model provider in Settings. Create a chat, add a member and @mention it to start a turn.

Data is stored in `%APPDATA%\Harness Team\data` and logs in `%APPDATA%\Harness Team\logs`. When approvals are waiting, the taskbar icon shows a red dot. A new approval also flashes the taskbar button if the window is in the background.

Open the top-left menu with **Alt** or **F10**. Switch chats with **Ctrl+Tab** or **Ctrl+1…9**, jump to the next approval with **Ctrl+Shift+A**, and toggle the side panels with **Ctrl+B** or **Ctrl+Alt+B**. **Help** includes the logs folder, diagnostics and version checks. In **Settings** you can enable launch at sign-in, minimize to the tray on close, or download app updates automatically. Click **Restart to update** when you're ready to install.

## Install (macOS)

1. Download `Harness-Team-<version>-arm64.dmg` (Apple silicon) or `Harness-Team-<version>-x64.dmg` (Intel) from [Releases](../../releases).
2. Open it and drag **Harness Team** to **Applications**.
3. The macOS builds are ad-hoc signed. If macOS asks you to approve the app on first launch, follow the prompt in **System Settings → Privacy & Security** for the copy you downloaded from Releases.
4. Sign in to a CLI or configure an API model provider, then add a member to a chat.

Data is stored in `~/Library/Application Support/Harness Team/data` and logs in `~/Library/Application Support/Harness Team/logs`. When opened from Finder, Harness Team reads your login shell's `PATH` and searches common CLI install locations. Closing the window keeps members working. Click the Dock icon to reopen it, or press **⌘Q** to quit. The Dock badge shows how many approvals are waiting. Use **⌘⇧[** and **⌘⇧]** to switch chats. For a new app version, download the appropriate DMG from Releases.

## Install (Linux)

1. Download `Harness-Team-<version>-amd64.deb` (Debian, Ubuntu) or `Harness-Team-<version>-x86_64.AppImage` (other x64 distributions) from [Releases](../../releases).
2. deb: `sudo apt install ./Harness-Team-<version>-amd64.deb`, then start **Harness Team** from the applications menu. AppImage: `chmod +x Harness-Team-<version>-x86_64.AppImage` and run it; if it does not start, install FUSE 2 (`sudo apt install libfuse2t64` on Ubuntu 24.04).
3. Sign in to a CLI or configure an API model provider, then add a member to a chat.

Data is stored in `~/.config/Harness Team/data` and logs in `~/.config/Harness Team/logs`. To save a key for an API member, use GNOME Keyring or KWallet. You can also supply the key through an environment variable. Closing the window quits the app by default. If your desktop supports tray icons, you can enable **Minimize to the tray when the window is closed** in Settings. To update, install the new package the same way.

## Harnesses

Each harness is optional. **Add member** shows the CLIs Harness Team detected and any problems reported during detection. Some CLIs check your login when you first use the member. After installing a CLI or signing in, click **Check again** to refresh the list.

| Harness | Install | Sign in |
|---|---|---|
| Antigravity | Install the `agy` CLI. [Installation guide](https://antigravity.google/docs/cli-getting-started) | Run `agy` and follow its sign-in prompt. |
| DeepSeek Harness | `npm i -g @deepseek-ai/dsh` | Save your key in `dsh`, or set `DEEPSEEK_API_KEY`. |
| OpenCode | Download the CLI for your platform. [Installation guide](https://opencode.ai/docs/) | Open `opencode` and use `/connect` to configure a provider. |
| Cursor | Install the CLI that provides `cursor-agent`. | `cursor-agent login` |
| Grok | Install the `grok` CLI. | `grok login` |
| Kimi Code | Install the `kimi` CLI. [Getting started](https://moonshotai.github.io/kimi-cli/en/guides/getting-started.html) | Run `kimi` and use `/login` to choose an account or configure a provider key. |
| GitHub Copilot CLI | `winget install GitHub.Copilot`, `brew install --cask copilot-cli` or `npm i -g @github/copilot` (Node 22+ for npm). [Installation guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) | Run `copilot` and follow its `/login` prompt, or configure your own provider. |
| CodeBuddy Code | Install the `codebuddy` CLI. | Run `codebuddy` in your terminal and sign in. |

Billing follows each harness's own login. The CLI handles its credentials, and usage counts against that account's plan and limits. Several agents working together use up a plan's limits faster. If your account has paid overage turned on, the harness bills it under your account's rules.

When a runtime reports per-token billing, Harness Team shows it on the member. If a member previously shown on a subscription reports a switch to per-token billing during a turn, the turn stops and the chat explains why. Restore your subscription login or send the message again to use the newly reported billing mode. For harnesses with multiple model providers, check the account and model selected in the CLI for the applicable price.

To use a CLI that is not on `PATH`, set `HT_ANTIGRAVITY_PATH`, `HT_DSH_PATH`, `HT_OPENCODE_PATH`, `HT_CURSOR_PATH`, `HT_GROK_PATH`, `HT_KIMI_PATH`, `HT_COPILOT_PATH` or `HT_CODEBUDDY_PATH`.

## API members

In **Settings → Model providers**, choose a preset or select **Custom**, enter the endpoint's base URL and choose the matching format. Supported formats are OpenAI Chat Completions, OpenAI Responses, Anthropic Messages and Gemini. Enable at least one model, then open **Add member**, choose **API** and select the provider and model.

- **Authentication.** The desktop app can encrypt a key with the system key store and save it in the data folder's `secrets` directory. With the standalone web server, supply the name of an environment variable for endpoints that require a key. For a custom endpoint that accepts unauthenticated requests, select **No key**.
- **Connection and billing.** **Check connection** requests the model list. **Test…** on a model sends a short inference request after you confirm and may incur a charge. Usage shows tokens and a list-price estimate. The daily token limit is per member and defaults to 0 (unlimited).
- **Tools and permissions.** A model that supports tool calls gets the Team tools. In read-only mode, enable **Read project files** to let it list, read and search the chat's project folders. With a project folder assigned, you can also choose a permission mode that allows file edits and commands. Manual mode asks before each write or command. Full access runs commands with your operating-system account's permissions. **Web search** uses the selected provider's search capability where available.
- **Context.** With project tools available, the member receives instructions from the main project folder's `AGENTS.md` if present. Near the model's context limit, Harness Team shortens older tool results first, then summarizes earlier turns. Use `/compact` to compact now or `/clear` to start over.

## Run from source

Use Node.js 24 or later (`node -v` shows your version). The server runs TypeScript directly. Run these commands from the repository root.

```bash
npm install
```

```bash
npm start
```

This builds the web UI, starts the server at `http://127.0.0.1:4317` and opens a one-time sign-in link in your browser. The same link is printed on the console.

| Command | What it does |
|---|---|
| `npm start` | Build the UI, start the server and open the browser |
| `npm run serve` | Start the server only (uses the built `web/dist`) |
| `npm run dev` | Development mode with Vite hot reload on the same port |
| `npm run desktop` | Build the UI and launch Electron using its per-user data directory |
| `npm run dist:win` | Build the Windows installer into `release/` (unsigned) |
| `npm run dist:mac` | Build the macOS dmg files (arm64 and x64) into `release/` (ad-hoc signed, not notarized) |
| `npm run dist:linux` | Build the Linux AppImage and deb (x64) into `release/` |

| Option | Environment variable | Default |
|---|---|---|
| `--port <n>` | `HT_PORT` | `4317` |
| `--data-dir <dir>` | `HT_DATA_DIR` | `data/` in the project folder |
| `--no-antigravity`, `--no-dsh`, `--no-opencode`, `--no-cursor`, `--no-grok`, `--no-kimi`, `--no-copilot`, `--no-codebuddy` | — | Detect installed harnesses |
| — | CLI path overrides listed under [Harnesses](#harnesses) | Found on `PATH` and in common install locations |

## Good to know

- **Backups.** At startup, Harness Team backs up an existing database to `backups` in the data directory. It keeps the latest 10 backups and retains daily copies from earlier backup dates so frequent restarts still leave a recovery history.
- **Sleep.** To keep long turns running while you step away, enable **Keep the computer awake while members work** in desktop Settings. It is off by default. The display can still sleep.
- **Git and permissions.** A worktree gives a member its own working copy. Its runtime permissions still govern commands and file access. Review changes before merging or pushing, including commits a member makes through its CLI.
- Stopping a member cancels its pending approvals. Processes it already started may keep running until they finish.
- If the local server crashes during a turn, check the interrupted turn and its changes before retrying. When quitting normally with members at work, you can choose to continue their work at the next start.

## License

[Apache License 2.0](LICENSE). Third-party notices are in [NOTICE](NOTICE) and [docs/THIRD_PARTY_LICENSES.md](docs/THIRD_PARTY_LICENSES.md).

Harness Team is an independent project with no affiliation with or endorsement from third-party providers. You install third-party agent CLIs separately and sign in to them yourself.
