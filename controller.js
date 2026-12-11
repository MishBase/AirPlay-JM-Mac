const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const EXTRA_PATHS = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/local/sbin', '/Library/Frameworks/GStreamer.framework/Commands'];
const DEFAULTS = {
  airPlayName: 'AirPlay JM Mac', hideHostname: true, audioEnabled: true,
  audioOutputDeviceId: '', audioVolume: 1, audioLatencySeconds: 0.10,
  resolution: '1920x1080', fps: 60, videoDecoder: 'vtdec_hw',
  videoSink: 'osxvideosink', lowLatencyMode: true, videoFlipRotate: 'None',
  pinCode: '', capturesFolder: '',
};
const FLIPS = {
  'Rotate 90° Right (-r R)': ['-r', 'R'], 'Rotate 90° Left (-r L)': ['-r', 'L'],
  'Flip Horizontal (-f H)': ['-f', 'H'], 'Flip Vertical (-f V)': ['-f', 'V'],
  'Invert 180° (-f I)': ['-f', 'I'],
};

class AirPlayController {
  constructor(userData, runtimeDir = path.join(__dirname, 'vendor', process.arch), packaged = false) {
    this.settingsPath = path.join(userData, 'settings.json');
    this.defaultCaptures = path.join(os.homedir(), 'Movies', 'AirPlay JM');
    this.runtimeDir = runtimeDir;
    this.packaged = packaged;
    const binDir = path.join(runtimeDir, 'bin');
    const libDir = path.join(runtimeDir, 'lib');
    const pluginDir = path.join(runtimeDir, 'plugins');
    this.env = {
      ...process.env,
      PATH: [binDir, ...EXTRA_PATHS, process.env.PATH || ''].join(':'),
      DYLD_LIBRARY_PATH: libDir,
      GST_PLUGIN_PATH_1_0: pluginDir,
      GST_PLUGIN_SYSTEM_PATH_1_0: pluginDir,
      GST_PLUGIN_SCANNER: path.join(binDir, 'gst-plugin-scanner'),
      GST_REGISTRY_1_0: path.join(userData, 'gstreamer-registry.bin'),
    };
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8')); } catch {}
    this.settings = Object.fromEntries(Object.keys(DEFAULTS).map(key => [key, saved[key] ?? DEFAULTS[key]]));
    if (!this.settings.capturesFolder) this.settings.capturesFolder = this.defaultCaptures;
    this.saveSettings({});
    this.uxplay = null;
    this.recording = null;
    this.recordingPath = '';
    this.recordingStarted = 0;
    this.captureRoot = path.join(userData, 'session-captures');
    fs.mkdirSync(this.captureRoot, { recursive: true });
    this.sessionPrefix = '';
    this.status = 'Stopped';
    this.connectedClient = '';
    this.streamResolution = '';
    this.logs = [];
  }

  log(message) {
    this.logs.push(`[${new Date().toLocaleTimeString()}] ${message}`);
    if (this.logs.length > 300) this.logs.splice(0, this.logs.length - 300);
  }

  findBin(name) {
    const bundled = path.join(this.runtimeDir, 'bin', name);
    try { fs.accessSync(bundled, fs.constants.X_OK); return bundled; } catch {}
    if (this.packaged) return null;
    for (const dir of this.env.PATH.split(':')) {
      const file = path.join(dir, name);
      try { fs.accessSync(file, fs.constants.X_OK); return file; } catch {}
    }
    return null;
  }

  capturesFolder() {
    const folder = this.settings.capturesFolder || this.defaultCaptures;
    fs.mkdirSync(folder, { recursive: true });
    return folder;
  }

