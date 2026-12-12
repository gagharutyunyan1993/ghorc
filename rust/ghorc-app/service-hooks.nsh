; The service of this directory, before its files are replaced or removed (docs/v2/update.md):
; `uninstall` of the program that is there drains it and removes its tasks, on the pipe those tasks
; name; then wait until its exe is free. With attempts in flight, or a service that does not answer,
; it refuses and nothing is stopped or changed.
; Kept apart from installer-hooks.nsh: a test builds an installer of its own around this macro, with
; its own task names (rust/ghorc/tests/installer.rs).
!include LogicLib.nsh
!ifndef GHORC_SERVICE_PREFIX
  !define GHORC_SERVICE_PREFIX "ghorc"
!endif

; A silent run shows no box: the reason goes to the console it was started from, where the template
; has the macro for that; the exit code says which of the two it was.
!macro GHORC_REFUSE code message
  !ifmacrodef WriteErrorToConsole
    ${If} ${Silent}
      !insertmacro WriteErrorToConsole "${message}$\r$\n"
    ${EndIf}
  !endif
  MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
  SetErrorLevel ${code}
  Abort
!macroend

!macro GHORC_STOP_SERVICE
  ${If} ${FileExists} "$INSTDIR\ghorc.exe"
    ; Without a service it says so and does nothing.
    nsExec::ExecToStack '"$INSTDIR\ghorc.exe" uninstall --prefix ${GHORC_SERVICE_PREFIX}'
    Pop $R8
    Pop $R7
    ${If} $R8 != 0
      !insertmacro GHORC_REFUSE 3 "The ghorc service was not stopped, no file was changed:$\r$\n$R7$\r$\nRun this again when its attempts have ended."
    ${EndIf}
  ${EndIf}
  ; The process leaves a moment after its task: wait up to 20 s for the file to be writable.
  ${If} ${FileExists} "$INSTDIR\ghorcd.exe"
    ${For} $R9 1 40
      ClearErrors
      FileOpen $R8 "$INSTDIR\ghorcd.exe" a
      ${IfNot} ${Errors}
        FileClose $R8
        ${ExitFor}
      ${EndIf}
      Sleep 500
    ${Next}
    ${If} $R9 > 40
      !insertmacro GHORC_REFUSE 4 "ghorcd.exe is still running: run `ghorc drain`, wait until it ends, run this again. The service tasks are already removed: after the update run `ghorc install`."
    ${EndIf}
  ${EndIf}
!macroend
