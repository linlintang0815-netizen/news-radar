# Real screen grab (includes the composited window, so it shows win.setOpacity).
#
# Why this exists: Electron's webContents.capturePage() only captures the window's
# own content and does NOT reflect win.setOpacity() -- measured: opacity 1.0 / 0.5 /
# 0.2 on the same window produce pixel-identical capturePage output. So the
# "opacity 50%" screenshot has to be a real screen grab to show what the user sees.
#
# Usage (capture.js passes these):
#   powershell -ExecutionPolicy Bypass -File scripts/screen-grab.ps1 `
#       -Out <out.png> -BoundsX 999 -BoundsY 24 -BoundsW 451 -BoundsH 239 `
#       -DipW 1463 -DipH 914 -Pad 24
#
# Scale is derived, not passed: after SetProcessDPIAware() below, Screen.Bounds
# reports physical pixels (2560x1600 on this machine), so dividing the bitmap
# width by Electron's DIP width yields the real scale.
#
# NOTE: keep this file pure ASCII. Windows PowerShell 5.1 reads BOM-less files as
# ANSI/GBK; non-ASCII comments make the parser report bogus syntax errors.
param(
    [Parameter(Mandatory = $true)][string]$Out,
    [int]$BoundsX = 0,
    [int]$BoundsY = 0,
    [int]$BoundsW = 0,
    [int]$BoundsH = 0,
    [int]$DipW = 0,
    [int]$DipH = 0,
    [int]$Pad = 24
)

# Scale is derived, not passed. CopyFromScreen() 抓的是物理像素，而 Electron 的
# getBounds() 是不含 DPI 缩放的 DIP，所以这里必须先把本进程设为 DPI-aware，
# 让 Screen.Bounds 也返回物理像素，两者相除才得到真实缩放比。
# （早期版本依赖「非 DPI-aware 进程看到虚拟化尺寸」的假设，实测 CopyFromScreen
#   并不随之虚拟化：1463x914 的 Screen.Bounds 配 2560x1600 的位图，裁切会整体偏移。）
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NrDpi {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetProcessDPIAware();
}
'@
[void][NrDpi]::SetProcessDPIAware()

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $screen.Width, $screen.Height
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$gfx.CopyFromScreen($screen.X, $screen.Y, 0, 0, $screen.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)

$scale = 1.0
if ($DipW -gt 0) { $scale = $screen.Width / [double]$DipW }

$cx = [Math]::Max(0, [int][Math]::Round(($BoundsX - $Pad) * $scale))
$cy = [Math]::Max(0, [int][Math]::Round(($BoundsY - $Pad) * $scale))
$cw = [int][Math]::Round(($BoundsW + 2 * $Pad) * $scale)
$ch = [int][Math]::Round(($BoundsH + 2 * $Pad) * $scale)
$cw = [Math]::Min($cw, $screen.Width - $cx)
$ch = [Math]::Min($ch, $screen.Height - $cy)

$crop = $bmp.Clone((New-Object System.Drawing.Rectangle $cx, $cy, $cw, $ch), $bmp.PixelFormat)
$crop.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)

Write-Output ("saved {0} crop={1}x{2} at {3},{4} scale={5} screen={6}x{7}" -f `
        $Out, $cw, $ch, $cx, $cy, $scale, $screen.Width, $screen.Height)
