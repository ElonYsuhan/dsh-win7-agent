; NSIS 3 Unicode supports Windows 7; fail clearly on unsupported OS/architecture.
; UTF-8 BOM is required for Chinese diagnostics in NSIS 3.0.4.1 includes.
!macro agentRequireInstallIntegrity
  ; TokenIntegrityLevel is available since Vista. Do not auto-elevate or relabel.
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  System::Call 'kernel32::GetCurrentProcess() p.r0'
  System::Call 'advapi32::OpenProcessToken(p r0, i 0x8, *p.r1) i.r2'
  StrCmp $2 0 agent_integrity_unknown
  System::Call 'advapi32::GetTokenInformation(p r1, i 25, p 0, i 0, *i.r3) i.r2'
  StrCmp $3 0 agent_integrity_close_error
  System::Alloc $3
  Pop $4
  StrCmp $4 0 agent_integrity_close_error
  System::Call 'advapi32::GetTokenInformation(p r1, i 25, p r4, i r3, *i.r3) i.r2'
  System::Call 'kernel32::CloseHandle(p r1)'
  StrCmp $2 0 agent_integrity_free_error
  System::Call '*$4(p.r5)'
  System::Call 'advapi32::GetSidSubAuthorityCount(p r5) p.r6'
  StrCmp $6 0 agent_integrity_free_error
  System::Call '*$6(&i1.r7)'
  StrCmp $7 0 agent_integrity_free_error
  IntOp $7 $7 - 1
  System::Call 'advapi32::GetSidSubAuthority(p r5, i r7) p.r6'
  StrCmp $6 0 agent_integrity_free_error
  System::Call '*$6(i.r8)'
  System::Free $4
  IntCmpU $8 8192 agent_integrity_ok agent_integrity_low agent_integrity_ok
  agent_integrity_close_error:
    System::Call 'kernel32::CloseHandle(p r1)'
    Goto agent_integrity_unknown
  agent_integrity_free_error:
    System::Free $4
  agent_integrity_unknown:
    MessageBox MB_OK|MB_ICONSTOP "无法检查安装器的运行权限，已停止安装。请从正常的 Windows 会话重新启动安装器。" /SD IDOK
    SetErrorLevel 4
    Quit
  agent_integrity_low:
    MessageBox MB_OK|MB_ICONSTOP "安装器正以低完整性权限（Low）运行，Windows 将阻止它修改已有安装。安装已停止，未执行旧版卸载或文件覆盖。请由获授权的 Windows 管理员将此安装包文件恢复为正常的 Medium 完整性标签，再重新打开。点击重试或关闭 Agent 进程无法解决此权限问题。" /SD IDOK
    SetErrorLevel 5
    Quit
  agent_integrity_ok:
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro agentInstallTrace TEXT
  Push $R8
  FileOpen $R8 "$TEMP\Agent-install-trace.txt" a
  FileSeek $R8 0 END
  FileWrite $R8 "${TEXT}; exe=$EXEPATH; target=$INSTDIR$\r$\n"
  FileClose $R8
  Pop $R8
!macroend

!macro preInit
  !ifndef BUILD_UNINSTALLER
  !insertmacro agentRequireInstallIntegrity
  !insertmacro agentInstallTrace "preInit"
  ; Stage under a distinct image name before acquiring the installer mutex.
  ; Legacy uninstallers must never mistake setup for the installed Agent.exe.
  !ifndef AGENT_REPAIR_INSTALL
  ${If} $EXEFILE == "Agent.exe"
    GetTempFileName $R0
    Delete "$R0"
    CreateDirectory "$R0"
    ClearErrors
    CopyFiles /SILENT "$EXEPATH" "$R0\Agent-Setup.exe"
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONSTOP "Unable to stage Agent setup."
      SetErrorLevel 1
      Quit
    ${EndIf}
    ${GetParameters} $R1
    ClearErrors
    Exec '"$R0\Agent-Setup.exe" $R1'
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONSTOP "Unable to start Agent setup."
      SetErrorLevel 1
    ${EndIf}
    Quit
  ${EndIf}
  !endif
  Sleep 1000
  !endif
