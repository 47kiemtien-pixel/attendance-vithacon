param([Parameter(Mandatory=$true)][string]$ImagePath)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
if (-not (Test-Path -LiteralPath $ImagePath)) {
    Write-Output '{}'
    exit 0
}

Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function AwaitWinRT($winRtTask, $resultType) {
    $netTask = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($winRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

[Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('en-US'))
if (-not $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if (-not $engine) {
    Write-Output '{}'
    exit 0
}

function Invoke-OcrOnFile([string]$Path) {
    $file = AwaitWinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
    $stream = AwaitWinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    try {
        $decoder = AwaitWinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bmp = AwaitWinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $res = AwaitWinRT ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
        return [string]$res.Text
    } finally {
        $stream.Dispose()
    }
}

function Crop-And-Ocr([System.Drawing.Bitmap]$Src, [double]$XFrac, [double]$YFrac, [double]$WFrac, [double]$HFrac, [double]$Scale, [int]$WhiteThreshold = 0) {
    $cx = [int]($Src.Width * $XFrac)
    $cy = [int]($Src.Height * $YFrac)
    $cw = [Math]::Max(20, [Math]::Min($Src.Width - $cx, [int]($Src.Width * $WFrac)))
    $ch = [Math]::Max(20, [Math]::Min($Src.Height - $cy, [int]($Src.Height * $HFrac)))
    $dw = [Math]::Max(20, [int]($cw * $Scale))
    $dh = [Math]::Max(20, [int]($ch * $Scale))

    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("wm_ocr_" + [Guid]::NewGuid().ToString("N") + ".png")
    try {
        $crop = New-Object System.Drawing.Bitmap($cw, $ch)
        $g = [System.Drawing.Graphics]::FromImage($crop)
        $g.DrawImage($Src, (New-Object System.Drawing.Rectangle(0, 0, $cw, $ch)), (New-Object System.Drawing.Rectangle($cx, $cy, $cw, $ch)), [System.Drawing.GraphicsUnit]::Pixel)
        $g.Dispose()

        if ($WhiteThreshold -gt 0) {
            for ($py = 0; $py -lt $ch; $py++) {
                for ($px = 0; $px -lt $cw; $px++) {
                    $c = $crop.GetPixel($px, $py)
                    $minC = [Math]::Min($c.R, [Math]::Min($c.G, $c.B))
                    $maxC = [Math]::Max($c.R, [Math]::Max($c.G, $c.B))
                    if ($minC -ge $WhiteThreshold -and ($maxC - $minC) -le 45) {
                        $crop.SetPixel($px, $py, [System.Drawing.Color]::Black)
                    } else {
                        $crop.SetPixel($px, $py, [System.Drawing.Color]::White)
                    }
                }
            }
        }

        $scaled = New-Object System.Drawing.Bitmap($dw, $dh)
        $g2 = [System.Drawing.Graphics]::FromImage($scaled)
        $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g2.DrawImage($crop, (New-Object System.Drawing.Rectangle(0, 0, $dw, $dh)))
        $g2.Dispose()
        $crop.Dispose()
        $scaled.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
        $scaled.Dispose()
        return Invoke-OcrOnFile $tmp
    } finally {
        if (Test-Path $tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
    }
}

$src = [System.Drawing.Bitmap]::FromFile($ImagePath)
try {
    $timeMask210 = Crop-And-Ocr $src 0.0 0.72 0.34 0.22 1.5 210
    $timeMask228 = Crop-And-Ocr $src 0.0 0.72 0.34 0.22 1.5 228
    $dateMask210 = Crop-And-Ocr $src 0.23 0.76 0.44 0.10 2.0 210
    $dateMask238 = Crop-And-Ocr $src 0.23 0.76 0.44 0.10 2.0 238
    $dateTight236 = Crop-And-Ocr $src 0.24 0.77 0.42 0.085 2.0 236
    $bottomRaw = Crop-And-Ocr $src 0.0 0.68 1.0 0.32 1.35 0

    $topMask = ''
    if (-not $timeMask210 -and -not $timeMask228 -and -not $bottomRaw) {
        $topMask = Crop-And-Ocr $src 0.0 0.0 1.0 0.24 1.35 215
    }

    [pscustomobject]@{
        timeCandidates = @($timeMask210, $timeMask228)
        dateCandidates = @($dateMask210, $dateMask238, $dateTight236)
        rawTexts = @($bottomRaw, $topMask)
    } | ConvertTo-Json -Depth 3
} finally {
    $src.Dispose()
}
