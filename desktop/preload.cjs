// 처음 실행 안내 화면(setup.html)용 다리. 관제실 화면(서버)에는 창 앞으로 가져오기 하나만 내준다(맥 알림을 눌렀을 때).
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('hl', {
    status: () => ipcRenderer.invoke('hl:status'),
    install: () => ipcRenderer.invoke('hl:install'),
    tailscale: () => ipcRenderer.invoke('hl:tailscale'),
    open: () => ipcRenderer.invoke('hl:open'),
    link: (url) => ipcRenderer.invoke('hl:link', url),
    copy: (text) => ipcRenderer.invoke('hl:copy', text),
    installCLT: () => ipcRenderer.invoke('hl:installCLT'),
    setLang: (lang) => ipcRenderer.invoke('hl:setLang', lang),
    binaries: () => ipcRenderer.invoke('hl:binaries'),
    binariesRetry: (name) => ipcRenderer.invoke('hl:binariesRetry', name),
    // 떠 있는 창이 서버에 못 붙었을 때 안내 화면(pop-error.html)
    popRetry: () => ipcRenderer.invoke('hl:popRetry'),
    popClose: () => ipcRenderer.invoke('hl:popClose'),
  });
}

if (location.protocol === 'http:' && location.hostname === '127.0.0.1') {
  contextBridge.exposeInMainWorld('hlDesktop', {
    focus: () => ipcRenderer.invoke('hl:focus'),
    // 떠 있는 창(독립 OS 창): 터미널 띄우기 · 실행 패널(창 하나에 탭)
    popTerm: (id, name) => ipcRenderer.invoke('hl:popTerm', id, name),
    popRun: (runId, name) => ipcRenderer.invoke('hl:popRun', runId, name),
    popReady: () => ipcRenderer.invoke('hl:popReady'),
    popClose: () => ipcRenderer.invoke('hl:popClose'),
    popCloseKey: (key) => ipcRenderer.invoke('hl:popCloseKey', key),
    popDock: (hash) => ipcRenderer.invoke('hl:popDock', hash),
    popTop: (on) => ipcRenderer.invoke('hl:popTop', on),
    popState: () => ipcRenderer.invoke('hl:popState'),
    popShrink: (small) => ipcRenderer.invoke('hl:popShrink', small),
    popReopen: (on) => ipcRenderer.invoke('hl:popReopen', on),
    onPops: (cb) => { const f = (_e, keys) => cb(keys); ipcRenderer.on('hl:pops', f); return () => ipcRenderer.removeListener('hl:pops', f); },
    onRun: (cb) => { const f = (_e, run) => cb(run); ipcRenderer.on('hl:addRun', f); return () => ipcRenderer.removeListener('hl:addRun', f); },
    onPopFallback: (cb) => { const f = (_e, key) => cb(key); ipcRenderer.on('hl:popFallback', f); return () => ipcRenderer.removeListener('hl:popFallback', f); },
  });
}
