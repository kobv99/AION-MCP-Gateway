using namespace System.Drawing
using namespace System.Drawing.Drawing2D
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'

$desktop = Split-Path $PSScriptRoot -Parent
$logoPath = Join-Path $desktop 'src/renderer/public/logo-512.png'
$splashPath = Join-Path $desktop 'build/portable-splash.bmp'
$logo = [Bitmap]::FromFile($logoPath)
$bitmap = [Bitmap]::new(760, 340)
$graphics = [Graphics]::FromImage($bitmap)
$titleFont = [Font]::new('Segoe UI', 44, [FontStyle]::Bold, [GraphicsUnit]::Point)
$subtitleFont = [Font]::new('Segoe UI', 17, [FontStyle]::Regular, [GraphicsUnit]::Point)
$subtitleText = 'M C P   G A T E W A Y'
$subtitleBrush = [SolidBrush]::new([Color]::FromArgb(51, 229, 194))

try {
  $graphics.Clear([Color]::FromArgb(9, 20, 35))
  $graphics.SmoothingMode = [SmoothingMode]::HighQuality
  $graphics.InterpolationMode = [InterpolationMode]::HighQualityBicubic
  $graphics.PixelOffsetMode = [PixelOffsetMode]::HighQuality
  $graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

  $logoSize = 136
  $textGap = 36
  $titleSize = $graphics.MeasureString('AION', $titleFont)
  $subtitleSize = $graphics.MeasureString($subtitleText, $subtitleFont)
  $textWidth = [Math]::Max($titleSize.Width, $subtitleSize.Width)
  $groupWidth = $logoSize + $textGap + $textWidth
  $groupLeft = ($bitmap.Width - $groupWidth) / 2
  $logoTop = ($bitmap.Height - $logoSize) / 2
  $textLeft = $groupLeft + $logoSize + $textGap
  $textBlockHeight = $titleSize.Height + 10 + $subtitleSize.Height
  $textTop = ($bitmap.Height - $textBlockHeight) / 2

  $graphics.DrawImage($logo, $groupLeft, $logoTop, $logoSize, $logoSize)
  $graphics.DrawString('AION', $titleFont, [Brushes]::White, [PointF]::new($textLeft, $textTop))
  $graphics.DrawString($subtitleText, $subtitleFont, $subtitleBrush, [PointF]::new($textLeft, $textTop + $titleSize.Height + 10))
  $bitmap.Save($splashPath, [Imaging.ImageFormat]::Bmp)
}
finally {
  $subtitleBrush.Dispose()
  $titleFont.Dispose()
  $subtitleFont.Dispose()
  $graphics.Dispose()
  $bitmap.Dispose()
  $logo.Dispose()
}
