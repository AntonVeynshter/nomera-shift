#!/usr/bin/env node
// Keep startup imports dynamic: a missing optional MCP runtime must not print
// dependency paths, private launch arguments or an uncaught module stack.
const STARTUP_MESSAGES = Object.freeze({
  MCP_PROJECT_REQUIRED: 'Start nomera-shift-mcp with --project PATH.',
  MCP_ARGUMENTS_INVALID: 'Use --project PATH with both agent flags, neither, or --initialize task|source-only; see --help.',
  MCP_PROJECT_UNAVAILABLE: 'The selected project profile is unavailable or invalid.',
  MCP_PROJECT_CHANGED: 'The selected project identity changed. Restart for the intended project.',
  MCP_SDK_UNAVAILABLE: 'The required MCP runtime modules are unavailable in this installation.',
  MCP_STARTUP_FAILED: 'The MCP server could not be started.',
});
function startupError(code) {
  process.stderr.write(JSON.stringify({
    ok: false, error: { code, message: STARTUP_MESSAGES[code] },
  }) + '\n');
  process.exitCode = 1;
}
async function checkRuntime() {
  const rawNodeVersion = process.version;
  const nodeMatch = typeof rawNodeVersion === 'string' && rawNodeVersion.length <= 96
    ? /^v([0-9]+)\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/u.exec(rawNodeVersion)
    : null;
  const nodeMajor = nodeMatch ? Number(nodeMatch[1]) : NaN;
  const node = {
    version: nodeMatch ? rawNodeVersion : null,
    minimumMajor: 24,
    supported: Boolean(nodeMatch && Number.isSafeInteger(nodeMajor) && nodeMajor >= 24),
  };
  const result = {
    ok: false,
    kind: 'mcp-runtime-check',
    version: null,
    node,
    runtime: { state: 'not-checked' },
    projectLoaded: false,
    transportStarted: false,
  };
  const messages = {
    MCP_NODE_UNSUPPORTED: 'Use Node.js 24 or newer to check this MCP runtime.',
    MCP_SDK_UNAVAILABLE: STARTUP_MESSAGES.MCP_SDK_UNAVAILABLE,
    MCP_RUNTIME_IMPORT_FAILED: 'The MCP adapter runtime could not be imported.',
    MCP_RUNTIME_EXPORT_INVALID: 'The required MCP adapter entry points are unavailable.',
  };
  let code;
  if (!node.supported) {
    code = 'MCP_NODE_UNSUPPORTED';
  } else {
    // VERSION is optional display metadata, not an acceptance gate.
    try {
      const { VERSION } = await import('../src/version.mjs');
      if (typeof VERSION === 'string' && /^[0-9A-Za-z][0-9A-Za-z._+-]{0,95}$/u.test(VERSION)) {
        result.version = VERSION;
      }
    } catch { /* Leave unavailable or unsafe metadata null. */ }
    result.runtime.state = 'unavailable';
    try {
      // Import the actual public SDK graph, without creating a server or transport.
      const adapter = await import('../src/mcp-server.mjs');
      if (typeof adapter.createReadOnlyServer !== 'function' ||
          typeof adapter.startReadOnlyStdio !== 'function') {
        code = 'MCP_RUNTIME_EXPORT_INVALID';
      } else {
        result.ok = true;
        result.runtime.state = 'imported';
      }
    } catch (error) {
      code = error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND'
        ? 'MCP_SDK_UNAVAILABLE' : 'MCP_RUNTIME_IMPORT_FAILED';
    }
  }
  if (code) result.error = { code, message: messages[code] };
  // Only fixed fields/messages and complete ASCII version strings of <=96 chars
  // are emitted, so this JSON line stays below the 2048-byte output budget.
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.ok ? 0 : 1;
}
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--check') {
  await checkRuntime();
} else if (args.some(arg => arg === '--check' || arg.startsWith('--check='))) {
  startupError('MCP_ARGUMENTS_INVALID');
} else if (args.length === 1 && args[0] === '--help') {
  process.stdout.write('Usage: nomera-shift-mcp --project PATH [--agent-id UUID --agent NAME]\n       nomera-shift-mcp --project PATH --initialize task|source-only\n       nomera-shift-mcp --check\n--initialize exposes only explicit initialization for that directory; it never switches to project tools.\nDefault: read-only MCP stdio tools for one explicitly selected project.\nBoth agent flags enable caller-bound read and write tools, including native task operations, role policy, Game and delivery, when the project permits them.\nSource-only projects keep their five read-only tools. Agent identity is never read from the environment.\n--check imports the MCP runtime without selecting a project or starting a transport.\nClosing the transport does not stop a native game or cancel an operation.\n');
} else if (args.length === 0 || (args.length === 1 && args[0] === '--project')) {
  startupError('MCP_PROJECT_REQUIRED');
} else {
  try {
    const { parseMcpLaunchOptions } = await import('../src/mcp-launch-options.mjs');
    const options = parseMcpLaunchOptions(args);
    // Argument rejection precedes the SDK/profile import and every transport.
    const { startReadOnlyStdio, startCallerBoundStdio, startInitializationStdio } = await import('../src/mcp-server.mjs');
    const handle = options.initializationMode !== undefined
      ? startInitializationStdio(options)
      : options.actor === undefined ? startReadOnlyStdio(options) : startCallerBoundStdio(options);
    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      // Transport closure is once-only; it is not Game.stop or cancellation.
      void Promise.resolve().then(() => handle.close()).catch(() => {
        startupError('MCP_STARTUP_FAILED');
      });
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  } catch (error) {
    const code = error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND'
      ? 'MCP_SDK_UNAVAILABLE'
      : Object.hasOwn(STARTUP_MESSAGES, error?.code) ? error.code : 'MCP_STARTUP_FAILED';
    startupError(code);
  }
}
