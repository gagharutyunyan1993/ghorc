; Hooks of the Tauri NSIS template (tauri-bundler 2.x, installer.nsi): where the window goes and what an
; uninstall leaves. Names are spelled out, because this file is included before the defines of the
; template: ghorc-app is `mainBinaryName` and the `Run` value, ghorc is `productName` and the publisher,
; dev.ghorc.desktop is `identifier`.
; The template itself sets the AppUserModelID on the Start menu shortcut.
!include LogicLib.nsh
!include "${__FILEDIR__}\service-hooks.nsh"

; The service runs with the highest rights and only from a folder that administrators alone write, so
; the installer is for all users (tauri.conf.json `perMachine`) and the directory is fixed: a choice of
; the owner is put back (`ghorc install` refuses a program outside Program Files anyway).
!macro GHORC_DIR
  StrCpy $INSTDIR "$PROGRAMFILES64\ghorc"
!macroend

; The window is started by the task `ghorc-window` of `ghorc install`, not by the `Run` entry of an
; older version: the entry goes.
!macro GHORC_NO_RUN
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ghorc-app"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "ghorc-app"
!macroend

; Everything of the window that is ours. What Windows keeps of its toasts is not: Notifications\Settings
; and PushNotifications\Backup stay.
!macro GHORC_FORGET
  !insertmacro GHORC_NO_RUN
  DeleteRegValue HKCU "Software\ghorc\ghorc" ""
  DeleteRegValue HKCU "Software\ghorc\ghorc" "Installer Language"
  DeleteRegKey /ifempty HKCU "Software\ghorc\ghorc"
  ; Left by the builds that were named ghorc-app.
  DeleteRegValue HKCU "Software\ghorc\ghorc-app" ""
  DeleteRegKey /ifempty HKCU "Software\ghorc\ghorc-app"
  DeleteRegKey /ifempty HKCU "Software\ghorc"
  ; The profile of the window of an older version, of the account that runs this: in the context of
  ; all users these names mean ProgramData, where the state of the service is.
  SetShellVarContext current
  ; The WebView2 processes leave a moment after the window: try for 10 s.
  ${For} $R9 1 20
    RMDir /r "$LOCALAPPDATA\dev.ghorc.desktop"
    ${IfNot} ${FileExists} "$LOCALAPPDATA\dev.ghorc.desktop\*.*"
      ${ExitFor}
    ${EndIf}
    Sleep 500
  ${Next}
  RMDir /r "$APPDATA\dev.ghorc.desktop"
  SetShellVarContext all
!macroend

; Before the pages, so that the directory page shows where the files really go.
!define MUI_CUSTOMFUNCTION_GUIINIT GhorcGuiInit
Var GhorcInstalled

Function GhorcGuiInit
  !insertmacro GHORC_DIR
  ${If} ${FileExists} "$INSTDIR\ghorc-app.exe"
    StrCpy $GhorcInstalled $INSTDIR
  ${EndIf}
FunctionEnd

; "Uninstall" on the maintenance page runs the old uninstaller in place, as a reinstall does: when the
; installer closes without having put the window back, it was a removal. An update into another directory
; also leaves the old one empty: the window is then in $INSTDIR, and that is no removal.
Function .onGUIEnd
  ${If} $GhorcInstalled != ""
  ${AndIfNot} ${FileExists} "$GhorcInstalled\ghorc-app.exe"
  ${AndIfNot} ${FileExists} "$INSTDIR\ghorc-app.exe"
    !insertmacro GHORC_FORGET
  ${EndIf}
FunctionEnd

; A silent install has no pages and no GhorcGuiInit: the same here.
!macro NSIS_HOOK_PREINSTALL
  ${If} $INSTDIR != "$PROGRAMFILES64\ghorc"
    ; SetOutPath has made the default directory: leave it, and remove it only while it is empty.
    SetOutPath $TEMP
    RMDir $INSTDIR
    !insertmacro GHORC_DIR
    SetOutPath $INSTDIR
  ${EndIf}
  !insertmacro GHORC_STOP_SERVICE
!macroend

; A removal takes the tasks of the service with it, and refuses with attempts in flight.
!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro GHORC_STOP_SERVICE
!macroend

; Nothing is read out of HKCU or the profile to decide what an elevated installer removes: what the
; builds named ghorc-app left there stays until their own uninstaller is run.
!macro NSIS_HOOK_POSTINSTALL
  !insertmacro GHORC_NO_RUN
!macroend

; An update (`/UPDATE`) keeps everything. So does an uninstaller run from its own directory (`_?=`): that
; is the "uninstall before installing" step of an interactive update. A removal from Windows runs a copy
; of the uninstaller out of %TEMP%.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIf} $EXEDIR != $INSTDIR
    !insertmacro GHORC_FORGET
  ${EndIf}
!macroend
