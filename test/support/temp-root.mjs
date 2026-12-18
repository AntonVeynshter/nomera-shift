import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

// macOS exposes its normal temp parent through /var -> /private/var.
// Keep fixture roots canonical while preserving explicit symlink tests.
const parent = realpathSync(tmpdir());
for (const name of ['TMPDIR', 'TMP', 'TEMP']) {
  process.env[name] = parent;
}
