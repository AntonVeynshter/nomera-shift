// One transport descriptor. The shared native policy entry owns normalization and execution.
export const ROLE_RETIRE_MCP_ACTION = 'retire';
export const ROLE_RETIRE_MCP_DEFINITION = {
  name: 'shift_roles_retire',
  description: 'Retire one role through the native role-policy service as the fixed caller. Requires a held administrative role and the observed policy revision; retain the request for replay.',
  inputSchema: {
    type: 'object',
    properties: {
      requestId: { type: 'string', minLength: 1, maxLength: 200 },
      expectedPolicyRevision: { anyOf: [{ type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { type: 'null' }] },
      roleId: { type: 'string' },
    },
    required: ['requestId', 'expectedPolicyRevision', 'roleId'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
};
