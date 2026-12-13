<#
.SYNOPSIS
    Flash NanoVNA-H firmware via DFU on Windows using dfu-util.

.DESCRIPTION
    Auto-detects a connected NanoVNA (STM32 Virtual COM Port VID_0483&PID_5740),
    reboots it into DFU mode if needed, optionally backs up flash or calibration
    data, and flashes the target .bin firmware via dfu-util.

.EXAMPLE
    .\tools\flash-win.ps1
    .\tools\flash-win.ps1 -Firmware build\H.bin -NoBackup
#>
param(
    [string]$Firmware = "build\H.bin",
    [string]$Port = "",
    [switch]$NoBackup,
    [switch]$CalBackupOnly,
    [string]$DfuUtil = ""
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $Firmware)) {
    throw "Firmware file not found: $Firmware"
}

if (-not $DfuUtil) {
    $cmd = Get-Command dfu-util -ErrorAction SilentlyContinue
    if ($cmd) {
        $DfuUtil = $cmd.Source
    } else {
        $scoopBin = Get-ChildItem "$env:USERPROFILE\scoop\apps\dfu-util" -Recurse -Filter "dfu-util.exe" -ErrorAction SilentlyContinue |
            Select-Object -First 1 -ExpandProperty FullName
        if ($scoopBin) {
            $DfuUtil = $scoopBin
        } else {
            throw "dfu-util.exe not found in PATH or Scoop."
        }
    }
}

$dfuList = & $DfuUtil -l 2>&1 | Out-String
if ($dfuList -notmatch "0483:df11") {
    if (-not $Port) {
        $dev = Get-PnpDevice -PresentOnly | Where-Object {
            $_.InstanceId -match "VID_0483&PID_5740" -and $_.FriendlyName -match "\((COM\d+)\)"
        } | Select-Object -First 1
        if ($dev -and $dev.FriendlyName -match "\((COM\d+)\)") {
            $Port = $Matches[1]
        }
    }
    if (-not $Port) {
        throw "No NanoVNA in DFU mode (0483:df11) or serial mode (0483:5740) found."
    }

    Write-Host "Rebooting NanoVNA on $Port into DFU mode..."
    $sp = New-Object System.IO.Ports.SerialPort $Port, 115200, None, 8, One
    $sp.Open()
    $sp.Write("`r`nreset dfu`r`n")
    $sp.Close()

    $found = $false
    for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Seconds 1
        $dfuList = & $DfuUtil -l 2>&1 | Out-String
        if ($dfuList -match "0483:df11") {
            $found = $true
            break
        }
    }
    if (-not $found) {
        throw "Device did not enter DFU mode (0483:df11). Hold jog button while powering on."
    }
}

if (-not $NoBackup) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    if ($CalBackupOnly) {
        $backupFile = "h-cal-backup-$stamp.bin"
        Write-Host "Backing up 32 KB calibration area to $backupFile..."
        & $DfuUtil -d 0483:df11 -a 0 -s 0x08018000:32768 -U $backupFile
    } else {
        $backupFile = "h-backup-$stamp.bin"
        Write-Host "Backing up 128 KB flash to $backupFile..."
        & $DfuUtil -d 0483:df11 -a 0 -s 0x08000000:131072 -U $backupFile
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Backup failed with exit code $LASTEXITCODE"
    }
}

Write-Host "Flashing $Firmware..."
& $DfuUtil -d 0483:df11 -a 0 -s 0x08000000:leave -D $Firmware
if ($LASTEXITCODE -ne 0) {
    throw "Flash failed with exit code $LASTEXITCODE"
}

Write-Host "Done. Power-cycle the NanoVNA-H (off, then on) if it remains in DFU mode."
