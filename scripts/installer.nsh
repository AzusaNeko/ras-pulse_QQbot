; electron-builder 26.15.3, assisted offline NSIS. Keep the generated install
; and signed-uninstall wrappers, including the original elevation and UI flow.
!ifndef BUILD_UNINSTALLER
  Var profileRoot
  Var statusCode
  !macro customInit
    SetShellVarContext current
    StrCpy $profileRoot "$APPDATA"
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
    ; Old electron-updater clients don't include /S.
    ${If} ${isUpdated}
      SetSilent silent
    ${EndIf}
    ; Handle silent machine upgrades here. The stock error branch after
    ; UAC_RunElevated has an unconditional MessageBox with no /SD.
    ${If} ${Silent}
    ${AndIf} $hasPerMachineInstallation == "1"
    ${AndIfNot} ${UAC_IsAdmin}
      !insertmacro UAC_RunElevated
      ${If} $0 == 0
      ${AndIf} $1 == 1
        SetErrorLevel $2
        Quit
      ${EndIf}
      StrCpy $statusCode 27
      Call stopSetup
    ${EndIf}
    ; The stock installSection skips CHECK_APP_RUNNING for UAC inner processes
    ; and unconditionally executes the old uninstaller (including its kill by
    ; image name/path prefix). Select project-local replacements for just the
    ; two remaining relative includes in installer.nsi. No node_modules edits.
    !cd "${PROJECT_DIR}\scripts\nsis"
  !macroend

  !macro customInstallMode
    ; Default to the previously installed scope, including the UAC handoff.
    ${If} $perMachineInstallationFolder != ""
      StrCpy $isForceMachineInstall 1
    ${ElseIf} $perUserInstallationFolder != ""
      StrCpy $isForceCurrentInstall 1
    ${EndIf}
  !macroend

  ; Fail the build if a template change bypasses our guarded install section.
  !macro customInstall
    !error "Review the updated electron-builder NSIS templates before building"
  !macroend
!endif

; Probe one exact image without truncation. Leave -1 in $0 on failure.
!macro probeAppImage
  System::Call 'kernel32::CreateFileW(w "$INSTDIR\${APP_EXECUTABLE_FILENAME}", i 0x40000000, i 0, p 0, i 3, i 0, p 0) p.r0'
  ${If} $0 != -1
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
!macroend

; The new uninstaller must never fall back to a process-name kill, either.
!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    unRetryClose:
    IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 unClosed
    !insertmacro probeAppImage
    ${If} $0 == -1
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "请右键任务栏托盘中的 Mercari Pulse 图标，选择「退出」。点 × 只会隐藏窗口。若已退出，请检查目录权限和文件占用后重试。" /SD IDCANCEL IDRETRY unRetryClose
      SetErrorLevel 32
      Quit
    ${EndIf}
    unClosed:
  !else
    !error "Unsafe fallback to stock installSection.nsh"
  !endif
!macroend
