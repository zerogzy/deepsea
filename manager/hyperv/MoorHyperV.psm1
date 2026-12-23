# Moor Hyper-V thin layer (p3a-vm-infra design.md decisions 2, 3, 5, 7, 8).
#
# Loaded by runner.ps1 only after every parameter passed rules.json. One function per operation.
# Values are passed to Hyper-V cmdlets as parameter values only: nothing here builds a command or
# filter string from a parameter, and nothing calls Invoke-Expression. VM and switch names are looked up
# by comparing the Name property, so wildcard characters in a value would never widen a match.
# Errors carry Exception.Data['MoorCode'] (exists, not_found); runner.ps1 maps access-denied to permission.
# This file is ASCII only: Windows PowerShell 5.1 reads BOM-less files in the ANSI code page.

Set-StrictMode -Version 3
$ErrorActionPreference = 'Stop'

$script:SecureBootTemplate = 'MicrosoftUEFICertificateAuthority'

function New-MoorError([string]$Code, [string]$Message) {
  $e = New-Object System.Exception($Message)
  $e.Data['MoorCode'] = $Code
  return $e
}

function Find-MoorVm([string]$Name) {
  $found = @(Hyper-V\Get-VM | Where-Object { $_.Name -ceq $Name })
  if ($found.Count -eq 0) { return $null }
  return $found[0]
}

function Get-MoorVm([string]$Name) {
  $vm = Find-MoorVm $Name
  if ($null -eq $vm) { throw (New-MoorError 'not_found' 'vm not found') }
  return $vm
}

function Find-MoorSwitch([string]$Name) {
  $found = @(Hyper-V\Get-VMSwitch | Where-Object { $_.Name -ceq $Name })
  if ($found.Count -eq 0) { return $null }
  return $found[0]
}

function Assert-MoorVmAbsent([string]$Name) {
  if ($null -ne (Find-MoorVm $Name)) { throw (New-MoorError 'exists' 'vm already exists') }
}

# Common settings: static memory, no checkpoints, secure boot with the template that trusts the Ubuntu shim.
function Set-MoorVmBasics([object]$Vm, [int]$Cpus, [long]$MemoryBytes, [string]$StartAction) {
  Hyper-V\Set-VM -VM $Vm -ProcessorCount $Cpus -StaticMemory -MemoryStartupBytes $MemoryBytes `
    -CheckpointType Disabled -AutomaticStartAction $StartAction -AutomaticStopAction ShutDown -Confirm:$false
  Hyper-V\Set-VMFirmware -VM $Vm -EnableSecureBoot On -SecureBootTemplate $script:SecureBootTemplate -Confirm:$false
}

# Runs $Body; when it throws, removes the half-built VM (if any) and rethrows.
function Invoke-MoorBuild([string]$Name, [scriptblock]$Body) {
  try {
    & $Body
  } catch {
    $vm = Find-MoorVm $Name
    if ($null -ne $vm) {
      try {
        if ($vm.State -ne 'Off') { Hyper-V\Stop-VM -VM $vm -TurnOff -Force -Confirm:$false }
        Hyper-V\Remove-VM -VM $vm -Force -Confirm:$false
      } catch { }
    }
    throw
  }
}

function New-MoorVm([object]$P) {
  Assert-MoorVmAbsent $P.name
  $vmDir = Join-Path $P.vmRoot $P.name
  $disk = Join-Path $vmDir 'disk.vhdx'
  Invoke-MoorBuild $P.name {
    Hyper-V\New-VHD -Path $disk -ParentPath $P.baseImage -Differencing | Out-Null
    Hyper-V\Resize-VHD -Path $disk -SizeBytes ([long]$P.diskGiB * 1GB)
    $vm = Hyper-V\New-VM -Name $P.name -Generation 2 -Path $P.vmRoot -VHDPath $disk `
      -MemoryStartupBytes ([long]$P.memoryMiB * 1MB) -SwitchName $P.switchName
    Set-MoorVmBasics $vm $P.cpus ([long]$P.memoryMiB * 1MB) 'Start'
    Hyper-V\Set-VMNetworkAdapterVlan -VMName $P.name -Access -VlanId $P.vlan
    Hyper-V\Set-VMNetworkAdapter -VMName $P.name -DhcpGuard On -RouterGuard On -MacAddressSpoofing Off
    Hyper-V\Add-VMDvdDrive -VMName $P.name -Path $P.seedPath
    Hyper-V\Set-VMFirmware -VM $vm -FirstBootDevice (Hyper-V\Get-VMHardDiskDrive -VM $vm)
    Hyper-V\Start-VM -VM $vm
  }
  return $null
}