!macroend

!macro customInit
  !insertmacro agentInstallTrace "customInit"
  ${IfNot} ${AtLeastWin7}
    MessageBox MB_OK|MB_ICONSTOP "Agent requires Windows 7 SP1 x64 or later."
    Quit
  ${EndIf}
  ${If} ${IsWin7}
    ${AndIfNot} ${AtLeastServicePack} 1
    MessageBox MB_OK|MB_ICONSTOP "Agent requires Windows 7 Service Pack 1."
    Quit
  ${EndIf}
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "Agent requires 64-bit Windows."
    Quit
  ${EndIf}
  ; Always show the directory-selection flow, including for the same build.
  ; The user may be repairing or relocating their installation.
!macroend

!macro customInstallMode
  ; 只保留「选择目录 → 安装」：固定按当前用户安装，跳过安装范围页，
  ; 也不触发内部提权请求（之前那个要求输入管理员密码的窗口就是它弹的）。
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInstall
  !insertmacro agentInstallTrace "customInstall"
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 agent_install_missing
  IfFileExists "$INSTDIR\Uninstall Agent.exe" 0 agent_install_missing
  IfFileExists "$INSTDIR\resources\app\desktop-build.json" 0 agent_install_missing
  Goto agent_install_files_present
  agent_install_missing:
    MessageBox MB_OK|MB_ICONSTOP "Installation did not complete.$\r$\nTarget: $INSTDIR$\r$\nChoose a folder this user can write to, or run setup as administrator."
    SetErrorLevel 2
    Quit
  agent_install_files_present:
  !ifdef AGENT_PACKAGE_BUILD_ID
    WriteRegStr HKCU "Software\Agent\OfflineLauncher" "InstallDir" "$INSTDIR"
    WriteRegStr HKCU "Software\Agent\OfflineLauncher" "BuildId" "${AGENT_PACKAGE_BUILD_ID}"
    ReadRegStr $R0 HKCU "Software\Agent\OfflineLauncher" "BuildId"
    ${If} $R0 != "${AGENT_PACKAGE_BUILD_ID}"
      MessageBox MB_OK|MB_ICONSTOP "Unable to register this installation. Run setup with administrator permissions."
      SetErrorLevel 2
      Quit
    ${EndIf}
  !endif
  ; The desktop entry must point at the installed application. The distribution
  ; file is an installer and re-extracts on every launch. electron-builder skips
  ; desktop shortcut creation on the update path, so create it explicitly.
  CreateShortCut "$DESKTOP\Agent.lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ; The shell caches desktop icons by shortcut path and does not always notice
  ; that the target exe carries a new icon after an in-place upgrade, so users
  ; keep seeing the old (smaller) bitmap and report "installing does not update
  ; the icon". Drop the cache at the end of every install. SHChangeNotify is the
  ; portable part (works on Win7); ie4uinit only ships from Win8 on.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
  ${IfNot} ${IsWin7}
    ExecWait '"$SYSDIR\ie4uinit.exe" -ClearIconCache'
  ${EndIf}
  ClearErrors
!macroend

