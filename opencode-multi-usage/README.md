# OpenCode Multi Usage

A Paseo plugin that shows the OpenCode Go quota of several API Keys as separate accounts in Paseo's Usage view and sidebar summary. Each account has Rolling, Weekly and Monthly windows. The plugin adds an accounts settings page and an illustrated guide, both available in English and Simplified Chinese.

The plugin manages only the API Keys you add to its settings. It does not import local OpenCode logins as accounts.

![Accounts settings in English](assets/screenshot-accounts-light.png)

## Requirements

- Paseo 0.22.4 or newer (daemon and app)
- An OpenCode Go API Key (or several)
- Windows, macOS or Linux daemon host

## Setup

1. Open Settings → Plugins → OpenCode Multi Usage.
2. On **Accounts**, select **Add account**, give it a name and paste an OpenCode Go API Key. Repeat for each Key.
3. Open Usage or the sidebar usage summary. Each Key appears under **OpenCode Go Keys** as its own account card.
4. Open the **Guide** tab for the in-app illustrated walkthrough.

Changes save immediately and apply without restarting Paseo or reloading the plugin. Select **Refresh** in Usage (or run `paseo usage ls --refresh`) to fetch a new account right away.

![Quick start guide in English](assets/screenshot-guide-quickstart-light.png)

### Built-in OpenCode Go card

Paseo has its own built-in **OpenCode Go** usage source that displays the current local OpenCode login. A plugin cannot remove that built-in card.

**Do not read local OpenCode accounts** is on by default. While on, the plugin never reads local OpenCode storage, and every configured API Key is authoritative and shown under **OpenCode Go Keys**. Duplicate API Keys cannot be added; if duplicates already exist in the settings file, only the first entry is used.

Turning the switch off makes the plugin read the current local OpenCode login only to compare it with the configured Keys. A configured Key matching that login is then hidden here and represented only by the built-in OpenCode Go card; configured Keys are no longer authoritative in that mode. If local OpenCode storage cannot be read, every configured Key is listed without error.

Paseo's built-in OpenCode Go card is a separate built-in source and cannot be removed by a plugin. If it still appears in Usage, open the Usage options gear menu and hide its card. When Paseo's OpenCode provider is disabled, Paseo hides the built-in card by default. Refreshing Usage picks up the current visibility.

Matching compares exact credentials. A local Console OAuth login and a separate API Key for the same Console workspace cannot be recognized as the same account, so both cards may appear.

![Dedupe behavior in the guide](assets/screenshot-guide-dedupe-light.png)

## Refresh behavior

- Paseo's client polls usage about every five minutes while the sidebar summary is visible.
- The plugin caches each upstream result for one minute.
- **Refresh** in Usage and `paseo usage ls --refresh` force a request immediately.
- A manual refresh that still shows older values is usually upstream opencode.ai statistics lagging.

## Data and permissions

- API Keys are stored in the host's plugin settings JSON (`$PASEO_HOME/plugin-settings/opencode-multi-usage/accounts.json`, otherwise `~/.paseo/...`). They are masked in the UI and are not put into usage report inputs or logs. Report inputs contain only the account ID and a 12-character SHA-256 fingerprint of the Key.
- The plugin sends the Key as a Bearer token to `https://opencode.ai/console/api/go/status` (3 second budget, preferred for exact meters) and falls back to `https://opencode.ai/zen/go/v1/usage` (15 second timeout).
- With **Do not read local OpenCode accounts** off, it runs `opencode auth export --standalone` with a 10 second timeout when the `opencode` command is available, and falls back to reading `$XDG_DATA_HOME/opencode/auth.json` (or `~/.local/share/opencode/auth.json`). It uses those secrets only in memory for comparison and never logs or stores them. With the switch on (default), this code path is skipped.
- The plugin has no build step or runtime dependency installation.

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

Load the local plugin folder:

```sh
paseo plugin install /absolute/path/to/opencode-multi-usage
paseo plugin reload opencode-multi-usage
```

## Publishing

Screenshots are captured from the running Paseo desktop app in English with demo accounts. For the Paseo plugin registry:

1. Copy this folder to the `zhjiang22/paseo-plugins` repository root and add a row to its README table.
2. Push to `main`.
3. Submit `https://github.com/zhjiang22/paseo-plugins/tree/main/opencode-multi-usage` at `https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml`.

The manifest includes English and Simplified Chinese names/descriptions and four English screenshots.

## License

MIT. See [LICENSE](LICENSE). Copyright 2026 leonai.