function New-MoorRouterVm([object]$P) {
  Assert-MoorVmAbsent $P.name
  $vmDir = Join-Path $P.vmRoot $P.name
  $disk = Join-Path $vmDir 'disk.vhdx'
  Invoke-MoorBuild $P.name {
    Hyper-V\New-VHD -Path $disk -ParentPath $P.baseImage -Differencing | Out-Null
    $vm = Hyper-V\New-VM -Name $P.name -Generation 2 -Path $P.vmRoot -VHDPath $disk -MemoryStartupBytes 1GB
    Set-MoorVmBasics $vm 1 1GB 'Start'
    # New-VM adds one unconnected adapter; replace it with two named adapters with fixed MACs.
    Hyper-V\Get-VMNetworkAdapter -VM $vm | Hyper-V\Remove-VMNetworkAdapter -Confirm:$false
    Hyper-V\Add-VMNetworkAdapter -VM $vm -Name 'trunk' -SwitchName $P.switchName -StaticMacAddress $P.trunkMac
    Hyper-V\Add-VMNetworkAdapter -VM $vm -Name 'uplink' -SwitchName $P.uplinkSwitch -StaticMacAddress $P.uplinkMac
    Hyper-V\Set-VMNetworkAdapterVlan -VMName $P.name -VMNetworkAdapterName 'trunk' -Trunk -AllowedVlanIdList '2-4094' -NativeVlanId 1
    Hyper-V\Add-VMDvdDrive -VMName $P.name -Path $P.seedPath
    Hyper-V\Set-VMFirmware -VM $vm -FirstBootDevice (Hyper-V\Get-VMHardDiskDrive -VM $vm)
    Hyper-V\Start-VM -VM $vm
  }
  return $null
}

