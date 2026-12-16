// The preload of every window the Memex desktop shell opens.
// 1. On memex-shell://app/ pages (starting, crash, reconnect, About), exposes narrow shell actions.
// 2. On the local app's own loopback origin (http://127.0.0.1:<port>), exposes only the native folder chooser.
// No Node.js or arbitrary Electron APIs are ever exposed, and the main process re-verifies the sender origin.
const { contextBridge, ipcRenderer } = require("electron");

if (location.protocol === "memex-shell:") {
  contextBridge.exposeInMainWorld(
    "memexShell",
    Object.freeze({
      restart: () => ipcRenderer.invoke("memex-shell:restart"),
      quit: () => ipcRenderer.invoke("memex-shell:quit"),
      openNotices: () => ipcRenderer.invoke("memex-shell:open-notices"),
      retryRemote: () => ipcRenderer.invoke("memex-shell:retry-remote"),
      changeConnection: () => ipcRenderer.invoke("memex-shell:change-connection"),
      useLocalLibrary: () => ipcRenderer.invoke("memex-shell:use-local-library"),
      tryAgain: () => ipcRenderer.invoke("memex-shell:try-again"),
      chooseDataFolder: () => ipcRenderer.invoke("memex-shell:choose-data-folder"),
      resetDataFolder: () => ipcRenderer.invoke("memex-shell:reset-data-folder"),
    }),
  );
} else if (location.protocol === "http:" && location.hostname === "127.0.0.1") {
  contextBridge.exposeInMainWorld(
    "memexDesktop",
    Object.freeze({
      pickFolder: (options) => {
        const title = options && typeof options.title === "string" ? options.title.slice(0, 120) : undefined;
        return ipcRenderer.invoke("memex-desktop:pick-folder", title ? { title } : {});
      },
    }),
  );
}
