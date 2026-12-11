const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('This runtime build targets Apple Silicon macOS.');
}

const root = path.resolve(__dirname, '..');
const brew = '/opt/homebrew';
const source = path.join(root, '.runtime-src', 'UxPlay');
const runtime = path.join(root, 'vendor', 'arm64');
const binDir = path.join(runtime, 'bin');
const libDir = path.join(runtime, 'lib');
const pluginDir = path.join(runtime, 'plugins');
const gstPrefix = path.join(brew, 'opt', 'gstreamer');
const gstDir = path.join(gstPrefix, 'lib', 'gstreamer-1.0');
const plugins = [
  'app', 'applemedia', 'osxaudio', 'osxvideo', 'coreelements', 'playback',
  'typefindfunctions', 'videoparsersbad', 'audioparsers', 'libav',
  'audioconvert', 'audioresample', 'videoconvertscale', 'volume', 'level',
  'videofilter', 'jpeg', 'imagefreeze', 'pango',
  'autodetect', 'autoconvert', 'opengl', 'videorate', 'audiorate',
  'rtp', 'rtpmanager', 'udp', 'tcp', 'isomp4', 'hls', 'soup',
];

function run(command, args) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function required(file) {
  if (!fs.existsSync(file)) throw new Error(`Missing ${file}. Install build dependencies and compile UxPlay first.`);
  return file;
}

function copy(sourceFile, targetFile) {
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.rmSync(targetFile, { force: true });
  fs.copyFileSync(fs.realpathSync(required(sourceFile)), targetFile);
  fs.chmodSync(targetFile, fs.statSync(fs.realpathSync(sourceFile)).mode);
}

function dependencies(file) {
  return run('otool', ['-L', file]).split('\n').slice(1)
    .map(line => line.trim().split(' (')[0]).filter(Boolean);
}

function brewLibrary(reference) {
  if (reference.startsWith(`${brew}/`)) return required(reference);
  if (reference.startsWith('@rpath/')) {
    const name = path.basename(reference);
    const candidate = path.join(brew, 'lib', name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

required(path.join(source, 'build', 'uxplay'));
required(path.join(brew, 'bin', 'ffmpeg'));
required(path.join(brew, 'bin', 'gst-device-monitor-1.0'));
required(path.join(gstPrefix, 'libexec', 'gstreamer-1.0', 'gst-plugin-scanner'));

fs.rmSync(runtime, { recursive: true, force: true });
fs.mkdirSync(binDir, { recursive: true });
fs.mkdirSync(libDir, { recursive: true });
fs.mkdirSync(pluginDir, { recursive: true });

const windowFinder = path.join(binDir, 'find-phone-window');
const swiftCache = path.join(root, '.runtime-src', 'swift-module-cache');
fs.mkdirSync(swiftCache, { recursive: true });
run('swiftc', ['-O', '-target', 'arm64-apple-macosx12.0', '-module-cache-path', swiftCache,
  path.join(root, 'scripts', 'find-phone-window.swift'), '-o', windowFinder]);

const jobs = [{ file: windowFinder, kind: 'bin' }];
for (const [name, file] of [
  ['uxplay', path.join(source, 'build', 'uxplay')],
  ['ffmpeg', path.join(brew, 'bin', 'ffmpeg')],
  ['gst-device-monitor-1.0', path.join(brew, 'bin', 'gst-device-monitor-1.0')],
  ['gst-plugin-scanner', path.join(gstPrefix, 'libexec', 'gstreamer-1.0', 'gst-plugin-scanner')],
]) {
  const target = path.join(binDir, name);
  copy(file, target);
  jobs.push({ file: target, kind: 'bin' });
}
for (const name of plugins) {
  const file = path.join(gstDir, `libgst${name}.dylib`);
  const target = path.join(pluginDir, path.basename(file));
  copy(file, target);
  jobs.push({ file: target, kind: 'plugin' });
}

const copiedLibs = new Map();
for (let index = 0; index < jobs.length; index++) {
  const job = jobs[index];
  for (const reference of dependencies(job.file)) {
    const sourceFile = brewLibrary(reference);
    if (!sourceFile) continue;
    // The first entry of a dylib's otool listing is its own install name.
    if (job.kind !== 'lib' && path.basename(reference) === path.basename(job.file)) continue;
    const name = path.basename(reference);
    if (!copiedLibs.has(name)) {
      const target = path.join(libDir, name);
      copy(sourceFile, target);
      copiedLibs.set(name, fs.realpathSync(sourceFile));
      jobs.push({ file: target, kind: 'lib' });
    } else if (copiedLibs.get(name) !== fs.realpathSync(sourceFile)) {
      throw new Error(`Conflicting libraries named ${name}`);
    }
  }
}

for (const job of jobs) {
  const relativeLib = job.kind === 'lib' ? '@loader_path' : '@loader_path/../lib';
  const args = [];
  if (job.kind === 'lib' || job.kind === 'plugin') {
    args.push('-id', job.kind === 'lib' ? `@rpath/${path.basename(job.file)}` : `@rpath/${path.basename(job.file)}`);
  }
  for (const reference of dependencies(job.file)) {
    if (!brewLibrary(reference)) continue;
    if (path.basename(reference) === path.basename(job.file)) continue;
    args.push('-change', reference, `${relativeLib}/${path.basename(reference)}`);
  }
  if (args.length) run('install_name_tool', [...args, job.file]);
  run('codesign', ['--force', '--sign', '-', job.file]);
}

// Keep UxPlay's license and the exact source revision with the redistributable.
fs.copyFileSync(path.join(source, 'LICENSE'), path.join(runtime, 'UXPLAY-LICENSE'));
fs.cpSync(source, path.join(runtime, 'UxPlay-source'), {
  recursive: true,
  filter: file => !file.split(path.sep).some(part => part === '.git' || part === 'build'),
});
fs.writeFileSync(path.join(runtime, 'SOURCES.txt'), [
  `UxPlay: https://github.com/FDH2/UxPlay (revision ${run('git', ['-C', source, 'rev-parse', 'HEAD']).trim()})`,
  'GStreamer: https://gstreamer.freedesktop.org/',
  'FFmpeg: https://ffmpeg.org/',
  'Homebrew formula source: https://github.com/Homebrew/homebrew-core',
].join('\n') + '\n');

console.log(`Bundled ${jobs.filter(job => job.kind === 'lib').length} libraries and ${plugins.length} GStreamer plugins in ${runtime}`);