function New-MoorBuildVm([object]$P) {
  Assert-MoorVmAbsent $P.name
  Invoke-MoorBuild $P.name {
    if ($P.parentDisk -eq '') {
      Hyper-V\New-VHD -Path $P.diskPath -SizeBytes ([long]$P.diskGiB * 1GB) -Dynamic | Out-Null
    } else {
      Hyper-V\New-VHD -Path $P.diskPath -ParentPath $P.parentDisk -Differencing | Out-Null
    }
    $vm = Hyper-V\New-VM -Name $P.name -Generation 2 -Path $P.vmRoot -VHDPath $P.diskPath `
      -MemoryStartupBytes ([long]$P.memoryMiB * 1MB) -SwitchName $P.switchName
    Set-MoorVmBasics $vm $P.cpus ([long]$P.memoryMiB * 1MB) 'Nothing'
    $first = $null
    foreach ($dvd in @($P.dvdPaths)) {
      $drive = Hyper-V\Add-VMDvdDrive -VMName $P.name -Path $dvd -Passthru
      if ($null -eq $first) { $first = $drive }
    }
    Hyper-V\Set-VMComPort -VM $vm -Number 1 -Path ('\\.\pipe\' + $P.pipeName)
    if ($P.parentDisk -eq '' -and $null -ne $first) {
      Hyper-V\Set-VMFirmware -VM $vm -FirstBootDevice $first
    } else {
      Hyper-V\Set-VMFirmware -VM $vm -FirstBootDevice (Hyper-V\Get-VMHardDiskDrive -VM $vm)
    }
  }
  return $null
}

function Start-MoorVm([object]$P) {
  $vm = Get-MoorVm $P.name
  if ($vm.State -ne 'Running') { Hyper-V\Start-VM -VM $vm }
  return $null
}

# Graceful shutdown first; after graceSec seconds without reaching Off, turn it off.
function Stop-MoorVm([object]$P) {
  $vm = Get-MoorVm $P.name
  if ($vm.State -eq 'Off') { return $null }
  $job = Hyper-V\Stop-VM -VM $vm -Force -AsJob -Confirm:$false
  $deadline = (Get-Date).AddSeconds([int]$P.graceSec)
  while ((Get-Date) -lt $deadline) {
    if ((Get-MoorVm $P.name).State -eq 'Off') { break }
    Start-Sleep -Milliseconds 500
  }
  if ((Get-MoorVm $P.name).State -ne 'Off') {
    Hyper-V\Stop-VM -VM (Get-MoorVm $P.name) -TurnOff -Force -Confirm:$false
  }
  Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
  return $null
}

function Restart-MoorVm([object]$P) {
  Stop-MoorVm $P | Out-Null
  Hyper-V\Start-VM -VM (Get-MoorVm $P.name)
  return $null
}

# Turn off and remove the VM. Its directory is removed by the TS side after a realpath check.
function Remove-MoorVm([object]$P) {
  $vm = Find-MoorVm $P.name
  if ($null -eq $vm) { return [ordered]@{ removed = $false } }
  if ($vm.State -ne 'Off') { Hyper-V\Stop-VM -VM $vm -TurnOff -Force -Confirm:$false }
  Hyper-V\Remove-VM -VM $vm -Force -Confirm:$false
  return [ordered]@{ removed = $true }
}

function Dismount-MoorSeed([object]$P) {
  $vm = Get-MoorVm $P.name
  foreach ($d in @(Hyper-V\Get-VMDvdDrive -VM $vm)) {
    if ($null -ne $d.Path -and $d.Path -ne '') { Hyper-V\Set-VMDvdDrive -VMDvdDrive $d -Path $null }
  }
  return $null
}

function Get-MoorVmState([object]$P) {
  $vm = Find-MoorVm $P.name
  if ($null -eq $vm) { return [ordered]@{ state = $null } }
  return [ordered]@{ state = $vm.State.ToString() }
}

function Get-MoorVmInfo([object]$P) {
  $vm = Get-MoorVm $P.name
  $fw = Hyper-V\Get-VMFirmware -VM $vm
  $mem = Hyper-V\Get-VMMemory -VM $vm
  $adapters = @()
  foreach ($a in @(Hyper-V\Get-VMNetworkAdapter -VM $vm)) {
    $v = Hyper-V\Get-VMNetworkAdapterVlan -VMNetworkAdapter $a
    $adapters += [ordered]@{
      name = $a.Name
      switchName = $a.SwitchName
      macAddress = $a.MacAddress
      dhcpGuard = $a.DhcpGuard.ToString()
      routerGuard = $a.RouterGuard.ToString()
      macAddressSpoofing = $a.MacAddressSpoofing.ToString()
      vlanMode = $v.OperationMode.ToString()
      accessVlanId = $v.AccessVlanId
      nativeVlanId = $v.NativeVlanId
      allowedVlanIdList = [string]$v.AllowedVlanIdListString
    }
  }
  $disks = @()
  foreach ($d in @(Hyper-V\Get-VMHardDiskDrive -VM $vm)) {
    $vhd = Hyper-V\Get-VHD -Path $d.Path
    $disks += [ordered]@{ path = $d.Path; parentPath = [string]$vhd.ParentPath; size = $vhd.Size }
  }
  $dvds = @()
  foreach ($d in @(Hyper-V\Get-VMDvdDrive -VM $vm)) { $dvds += [string]$d.Path }
  return [ordered]@{
    name = $vm.Name
    state = $vm.State.ToString()
    generation = $vm.Generation
    path = $vm.Path
    processorCount = $vm.ProcessorCount
    dynamicMemory = [bool]$mem.DynamicMemoryEnabled
    memoryStartupMiB = [long]($mem.Startup / 1MB)
    checkpointType = $vm.CheckpointType.ToString()
    automaticStartAction = $vm.AutomaticStartAction.ToString()
    secureBoot = $fw.SecureBoot.ToString()
    secureBootTemplate = [string]$fw.SecureBootTemplate
    adapters = $adapters
    disks = $disks
    dvds = $dvds
  }
}

function Get-MoorVmList([object]$P) {
  $out = @()
  foreach ($vm in @(Hyper-V\Get-VM | Where-Object { $_.Name.StartsWith($P.prefix, [System.StringComparison]::Ordinal) })) {
    $out += [ordered]@{ name = $vm.Name; state = $vm.State.ToString(); path = $vm.Path }
  }
  return , $out
}

function Get-MoorSwitch([object]$P) {
  $sw = Find-MoorSwitch $P.switchName
  if ($null -eq $sw) { return $null }
  return [ordered]@{ name = $sw.Name; switchType = $sw.SwitchType.ToString() }
}

function Get-MoorSwitchList([object]$P) {
  $out = @()
  foreach ($sw in @(Hyper-V\Get-VMSwitch | Where-Object { $_.Name.StartsWith($P.prefix, [System.StringComparison]::Ordinal) })) {
    $out += [ordered]@{ name = $sw.Name; switchType = $sw.SwitchType.ToString() }
  }
  return , $out
}

function New-MoorSwitch([object]$P) {
  if ($null -ne (Find-MoorSwitch $P.switchName)) { throw (New-MoorError 'exists' 'switch already exists') }
  Hyper-V\New-VMSwitch -Name $P.switchName -SwitchType Private | Out-Null
  return $null
}

function Remove-MoorSwitch([object]$P) {
  $sw = Find-MoorSwitch $P.switchName
  if ($null -eq $sw) { return [ordered]@{ removed = $false } }
  Hyper-V\Remove-VMSwitch -VMSwitch $sw -Force -Confirm:$false
  return [ordered]@{ removed = $true }
}

# Types text on the VM's virtual keyboard (Msvm_Keyboard), one TypeKey per character.
# TypeText is not used: on the Ubuntu 24.04.5 installer it returned 0 but no letters arrived
# (only TypeKey reached the console). The keyboardText rule allows only a-z, CR and LF:
# a-z are sent as the virtual-key code of the upper-case letter (no Shift gives lower case),
# CR and LF as the Enter key (13). A non-zero return value fails the op.
function Send-MoorKey([object]$Kb, [uint32]$Code) {
  $r = Invoke-CimMethod -InputObject $Kb -MethodName 'TypeKey' -Arguments @{ keyCode = $Code }
  if ($r.ReturnValue -ne 0) { throw (New-MoorError 'hyperv' ('TypeKey returned ' + [string]$r.ReturnValue)) }
}

function Send-MoorKeys([object]$P) {
  $vm = Get-MoorVm $P.name
  # Msvm_ComputerSystem.Name is the VM id (a GUID); compare as text, case-insensitively.
  $id = $vm.Id.ToString()
  $cs = @(Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName 'Msvm_ComputerSystem' |
      Where-Object { $_.Name -eq $id })
  if ($cs.Count -eq 0) { throw (New-MoorError 'not_found' 'vm computer system not found') }
  $kb = @(Get-CimAssociatedInstance -InputObject $cs[0] -ResultClassName 'Msvm_Keyboard')
  if ($kb.Count -eq 0) { throw (New-MoorError 'not_found' 'vm keyboard not found') }
  foreach ($ch in $P.text.ToCharArray()) {
    $c = [int]$ch
    if ($c -eq 13 -or $c -eq 10) {
      Send-MoorKey $kb[0] 13
    } elseif ($c -ge 97 -and $c -le 122) {
      Send-MoorKey $kb[0] ([uint32]($c - 32))
    } else {
      throw (New-MoorError 'bad_param' 'text')
    }
  }
  return $null
}

function Convert-MoorVhd([object]$P) {
  Hyper-V\Convert-VHD -Path $P.source -DestinationPath $P.dest -VHDType Dynamic
  return $null
}

function Get-MoorVhd([object]$P) {
  $vhd = Hyper-V\Get-VHD -Path $P.path
  return [ordered]@{ path = $vhd.Path; parentPath = [string]$vhd.ParentPath; vhdType = $vhd.VhdType.ToString(); size = $vhd.Size; fileSize = $vhd.FileSize }
}

function Invoke-MoorHyperVOp {
  param([Parameter(Mandatory)][string]$Op, [Parameter(Mandatory)][object]$Params)
  switch -CaseSensitive ($Op) {
    'createVm' { return New-MoorVm $Params }
    'startVm' { return Start-MoorVm $Params }
    'stopVm' { return Stop-MoorVm $Params }
    'restartVm' { return Restart-MoorVm $Params }
    'removeVm' { return Remove-MoorVm $Params }
    'ejectSeed' { return Dismount-MoorSeed $Params }
    'getVmState' { return Get-MoorVmState $Params }
    'inspectVm' { return Get-MoorVmInfo $Params }
    'listVms' { return , (Get-MoorVmList $Params) }
    'getSwitch' { return Get-MoorSwitch $Params }
    'listSwitches' { return , (Get-MoorSwitchList $Params) }
    'createSwitch' { return New-MoorSwitch $Params }
    'removeSwitch' { return Remove-MoorSwitch $Params }
    'createRouterVm' { return New-MoorRouterVm $Params }
    'createBuildVm' { return New-MoorBuildVm $Params }
    'typeText' { return Send-MoorKeys $Params }
    'convertVhd' { return Convert-MoorVhd $Params }
    'getVhd' { return Get-MoorVhd $Params }
  }
  throw (New-MoorError 'bad_param' 'unknown operation')
}

Export-ModuleMember -Function Invoke-MoorHyperVOp
