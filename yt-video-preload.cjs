// Preload for the floating YouTube video window: receives JPEG frames of the deck's player.
const {contextBridge, ipcRenderer} = require('electron')
contextBridge.exposeInMainWorld('pinkieVideo', {
  onFrame: callback => { ipcRenderer.on('yt-frame', (_event, bytes) => callback(bytes)) },
  onClear: callback => { ipcRenderer.on('yt-frame-clear', () => callback()) }
})
