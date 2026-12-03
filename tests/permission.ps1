param([int]$BrowserProcess, [ValidateSet('open','allow','decline')][string]$Action)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TestWindow {
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point screen);
    [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr window, ref Point point);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr keys, IntPtr point);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    public static void Click(int x, int y, int allowedPid) {
        SetProcessDPIAware();
        Point point = new Point { X=x, Y=y };
        IntPtr window = WindowFromPoint(point);
        int pid; GetWindowThreadProcessId(window, out pid);
        if (pid != allowedPid || !ScreenToClient(window, ref point)) throw new Exception("No test window at button");
        IntPtr position = new IntPtr((point.Y << 16) | (point.X & 65535));
        PostMessage(window, 0x0201, new IntPtr(1), position);
        PostMessage(window, 0x0202, IntPtr.Zero, position);
    }
}
'@
$element = [Windows.Automation.AutomationElement]
$scope = [Windows.Automation.TreeScope]
$process = [Windows.Automation.PropertyCondition]::new($element::ProcessIdProperty, $BrowserProcess)
$buttons = [Windows.Automation.PropertyCondition]::new($element::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
# The temporary test browser is the only process whose controls may be invoked.
function ClickButton([string]$Name, [string]$RequiredText = '') {
    $lastNames = @()
    for ($attempt = 0; $attempt -lt 24; $attempt++) {
        $lastNames = @()
        foreach ($window in $element::RootElement.FindAll($scope::Children, $process)) {
            if ($RequiredText) {
                $texts = $window.FindAll($scope::Descendants, [Windows.Automation.Condition]::TrueCondition)
                if (!($texts | Where-Object { $_.Current.Name -match $RequiredText })) { continue }
            }
            foreach ($button in $window.FindAll($scope::Descendants, $buttons)) {
                $label = $button.Current.Name
                if ($label -match $Name) { $lastNames += $label }
                if ($label -match $Name -and $button.Current.IsEnabled -and !$button.Current.IsOffscreen) {
                    $invoke = $null
                    if ($button.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
                        try {
                            $invoke.Invoke()
                            Write-Output ("Invoked " + $label)
                            return
                        } catch {}
                    }
                    $rect = $button.Current.BoundingRectangle
                    try { [TestWindow]::Click(($rect.Left+$rect.Width/2), ($rect.Top+$rect.Height/2), $BrowserProcess) }
                    catch { continue }
                    Write-Output ("Clicked " + $label)
                    return
                }
            }
        }
        Start-Sleep -Milliseconds 250
    }
    throw ("Missing control " + $Name + " in temporary profile: " + ($lastNames -join ' / '))
}
if ($Action -eq 'open') {
    ClickButton '^(Extensions|확장 프로그램)$'
    ClickButton '^페이지 번역$'
} elseif ($Action -eq 'allow') {
    ClickButton '^(Allow|허용)$' 'modrinth\.com'
} else {
    ClickButton '^(Deny|Cancel|거부|취소|허용하지 않음|차단)$' 'modrinth\.com'
}
