; Clean-up when Duskvault is uninstalled: the optional Explorer right-click entry and
; "start with Windows" live in the current user's registry and would otherwise be left
; pointing at a program that no longer exists.
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\Directory\shell\Duskvault"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\Duskvault"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Duskvault"
!macroend
