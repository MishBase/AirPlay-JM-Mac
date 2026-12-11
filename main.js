const path = require('node:path');
const { app, BrowserWindow, ipcMain, shell, clipboard, nativeImage } = require('electron');
const { AirPlayController } = require('./controller');

if (process.platform !== 'darwin') {
  app.whenReady().then(() => app.quit());
} else {
  let window;
  let controller;

  async function request(route, body = {}) {
    try {
      let result;
      switch (route) {
        case '/api/state': result = controller.getState(); break;
        case '/api/devices': result = await controller.listDevices(); break;
        case '/api/settings': {
          const { _restart, ...settings } = body;
          controller.saveSettings(settings);
          if (_restart) {
            if (controller.recording) await controller.stopRecording();
            controller.start();
          }
          result = { ok: true, state: controller.getState() };
          break;
        }
        case '/api/server/start':
        case '/api/server/restart':
          if (controller.recording) await controller.stopRecording();
          controller.start();
          result = { ok: true, state: controller.getState() };
          break;
        case '/api/server/stop':
          if (controller.recording) await controller.stopRecording();
          controller.stop();
          result = { ok: true, state: controller.getState() };
          break;
        case '/api/screenshot': {
          const filePath = await controller.screenshot();
          clipboard.writeImage(nativeImage.createFromPath(filePath));
          result = { ok: true, path: filePath, fileName: path.basename(filePath) };
          break;
        }
        case '/api/record/start':
          result = { ok: true, path: controller.startRecording() };
          break;
        case '/api/record/stop': {
          const filePath = await controller.stopRecording();
          result = { ok: true, path: filePath, fileName: path.basename(filePath) };
          break;
        }
        case '/api/captures/open': {
          const error = await shell.openPath(controller.capturesFolder());
          if (error) throw new Error(error);
          result = { ok: true };
          break;
        }
        default: throw new Error('Unknown action');
      }
      return result;
    } catch (error) {
      controller.log(`[ERROR] ${error.message}`);
      return { ok: false, error: error.message };
    }
  }

  app.whenReady().then(() => {
    controller = new AirPlayController(app.getPath('userData'), app.isPackaged
      ? path.join(process.resourcesPath, 'runtime')
      : path.join(__dirname, 'vendor', process.arch), app.isPackaged);
    ipcMain.handle('airplay:request', (_event, route, body) => request(route, body));
    window = new BrowserWindow({
      width: 1180, height: 760, minWidth: 900, minHeight: 560,
      title: 'AirPlay JM', backgroundColor: '#0B1120',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    });
    window.loadFile(path.join(__dirname, 'ui', 'index.html'));
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    if (controller.findBin('uxplay')) controller.start();
    else controller.log('[WARNING] Bundled UxPlay runtime not found. Reinstall AirPlay JM.');
  });

  let finishing = false;
  app.on('before-quit', event => {
    if (finishing || !controller) return;
    event.preventDefault();
    finishing = true;
    (async () => {
      if (controller.recording) {
        try { await controller.stopRecording(); } catch (error) { controller.log(`[Capture] ${error.message}`); }
      }
      controller.stop();
      app.quit();
    })();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('activate', () => { if (window && !window.isDestroyed()) window.show(); });
}
