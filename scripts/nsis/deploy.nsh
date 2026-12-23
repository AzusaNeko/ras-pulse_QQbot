SetOutPath "$PLUGINSDIR"
File "/oname=upgrade.ps1" "${PROJECT_DIR}\scripts\installer-upgrade.ps1"
Var /GLOBAL packageArch
!ifdef COMPRESS
  SetCompress off
!endif
!insertmacro identify_package
!insertmacro compute_files_for_current_arch
!ifdef COMPRESS
  SetCompress "${COMPRESS}"
!endif
!macro payloadSize arch
  !ifdef APP_${arch}
    !tempfile manifest
    !system 'node "${PROJECT_DIR}\scripts\installer-manifest.cjs" --archive "${APP_${arch}}" "${manifest}" "${UNINSTALLER_OUT_FILE}"' = 0
    ${If} $packageArch == "${arch}"
      StrCpy $payloadSize ${APP_${arch}_UNPACKED_SIZE}
      File "/oname=payload.sha256" "${manifest}"
    ${EndIf}
    !delfile "${manifest}"
    !undef manifest
  !endif
!macroend
!insertmacro payloadSize 32
!insertmacro payloadSize 64
!insertmacro payloadSize ARM64
SetOutPath "$PLUGINSDIR\payload"
Nsis7z::Extract "$PLUGINSDIR\app-$packageArch.7z"
Push $INSTDIR
StrCpy $INSTDIR "$OUTDIR"
!insertmacro custom_files_post_decompression
Pop $INSTDIR
File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
SetOutPath "$PLUGINSDIR"

${IfNot} ${Silent}
${AndIf} $upgradeMode == "Upgrade"
  !insertmacro probeAppImage
  ${If} $0 == -1
    MessageBox MB_OKCANCEL|MB_ICONINFORMATION|MB_DEFBUTTON2 "检测到旧版 Mercari Pulse $previousVersion 正在运行或被占用。$\r$\n$INSTDIR$\r$\n$\r$\n点击「确定」后将请求正常退出，等待最多 30 秒，文件释放后自动备份存档并继续安装。$\r$\n$\r$\n0.4.x 请在任务栏右侧展开隐藏图标，右键 Mercari Pulse，选择「退出」。点 × 只会隐藏窗口。$\r$\n$\r$\n点击「取消」保留当前安装。" IDCANCEL cancelUpgrade
  ${EndIf}
${EndIf}

retryUpgrade:
  SetDetailsPrint textonly
  DetailPrint "正在检查 Mercari Pulse $previousVersion、等待文件释放并备份存档…"
  StrCpy $0 ""
  ${If} ${Silent}
    StrCpy $0 "-Silent"
  ${EndIf}
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\upgrade.ps1" -Target "$INSTDIR" -Roaming "$profileRoot" -Mode $upgradeMode -SizeKB $payloadSize $0'
  Pop $statusCode
  ${If} $statusCode != 0
    Call stopSetup
    Goto retryUpgrade
  ${EndIf}
  SetDetailsPrint both
  Goto deploymentComplete
cancelUpgrade:
  SetErrorLevel 1
  Quit
deploymentComplete:
