param([Parameter(Mandatory=$true)][string]$Installer)
$ErrorActionPreference = 'Stop'
# Build-host inspection only: never changes a label, ACL, or token.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class AgentFileLabel {
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
  static extern uint GetNamedSecurityInfo(string name, int type, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr sd);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptor(IntPtr sd, uint revision, uint info, out IntPtr text, out uint length);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
  public static string Read(string file) {
    IntPtr owner, group, dacl, sacl, sd, text = IntPtr.Zero;
    uint error = GetNamedSecurityInfo(file, 1, 0x10, out owner, out group, out dacl, out sacl, out sd);
    if (error != 0) throw new Win32Exception((int)error);
    try {
      uint length;
      if (!ConvertSecurityDescriptorToStringSecurityDescriptor(sd, 1, 0x10, out text, out length)) throw new Win32Exception(Marshal.GetLastWin32Error());
      return Marshal.PtrToStringUni(text);
    } finally { if (text != IntPtr.Zero) LocalFree(text); LocalFree(sd); }
  }
}
'@
$Installer = [IO.Path]::GetFullPath($Installer)
if (-not [IO.File]::Exists($Installer)) { throw "INSTALLER_FILE_MISSING: $Installer" }
$sddl = [AgentFileLabel]::Read($Installer)
# An absent mandatory label has the Windows default Medium level.
$level = 'unsupported'
if ($sddl -notmatch '\(ML;') { $level = 'medium' }
elseif ($sddl -match '\(ML;[^)]*;;;(?:ME|S-1-16-8192)\)') { $level = 'medium' }
elseif ($sddl -match '\(ML;[^)]*;;;(?:LW|S-1-16-4096)\)') { $level = 'low' }
@{ level = $level; sddl = $sddl } | ConvertTo-Json -Compress
