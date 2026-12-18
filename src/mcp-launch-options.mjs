// Launch arguments only. No project, environment, provider or transport access.
const FLAGS = new Set(['--project', '--agent-id', '--agent', '--initialize']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function reject(code = 'MCP_ARGUMENTS_INVALID') {
  const error = new TypeError('Invalid MCP launch arguments.');
  error.code = code;
  throw error;
}

export function parseMcpLaunchOptions(args) {
  if (!Array.isArray(args) || !args.every(value => typeof value === 'string')) reject();
  if (args.length === 0 || (args.length === 1 && args[0] === '--project'))
    reject('MCP_PROJECT_REQUIRED');
  const values = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index], value = args[index + 1];
    if (!FLAGS.has(flag) || values.has(flag) || !value || value.startsWith('--')) reject();
    values.set(flag, value);
  }
  if (!values.has('--project')) reject('MCP_PROJECT_REQUIRED');
  const hasUuid = values.has('--agent-id'), hasName = values.has('--agent');
  if (hasUuid !== hasName) reject();
  const options = { projectPath: values.get('--project') };
  if (values.has('--initialize')) {
    const initializationMode = values.get('--initialize');
    if (!['task', 'source-only'].includes(initializationMode) || hasUuid) reject();
    options.initializationMode = initializationMode;
  }
  if (hasUuid) {
    const sessionUuid = values.get('--agent-id'), name = values.get('--agent');
    // Match the existing CLI startup domain: UTF-16 units, no trimming of the
    // selected name, no UUID version restriction and no environment fallback.
    if (!UUID.test(sessionUuid) || !name.trim() || name.length > 200) reject();
    options.actor = Object.freeze({ sessionUuid: sessionUuid.toLowerCase(), name });
  }
  return Object.freeze(options);
}
