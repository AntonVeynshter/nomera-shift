import { initializeProject, initializeSourceProject, taskStoreOptions } from './profile-composition.mjs';
import { createExecutionContext } from './execution-context.mjs';
import { fail } from './errors.mjs';
import { VERSION } from './version.mjs';

async function defaultOpenStore(options) {
  const { openStore } = await import('./store.mjs');
  return openStore(options);
}

// The existing explicit CLI initialization sequence, shared with MCP.
// The returned error is the original exception. Known publication/storage stages
// travel beside it, so neither transport needs to repeat or reconstruct a write.
export async function initializeProjectState(projectPath, options = {}, {
  sourceOnly = false, operationContext, openStore = defaultOpenStore,
} = {}) {
  let profile, initialization;
  try {
    const context = createExecutionContext({ operationContext });
    try {
      profile = sourceOnly
        ? initializeSourceProject(projectPath, options, { operationContext: context })
        : initializeProject(projectPath, options, { operationContext: context });
    } catch (error) {
      if (error?.details?.effect === 'committed' && error.details.published === true)
        initialization = { profile: 'published', storage: 'not-started' };
      throw error;
    }
    if (sourceOnly) {
      return { ok: true, profile, initialization: { profile: 'published', storage: 'not-started' },
        value: { ok: true, kind: profile.kind, projectId: profile.projectId,
          profile: '.nomera-shift/profile.json', sourceConfigured: false, version: VERSION } };
    }

    initialization = { profile: 'published', storage: 'unconfirmed' };
    const store = await openStore({
      ...taskStoreOptions(profile), initialize: true, operationContext: context,
    });
    initialization = { profile: 'published', storage: 'initialized' };
    try { store.close(); }
    catch { fail('STORE_CLOSE_FAILED', 'Coordination storage initialized, but its connection could not close cleanly.'); }
    return { ok: true, profile, initialization,
      value: { ok: true, projectId: profile.projectId, profile: '.nomera-shift/profile.json',
        storage: '.nomera-shift/' + profile.storage.file, version: VERSION } };
  } catch (error) {
    return { ok: false, error, ...(profile === undefined ? {} : { profile }),
      ...(initialization === undefined ? {} : { initialization }) };
  }
}
