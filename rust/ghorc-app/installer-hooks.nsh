; The Tauri template installs for the current user into %LOCALAPPDATA%\<name>; the plan puts the
; window into %LOCALAPPDATA%\Programs\<name>. A directory chosen by the owner stays as chosen.
; The template itself sets the AppUserModelID on the Start menu shortcut and removes the Run value.
!macro NSIS_HOOK_PREINSTALL
  ${If} $INSTDIR == "$LOCALAPPDATA\${PRODUCTNAME}"
    ; SetOutPath has made the default directory: leave it, and remove it while it is empty.
    SetOutPath $TEMP
    RMDir $INSTDIR
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCTNAME}"
    SetOutPath $INSTDIR
  ${EndIf}
!macroend
