; Installer hooks (Tauri NSIS). ADR-027 §2a: the app adds a Windows Firewall rule for its local
; network hub (through one permission prompt when the owner turns the hub on). Uninstalling
; removes it where it can: an uninstall that runs without administrator rights cannot, and the
; rule (this program, the hub's UDP ports, the local subnet only) then stays until removed by hand.
!macro NSIS_HOOK_PREUNINSTALL
  nsExec::Exec 'netsh advfirewall firewall delete rule name="DawaTill local network" program="$INSTDIR\${MAINBINARYNAME}.exe"'
  Pop $0
!macroend
