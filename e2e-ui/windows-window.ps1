# Watches the app's main window from outside, for windows-startup.runner.mjs. It never activates the window.
#   watch     prints "ready", then samples the window's pixels on the screen and prints one JSON line
#   close     asks the window to close (goes to the tray)
#   minimize  / restore (without activating it)
param(
  [Parameter(Mandatory)][ValidateSet('watch', 'close', 'minimize', 'restore')][string]$Action,
  [int]$Seconds = 30,
  # Stop as soon as the window has shown content for a second
  [switch]$UntilContent,
  # A window that is already there is not the one to watch (restart)
  [switch]$NewWindow,
  # Page color of the theme; a flash is a window that is almost all light and lighter than this
  [string]$Page = 'f4f4f6',
  # Final state; a flash is saved next to it as *-flash.png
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

public class Sample { public double Dominant; public double Light; public int Color; public bool Covered; }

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
  [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint action, uint param, out RECT rect, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

  static Bitmap last;
  public static void Save(string file) { if (last != null) last.Save(file, ImageFormat.Png); }

  public static IntPtr Find(IntPtr except) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, arg) => {
      var title = new StringBuilder(64);
      GetWindowText(hwnd, title, 64);
      if (hwnd == except || title.ToString() != "XAXA Terminal") return true;
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      try { if (Process.GetProcessById((int)pid).ProcessName != "xaxa-terminal") return true; } catch (ArgumentException) { return true; }
      found = hwnd;
      return false;
    }, IntPtr.Zero);
    return found;
  }

  public static bool Shown(IntPtr hwnd) { return hwnd != IntPtr.Zero && IsWindowVisible(hwnd) && !IsIconic(hwnd); }

  // Share of the most frequent color and of light pixels in the client area. The window is larger than the runner's
  // screen: the part behind the taskbar does not count, or a blank window would have two colors.
  public static Sample Look(IntPtr hwnd, int page) {
    RECT rect, area;
    var origin = new POINT();
    if (!GetClientRect(hwnd, out rect) || !ClientToScreen(hwnd, ref origin)) return null;
    if (!SystemParametersInfo(0x30, 0, out area, 0)) return null; // SPI_GETWORKAREA
    int left = Math.Max(area.L, origin.X), top = Math.Max(area.T, origin.Y);
    int width = Math.Min(origin.X + rect.R, area.R) - left;
    int height = Math.Min(origin.Y + rect.B, area.B) - top;
    int minR = Math.Max(200, (page >> 16) + 5), minG = Math.Max(200, (page >> 8 & 0xff) + 5), minB = Math.Max(200, (page & 0xff) + 5);
    if (width < 100 || height < 100) return null;
    var sample = new Sample();
    var middle = new POINT { X = left + width / 2, Y = top + height / 2 };
    sample.Covered = GetAncestor(WindowFromPoint(middle), 2) != hwnd;
    if (last != null) last.Dispose();
    last = new Bitmap(width, height, PixelFormat.Format32bppRgb);
    using (var graphics = Graphics.FromImage(last)) graphics.CopyFromScreen(left, top, 0, 0, last.Size);
    var data = last.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
    var pixels = new int[data.Stride / 4 * height];
    Marshal.Copy(data.Scan0, pixels, 0, pixels.Length);
    last.UnlockBits(data);
    var colors = new Dictionary<int, int>();
    int total = 0, light = 0, most = 0;
    for (int y = 0; y < height; y += 4) for (int x = 0; x < width; x += 4) {
      int color = pixels[y * (data.Stride / 4) + x] & 0xffffff, count;
      colors.TryGetValue(color, out count);
      colors[color] = ++count;
      if (count > most) { most = count; sample.Color = color; }
      if ((color >> 16) >= minR && (color >> 8 & 0xff) >= minG && (color & 0xff) >= minB) light++;
      total++;
    }
    sample.Dominant = (double)most / total;
    sample.Light = (double)light / total;
    return sample;
  }
}
'@
[void][AppWindow]::SetProcessDPIAware()

if ($Action -ne 'watch') {
  $window = [AppWindow]::Find([IntPtr]::Zero)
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
$color = [Convert]::ToInt32($Page, 16)
$old = if ($NewWindow) { [AppWindow]::Find([IntPtr]::Zero) } else { [IntPtr]::Zero }
# The first call compiles the method: that must not cost the first moments of the window.
[void][AppWindow]::Look([AppWindow]::GetDesktopWindow(), $color)
Write-Output 'ready'
$clock = [Diagnostics.Stopwatch]::StartNew()
$visibleMs = $null; $contentMs = $null; $flashMs = 0; $flashAt = $null; $blank = [ordered]@{}; $covered = 0; $foreground = $false; $last = $null
while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
  $before = $clock.ElapsedMilliseconds
  $sample = $null
  $window = [AppWindow]::Find($old)
  if ([AppWindow]::Shown($window)) {
    if ($null -eq $visibleMs) { $visibleMs = $before }
    $sample = [AppWindow]::Look($window, $color)
    if ($sample) {
      $last = $sample
      if ($sample.Covered) { $covered++ }
      elseif ($sample.Dominant -lt 0.95) { if ($null -eq $contentMs) { $contentMs = $before } }
      else { $contentMs = $null }
    }
    if ([AppWindow]::GetForegroundWindow() -eq $window) { $foreground = $true }
  }
  $flash = $sample -and -not $sample.Covered -and $sample.Light -gt 0.9
  if ($flash -and $null -eq $flashAt) {
    $flashAt = $before
    if ($Shot) { [AppWindow]::Save(($Shot -replace '\.png$', '-flash.png')) }
  }
  Start-Sleep -Milliseconds 15
  # What was on the screen counts until the next look
  $took = $clock.ElapsedMilliseconds - $before
  if ($flash) { $flashMs += $took }
  if ($sample -and -not $sample.Covered -and $sample.Dominant -ge 0.95) { $blank['{0:x6}' -f $sample.Color] += $took }
  if ($UntilContent -and $null -ne $contentMs -and $clock.ElapsedMilliseconds - $contentMs -gt 1000) { break }
}
$window = [AppWindow]::Find($old)
$shown = [AppWindow]::Shown($window)
if ($shown -and $Shot -and [AppWindow]::Look($window, $color)) { [AppWindow]::Save($Shot) }
[ordered]@{
  shown = $shown; visibleMs = $visibleMs; contentMs = $contentMs; flashMs = $flashMs; flashAt = $flashAt
  blankMs = $blank; coveredSamples = $covered; foreground = $foreground
  dominant = if ($last) { [Math]::Round($last.Dominant, 3) } else { $null }
} | ConvertTo-Json -Compress
