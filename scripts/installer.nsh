; electron-updater always passes --updated. Older clients omit /S.
; customInit runs after NSIS has restored the original install scope and path.
!macro customInit
  ${If} ${isUpdated}
    SetSilent silent
  ${EndIf}
!macroend
