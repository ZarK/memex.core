; The NSIS hooks of every Memex desktop app:
; 1. Per-user installation without an "Anyone who uses this computer / Only for me" page,
;    defaulting to the zero-space folder %LOCALAPPDATA%\Memex\Programs\<Folder>\
;    (unless upgrading an existing install in HKCU or overridden with /D=), while keeping
;    that folder intact across the directory page and instFilesPre.
; 2. Graceful recovery when a stale HKCU UninstallString points to an uninstaller whose
;    folder was already deleted from disk.
; 3. Shared services hooks (when resources\services\services.json is bundled):
;    - Install: copies the services into %LOCALAPPDATA%\Memex\Services (or MEMEX_SERVICES_DIR)
;      and registers this app as a client. A failure never blocks installation.
;    - Uninstall: removes this app as a client (except during --updated). Only the services folder
;      is touched, never ~/Memex or the pack store.

!macro memexApplyDefaultInstDir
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

!macro customInit
  !insertmacro memexApplyDefaultInstDir
!macroend

!macro customInstallMode
  !ifndef BUILD_UNINSTALLER
    StrCpy $hasPerMachineInstallation "0"
    StrCpy $hasPerUserInstallation "1"
    !insertmacro setInstallModePerUser
    !insertmacro memexApplyDefaultInstDir
    Abort
  !else
    StrCpy $isForceCurrentInstall "1"
  !endif
!macroend

!macro customPageAfterChangeDir
  !ifdef allowToChangeInstallationDirectory
    Function memexInstFilesPre
      !ifdef MEMEX_INSTALL_FOLDER
        StrLen $1 "\${MEMEX_INSTALL_FOLDER}"
        StrCpy $0 $INSTDIR "" -$1
        StrLen $2 "\${MEMEX_INSTALL_FOLDER}\"
        StrCpy $3 $INSTDIR "" -$2
        ${If} $0 != "\${MEMEX_INSTALL_FOLDER}"
        ${AndIf} $3 != "\${MEMEX_INSTALL_FOLDER}\"
          Call instFilesPre
        ${EndIf}
      !else
        Call instFilesPre
      !endif
    FunctionEnd

    !ifdef MUI_PAGE_CUSTOMFUNCTION_PRE
      !undef MUI_PAGE_CUSTOMFUNCTION_PRE
    !endif
    !define MUI_PAGE_CUSTOMFUNCTION_PRE memexInstFilesPre
  !endif
!macroend

!macro customUnInstallCheck
  Push $R1
  Push $R2
  StrCpy $R2 0
  IfErrors 0 +2
    StrCpy $R2 1
  ReadRegStr $R1 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${If} $R1 == ""
      ReadRegStr $R1 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${EndIf}
  !endif
  ${If} $R1 != ""
    !insertmacro GetInQuotes $R1 "$R1"
  ${EndIf}
  ClearErrors
  ${If} $R1 != ""
  ${AndIfNot} ${FileExists} "$R1"
    DetailPrint "Previous uninstaller at $R1 is already gone; continuing clean install."
  ${ElseIf} $R2 == 1
    DetailPrint "Uninstall was not successful. Not able to launch uninstaller!"
  ${ElseIf} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    DetailPrint "Uninstall was not successful. Uninstaller error code: $R0."
    Pop $R2
    Pop $R1
    SetErrorLevel 2
    Quit
  ${EndIf}
  Pop $R2
  Pop $R1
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
