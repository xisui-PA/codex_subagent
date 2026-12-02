const { realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');

// Snapshot and runtime APIs use canonical workspace identities. Keep fixtures
// and inherited child environments consistent with them when the OS temp path
// is an alias (for example, /var -> /private/var on macOS).
const temporary = realpathSync(tmpdir());
if (process.platform === 'win32') {
  process.env.TEMP = temporary;
  process.env.TMP = temporary;
} else {
  process.env.TMPDIR = temporary;
}
