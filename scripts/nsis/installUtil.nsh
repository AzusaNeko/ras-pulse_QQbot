; Loaded by the installer only. Keep the app's data in the original user's
; roaming profile even when the assisted installer selects all users.
Var previousVersion
Var upgradeMode
Var failure
Var payloadSize

Function verifyInstallLocation
  SetShellVarContext current
  StrCpy $profileRoot "$APPDATA"
  ${If} ${UAC_IsInnerInstance}
    !insertmacro UAC_AsUser_GetGlobal $0 $profileRoot
    StrCmp $0 "$profileRoot" 0 mismatch
  ${EndIf}
  ${If} $installMode == "all"
    SetShellVarContext all
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $1 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${Else}
    ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $1 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${EndIf}
  StrCmp $0 "" 0 mismatch
  StrCmp $1 "" 0 mismatch

  ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ReadRegStr $1 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ReadRegStr $previousVersion SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayVersion
  ${If} $0 == ""
    StrCmp $1 "" 0 mismatch
    StrCmp $previousVersion "" 0 mismatch
    ${If} ${isUpdated}
      Goto mismatch
    ${EndIf}
    StrCpy $upgradeMode "New"
    Return
  ${EndIf}

  StrCmp $0 "$INSTDIR" 0 mismatch
  StrCmp $previousVersion "" mismatch
  ${If} $installMode == "all"
    StrCmp $1 '"$INSTDIR\${UNINSTALL_FILENAME}" /allusers' 0 mismatch
  ${Else}
    StrCmp $1 '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser' 0 mismatch
  ${EndIf}
  ClearErrors
  GetDLLVersion "$appExe" $2 $3
  IfErrors mismatch
  StrCpy $upgradeMode "Upgrade"
  Return
  mismatch:
    StrCpy $statusCode 20
    Call stopSetup
FunctionEnd

Function stopSetup
  StrCpy $failure "安装检查未能运行。请检查 Windows PowerShell、磁盘空间和目录权限。"
  ${If} $statusCode == 20
    StrCpy $failure "无法确认旧安装。请使用原 Windows 账户、安装范围和原目录，并检查是否同时安装了两个版本。首次安装请选择空文件夹。"
  ${ElseIf} $statusCode == 21
    StrCpy $failure "旧版仍在运行或程序文件被占用。请在任务栏右侧展开隐藏图标，右键 Mercari Pulse 并选择「退出」。点 × 只会隐藏窗口。等待几秒后重试。"
  ${ElseIf} $statusCode == 22
    StrCpy $failure "文件仍被占用或没有写入权限。请关闭占用文件的程序，检查目录权限后重试。"
  ${ElseIf} $statusCode == 23
    StrCpy $failure "无法完成存档备份和校验。请检查用户目录的权限和空间。旧版文件未被替换。"
  ${ElseIf} $statusCode == 24
    StrCpy $failure "安装文件解压或校验失败。请检查磁盘空间，重新下载安装包。"
  ${ElseIf} $statusCode == 25
    StrCpy $failure "替换程序文件失败，已撤销本次替换。请检查磁盘空间和目录权限。"
  ${ElseIf} $statusCode == 26
    StrCpy $failure "无法完成回滚。请保留安装目录中的 .previous-* 文件及存档备份，暂勿启动或再次安装。"
  ${ElseIf} $statusCode == 27
    StrCpy $failure "未取得更新所有用户安装所需的管理员权限。"
  ${EndIf}
  DetailPrint "$statusCode $failure"
  ; Keep diagnostics out of the updater cache. Never log profile contents.
  GetTempFileName $0
  FileOpen $1 "$0" w
  FileWriteUTF16LE /BOM $1 "Mercari Pulse $previousVersion -> ${VERSION} ($installMode) $\r$\n$INSTDIR$\r$\n$statusCode $failure"
  FileClose $1
  Rename "$0" "$0-Mercari-Pulse-Setup.log"
  ${IfNot} ${Silent}
    ${If} $statusCode >= 21
    ${AndIf} $statusCode <= 25
    ${AndIf} $statusCode != 24
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$failure$\r$\n$INSTDIR$\r$\n错误 $statusCode · $0-Mercari-Pulse-Setup.log" IDRETRY retry
    ${Else}
      MessageBox MB_OK|MB_ICONSTOP "$failure$\r$\n$INSTDIR$\r$\n错误 $statusCode · $0-Mercari-Pulse-Setup.log"
    ${EndIf}
  ${EndIf}
  SetErrorLevel 2
  Quit
  retry:
    Return
FunctionEnd
