// Over stdio, stdout carries only MCP JSON-RPC. Anything the service, the SDK or a script logs
// with console.log/info/debug would corrupt that stream, so it goes to stderr instead (where
// Claude Desktop and Claude Code keep the server log). Import this module before anything else.

const toStderr = (...values) => { console.error(...values); };
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;
