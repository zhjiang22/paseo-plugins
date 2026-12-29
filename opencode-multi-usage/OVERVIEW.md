OpenCode Multi Usage shows the OpenCode Go quota of several API Keys as separate accounts in Paseo's Usage view and sidebar summary. Each account card has Rolling, Weekly and Monthly windows and can be arranged like other Paseo usage cards. The plugin adds an Accounts settings page and an illustrated Guide page under Settings → Plugins → OpenCode Multi Usage. Both pages and the tab titles work in English and Simplified Chinese; the app follows Paseo's language setting.

## Setup

Requires Paseo 0.22.4 or newer on both the daemon and app. The daemon host can run Windows, macOS or Linux; there is no separate build or runtime installation step.

Create one or more OpenCode Go API Keys in OpenCode Console, then add each Key under Settings → Plugins → OpenCode Multi Usage → Accounts. Names are optional and only label accounts in the UI. Settings are stored on the daemon host in Paseo's plugin settings for this plugin. Changes save immediately and apply without restarting Paseo; use Refresh in Usage or `paseo usage ls --refresh` to fetch a new account immediately.

## Built-in OpenCode Go card and the local OpenCode switch

Paseo has its own built-in OpenCode Go usage source that displays the current local OpenCode login, and a plugin cannot disable that built-in source. If the built-in card still appears in Usage, hide it from the Usage options gear menu. When Paseo's OpenCode provider is disabled, Paseo hides the card by default. Refreshing Usage applies current visibility.

"Don't read local OpenCode accounts" is on by default. While on, the plugin never reads local OpenCode storage and every API Key configured in this plugin is authoritative: all configured Keys are listed under OpenCode Go Keys, and the same API Key cannot be added twice. If duplicates already exist in saved settings, only the first is used. The built-in OpenCode Go card may still appear if Paseo's built-in source is enabled; it cannot be removed by this plugin.

Turning the switch off makes the plugin read the local OpenCode login only to compare it with configured Keys. A configured Key that matches the local login is then hidden in this plugin, because Paseo's built-in card already shows that login. Configured Keys are not authoritative in that mode. If local OpenCode storage cannot be read, every configured Key is listed without an error.

How local storage is read when the switch is off: the plugin runs `opencode auth export --standalone` when the `opencode` command is available (10 second timeout), and falls back to reading `auth.json` from OpenCode's data directory (`$XDG_DATA_HOME/opencode/auth.json`, else `~/.local/share/opencode/auth.json`), matching Paseo's own OpenCode usage source. Local credentials stay in memory for comparison and are never stored or logged.

Matching is by exact credential. If the local login is a Console OAuth account and a configured API Key belongs to the same Console workspace, the plugin cannot prove they are the same account, so both cards may appear.

## Data and network

- API Keys are saved in the daemon host's plugin settings file `$PASEO_HOME/plugin-settings/opencode-multi-usage/accounts.json`. The settings UI masks Keys and shows at most the last four characters. Keys are not written to reports or logs; a usage report input carries only the plugin account ID and a 12-character SHA-256 Key fingerprint.
- With each configured Key, the plugin requests `https://opencode.ai/console/api/go/status` with a three second budget for exact Console meters, then falls back to `https://opencode.ai/zen/go/v1/usage` with a 15 second timeout. The Key is sent only as an Authorization Bearer header to those opencode.ai endpoints.
- With the local-OpenCode switch on (default), local OpenCode storage is not read. With it off and at least one configured Key, the plugin reads local OpenCode as described above. No other files are read. Nothing else is sent over the network.

## Refresh behavior

Paseo's client polls usage about every five minutes while the sidebar usage summary is visible. This source caches successful results for one minute, so reopening Usage after a minute or selecting Refresh gets current data sooner than the five-minute poll. Usage → Refresh and `paseo usage ls --refresh` always force a request.

## Limitations

- The plugin does not import local OpenCode accounts; only Keys entered in its settings become plugin accounts.
- Paseo's built-in OpenCode Go card cannot be disabled or removed by a plugin. Use "Don't read local OpenCode accounts" (default on) to keep configured Keys authoritative in this plugin.
- Local duplicate matching (when the switch is off) only recognizes the same credential, not two different credentials for one Console workspace.
- Upstream opencode.ai statistics can lag behind recent requests; the plugin and Paseo add only the one-minute cache.
- An invalid Key shows as rejected; a Key whose Console workspace has no active OpenCode Go subscription shows as no quota.
- The UI and guide are translated for English and Simplified Chinese only.
