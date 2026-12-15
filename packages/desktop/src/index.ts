/**
 * @tjalve/memex-desktop: the Electron main process of every Memex app. Import it in the app's main module only;
 * the server uses @tjalve/memex-desktop/server, and packing uses @tjalve/memex-desktop/build.
 */
export { startDesktopApp } from "./shell.js";
export type { DesktopAppOptions, DesktopShell, ShellContext, ShellEvent } from "./shell.js";
export type { ExecServerSpec, NodeServerSpec, RunningServer, ServerSpec } from "./spawn.js";
export type { ShellPaths } from "./home.js";
export { assertOutsideInstall, isInsideDirectory, packagedInstallDirectory } from "./home.js";
export { cookieName, isLaunchToken, isRemoteToken, remoteTokenCookieDetails, tokenCookieDetails } from "./cookie.js";
export {
  READY_PREFIX,
  createReadyLineReader,
  formatReadyLine,
  isAllowedAppUrl,
  isAllowedExternalUrl,
  isAllowedRemoteAppUrl,
  parseReadyLine,
  parseRemoteGatewayUrl,
} from "./ready-line.js";
export type { ParsedRemoteGatewayUrl, ReadyAnnouncement, ReadyLineReader } from "./ready-line.js";
export { ABOUT_URL, CRASH_URL, RECONNECT_RETRY_MS, RECONNECT_URL, SHELL_SCHEME, aboutPageHtml, crashPageHtml, parseNotices, reconnectPageHtml } from "./pages.js";
export type { AboutInfo, CrashInfo, NoticeComponent, NoticesFile, ReconnectInfo } from "./pages.js";
export {
  DEFAULT_REMOTE_TIMEOUT_MS,
  REMOTE_CONNECTION_FORMAT,
  RemoteConnectionController,
  certificateFingerprintSha256,
  emptyRemoteConnection,
  normalizeCertPin,
  parseRemoteConnection,
  probeRemoteGateway,
  readRemoteConnection,
  remoteConnectionFilePath,
  sealRemoteToken,
  switchConnectionMode,
  unsealRemoteToken,
  verifyCertificatePin,
  writeRemoteConnection,
} from "./remote.js";
export type {
  ConnectionMode,
  ProbeRemoteOptions,
  RemoteConnectionRecord,
  RemoteGatewayConfig,
  RemoteProbeFailureCode,
  RemoteProbeResult,
  RemoteSessionCallbacks,
} from "./remote.js";
export { MDNS_MULTICAST_ADDRESS, MDNS_PORT, MDNS_SERVICE_TYPE, buildMdnsPtrQuery, createMdnsBrowser, parseMdnsResponse } from "./mdns.js";
export type { DiscoveredGatewayPeer, MdnsBrowser, MdnsBrowserOptions, MdnsSocketLike } from "./mdns.js";
export { FOLDER_PICKER_CHANNEL, handlePickFolderRequest } from "./folder-picker.js";
export type { FolderDialogOptions, FolderDialogResult, FolderPickerContext, FolderPickerRequest } from "./folder-picker.js";
export { installedCliShim } from "./cli-shim.js";
export { UPDATES_ENV, UpdateController, channelOfVersion, parseUpdateFeed, readUpdateSettings, updateSupport, writeUpdateSettings } from "./updates.js";
export type { UpdateChannel, UpdateFeed, UpdateSettings, UpdateState, UpdaterLike } from "./updates.js";
