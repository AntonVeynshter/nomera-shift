import { fail } from '../errors.mjs'
import { isExecutionControlError } from '../execution-context.mjs'

const advice = {
  GAME_PROJECT_MISSING: ['The selected project directory does not exist.', 'Check the directory passed to --project.'],
  GAME_PROFILE_MISSING: ['The project has no .nomera-shift/profile.json.', 'Select a configured project with --project or ask its owner to restore the profile.'],
  GAME_NOT_CONFIGURED: ['No game provider is configured.', 'Ask the project owner to configure a trusted game provider.'],
  GAME_PROVIDER_MISSING: ['The configured game provider entry is missing.', 'Ask the owner to restore the pinned provider package.'],
  GAME_OPERATION_NOT_ALLOWED: ['The project does not permit this operation.', 'Check enabledOperations or ask the owner to review game.operations.'],
  GAME_PROVIDER_FAILED: ['The game provider failed.', 'Check the provider logs and its local dependencies before another action.'],
  GAME_PROVIDER_INVALID: ['The provider configuration or interface is invalid.', 'Check the pinned module and provider API version.'],
  GAME_PROVIDER_RESULT_INVALID: ['The provider returned an invalid result.', 'Check the provider logs and result format.'],
  GAME_PROVIDER_CHANGED: ['The provider differs from the pinned version.', 'Ask the owner to verify the installed package and its pin.'],
  GAME_PROFILE_INVALID: ['The game profile is invalid.', 'Ask the owner to check the game configuration and permitted operations.'],
  GAME_PROFILE_CHANGED: ['The game profile changed during the request.', 'Check the current project policy before another action.'],
} as const

export function gameAdvice(code: string) {
  const key = code === 'PROJECT_NOT_FOUND' ? 'GAME_PROFILE_MISSING' : code
  if (!Object.hasOwn(advice, key)) return undefined
  const [message, next] = advice[key as keyof typeof advice]
  return { message, next }
}

// Classify only the lookup being performed. Missing provider dependencies
// must never be reported as a missing project profile.
export function gameFile<T>(
  code: 'GAME_PROJECT_MISSING' | 'GAME_PROFILE_MISSING' | 'GAME_PROVIDER_MISSING',
  read: () => T,
): T {
  try {
    return read()
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') fail(code, advice[code][0])
    throw error
  }
}

// A metadata hook cannot supply a trusted policy refusal or private diagnostics.
export async function providerMetadata<T>(read: () => T | Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (isExecutionControlError(error)) throw error
    fail('GAME_PROVIDER_FAILED', advice.GAME_PROVIDER_FAILED[0])
  }
}

export function operationAccess(operation: string | undefined, enabled: ReadonlySet<string>) {
  if (operation === undefined) return {}
  const code = 'GAME_OPERATION_NOT_ALLOWED'
  return { operationAccess: enabled.has(operation) ? { allowed: true } : { allowed: false, code, ...gameAdvice(code) } }
}
