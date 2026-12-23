# Watches the app's main window from outside, for windows-startup.runner.mjs. It never activates the window.
#   watch     prints "ready", then samples the window's pixels on the screen and prints one JSON line
#   close     asks the window to close (goes to the tray)
#   minimize  / restore (without activating it)
param(
  [Parameter(Mandatory)][ValidateSet('watch', 'close', 'minimize', 'restore')][string]$Action,
  [int]$Seconds = 30,
  # Stop as soon as the window has shown content for a second
  [switch]$UntilContent,
  [string]$Shot
)
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System, System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

public class Sample { public double Dominant; public double White; public bool Covered; }

public static class AppWindow {
  delegate bool EnumProc(IntPtr hwnd, IntPtr arg);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr arg);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref POINT point);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

  public static IntPtr Find() {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, arg) => {
      var title = new StringBuilder(64);
      GetWindowText(hwnd, title, 64);
      if (title.ToString() != "XAXA Terminal") return true;
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      try { if (Process.GetProcessById((int)pid).ProcessName != "xaxa-terminal") return true; } catch (ArgumentException) { return true; }
      found = hwnd;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  public static bool Shown(IntPtr hwnd) { return hwnd != IntPtr.Zero && IsWindowVisible(hwnd) && !IsIconic(hwnd); }

  // Share of the most frequent color and of white in the part of the client area that is on the screen
  public static Sample Look(IntPtr hwnd, string file) {
    RECT rect;
    var origin = new POINT();
    if (!GetClientRect(hwnd, out rect) || !ClientToScreen(hwnd, ref origin)) return null;
    int left = Math.Max(0, origin.X), top = Math.Max(0, origin.Y);
    int width = Math.Min(origin.X + rect.R, GetSystemMetrics(0)) - left;
    int height = Math.Min(origin.Y + rect.B, GetSystemMetrics(1)) - top;
    if (width < 100 || height < 100) return null;
    var sample = new Sample();
    var middle = new POINT { X = left + width / 2, Y = top + height / 2 };
    sample.Covered = GetAncestor(WindowFromPoint(middle), 2) != hwnd;
    using (var image = new Bitmap(width, height, PixelFormat.Format32bppRgb)) {
      using (var graphics = Graphics.FromImage(image)) graphics.CopyFromScreen(left, top, 0, 0, image.Size);
      var data = image.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
      var pixels = new int[data.Stride / 4 * height];
      Marshal.Copy(data.Scan0, pixels, 0, pixels.Length);
      image.UnlockBits(data);
      var colors = new Dictionary<int, int>();
      int total = 0, white = 0, most = 0;
      for (int y = 0; y < height; y += 4) for (int x = 0; x < width; x += 4) {
        int color = pixels[y * (data.Stride / 4) + x] & 0xffffff, count;
        colors.TryGetValue(color, out count);
        colors[color] = ++count;
        most = Math.Max(most, count);
        if ((color & 0xff) >= 250 && (color >> 8 & 0xff) >= 250 && (color >> 16) >= 250) white++;
        total++;
      }
      sample.Dominant = (double)most / total;
      sample.White = (double)white / total;
      if (!string.IsNullOrEmpty(file)) image.Save(file, ImageFormat.Png);
    }
    return sample;
  }
}
'@
[void][AppWindow]::SetProcessDPIAware()

if ($Action -ne 'watch') {
  $window = [AppWindow]::Find()
  if ($window -eq [IntPtr]::Zero) { throw 'No app window' }
  switch ($Action) {
    'close' { [void][AppWindow]::PostMessage($window, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) }
    'minimize' { [void][AppWindow]::ShowWindow($window, 7) } # SW_SHOWMINNOACTIVE
    'restore' { [void][AppWindow]::ShowWindow($window, 4) } # SW_SHOWNOACTIVATE
  }
  exit 0
}

# Other windows (the runner's console) must not cover the app.
(New-Object -ComObject Shell.Application).MinimizeAll()
Start-Sleep -Milliseconds 500
Write-Output 'ready'
$clock = [Diagnostics.Stopwatch]::StartNew()
$visibleMs = $null; $contentMs = $null; $whiteMs = 0; $covered = 0; $foreground = $false; $last = $null
while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
  $before = $clock.ElapsedMilliseconds
  $window = [AppWindow]::Find()
  if ([AppWindow]::Shown($window)) {
    if ($null -eq $visibleMs) { $visibleMs = $before }
    $sample = [AppWindow]::Look($window, $null)
    if ($sample) {
      $last = $sample
      if ($sample.Covered) { $covered++ }
      elseif ($sample.Dominant -lt 0.95) { if ($null -eq $contentMs) { $contentMs = $before } }
      else { $contentMs = $null }
    }
    if ([AppWindow]::GetForegroundWindow() -eq $window) { $foreground = $true }
  }
  Start-Sleep -Milliseconds 30
  if ($sample -and -not $sample.Covered -and $sample.White -gt 0.9) { $whiteMs += $clock.ElapsedMilliseconds - $before }
  $sample = $null
  if ($UntilContent -and $null -ne $contentMs -and $clock.ElapsedMilliseconds - $contentMs -gt 1000) { break }
}
$window = [AppWindow]::Find()
$shown = [AppWindow]::Shown($window)
if ($shown -and $Shot) { [void][AppWindow]::Look($window, $Shot) }
[ordered]@{
  shown = $shown; visibleMs = $visibleMs; contentMs = $contentMs; whiteMs = $whiteMs; coveredSamples = $covered
  foreground = $foreground; dominant = if ($last) { [Math]::Round($last.Dominant, 3) } else { $null }
} | ConvertTo-Json -Compress
