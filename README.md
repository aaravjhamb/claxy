# claxy

a simple claude proxy server that works with the OpenAI, Claude, OpenRouter and Ollama APIs. All using claude from your subscribtion so you don't need to pay any extra :)

## preface

the reason I built this tool is because anthropic charges a stupid amount of money to use the claude api, even AFTER I PAY for a subscribtion? Sounds crazy right. With claxy - you can run a headless claude code with no tools that rivals the speed of a normal claude API AND use claude with your favourite interfaces as claxy can work with OpenAI, Claude, OpenRouter AND Ollama API's! this means you can use your claude subscribtion with your favourite chat apps without paying anything extra :D

## running it

```
cp .env.example .env   # fill it in with your creds
bun start
```

needs bun and claude cli (for the claude token)

## .env

| Setting | What |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | Token from `claude setup-token`. This is the token that contributes to your claude account usage. |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Sign in/auth. I've configured it For Hack Club Auth and the issuer is `https://auth.hackclub.com`. |
| `ADMIN_EMAILS` | Who can open `/dashboard/admin` + who can give other users permissions to use your server wide token. |
| `SESSION_SECRET` | 64 hex chars. Used to encrypt your saved tokens! |

The redirect URI for the Auth app is `<PUBLIC_URL>/auth/callback`.

## Keys

Sign in at `/dashboard` and make a key, or you can do this from the terminal:

```
bun run keys add you@example.com "key_name"
bun run keys list
bun run keys revoke <key_id>
```

## Access

- Admins can choose to give users the server wide token access - basically letting other people use your claude token to contribute to your usage. Use this only if you trust the people you're giving access to!
- if you just want to use this as a self hosted proxy, other people can log in and add their own tokens which then uses their own subscribtion to contribute for THEIR own api usage!

## Web search and code sandbox

- **Web search** works out of the box: when a client turns on its provider web search tool, claude searches the web before answering.
- **Code sandbox** is off until you set `CODE_SANDBOX=1`. It lets anyone with a key run python and bash on your server. In the docker image the code runs as a separate user with none of your secrets, but it can still use the network and your CPU, so only turn it on if you trust everyone with a key.

## Base URLs

| Client | URL |
|---|---|
| OpenAI SDKs | `http://localhost:8787/v1` |
| Claude SDKs, Claude Code | `http://localhost:8787` |
| OpenRouter SDKs | `http://localhost:8787/api/v1` |
| Ollama clients | `http://localhost:8787` |

Models: `fable`, `opus`, `sonnet`, `haiku`.


Enjoy!!!

## disclaimer

use this project at your own risk! using a claude subscription this way may go against anthropic's terms of service, and I'm not responsible for account bans, revoked tokens or anything else that happens from using it :)