  saveSettings(patch) {
    const allowed = Object.keys(DEFAULTS);
    for (const [key, value] of Object.entries(patch)) {
      if (allowed.includes(key)) this.settings[key] = value;
    }
    if (!String(this.settings.airPlayName || '').trim()) this.settings.airPlayName = DEFAULTS.airPlayName;
    this.capturesFolder();
    fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true });
    fs.writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2));
  }

  getState() {
    return {
      running: !!this.uxplay && this.uxplay.exitCode === null,
      status: this.uxplay ? this.status : 'Stopped',
      connectedClient: this.connectedClient, streamResolution: this.streamResolution,
      recording: !!this.recording,
      recordingElapsed: this.recording ? Math.floor((Date.now() - this.recordingStarted) / 1000) : 0,
      settings: this.settings, uxplayFound: !!this.findBin('uxplay'),
      gstMonitorFound: !!this.findBin('gst-device-monitor-1.0'),
      bundledRuntime: this.packaged,
      logs: this.logs.slice(-120),
    };
  }

  buildArgs() {
    const s = this.settings;
    const fps = [30, 60].includes(Number(s.fps)) ? Number(s.fps) : 60;
    const resolution = ['1280x720', '1920x1080', '2560x1440', '3840x2160'].includes(s.resolution) ? s.resolution : DEFAULTS.resolution;
    const args = ['-n', String(s.airPlayName).trim(), '-s', `${resolution}@${fps}`, '-fps', String(fps)];
    if (s.hideHostname) args.push('-nh');
    if (resolution === '3840x2160') args.push('-h265');
    if (s.lowLatencyMode) args.push('-vsync', 'no');
    if (['vtdec_hw', 'vtdec', 'avdec_h264'].includes(s.videoDecoder)) args.push('-vd', s.videoDecoder);
    if (['osxvideosink', 'glimagesink'].includes(s.videoSink)) args.push('-vs', s.videoSink);
    if (!s.audioEnabled) args.push('-as', '0');
    else {
      const device = String(s.audioOutputDeviceId || '');
      args.push('-as', device ? `osxaudiosink device=${device}` : 'osxaudiosink');
      args.push('-vol', String(Math.max(0, Math.min(1, Number(s.audioVolume) || 0)).toFixed(2)));
      args.push('-al', String(Math.max(0.05, Math.min(2, Number(s.audioLatencySeconds) || 0.1)).toFixed(2)));
    }
    if (FLIPS[s.videoFlipRotate]) args.push(...FLIPS[s.videoFlipRotate]);
    if (s.pinCode && /^\d{4}$/.test(String(s.pinCode))) args.push(`-pin${s.pinCode}`);
    if (this.sessionPrefix) args.push('-mp4', this.sessionPrefix);
    return args;
  }

  start() {
    const bin = this.findBin('uxplay');
    if (!bin) throw new Error(this.packaged ? 'Bundled UxPlay is missing. Reinstall AirPlay JM.' : 'UxPlay is missing. Build the bundled runtime first.');
    this.stop();
    this.sessionPrefix = path.join(this.captureRoot, `session-${Date.now()}-${process.pid}`);
    const args = this.buildArgs();
    this.status = 'Starting...';
    this.log(`[Engine] Launching ${bin} ${args.join(' ')}`);
    const proc = spawn(bin, args, { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.uxplay = proc;
    let pending = '';
    const receive = chunk => {
      pending += chunk.toString();
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) this.handleUxplayLine(line);
    };
    proc.stdout.on('data', receive);
    proc.stderr.on('data', receive);
    setTimeout(() => {
      if (this.uxplay === proc && proc.exitCode === null && this.status === 'Starting...') {
        this.status = 'Ready for AirPlay';
      }
    }, 1500).unref();
    proc.on('error', error => { this.log(`[Engine] ${error.message}`); if (this.uxplay === proc) this.stop(); });
    proc.on('close', code => {
      if (pending.trim()) this.handleUxplayLine(pending.trim());
      this.log(`[Engine] UxPlay exited (code ${code}).`);
      if (this.uxplay === proc) this.stop();
    });
  }

  handleUxplayLine(line) {
    if (!line.trim()) return;
    this.log(line.trim());
    const low = line.toLowerCase();
    if (low.includes('initialized server socket')) this.status = 'Ready for AirPlay';
    else if (low.includes('connection request from ')) {
      this.connectedClient = line.slice(low.indexOf('connection request from ') + 24).split('(')[0].trim();
      this.status = `Connected: ${this.connectedClient}`;
    } else if (low.includes('phone video stream:')) {
      this.streamResolution = line.split(':').pop().trim();
      this.status = `Streaming ${this.streamResolution}`;
    } else if (low.includes('phone connection ended') || low.includes('video_reset: type = rtp_shutdown') || low.includes('video_reset: type = nohold')) {
      this.connectedClient = '';
      this.streamResolution = '';
      this.status = 'Ready for AirPlay';
    }
  }

  stop() {
    if (this.uxplay && this.uxplay.exitCode === null) this.uxplay.kill('SIGTERM');
    this.uxplay = null;
    this.status = 'Stopped';
    this.connectedClient = '';
    this.streamResolution = '';
  }

  async screenshot() {
    if (!this.uxplay || this.uxplay.exitCode !== null) throw new Error('Start AirPlay mirroring before taking a phone screenshot.');
    const finder = this.findBin('find-phone-window');
    if (!finder) throw new Error('Phone window capture helper is missing. Reinstall AirPlay JM.');
    let windowId;
    try {
      const result = await execFileAsync(finder, [String(this.uxplay.pid)], { timeout: 3000 });
      windowId = result.stdout.trim();
    } catch (error) {
      throw new Error(error.stderr?.trim() || 'No mirrored phone window is visible. Start mirroring first.');
    }
    if (!/^\d+$/.test(windowId)) throw new Error('Could not identify the mirrored phone window.');
    const file = path.join(this.capturesFolder(), `Screenshot_${stamp()}.png`);
    try { await execFileAsync('/usr/sbin/screencapture', ['-x', '-l', windowId, file], { timeout: 10000 }); }
    catch (error) {
      throw new Error(error.stderr?.trim() || 'Phone window capture failed. Check Screen Recording permission.');
    }
    if (!fs.existsSync(file)) throw new Error('Phone window capture failed. Check Screen Recording permission.');
    this.log(`[Capture] Screenshot saved: ${path.basename(file)}`);
    return file;
  }

  startRecording() {
    if (this.recording) return this.recordingPath;
    if (!this.uxplay || this.uxplay.exitCode !== null) throw new Error('Start the AirPlay receiver before recording.');
    if (!this.streamResolution) throw new Error('Mirror your phone to AirPlay JM before starting a recording.');
    if (!this.settings.audioEnabled) throw new Error('Enable AirPlay Audio to record the phone’s audio.');
    const file = path.join(this.capturesFolder(), `Recording_${stamp()}.mp4`);
    const existing = new Set(this.sessionFiles());
    if (!this.uxplay.kill('SIGUSR1')) throw new Error('Could not start phone recording.');
    this.recording = { existing, prefix: this.sessionPrefix };
    this.recordingPath = file;
    this.recordingStarted = Date.now();
    this.log(`[Capture] Recording phone video and audio: ${path.basename(file)}`);
    return file;
  }

  async stopRecording() {
    const capture = this.recording;
    const file = this.recordingPath;
    if (!capture) throw new Error('No recording is running');
    if (this.uxplay?.exitCode === null) this.uxplay.kill('SIGUSR2');
    // UxPlay finalizes its fragmented MP4 after an EOS event (up to five seconds).
    await new Promise(resolve => setTimeout(resolve, 5500));
    try {
      const deadline = Date.now() + 5000;
      let source;
      do {
        source = this.sessionFiles(capture.prefix).find(item => !capture.existing.has(item) && fs.statSync(item).size > 0);
        if (source) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      } while (Date.now() < deadline);
      if (!source) throw new Error('No mirrored phone video was received while recording.');
      try { fs.renameSync(source, file); }
      catch (error) {
        if (error.code !== 'EXDEV') throw error;
        fs.copyFileSync(source, file);
        fs.unlinkSync(source);
      }
      this.log(`[Capture] Phone recording saved: ${path.basename(file)}`);
      return file;
    } finally {
      this.recording = null;
    }
  }

  sessionFiles(prefix = this.sessionPrefix) {
    if (!prefix) return [];
    const directory = path.dirname(prefix);
    const stem = `${path.basename(prefix)}.`;
    return fs.readdirSync(directory)
      .filter(name => name.startsWith(stem) && name.endsWith('.mp4'))
      .map(name => path.join(directory, name))
      .sort((a, b) => fs.statSync(b).birthtimeMs - fs.statSync(a).birthtimeMs);
  }

  async listDevices() {
    const audioOutputs = [{ id: '', name: 'System Default Output' }];
    const monitor = this.findBin('gst-device-monitor-1.0');
    if (monitor) {
      try {
        const { stdout } = await execFileAsync(monitor, ['Audio/Sink'], { env: this.env, timeout: 5000 });
        for (const block of stdout.split('Device found:').slice(1)) {
          const name = /name\s*:\s*(.+)/.exec(block)?.[1]?.trim();
          const id = /osxaudiosink\s+device=([^\s\n]+)/.exec(block)?.[1] || /device-id\s*=\s*([^\s\n]+)/.exec(block)?.[1];
          if (name && id && !audioOutputs.some(item => item.id === id)) audioOutputs.push({ id, name: `${name} (ID ${id})` });
        }
      } catch (error) { this.log(`[Audio] Device scan failed: ${error.message}`); }
    }
    return { audioOutputs };
  }

}

function stamp() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}-${String(d.getMinutes()).padStart(2, '0')}-${String(d.getSeconds()).padStart(2, '0')}`;
}

module.exports = { AirPlayController };
