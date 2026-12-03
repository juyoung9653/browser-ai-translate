param([int]$BrowserProcess)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MenuKeys {
  [StructLayout(LayoutKind.Sequential)] public struct Info {
    public int size,flags; public IntPtr active,focus,capture,owner,move,caret;
    public int left,top,right,bottom;
  }
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd,out int pid);
  [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint id,ref Info info);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd,uint msg,IntPtr key,IntPtr bits);
  public delegate bool WindowVisitor(IntPtr h,IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumThreadWindows(uint thread, WindowVisitor f, IntPtr l);
  public static IntPtr[] Windows(IntPtr frame) {
    int pid; var list=new System.Collections.Generic.List<IntPtr>();
    EnumThreadWindows(GetWindowThreadProcessId(frame,out pid),delegate(IntPtr h,IntPtr unused) {list.Add(h);return true;},IntPtr.Zero);
    return list.ToArray();
  }
}
'@
$ae = [Windows.Automation.AutomationElement]
$scope = [Windows.Automation.TreeScope]
$menuItem = [Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty,[Windows.Automation.ControlType]::MenuItem)
$frame = (Get-Process -Id $BrowserProcess).MainWindowHandle
if ($frame -eq [IntPtr]::Zero) {throw 'Test process has no interactive browser window.'}
$found = $null
$labels = @()
for ($n=0; $n -lt 10 -and !$found; $n++) {
    $windows = @([MenuKeys]::Windows($frame) | ForEach-Object { try {$ae::FromHandle($_)} catch {} })
    foreach($window in $windows) {
        $items=$window.FindAll($scope::Descendants,$menuItem)
        if($n -eq 0){ $labels += $window.Current.Name+' ['+$window.Current.ClassName+'] '+(($items | ForEach-Object {$_.Current.Name}) -join ',') }
        foreach($item in $items) {
            if($item.Current.Name -like '*AI *') { $found=$item; $parent=$window; break }
        }
        if($found) { break }
    }
    if(!$found) { Start-Sleep -Milliseconds 200 }
}
if (!$found) { throw ('Cannot inspect fixture menu. Window count '+$windows.Count+'; '+($labels -join ' / ')) }
Write-Output ('Extension menu = '+$found.Current.Name+'; UIA AccessKey = '+$found.Current.AccessKey+'; Accelerator = '+$found.Current.AcceleratorKey)
Write-Output ('Menu items with T = '+(($items | Where-Object {$_.Current.AcceleratorKey -eq 't'} | ForEach-Object {$_.Current.Name}) -join ' / '))
$wnd = [IntPtr]$parent.Current.NativeWindowHandle
$ownerProcess=0
$thread = [MenuKeys]::GetWindowThreadProcessId($wnd,[ref]$ownerProcess)
$info = New-Object MenuKeys+Info
$info.size = [Runtime.InteropServices.Marshal]::SizeOf($info)
[void][MenuKeys]::GetGUIThreadInfo($thread,[ref]$info)
$target=$info.focus
if($target -eq [IntPtr]::Zero) {$target=$wnd}
[void][MenuKeys]::GetWindowThreadProcessId($target,[ref]$ownerProcess)
if($ownerProcess -ne $BrowserProcess) { throw 'Focus is outside the test process.' }
# Only the controlled Brave test window receives input.
function Press([int]$vk,[int]$scan) {
    $bits = 1 -bor ($scan -shl 16)
    [void][MenuKeys]::PostMessage($target,0x100,[IntPtr]$vk,[IntPtr]$bits)
    [void][MenuKeys]::PostMessage($target,0x101,[IntPtr]$vk,[IntPtr]::new([long]$bits+3221225472))
}
$matchesT = @($items | Where-Object {$_.Current.AcceleratorKey -eq 't'})
Press 0x54 0x14
if($matchesT.Count -gt 1) {
    for($n=0; $n -lt $matchesT.Count; $n++) {
        Start-Sleep -Milliseconds 180
        $selected = $found.Current.HasKeyboardFocus
        $pattern=$null
        if($found.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) {
            $selected = $selected -or $pattern.Current.IsSelected
        }
        if($selected) { Press 0x0d 0x1c; Write-Output ('Activated AI item with Enter after '+($n+1)+' T press(es).'); return }
        Press 0x54 0x14
    }
    throw 'Duplicate T: unable to confirm selection of the AI item.'
}

