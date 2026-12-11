# Session Control: A LUNA MCP

An extra pair of hands in LUNA. Ask Claude Desktop or ChatGPT to adjust a send, set a loop for another take, or tell you which tracks are muted. You choose the change and the assistant uses Session Control’s local MCP server to work in the session open on your computer.

![Session Control setup panel showing the desktop app choices and the installer button](docs/panel.png)

## Install and check your connection

1. Install LUNA 3.1.2 or later and your preferred desktop app on the same computer. Download the `.lunaaddon` file from the [project’s GitHub Releases](https://github.com/shawnist/session-control/releases) and double-click it.
2. Open a session with at least one track. Open **Session Control** from LUNA’s Add Ons browser, then choose **Set up**.
3. For **Claude Desktop**, choose **Show extension** and double-click **LUNA MCP for Claude.mcpb**. Confirm the installation in Claude Desktop.
4. For **ChatGPT (beta)**, choose **Show installer** and on a Mac double-click the **Install LUNA MCP for ChatGPT** zip, then the `.command` installer it unpacks beside it (LUNA doesn't keep file permissions when it installs an Add On, so the installer ships zipped). On Windows, double-click the `.cmd` file. Wait for **Installed in ChatGPT**, then quit and reopen ChatGPT.
5. In a new chat, ask **“What’s the name of the first audio track in my LUNA session, and is it muted?”** Compare the answer with that track in LUNA. If the app cannot see the track, open **Check connection** in the add-on for troubleshooting.

Once connected, try **“Set a loop from bar 9 to bar 17”** or **“What plug-ins are on my vocal track?”** The **Try a request** tab has more examples.

## What gets installed

Both clients use the same six MCP tools. The server reads and edits the open session through LUNA’s local engine. You can work with track inputs, record arm and monitoring in LUNA. Use your Apollo controls for hardware preamp gain. Track information and tool results requested by your desktop assistant become part of your chat. Your use of that chat is subject to the desktop provider’s data settings.

Claude Desktop starts the server with the runtime it supplies. The ChatGPT installer registers a local plugin through the plugin manager, backs up existing Codex settings if present, and downloads a pinned Node.js runtime from nodejs.org when needed. It verifies the download’s SHA-256 checksum and installs under the current user’s account. The ChatGPT integration is beta. Native Windows installation has not yet been verified.

When the assistant uses `report_issue`, the server writes a diagnostic report to `~/.config/ua-studio-luna/reports/`. Reports can include the request and recent failures. Review a report before sharing it.

## Build from source

With Node.js 22.4 or later and npm installed, run:

```sh
npm ci
npm test
npm run build
```

Find the installable `.lunaaddon` in `build/`. The package includes the Claude extension, the ChatGPT plugin and installers, and the LUNA panel. To check the package and launch both bundled servers, run `npm run verify:release -- build/luna-mcp-0.1.259.lunaaddon` with Python 3 installed. The LUNA Builder SDK and TypeScript carry their respective license notices in the distribution.
