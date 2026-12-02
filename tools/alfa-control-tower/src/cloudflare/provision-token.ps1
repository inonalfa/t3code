param([switch]$VerifyOnly)
$ErrorActionPreference = 'Stop'
$secretDirectory = Join-Path $env:LOCALAPPDATA 'ALFA-T3\cloudflare-secrets'
$secretFile = Join-Path $secretDirectory 'ALFA-T3-Builds.dpapi'
$ownerSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
if (-not (Test-Path -LiteralPath $secretDirectory)) {
    if ($VerifyOnly) { throw 'Credential absent' }
    New-Item -ItemType Directory -Path $secretDirectory | Out-Null
    $directoryAcl = New-Object System.Security.AccessControl.DirectorySecurity
    $directoryAcl.SetOwner($ownerSid)
    $directoryAcl.SetAccessRuleProtection($true, $false)
    $directoryRule = New-Object System.Security.AccessControl.FileSystemAccessRule($ownerSid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $directoryAcl.AddAccessRule($directoryRule)
    Set-Acl -LiteralPath $secretDirectory -AclObject $directoryAcl
}
$directoryInfo = Get-Item -LiteralPath $secretDirectory
if ($directoryInfo.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Secret directory must not be a link' }
function Assert-OwnerOnly($pathToCheck) {
    $acl = Get-Acl -LiteralPath $pathToCheck
    if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $ownerSid.Value) { throw 'Unsafe credential ACL' }
    $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    if ($rules.Count -eq 0) { throw 'Credential ACL absent' }
    foreach ($rule in $rules) {
        if ($rule.IdentityReference.Value -ne $ownerSid.Value -or $rule.AccessControlType -ne 'Allow') { throw 'Unsafe credential ACL' }
    }
}
Assert-OwnerOnly $secretDirectory
if (-not $VerifyOnly) {
    if (Test-Path -LiteralPath $secretFile) { throw 'Credential already exists; verify it instead of overwriting' }
    $enteredToken = Read-Host 'ALFA-T3-Builds token (hidden input)' -AsSecureString
    if ($enteredToken.Length -lt 20 -or $enteredToken.Length -gt 512) { throw 'Unexpected token length' }
    $encryptedToken = ConvertFrom-SecureString -SecureString $enteredToken
    $stream = [System.IO.File]::Open($secretFile, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write)
    try { $bytes = [System.Text.Encoding]::ASCII.GetBytes($encryptedToken); $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
    $enteredToken.Dispose()
    Remove-Variable enteredToken, encryptedToken
    $fileAcl = New-Object System.Security.AccessControl.FileSecurity
    $fileAcl.SetOwner($ownerSid)
    $fileAcl.SetAccessRuleProtection($true, $false)
    $fileRule = New-Object System.Security.AccessControl.FileSystemAccessRule($ownerSid, 'FullControl', 'Allow')
    $fileAcl.AddAccessRule($fileRule)
    Set-Acl -LiteralPath $secretFile -AclObject $fileAcl
}
if (-not (Test-Path -LiteralPath $secretFile -PathType Leaf)) { throw 'Credential absent' }
if ((Get-Item -LiteralPath $secretFile).Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Secret file must not be a link' }
Assert-OwnerOnly $secretFile
$verifiedToken = ConvertTo-SecureString -String ([System.IO.File]::ReadAllText($secretFile))
if ($verifiedToken.Length -lt 20 -or $verifiedToken.Length -gt 512) { throw 'Credential verification failed' }
$verifiedToken.Dispose()
Write-Output 'ALFA-T3-Builds: DPAPI CurrentUser credential verified; owner-only ACL; no value displayed.'
