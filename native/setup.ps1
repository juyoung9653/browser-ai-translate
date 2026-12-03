param([ValidateSet('install','uninstall','key')][string]$Action = 'install')
$ErrorActionPreference = 'Stop'
$hostName = 'local.brave_page_translate'
$directory = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'BravePageTranslate'
$registration = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName"
$manifest = Join-Path $directory 'host.json'
$binary = Join-Path $directory 'PageTranslate.exe'
$variable = 'BRAVE_TRANSLATE_OPENAI_KEY'

if ($Action -eq 'key') {
    $secret = Read-Host 'OpenAI project API key (input hidden)' -AsSecureString
    if ($secret.Length -eq 0) { throw 'Empty key. No changes made.' }
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try {
        [Environment]::SetEnvironmentVariable($variable, [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr).Trim(), 'User')
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
        $secret.Dispose()
    }
    Write-Host 'Saved for this Windows user. Open the extension and check the API connection.'
    return
}
if ($Action -eq 'uninstall') {
    if ((Test-Path -LiteralPath $registration) -and ((Get-Item -LiteralPath $registration).GetValue('') -eq $manifest)) {
        Remove-Item -LiteralPath $registration
    }
    foreach ($file in @($manifest, $binary)) {
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
    }
    if ((Test-Path -LiteralPath $directory) -and !(Get-ChildItem -Force -LiteralPath $directory)) {
        Remove-Item -LiteralPath $directory
    }
    [Environment]::SetEnvironmentVariable($variable, $null, 'User')
    Write-Host 'Removed the native host and its dedicated user API key.'
    return
}
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
[IO.Directory]::CreateDirectory($directory) | Out-Null
$build = Join-Path $directory ([Guid]::NewGuid().ToString() + '.exe')
try {
    & $compiler /nologo /codepage:65001 /optimize+ /target:winexe /reference:System.Net.Http.dll /reference:System.Web.Extensions.dll "/out:$build" (Join-Path $PSScriptRoot 'Host.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Build failed. Install the Windows .NET Framework 4.x component.' }
    Copy-Item -LiteralPath $build -Destination $binary -Force
} finally {
    if (Test-Path -LiteralPath $build) { Remove-Item -LiteralPath $build }
}
$spec = [ordered]@{
    name = $hostName
    description = 'Local OpenAI page translator'
    path = $binary
    type = 'stdio'
    allowed_origins = @('chrome-extension://coflhogagppnejpifegbaejncfbjacic/')
}
[IO.File]::WriteAllText($manifest, ($spec | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
New-Item -Path $registration -Force | Out-Null
Set-Item -LiteralPath $registration -Value $manifest
Write-Host 'Installed. Run set-key.cmd and load the extension folder in brave://extensions.'

