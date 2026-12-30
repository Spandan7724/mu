# Providers and models

Mu sends your prompts to a model provider. Connect a provider with `/login` or an environment variable, then choose a model with `/model`. A model is named by its provider and model ID, such as `anthropic/claude-opus-5` or `openai-codex/gpt-6.2-sol`, and you use that name with `--model` and in `~/.mu/config.json`.

Mu refreshes its model list from [models.dev](https://models.dev) and from providers that list your account's models, so `/model` shows models released after your copy of Mu.

## Sign in with an account

Some providers let you use a plan you already pay for. Run `/login`, choose **Sign in with an account**, and pick the provider. Mu opens the provider's sign-in page and saves the result in `~/.mu/auth.json`.

| Provider | Plan | Model names start with |
|---|---|---|
| OpenAI | ChatGPT plan | `openai-codex/` |
| GitHub Copilot | Copilot plan | `github-copilot/` |
| Kimi Code | Kimi Code plan | `kimi-coding/` |
| OpenRouter | OpenRouter account | `openrouter/` |
| xAI | Grok plan | `xai/` |

Anthropic subscription plans are not supported. Use an Anthropic API key instead.

## Use an API key

Run `/login`, choose **Sign in with an API key**, pick the provider and paste the key. Mu saves it in `~/.mu/auth.json`. On Linux and macOS, only your user can read that file.

For CI and other unattended runs, set the provider's environment variable instead. When both exist, the key saved with `/login` is used.

| Provider | Model names start with | Environment variable |
|---|---|---|
| Amazon Bedrock | `amazon-bedrock/` | `AWS_BEARER_TOKEN_BEDROCK` |
| Anthropic | `anthropic/` | `ANTHROPIC_API_KEY` |
| Azure OpenAI | `azure-openai-responses/` | `AZURE_OPENAI_API_KEY` |
| Cerebras | `cerebras/` | `CEREBRAS_API_KEY` |
| Cloudflare AI Gateway | `cloudflare-ai-gateway/` | `CLOUDFLARE_API_KEY` |
| Cloudflare Workers AI | `cloudflare-workers-ai/` | `CLOUDFLARE_API_KEY` |
| DeepSeek | `deepseek/` | `DEEPSEEK_API_KEY` |
| Fireworks | `fireworks/` | `FIREWORKS_API_KEY` |
| GitHub Copilot | `github-copilot/` | `COPILOT_GITHUB_TOKEN` |
| Google | `google/` | `GEMINI_API_KEY` |
| Google Vertex AI | `google-vertex/` | `GOOGLE_CLOUD_API_KEY` |
| Groq | `groq/` | `GROQ_API_KEY` |
| Hugging Face | `huggingface/` | `HF_TOKEN` |
| Inception Labs | `inception/` | `INCEPTION_API_KEY` |
| Kimi For Coding | `kimi-coding/` | `KIMI_API_KEY` |
| llama.cpp | `llama-cpp/` | `LLAMA_CPP_API_KEY` (optional) |
| MiniMax | `minimax/` | `MINIMAX_API_KEY` |
| Mistral | `mistral/` | `MISTRAL_API_KEY` |
| Moonshot AI | `moonshotai/` | `MOONSHOT_API_KEY` |
| NVIDIA NIM | `nvidia/` | `NVIDIA_API_KEY` |
| OpenAI | `openai/` | `OPENAI_API_KEY` |
| OpenCode Zen | `opencode/` | `OPENCODE_API_KEY` |
| OpenCode Go | `opencode-go/` | `OPENCODE_API_KEY` |
| OpenRouter | `openrouter/` | `OPENROUTER_API_KEY` |
| Qwen Token Plan | `qwen-token-plan/` | `QWEN_TOKEN_PLAN_API_KEY` |
| Vercel AI Gateway | `vercel-ai-gateway/` | `AI_GATEWAY_API_KEY` |
| xAI | `xai/` | `XAI_API_KEY` |
| Z.AI Coding Plan | `zai/` | `ZAI_API_KEY` |

If a model's provider has no credential, the run fails with an error such as `No credentials for provider "anthropic" (set ANTHROPIC_API_KEY or run /login)`.

`/logout` removes a credential that Mu saved. It doesn't change environment variables.

### Cloud providers that need a location

A few providers need more than a key to build their endpoint:

| Provider | Variables |
|---|---|
| Amazon Bedrock | `AWS_REGION` or `AWS_DEFAULT_REGION`. Defaults to `us-east-1`. |
| Azure OpenAI | `AZURE_OPENAI_RESOURCE_NAME`, or the full endpoint in `AZURE_OPENAI_BASE_URL`. |
| Google Vertex AI | `GOOGLE_CLOUD_PROJECT` (or `GCLOUD_PROJECT`) and `GOOGLE_CLOUD_LOCATION`. Without both, Mu uses the global endpoint. |
| Cloudflare Workers AI | `CLOUDFLARE_ACCOUNT_ID`. |
| Cloudflare AI Gateway | `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_GATEWAY_ID`. |

On Amazon Bedrock, Mu lists the models that answer Bedrock's Messages, Responses or Chat Completions API. Models that AWS serves only through Converse or InvokeModel, such as Amazon Nova and Claude 4.6, aren't listed. Choose a Claude model whose name starts with a region, such as `amazon-bedrock/global.anthropic.claude-opus-5-6`.

On Google Vertex AI, Mu lists Gemini models. Other makers' models there need an OAuth sign-in that Mu doesn't have.

### Kimi Code API keys from outside mainland China

Kimi has a separate address for keys created overseas. If Kimi rejects your key, set:

```sh
export KIMI_BASE_URL="https://api.kimi.ai/coding/v1"
```

## OpenAI with an API key or a ChatGPT plan

OpenAI models are available two ways, and the two can be connected at the same time. Models under `openai/` use an OpenAI API key and are billed per token. Models under `openai-codex/` use your ChatGPT plan through **Sign in with an account**.

Both routes give the model OpenAI's hosted web search. Models from other providers run without web search.

## Choose a model and reasoning level

`/model` lists the models your credentials can use. After you choose one, Mu asks for its reasoning level, such as `low`, `medium` or `high`; the levels offered depend on the model. During a run, `/model` changes only the reasoning level.

`/thinking <level>` changes the level without opening the picker, and `/thinking` alone lists the levels the current model offers.

Mu remembers the last model you chose and the last level you chose for each model. For a single run, override them with flags:

```sh
mu --model anthropic/claude-opus-5 --thinking high
```

## Inception Labs

Set `INCEPTION_API_KEY` or use `/login` with an API key, then choose a Mercury model:

```sh
export INCEPTION_API_KEY="your_inception_api_key"
mu --model inception/mercury-3
```

Mercury 3, Mercury 2.5 and Mercury 2 are available. Their reasoning levels are `instant`, `low`, `medium` and `high`.

## OpenCode Go

[OpenCode Go](https://opencode.ai/docs/console/go/) is a monthly subscription to a set of coding models. Subscribe in the [OpenCode Console](https://opencode.ai/console), create an API key there in the workspace that has the subscription, then run `/login`, choose **Sign in with an API key** and pick **OpenCode Go**. You can set `OPENCODE_API_KEY` instead:

```sh
export OPENCODE_API_KEY="your_opencode_api_key"
mu --model opencode-go/kimi-k3.1-pro
```

`/model` lists the Go models your key can use. If a model has a `default` reasoning level, choosing it leaves the amount of reasoning to the model.

Costs in Mu are at the model's list price, which is how Go measures usage. They count towards your Go limits and aren't an extra charge. When you reach a limit, Mu stops and says which one. You can switch to a free Go model, or turn on **Use balance** in the Console to continue on your workspace balance.

Go's free Contributor models may use your requests for training. Go's documentation lists how long each model keeps your data.

## Local models with llama.cpp

Mu looks for a `llama-server` at `http://127.0.0.1:8000` and lists the model it serves as `llama-cpp/<alias>`, where the alias is the server's `--alias`:

```sh
llama-server \
  -hf ornith-ai/Ornith-1.5-9B-GGUF:Q4_K_M \
  --alias ornith-1.5-9b \
  --host 127.0.0.1 \
  --port 8000 \
  --jinja

mu --model llama-cpp/ornith-1.5-9b
```

Set `LLAMA_CPP_BASE_URL` if the server runs at another address, and `LLAMA_CPP_API_KEY` if it requires a key. Whether the model can call tools depends on the model and its chat template. Most models need `--jinja` for tool calls to work.

## Add a provider in code

To add a provider or model that Mu doesn't know, register it from an [extension](extensions.md) with `registerProvider` and `registerModels`.
