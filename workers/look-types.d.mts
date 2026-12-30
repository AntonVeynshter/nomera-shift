declare module '*manual-review-policy.mjs' {
  export function isManualCriterion(value: unknown): boolean
  export function independentReviewPolicy(value: unknown): object | null
}
declare module '*project-initialization.mjs' {
  export function initializeProjectState(root: string, options: { id?: string }): Promise<{ ok: boolean; error?: Error }>
}
declare module '*profile-composition.mjs' {
  export function discoverProject(cwd: string, explicit: string | undefined, options: object): import('./core.mjs').Profile
}
