# lastcall

A local usage page and account switchboard for [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) (CPA) v8.

If you run several Claude, Codex, Antigravity or Grok subscriptions through CPA, lastcall shows how much
of each one is left, combines accounts per provider, and lets you pause, disable, enable, reconnect, replace, remove logins and
spend banked limit resets without opening CPA's management panel.

It is a read-mostly companion. Inference still goes straight to CPA; lastcall manages credentials through CPA's management API,
and the full panel stays at `/management.html`.

## Features

- **Provider totals.** Pinned providers get a header card that adds up their accounts: two accounts make a
  `/ 200%` pool, with the next 5-hour and weekly reset.
- **One card per account.** Same layout for every provider: status, 5-hour and weekly limits with time to
  reset, banked resets, plan renewal date. Cards are grouped by provider and sized to equal rows.
- **Pause and toggle.** Pause for 30 minutes, 2 hours, or until the account's 5-hour or weekly reset.
  Timed pauses survive restarts. Disable and enable stay until you change them.
- **Banked resets.** Claude grants and Codex reset credits show their count; the popup lists each one with
  its expiry and can spend one (with a confirm).
- **Quota history.** A separate `/history` page automatically saves Claude, Codex, Antigravity (Gemini), and Grok (weekly) allowance readings. Watch each provider's pool together, with 5-hour and weekly readings from today, 7 days, or 30 days.
- **Accounts.** Add a login, reconnect the same account, replace it with a different account, or remove a saved login. Replacement keeps the old login until the new identity is verified and you confirm it. Removing a login keeps recorded history.
- **Antigravity.** The compact card shows Gemini's 5-hour and weekly remaining allowance. Other reported groups stay out of the dashboard. Missing Gemini limits show a warning and are not assumed to be full.

| Provider | Quota source | Banked resets |
|---|---|---|
| Claude | `api.anthropic.com/api/oauth/usage` | yes (Claude grants) |
| Codex | `chatgpt.com/backend-api/wham/usage` | yes (reset credits) |
| Antigravity | `cloudcode-pa … retrieveUserQuotaSummary` | no |
| Grok | `cli-chat-proxy.grok.com/v1/billing` | no |

The reset endpoints are undocumented. lastcall calls them the same way Claude Code and the Codex CLI do,
so a provider change can break them without notice.

## Requirements

- macOS (state and log paths assume it; the code itself is portable Go)
- Go 1.26+
- CLIProxyAPI v8 with the management API enabled, listening on `127.0.0.1:8317`

## Install and run

