# Quickstart

Install Mu, connect a model provider and give the coding agent its first task. Mu runs on Linux x64, macOS arm64 and Windows x64.

## 1. Install Mu

The installer downloads a release archive that includes `ripgrep`, which Mu uses to search code. It doesn't need Bun or Node.js.

```sh
# Linux x64 or macOS arm64
curl -fsSL https://raw.githubusercontent.com/Spandan7724/mu/main/scripts/install.sh | bash
```

```powershell
# Windows x64, in PowerShell
irm https://raw.githubusercontent.com/Spandan7724/mu/main/scripts/install.ps1 | iex
```

If you already use Bun 1.3 or later, you can install the `@mu-agent/mu` package instead. It contains the `mu` command and the [TypeScript SDK](sdk.md), and it needs Bun at runtime even when you install it with npm.

```sh
bun install -g @mu-agent/mu
# or
npm install -g @mu-agent/mu
```

Check the install:

```sh
mu --version
```

Archives for each platform are on the [releases page](https://github.com/Spandan7724/mu/releases). The bare single-file binaries there don't include `ripgrep`, so Mu uses `rg` from your `PATH` when you run one of those.

## 2. Start Mu in a project

Mu works in the directory you start it from:

```sh
cd path/to/your-project
mu
```

## 3. Connect a provider

Type `/login` and press Enter. Choose **Sign in with an account** to use a plan you already pay for, such as ChatGPT or GitHub Copilot, or **Sign in with an API key** to paste a key. Mu saves the credential in `~/.mu/auth.json`.

You can set an environment variable such as `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` instead. [Providers and models](providers.md) lists every provider and its variable.

## 4. Choose a model

Type `/model` and pick a model from the providers you connected, then pick its reasoning level. Mu saves both in `~/.mu/config.json` and starts with them next time.

## 5. Give Mu a task

Type a request and press Enter:

```text
explain how the tests are organized, then run them
```

Mu reads and searches files without asking. Before it edits a file or runs a command, it shows you the change or the command and asks. Answer **allow once**, **allow for session**, **always allow** or **deny**. [Permissions](permissions.md) explains each answer and how to allow more up front.

Press `Esc` to stop a run. To exit, press `Ctrl+C` twice while the composer is empty. Mu prints the command that resumes the conversation.

## 6. Undo a change

Before each prompt, Mu records the state of your files outside your Git repository. If you don't like what the last prompt did, type `/undo`. Mu restores the files and removes the prompt and its replies from the conversation. See [Checkpoints](checkpoints.md).

## Update or uninstall

`mu self` manages an install made with the installer, npm or Bun:

```sh
mu self update
mu self uninstall
```

`mu self uninstall --purge` also deletes `~/.mu`, which holds your sessions, checkpoints, saved credentials and settings.

## Next steps

- [Use the app](using-mu.md) to learn how to steer a running task and review what Mu did.
- [Project instructions](instructions.md) to tell Mu how your project builds, tests and is organized.
- [Headless runs](headless.md) to run Mu from scripts.
