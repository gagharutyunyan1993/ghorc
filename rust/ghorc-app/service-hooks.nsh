; The service of this directory, before its files are replaced or removed (docs/v2/update.md): drain,
; remove its tasks with the program that is there, wait until its exe is free. `uninstall` refuses while
; attempts are in flight: then nothing is stopped or changed, the drained service only takes no new ones.
; Kept apart from installer-hooks.nsh: a test builds an installer of its own around this macro, with
; its own task names (rust/ghorc/tests/installer.rs).
!include LogicLib.nsh
!ifndef GHORC_SERVICE_PREFIX
  !define GHORC_SERVICE_PREFIX "ghorc"
!endif

!macro GHORC_STOP_SERVICE
  ${If} ${FileExists} "$INSTDIR\ghorc.exe"
    ; Without a service both say so and do nothing.
    nsExec::Exec '"$INSTDIR\ghorc.exe" drain'
    Pop $R8
    nsExec::ExecToStack '"$INSTDIR\ghorc.exe" uninstall --prefix ${GHORC_SERVICE_PREFIX}'
    Pop $R8
    Pop $R7
    ${If} $R8 != 0
      MessageBox MB_OK|MB_ICONSTOP "The ghorc service cannot be stopped, nothing was changed:$\r$\n$R7$\r$\nIt takes no new attempts now. Run this again when the running ones have ended." /SD IDOK
      SetErrorLevel 3
      Abort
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
      MessageBox MB_OK|MB_ICONSTOP "ghorcd.exe is still running: run `ghorc drain`, wait until it ends, run this again." /SD IDOK
      SetErrorLevel 4
      Abort
    ${EndIf}
  ${EndIf}
!macroend
