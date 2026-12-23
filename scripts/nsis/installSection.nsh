; Same link, registration, cache and launch macros as the assisted installer.
; Extract away from the live installation. Never call an older uninstaller.
!include "installer.nsh"
InitPluginsDir
StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
Call verifyInstallLocation
!insertmacro setLinkVars
Var /GLOBAL keepShortcuts
StrCpy $keepShortcuts "false"
${If} ${isUpdated}
  ReadRegStr $keepShortcuts SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" KeepShortcuts
${EndIf}

!include "deploy.nsh"

SetShellVarContext current
${StdUtils.GetParentPath} $R5 "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
CreateDirectory "$R5"
CopyFiles /SILENT "$EXEPATH" "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
${If} $installMode == "all"
  SetShellVarContext all
${EndIf}
SetOutPath "$INSTDIR"
!insertmacro registryAddInstallInfo
!insertmacro addStartMenuLink $keepShortcuts
!insertmacro addDesktopLink $keepShortcuts
${If} ${FileExists} "$newStartMenuLink"
  StrCpy $launchLink "$newStartMenuLink"
${Else}
  StrCpy $launchLink "$appExe"
${EndIf}
${If} ${isForceRun}
${AndIf} ${Silent}
  HideWindow
  !insertmacro StartApp
${EndIf}
