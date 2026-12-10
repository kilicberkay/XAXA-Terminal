; Register XAXA Terminal as an available ssh://, sftp:// and telnet:// handler in Windows Default Apps
; without forcibly overriding an existing handler.
!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\XAXATerminal.URL" "" "XAXA Terminal URL"
  WriteRegStr HKCU "Software\Classes\XAXATerminal.URL" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\XAXATerminal.URL\DefaultIcon" "" "$INSTDIR\xaxa-terminal.exe,0"
  WriteRegStr HKCU "Software\Classes\XAXATerminal.URL\shell\open\command" "" '"$INSTDIR\xaxa-terminal.exe" "%1"'

  WriteRegStr HKCU "Software\XAXATerminal\Capabilities" "ApplicationName" "XAXA Terminal"
  WriteRegStr HKCU "Software\XAXATerminal\Capabilities" "ApplicationDescription" "Local-only SSH, SFTP, and terminal client"
  WriteRegStr HKCU "Software\XAXATerminal\Capabilities\URLAssociations" "ssh" "XAXATerminal.URL"
  WriteRegStr HKCU "Software\XAXATerminal\Capabilities\URLAssociations" "sftp" "XAXATerminal.URL"
  WriteRegStr HKCU "Software\XAXATerminal\Capabilities\URLAssociations" "telnet" "XAXATerminal.URL"
  WriteRegStr HKCU "Software\RegisteredApplications" "XAXATerminal" "Software\XAXATerminal\Capabilities"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\XAXATerminal.URL"
  DeleteRegKey HKCU "Software\XAXATerminal"
  DeleteRegValue HKCU "Software\RegisteredApplications" "XAXATerminal"
!macroend