Run these in zsh (macOS's default shell); the `read` prompt syntax is zsh-only.

```zsh
# once: store the CPA management key (prompted, not echoed)
mkdir -p ~/.config/lastcall && chmod 700 ~/.config/lastcall
read -rs "k?CPA management key: " && printf %s "$k" > ~/.config/lastcall/management-key \
  && chmod 600 ~/.config/lastcall/management-key && unset k

go build -o bin/lastcall ./cmd/lastcall
./bin/lastcall            # open http://127.0.0.1:8318
```

The UI is embedded in the binary. To run lastcall in the background and start it at login, see
[docs/service-plan.md](docs/service-plan.md).

### Flags

| Flag | Default | |
|---|---|---|
| `-listen` | `127.0.0.1:8318` | Keep it on loopback; anyone who can reach it can disable your accounts. |
| `-cpa` | `http://127.0.0.1:8317` | CPA base URL. |
| `-key` | `~/.config/lastcall/management-key` | File holding the CPA management key. Re-read when it changes. |
| `-state` | `~/Library/Application Support/lastcall/state.json` | Pins and timed pauses. |
| `-quota-every` | `5m` | Provider quota poll interval. |
| `-sync-config` | Off | Config file for automatic history sync over Tailscale. See [setup](docs/history-sync.md). |

## How it talks to CPA

Every call goes through the Go backend; the browser never sees the management key.

| What | CPA v8 endpoint |
|---|---|
| Accounts and status | `GET /credentials`, every 15 s |
| Quota and resets | `POST /requests/api-call` → each provider's usage API with the account's own token, every 5 min (Refresh forces it, 30 s minimum gap) |
| Disable, enable, timed pause | `PATCH /credentials/status` |
| Add, reconnect and replace | `GET /oauth/auth-url?is_webui=true`, `GET /oauth/status`; confirmed replacement removes the selected old credential |
| Remove a saved login | `DELETE /credentials?name=…` |

Endpoint contracts and their sources are in [docs/api-contracts.md](docs/api-contracts.md).

## Agents

An AI agent can pause, disable or enable an account from a shell with `lastcall ctl`, for example
`lastcall ctl pause foo@gmail 3h`. Each command prints JSON. See [docs/agents.md](docs/agents.md).

## Quota history

Open **History** from the dashboard. The default view starts at midnight IST today, with one pool per active tracked provider (Claude, Codex, Antigravity Gemini limits, and Grok weekly limits). Each shows
the sum of remaining account percentages, such as 183% of 200% for two accounts, and a filled history chart.
Each account contributes up to 100%; plan multipliers are not assumed. Open an account row for exact
readings and measured drain. Providers remain separate pools. Lastcall automatically saves fresh results from existing quota
polls, including the fetch after spending a reset. Recording runs while the service is running, even
when the History page is closed. Viewing history makes no provider calls. It keeps unchanged readings and safe failure markers, without saving upstream error bodies or credentials.

History uses daily JSONL files in a `history` directory beside `state.json`. New files are created with owner-only
permissions; existing permissions are unchanged. Files expire after 30 calendar days, including today. Missed polls, disabled accounts,
and sleep leave gaps. History errors appear on the History page and do not stop the live quota cards.

The chart shows recorded remaining allowance. Drops are percentage points between comparable readings
in the same account, plan, window, and allowance period. Inferred values are excluded. A rise can be a
reset or a correction; Lastcall does not assume a refill to 100%. Hover or tap the chart to inspect
readings, or use its left and right arrow keys. Exact readings and reset times are in IST.
Dashed chart markers show reported reset times within the selected range, not confirmed refills.
The tooltip shows the recorded allowance, change from the previous reading, and reported reset time.

History is account-wide and can include use from other machines and apps. Confirmed duplicate logins
share one series. Missing account identity stays separate until a confirmed mapping is available.
Removed accounts stay under "Removed accounts" for history, without counting in current provider pools.
One recorder can observe shared account quota used on both Mac and HP if it can access those accounts.
Running Lastcall on both machines creates separate local histories by default. Optional
[Tailscale sync](docs/history-sync.md) exchanges missing quota observations every minute while both
machines are online. Local recording continues while the peer is offline, with catch-up on reconnection.
There is no device or model attribution or combined token budget.

**Forecast** starts off. Enable it to estimate future balance from recent drain. Estimates require
at least 15 minutes of comparable recent readings from every account. Dashed lines assume recent drain
continues and an account refills to 100% at its reported reset time. These are estimates, not provider
guarantees. Stale or incomplete pools have no projection; missing readings leave gaps. Dotted bridges show average change between complete readings only when
every account has the same plan, window and known reset period at both ends. These estimates do not
change measured drain or projections. Gaps across resets stay open.

## Safety

- A rejected key stops all calls until the key file changes, because 5 bad tries make CPA ban localhost for 30 minutes.
- A timed pause saves its timer before disabling the account, and only re-enables an account that is still disabled when the timer ends.
- State-changing endpoints require an `X-Lastcall` header, so other websites can't trigger them.
- Spending a reset always asks for confirmation; providers report a refusal (nothing to reset, cooldown) without using the reset.

## Layout

```
cmd/lastcall      entry point and flags
internal/cpa      CPA management API client
internal/quota    per-provider quota and reset adapters
internal/server   polling loops, pauses, HTTP API
internal/state    JSON state file (pins, pauses)
internal/history  local quota observations and retention
internal/routing  reset-first routing planner (not wired up yet)
web               embedded UI (plain HTML, CSS, JS)
docs              API contracts, original plan, service plan
mocks             design mockups, not served
```

## Roadmap

- Run as a login service ([plan](docs/service-plan.md)).
- Reset-first routing: give the account whose weekly allowance resets soonest the highest CPA priority.

## License

[MIT](LICENSE)