!macro customCheckAppRunning
  !insertmacro agentInstallTrace "checkAppRunning"
  ; This macro runs in installSection after Install, before uninstall/replacement.
  ; Match each same-image process independently, including orphaned services.
  ; Do not kill foreign-image children via taskkill /T.
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  Push $R0
  Push $R1
  Push $R2
  Push $R9
  ReadRegStr $R9 HKCU "Software\Agent\OfflineLauncher" "InstallDir"
  GetFullPathName $R1 "$INSTDIR\Agent.exe"
  StrCpy $R2 ""
  StrCmp $R9 "" +2
    GetFullPathName $R2 "$R9\Agent.exe"
  System::Call 'kernel32::GetCurrentProcessId() i.r9'
  StrCpy $R0 0
  agent_process_retry:
  IntOp $R0 $R0 + 1
  StrCpy $R9 0
  System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p.r0'
  StrCmp $0 -1 agent_process_scan_error
  System::Alloc 556
  Pop $1
  StrCmp $1 0 agent_process_snapshot_error
  System::Call '*$1(i 556)'
  System::Call 'kernel32::Process32FirstW(p r0, p r1) i.r2'
  StrCmp $2 0 agent_process_list_error
  agent_process_next:
  System::Call '*$1(i, i, i.r3, i, i, i, i, i, i, &w260.r8)'
  StrCmp $3 $9 agent_process_continue
  StrCmp $8 "Agent.exe" 0 agent_process_continue
  ; Unknown identities fail closed and are never terminated.
  System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r3) p.r4'
  StrCmp $4 0 agent_process_retry_identity
  StrCpy $6 1024
  System::Call 'kernel32::QueryFullProcessImageNameW(p r4, i 0, w.r5, *i r6) i.r7'
  System::Call 'kernel32::CloseHandle(p r4)'
  StrCmp $7 0 agent_process_retry_identity
  StrCmp $5 $R1 agent_process_found
  StrCmp $R2 "" agent_process_continue
  StrCmp $5 $R2 0 agent_process_continue
  agent_process_found:
  IntOp $R9 $R9 + 1
  ; Repair and automatic updates retain their existing idle/exit contract.
  !ifdef AGENT_REPAIR_INSTALL
    Goto agent_process_list_error
  !else
    ${If} ${isUpdated}
      Goto agent_process_list_error
    ${EndIf}
    ; Revalidate on the termination handle to prevent PID reuse races.
    System::Call 'kernel32::OpenProcess(i 0x1001, i 0, i r3) p.r4'
    StrCmp $4 0 agent_process_retry_identity
    StrCpy $6 1024
    System::Call 'kernel32::QueryFullProcessImageNameW(p r4, i 0, w.r5, *i r6) i.r7'
    StrCmp $7 0 agent_process_close_error
    StrCmp $5 $R1 agent_process_terminate
    StrCmp $R2 "" agent_process_close_error
    StrCmp $5 $R2 0 agent_process_close_error
    agent_process_terminate:
    System::Call 'kernel32::TerminateProcess(p r4, i 1) i.r7'
    System::Call 'kernel32::CloseHandle(p r4)'
    StrCmp $7 0 agent_process_retry_identity
  !endif
  agent_process_continue:
  System::Call 'kernel32::Process32NextW(p r0, p r1) i.r2 ?e'
  Pop $7
  StrCmp $2 0 0 agent_process_next
  StrCmp $7 18 0 agent_process_list_error
  System::Free $1
  System::Call 'kernel32::CloseHandle(p r0)'
  StrCmp $R9 0 agent_process_restore
  IntCmp $R0 20 agent_process_scan_error 0 agent_process_scan_error
  Sleep 250
  Goto agent_process_retry
  !ifndef AGENT_REPAIR_INSTALL
  agent_process_close_error:
  System::Call 'kernel32::CloseHandle(p r4)'
  !endif
  agent_process_retry_identity:
  ; The process may exit before its entry in the snapshot is inspected.
  ; Scan a fresh snapshot while preserving the existing fail-closed limit.
  !insertmacro agentInstallTrace "process identity retry; attempt=$R0; pid=$3"
  System::Free $1
  System::Call 'kernel32::CloseHandle(p r0)'
  IntCmp $R0 20 agent_process_scan_error 0 agent_process_scan_error
  Sleep 250
  Goto agent_process_retry
  agent_process_list_error:
  System::Free $1
  agent_process_snapshot_error:
  System::Call 'kernel32::CloseHandle(p r0)'
  agent_process_scan_error:
  !insertmacro agentInstallTrace "process check stopped; attempt=$R0; pid=$3; result=$7"
  MessageBox MB_OK|MB_ICONSTOP "无法确认旧版 Agent 已退出，安装已停止。请先从 Agent 托盘菜单退出，再重试。日志：$TEMP\Agent-install-trace.txt" /SD IDOK
  SetErrorLevel 2
  Quit
  agent_process_restore:
  Pop $R9
  Pop $R2
  Pop $R1
  Pop $R0
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro customUnInit
  !insertmacro agentRequireInstallIntegrity
!macroend

!macro customUnInstall
  DeleteRegKey HKCU "Software\Agent\OfflineLauncher"
!macroend
