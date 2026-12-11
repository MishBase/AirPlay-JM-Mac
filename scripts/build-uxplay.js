const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

const root = path.resolve(__dirname, '..');
const source = path.join(root, '.runtime-src', 'UxPlay');
const patch = path.join(root, 'patches', 'uxplay-phone-capture.patch');
if (!fs.existsSync(path.join(source, 'CMakeLists.txt'))) {
  throw new Error('UxPlay source is missing from .runtime-src/UxPlay. See README.md.');
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: source, stdio: 'inherit', ...options });
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status}`);
}

const patched = spawnSync('git', ['apply', '--reverse', '--check', patch], { cwd: source, stdio: 'ignore' }).status === 0;
if (!patched) run('git', ['apply', patch]);
run('cmake', ['-S', source, '-B', path.join(source, 'build'), '-DNO_MARCH_NATIVE=ON', '-DCMAKE_BUILD_TYPE=Release']);
run('cmake', ['--build', path.join(source, 'build'), '-j4']);
