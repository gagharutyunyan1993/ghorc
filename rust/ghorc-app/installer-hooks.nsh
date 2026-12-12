; Hooks of the Tauri NSIS template (tauri-bundler 2.x, installer.nsi): where the window goes and what an
; uninstall leaves. Names are spelled out, because this file is included before the defines of the
; template: ghorc-app is `mainBinaryName` and the `Run` value, ghorc is `productName` and the publisher,
; dev.ghorc.desktop is `identifier`.
; The template itself sets the AppUserModelID on the Start menu shortcut.
!include LogicLib.nsh

; The template installs into %LOCALAPPDATA%\<productName>, and that is the data directory of the service
; (GHORC_HOME). The window goes to %LOCALAPPDATA%\Programs\ghorc-app; a directory chosen by the owner
; stays as chosen.
!macro GHORC_DIR
  ${If} $INSTDIR == "$LOCALAPPDATA\ghorc"
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\ghorc-app"
  ${EndIf}
!macroend

; Everything of the window that is ours. What Windows keeps of its toasts is not: Notifications\Settings
; and PushNotifications\Backup stay.
!macro GHORC_FORGET
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ghorc-app"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "ghorc-app"
  DeleteRegValue HKCU "Software\ghorc\ghorc" ""
  DeleteRegValue HKCU "Software\ghorc\ghorc" "Installer Language"
  DeleteRegKey /ifempty HKCU "Software\ghorc\ghorc"
  ; Left by the builds that were named ghorc-app.
  DeleteRegValue HKCU "Software\ghorc\ghorc-app" ""
  DeleteRegKey /ifempty HKCU "Software\ghorc\ghorc-app"
  DeleteRegKey /ifempty HKCU "Software\ghorc"
  ; The WebView2 processes leave a moment after the window: try for 10 s.
  ${For} $R9 1 20
    RMDir /r "$LOCALAPPDATA\dev.ghorc.desktop"
    ${IfNot} ${FileExists} "$LOCALAPPDATA\dev.ghorc.desktop\*.*"
      ${ExitFor}
    ${EndIf}
    Sleep 500
  ${Next}
  RMDir /r "$APPDATA\dev.ghorc.desktop"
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
; installer closes without having put the window back, it was a removal.
Function .onGUIEnd
  ${If} $GhorcInstalled != ""
  ${AndIfNot} ${FileExists} "$GhorcInstalled\ghorc-app.exe"
    !insertmacro GHORC_FORGET
  ${EndIf}
FunctionEnd

; A silent install has no pages and no GhorcGuiInit: the same here.
!macro NSIS_HOOK_PREINSTALL
  ${If} $INSTDIR == "$LOCALAPPDATA\ghorc"
    ; SetOutPath has made the default directory: leave it, and remove it only while it is empty.
    SetOutPath $TEMP
    RMDir $INSTDIR
    !insertmacro GHORC_DIR
    SetOutPath $INSTDIR
  ${EndIf}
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
