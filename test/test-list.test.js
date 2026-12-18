import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// `npm test` names every test file, because Node 20 does not expand a glob itself and npm on
// Windows runs the script without a shell that would. A file left out of the list never runs,
// and nobody notices: this test fails instead.
//
// Two lists. `test` is the suite of this package, complete wherever the package is checked out.
// `test:monorepo` holds the tests of the install scripts, which live next to the package in the
// repository it is developed in (public/cli/) and are not part of the package: a copy of this
// folder on its own leaves those test files out, so they may be missing here. Every file that is
// here is on one of the two lists, and a file `test` names is here.

const listed = (script) => new Set(String(script || '').split(/\s+/).filter((part) => part.endsWith('.test.js')).map((part) => part.replace(/^test\//, '')));

test('npm test runs every test file in test/', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const own = listed(pkg.scripts.test);
  const monorepo = listed(pkg.scripts['test:monorepo']);
  const onDisk = fs.readdirSync(new URL('.', import.meta.url)).filter((name) => name.endsWith('.test.js'));
  const missing = onDisk.filter((name) => !own.has(name) && !monorepo.has(name));
  const gone = [...own].filter((name) => !onDisk.includes(name));
  const twice = [...own].filter((name) => monorepo.has(name));
  assert.deepEqual(missing, [], `add to the test script in package.json: ${missing.join(', ')}`);
  assert.deepEqual(gone, [], `listed in package.json but not in test/: ${gone.join(', ')}`);
  assert.deepEqual(twice, [], `on both lists in package.json: ${twice.join(', ')}`);
});
