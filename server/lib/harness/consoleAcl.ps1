# Fixed read-only host diagnostic; never runs model-supplied PowerShell.
# Opening WRITE_DAC/WRITE_OWNER handles tests access without changing a descriptor.
param([Parameter(Mandatory=$true)][string]$RequestBase64)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$taskPaths=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($RequestBase64)))
if($taskPaths.Count -gt 18){throw 'Too many diagnostic paths.'}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class CompanionAclReadProbe {
    [DllImport("advapi32.dll")] public static extern bool IsTokenRestricted(IntPtr token);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)] static extern uint GetNamedSecurityInfoW(string name, uint kind, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)] static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr descriptor, uint revision, uint info, out IntPtr text, out uint size);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr value);
    public static string[] Descriptor(string name) {
        IntPtr owner,group,dacl,sacl,descriptor,text;uint size;
        uint code=GetNamedSecurityInfoW(name,1,21,out owner,out group,out dacl,out sacl,out descriptor);
        if(code!=0)return new[]{code.ToString(),""};
        try {
            if(!ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor,1,21,out text,out size))return new[]{Marshal.GetLastWin32Error().ToString(),""};
            try{return new[]{"0",Marshal.PtrToStringUni(text)};}finally{LocalFree(text);}
        }finally{LocalFree(descriptor);}
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool GetVolumePathNameW(string name, StringBuilder root, uint length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool GetVolumeInformationW(string root, StringBuilder label, uint labelSize, out uint serial, out uint maximum, out uint flags, StringBuilder format, uint formatSize);
    public static string[] Volume(string name) {
        var root=new StringBuilder(32768);var format=new StringBuilder(128);uint serial,maximum,flags;
        if(!GetVolumePathNameW(name,root,32768)||!GetVolumeInformationW(root.ToString(),null,0,out serial,out maximum,out flags,format,128))
            return new[]{"","","",Marshal.GetLastWin32Error().ToString()};
        return new[]{root.ToString(),format.ToString(),((flags&8)!=0).ToString(),"0"};
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint sharing, IntPtr security, uint disposition, uint flags, IntPtr template);
    public static int Probe(string name, uint access) {
        using(var handle=CreateFileW(name, access, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
            return handle.IsInvalid ? Marshal.GetLastWin32Error() : 0;
        }
    }
}
'@
$taskIdentity=[Security.Principal.WindowsIdentity]::GetCurrent()
$taskRecords=@(foreach($taskPath in $taskPaths){
    if($taskPath -isnot [string] -or $taskPath.Length -gt 4096 -or -not [IO.Path]::IsPathRooted($taskPath)){throw 'Invalid diagnostic path.'}
    $taskRecord=@{path=$taskPath;ownerSid=$null;inheritanceProtected=$null;rights=@{}}
    $taskVolume=[CompanionAclReadProbe]::Volume($taskPath)
    $taskRecord.volumeRoot=$taskVolume[0];$taskRecord.fileSystem=$taskVolume[1];$taskRecord.volumeError=[int]$taskVolume[3]
    if($taskVolume[3] -eq '0'){$taskRecord.persistentAcls=($taskVolume[2] -eq 'True')}
    foreach($taskAccess in @(@('readControl',0x20000),@('writeDac',0x40000),@('writeOwner',0x80000),@('list',1),@('writeAttributes',256),@('delete',0x10000))){
        $taskCode=[CompanionAclReadProbe]::Probe($taskPath,[uint32]$taskAccess[1])
        $taskRecord.rights[$taskAccess[0]]=@{allowed=($taskCode -eq 0);win32=$taskCode}
    }
    $taskDescriptor=[CompanionAclReadProbe]::Descriptor($taskPath)
    $taskRecord.descriptorReadWin32=[int]$taskDescriptor[0]
    if($taskDescriptor[0] -eq '0'){$taskRecord.securityDescriptor=$taskDescriptor[1].Substring(0,[Math]::Min(32768,$taskDescriptor[1].Length))}
    if([IO.Directory]::Exists($taskPath)){
        $taskEnumerator=$null
        try{$taskEnumerator=[IO.Directory]::EnumerateFileSystemEntries($taskPath).GetEnumerator();$taskRecord.enumeration=@{accessible=$true;hasEntries=$taskEnumerator.MoveNext()}}
        catch{$taskRecord.enumeration=@{accessible=$false;error=$_.Exception.Message}}
        finally{if($taskEnumerator -is [IDisposable]){$taskEnumerator.Dispose()}}
    }
    try {
        $taskAcl=Get-Acl -LiteralPath $taskPath
        $taskRecord.ownerSid=$taskAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value
        $taskRecord.ownedByCurrentAccount=($taskRecord.ownerSid -eq $taskIdentity.User.Value)
        $taskRecord.inheritanceProtected=$taskAcl.AreAccessRulesProtected
        $taskRecord.explicitDenyRules=@($taskAcl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])|Where-Object AccessControlType -eq Deny).Count
    } catch {$taskRecord.observationError=$_.Exception.Message}
    $taskRecord
})
@{account=$taskIdentity.Name;sid=$taskIdentity.User.Value;restrictedToken=[CompanionAclReadProbe]::IsTokenRestricted($taskIdentity.Token);paths=$taskRecords;recursive=$false;permissionsChanged=$false}|ConvertTo-Json -Depth 8 -Compress
