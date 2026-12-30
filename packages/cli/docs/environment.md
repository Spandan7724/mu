# Environment variables

## Provider credentials

Each provider reads its API key from one variable, such as `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. A key saved with `/login` takes precedence over the variable. [Providers and models](providers.md#use-an-api-key) lists the variable for every provider.

## Provider endpoints

| Variable | Effect |
|---|---|
| `AWS_REGION`, `AWS_DEFAULT_REGION` | Amazon Bedrock region. Defaults to `us-east-1`. |
| `AZURE_OPENAI_RESOURCE_NAME` | Azure OpenAI resource name. Mu builds the endpoint from it. |
| `AZURE_OPENAI_BASE_URL` | Full Azure OpenAI endpoint, used instead of the resource name. |
| `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT` | Google Vertex AI project. |
| `GOOGLE_CLOUD_LOCATION` | Google Vertex AI location. Without it and a project, Mu uses the global endpoint. |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account, for Workers AI and AI Gateway. |
| `CLOUDFLARE_GATEWAY_ID` | Cloudflare AI Gateway ID. |
| `KIMI_BASE_URL` | Address of the Kimi Code API. Set it to `https://api.kimi.ai/coding/v1` for a key created outside mainland China. |
| `LLAMA_CPP_BASE_URL` | Address of `llama-server`. Defaults to `http://127.0.0.1:8000`. |
| `LLAMA_CPP_API_KEY` | Key for a `llama-server` that requires one. |

## Network

Mu makes its requests with Bun, which reads the standard `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` variables.

## Display

| Variable | Effect |
|---|---|
| `NO_COLOR` | Turns off color when set to a nonempty value. |
| `MU_FORCE_COLOR` | Forces a color depth: `truecolor`, `ansi256`, `ansi16` or `none`. Use it when Mu misjudges your terminal. |
| `MU_BACKGROUND` | Tells Mu the terminal's background: `light`, `dark`, or a color such as `#1e1e2e`. Mu picks its palette from it. By default, Mu asks the terminal. |
| `MU_ACCENT` | Sets the fullscreen accent color. Choose `seafoam` (default), `coral`, `amber`, `violet`, `sky` or `mono`. |
| `MU_IMAGES` | In fullscreen with truecolor, Mu displays PNG attachments and tool results when it detects kitty or Ghostty. Set `kitty` to use the kitty graphics protocol in another compatible terminal or `off` to show text markers. |

## Several sessions

| Variable | Effect |
|---|---|
| `MU_HOME` | Folder where `mu agents` keeps its state. Defaults to `~/.mu`. |

Sessions that `mu agents` starts don't inherit your whole environment. They receive `PATH`, the proxy variables, the provider credential and endpoint variables on this page, and variables whose names start with `MU_PROFILE_`, which are meant for custom profiles.
