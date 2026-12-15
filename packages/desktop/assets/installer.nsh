; The NSIS hooks of every Memex desktop app:
; 1. Default per-user install folder with zero spaces: %LOCALAPPDATA%\Memex\Programs\<Folder>\
;    (unless upgrading an existing install in HKCU or overridden with /D=).
; 2. Shared services hooks (when resources\services\services.json is bundled):
;    - Install: copies the services into %LOCALAPPDATA%\Memex\Services (or MEMEX_SERVICES_DIR)
;      and registers this app as a client. A failure never blocks installation.
;    - Uninstall: removes this app as a client (except during --updated). Only the services folder
;      is touched, never ~/Memex or the pack store.

!macro customInit
  ${if} $perUserInstallationFolder == ""
    !insertmacro GetDParameter $R0
    ${If} $R0 == ""
      !ifdef MEMEX_INSTALL_FOLDER
        StrCpy $INSTDIR "$LOCALAPPDATA\Memex\Programs\${MEMEX_INSTALL_FOLDER}"
      !else
        StrCpy $INSTDIR "$LOCALAPPDATA\Memex\Programs\${APP_FILENAME}"
      !endif
    ${EndIf}
  ${endIf}
!macroend

!macro customInstall
  ${if} ${FileExists} "$INSTDIR\resources\services\services.json"
    DetailPrint "Installing the shared Memex services..."
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --memex-services=install' $0
    ${if} $0 != 0
      DetailPrint "The shared Memex services were not installed (exit code $0); the app installs them at its next start."
    ${endIf}
  ${endIf}
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ${if} ${FileExists} "$INSTDIR\resources\services\services.json"
      DetailPrint "Removing this app from the shared Memex services..."
      ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --memex-services=uninstall' $0
      ${if} $0 != 0
        DetailPrint "The shared Memex services could not be updated (exit code $0)."
      ${endIf}
    ${endIf}
  ${endIf}
!macroend
