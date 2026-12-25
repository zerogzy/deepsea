# DeepSea Hyper-V thin layer (p3a-vm-infra design.md decisions 2, 3, 5, 7, 8).
#
# Loaded by runner.ps1 only after every parameter passed rules.json. One function per operation.
# Values are passed to Hyper-V cmdlets as parameter values only: nothing here builds a command or
# filter string from a parameter, and nothing calls Invoke-Expression. VM and switch names are looked up
# by comparing the Name property, so wildcard characters in a value would never widen a match.
# Errors carry Exception.Data['DeepSeaCode'] (exists, not_found); runner.ps1 maps access-denied to permission.
# This file is ASCII only: Windows PowerShell 5.1 reads BOM-less files in the ANSI code page.

Set-StrictMode -Version 3
$ErrorActionPreference = 'Stop'

$script:SecureBootTemplate = 'MicrosoftUEFICertificateAuthority'

function New-DeepSeaError([string]$Code, [string]$Message) {
  $e = New-Object System.Exception($Message)
  $e.Data['DeepSeaCode'] = $Code
  return $e
}

# Hyper-V allows several VMs with the same name. Acting on "the first one" could hit a VM that is not ours,
# so more than one match is an error (exists) and nothing is touched.
function Find-DeepSeaVm([string]$Name) {
  $found = @(Hyper-V\Get-VM | Where-Object { $_.Name -ceq $Name })
  if ($found.Count -eq 0) { return $null }
  if ($found.Count -gt 1) { throw (New-DeepSeaError 'exists' 'more than one vm has this name') }
  return $found[0]
}

function Get-DeepSeaVm([string]$Name) {
  $vm = Find-DeepSeaVm $Name
  if ($null -eq $vm) { throw (New-DeepSeaError 'not_found' 'vm not found') }
  return $vm
}

# Switch names are not unique either (switches are told apart by Id). Compared case-insensitively, because
# Hyper-V resolves -SwitchName case-insensitively (review.md item 52): a switch whose name differs only in case
# counts as a clash, never as "this one" or "absent".
function Find-DeepSeaSwitch([string]$Name) {
  $found = @(Hyper-V\Get-VMSwitch | Where-Object { $_.Name -ieq $Name })
  if ($found.Count -eq 0) { return $null }
  if ($found.Count -gt 1) { throw (New-DeepSeaError 'exists' 'more than one switch has this name (ignoring case)') }
  if ($found[0].Name -cne $Name) { throw (New-DeepSeaError 'exists' 'a switch whose name differs only in case exists') }
  return $found[0]
}

# New-VM and Add-VMNetworkAdapter only take a switch name and resolve it case-insensitively: check first that
# exactly one switch has this name, spelled the same. A missing switch must fail here: New-VM would otherwise
# attach to a switch whose name differs only in case (possibly an External one, bypassing the router VM).
function Assert-DeepSeaSwitchUnique([string]$Name) {
  if ($null -eq (Find-DeepSeaSwitch $Name)) { throw (New-DeepSeaError 'not_found' 'switch not found') }
}

# The one switch object with this name (same rules as Find-DeepSeaSwitch; missing is not_found). Adapters are then
# connected to this object with Connect-VMNetworkAdapter -VMSwitch, never by name (p3b-vm-access decision 14, R4-S-1).
function Get-DeepSeaSwitchObject([string]$Name) {
  $sw = Find-DeepSeaSwitch $Name
  if ($null -eq $sw) { throw (New-DeepSeaError 'not_found' 'switch not found') }
  return $sw
}

# Relay VMs and the router's trunk adapter must sit on a Private switch: an Internal or External one would give
# the VM a path to the host or the LAN that bypasses the router VM. Checked before anything is created.
function Get-DeepSeaPrivateSwitch([string]$Name) {
  $sw = Get-DeepSeaSwitchObject $Name
  if ($sw.SwitchType.ToString() -ne 'Private') { throw (New-DeepSeaError 'exists' 'the switch exists and is not Private') }
  return $sw
}

# Case-insensitive: a VM whose name differs only in case also counts, so we never end up with two
# names that people (and Hyper-V Manager) cannot tell apart.
function Assert-DeepSeaVmAbsent([string]$Name) {
  if (@(Hyper-V\Get-VM | Where-Object { $_.Name -ieq $Name }).Count -gt 0) { throw (New-DeepSeaError 'exists' 'vm already exists') }
}

# Common settings: static memory, no checkpoints, secure boot with the template that trusts the Ubuntu shim.
function Set-DeepSeaVmBasics([object]$Vm, [int]$Cpus, [long]$MemoryBytes, [string]$StartAction) {
  Hyper-V\Set-VM -VM $Vm -ProcessorCount $Cpus -StaticMemory -MemoryStartupBytes $MemoryBytes `
    -CheckpointType Disabled -AutomaticStartAction $StartAction -AutomaticStopAction ShutDown -Confirm:$false
  Hyper-V\Set-VMFirmware -VM $Vm -EnableSecureBoot On -SecureBootTemplate $script:SecureBootTemplate -Confirm:$false
}

# Runs $Body; when it throws, removes the half-built VM and rethrows. $Built.vm is the object New-VM returned
# (the body sets it right after New-VM): only that VM is removed, never one found again by name.
function Invoke-DeepSeaBuild([hashtable]$Built, [scriptblock]$Body) {
  try {
    & $Body
  } catch {
    $vm = $Built.vm
    if ($null -ne $vm) {
      try {
        if ((Hyper-V\Get-VM -Id $vm.Id).State -ne 'Off') { Hyper-V\Stop-VM -VM $vm -TurnOff -Force -Confirm:$false }
        Hyper-V\Remove-VM -VM $vm -Force -Confirm:$false
      } catch { }
    }
    throw
  }
}

# Every step after New-VM works on the returned object ($vm), never on the name: another VM with the same
# name (Hyper-V allows it) must not be changed.
function New-DeepSeaVm([object]$P) {
  Assert-DeepSeaVmAbsent $P.name
  $sw = Get-DeepSeaPrivateSwitch $P.switchName
  $vmDir = Join-Path $P.vmRoot $P.name
  $disk = Join-Path $vmDir 'disk.vhdx'
  $built = @{ vm = $null }
  Invoke-DeepSeaBuild $built {
    Hyper-V\New-VHD -Path $disk -ParentPath $P.baseImage -Differencing | Out-Null
    Hyper-V\Resize-VHD -Path $disk -SizeBytes ([long]$P.diskGiB * 1GB)
    # No -SwitchName: New-VM adds one unconnected adapter, connected below to the switch object checked above.
    $vm = Hyper-V\New-VM -Name $P.name -Generation 2 -Path $P.vmRoot -VHDPath $disk `
      -MemoryStartupBytes ([long]$P.memoryMiB * 1MB)
    $built.vm = $vm
    Hyper-V\Connect-VMNetworkAdapter -VMNetworkAdapter (Hyper-V\Get-VMNetworkAdapter -VM $vm) -VMSwitch $sw
    Set-DeepSeaVmBasics $vm $P.cpus ([long]$P.memoryMiB * 1MB) 'Start'
    Hyper-V\Set-VMNetworkAdapterVlan -VM $vm -Access -VlanId $P.vlan
    Hyper-V\Set-VMNetworkAdapter -VM $vm -DhcpGuard On -RouterGuard On -MacAddressSpoofing Off
    Hyper-V\Add-VMDvdDrive -VM $vm -Path $P.seedPath
    Hyper-V\Set-VMFirmware -VM $vm -FirstBootDevice (Hyper-V\Get-VMHardDiskDrive -VM $vm)
    Hyper-V\Start-VM -VM $vm
  }
  return $null
}

function New-DeepSeaRouterVm([object]$P) {
  Assert-DeepSeaVmAbsent $P.name
  $trunkSw = Get-DeepSeaPrivateSwitch $P.switchName
  # The uplink is the Default Switch (Internal): only taken as an object, its type is not checked.
  $uplinkSw = Get-DeepSeaSwitchObject $P.uplinkSwitch
  $vmDir = Join-Path $P.vmRoot $P.name
  $disk = Join-Path $vmDir 'disk.vhdx'
  $built = @{ vm = $null }
  Invoke-DeepSeaBuild $built {
    Hyper-V\New-VHD -Path $disk -ParentPath $P.baseImage -Differencing | Out-Null
    $vm = Hyper-V\New-VM -Name $P.name -Generation 2 -Path $P.vmRoot -VHDPath $disk -MemoryStartupBytes 1GB
    $built.vm = $vm
    Set-DeepSeaVmBasics $vm 1 1GB 'Start'
    # New-VM adds one unconnected adapter; replace it with two named adapters with fixed MACs.
    Hyper-V\Get-VMNetworkAdapter -VM $vm | Hyper-V\Remove-VMNetworkAdapter -Confirm:$false
    $trunk = Hyper-V\Add-VMNetworkAdapter -VM $vm -Name 'trunk' -StaticMacAddress $P.trunkMac -Passthru
    Hyper-V\Connect-VMNetworkAdapter -VMNetworkAdapter $trunk -VMSwitch $trunkSw
    $uplink = Hyper-V\Add-VMNetworkAdapter -VM $vm -Name 'uplink' -StaticMacAddress $P.uplinkMac -Passthru
    Hyper-V\Connect-VMNetworkAdapter -VMNetworkAdapter $uplink -VMSwitch $uplinkSw
    Hyper-V\Set-VMNetworkAdapterVlan -VMNetworkAdapter $trunk -Trunk -AllowedVlanIdList '2-4094' -NativeVlanId 1
    Hyper-V\Add-VMDvdDrive -VM $vm -Path $P.seedPath
    Hyper-V\Set-VMFirmware -VM $vm -FirstBootDevice (Hyper-V\Get-VMHardDiskDrive -VM $vm)
    Hyper-V\Start-VM -VM $vm
  }
  return $null
}

function New-DeepSeaBuildVm([object]$P) {
  Assert-DeepSeaVmAbsent $P.name
  Assert-DeepSeaSwitchUnique $P.switchName
  $built = @{ vm = $null }
  Invoke-DeepSeaBuild $built {
    if ($P.parentDisk -eq '') {
      Hyper-V\New-VHD -Path $P.diskPath -SizeBytes ([long]$P.diskGiB * 1GB) -Dynamic | Out-Null
    } else {
      Hyper-V\New-VHD -Path $P.diskPath -ParentPath $P.parentDisk -Differencing | Out-Null
    }
    $vm = Hyper-V\New-VM -Name $P.name -Generation 2 -Path $P.vmRoot -VHDPath $P.diskPath `
      -MemoryStartupBytes ([long]$P.memoryMiB * 1MB) -SwitchName $P.switchName
    $built.vm = $vm
    Set-DeepSeaVmBasics $vm $P.cpus ([long]$P.memoryMiB * 1MB) 'Nothing'
    $first = $null
    foreach ($dvd in @($P.dvdPaths)) {
      $drive = Hyper-V\Add-VMDvdDrive -VM $vm -Path $dvd -Passthru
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

function Start-DeepSeaVm([object]$P) {
  $vm = Get-DeepSeaVm $P.name
  if ($vm.State -ne 'Running') { Hyper-V\Start-VM -VM $vm }
  return $null
}

# Graceful shutdown first; after graceSec seconds without reaching Off, turn it off.
function Stop-DeepSeaVm([object]$P) {
  $vm = Get-DeepSeaVm $P.name
  if ($vm.State -eq 'Off') { return $null }
  $job = Hyper-V\Stop-VM -VM $vm -Force -AsJob -Confirm:$false
  $deadline = (Get-Date).AddSeconds([int]$P.graceSec)
  while ((Get-Date) -lt $deadline) {
    if ((Get-DeepSeaVm $P.name).State -eq 'Off') { break }
    Start-Sleep -Milliseconds 500
  }
  if ((Get-DeepSeaVm $P.name).State -ne 'Off') {
    Hyper-V\Stop-VM -VM (Get-DeepSeaVm $P.name) -TurnOff -Force -Confirm:$false
  }
  Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
  return $null
}

function Restart-DeepSeaVm([object]$P) {
  Stop-DeepSeaVm $P | Out-Null
  Hyper-V\Start-VM -VM (Get-DeepSeaVm $P.name)
  return $null
}

# Turn off and remove the VM. Its directory is removed by the TS side after a realpath check.
function Remove-DeepSeaVm([object]$P) {
  $vm = Find-DeepSeaVm $P.name
  if ($null -eq $vm) { return [ordered]@{ removed = $false } }
  if ($vm.State -ne 'Off') { Hyper-V\Stop-VM -VM $vm -TurnOff -Force -Confirm:$false }
  Hyper-V\Remove-VM -VM $vm -Force -Confirm:$false
  return [ordered]@{ removed = $true }
}

function Dismount-DeepSeaSeed([object]$P) {
  $vm = Get-DeepSeaVm $P.name
  foreach ($d in @(Hyper-V\Get-VMDvdDrive -VM $vm)) {
    if ($null -ne $d.Path -and $d.Path -ne '') { Hyper-V\Set-VMDvdDrive -VMDvdDrive $d -Path $null }
  }
  return $null
}

function Get-DeepSeaVmState([object]$P) {
  $vm = Find-DeepSeaVm $P.name
  if ($null -eq $vm) { return [ordered]@{ state = $null } }
  return [ordered]@{ state = $vm.State.ToString() }
}

function Get-DeepSeaVmInfo([object]$P) {
  $vm = Get-DeepSeaVm $P.name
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

function Get-DeepSeaVmList([object]$P) {
  $out = @()
  foreach ($vm in @(Hyper-V\Get-VM | Where-Object { $_.Name.StartsWith($P.prefix, [System.StringComparison]::Ordinal) })) {
    $out += [ordered]@{ name = $vm.Name; state = $vm.State.ToString(); path = $vm.Path }
  }
  return , $out
}

function Get-DeepSeaSwitch([object]$P) {
  $sw = Find-DeepSeaSwitch $P.switchName
  if ($null -eq $sw) { return $null }
  return [ordered]@{ name = $sw.Name; switchType = $sw.SwitchType.ToString() }
}

function Get-DeepSeaSwitchList([object]$P) {
  $out = @()
  foreach ($sw in @(Hyper-V\Get-VMSwitch | Where-Object { $_.Name.StartsWith($P.prefix, [System.StringComparison]::Ordinal) })) {
    $out += [ordered]@{ name = $sw.Name; switchType = $sw.SwitchType.ToString() }
  }
  return , $out
}

function New-DeepSeaSwitch([object]$P) {
  if ($null -ne (Find-DeepSeaSwitch $P.switchName)) { throw (New-DeepSeaError 'exists' 'switch already exists') }
  Hyper-V\New-VMSwitch -Name $P.switchName -SwitchType Private | Out-Null
  return $null
}

function Remove-DeepSeaSwitch([object]$P) {
  $sw = Find-DeepSeaSwitch $P.switchName
  if ($null -eq $sw) { return [ordered]@{ removed = $false } }
  # -Force would silently disconnect any VM still attached (a relay VM would lose its network): refuse instead,
  # the caller removes the VMs first.
  $attached = @(Hyper-V\Get-VMNetworkAdapter -All | Where-Object { $_.SwitchId -eq $sw.Id })
  if ($attached.Count -gt 0) { throw (New-DeepSeaError 'exists' 'switch still has network adapters connected') }
  Hyper-V\Remove-VMSwitch -VMSwitch $sw -Force -Confirm:$false
  return [ordered]@{ removed = $true }
}

# Checked by removeNetwork before it removes the router VM: if any VM other than exceptVm (compared by Id)
# still has an adapter on the switch, removing the switch would fail afterwards, with the router already gone.
# A missing switch passes (nothing to remove); a missing exceptVm excludes nothing.
function Assert-DeepSeaSwitchFree([object]$P) {
  $sw = Find-DeepSeaSwitch $P.switchName
  if ($null -eq $sw) { return $null }
  $except = Find-DeepSeaVm $P.exceptVm
  $others = @(Hyper-V\Get-VMNetworkAdapter -All | Where-Object {
      $_.SwitchId -eq $sw.Id -and ($null -eq $except -or $_.VMId -ne $except.Id)
    })
  if ($others.Count -gt 0) { throw (New-DeepSeaError 'exists' 'switch still has network adapters of other vms connected') }
  return $null
}

# The access VLANs in use on a switch (p3b-vm-access design.md decision 2): every VM network adapter connected to
# the switch (looked up by object, by Id) in Access mode with a non-zero VLAN. Trunk and untagged adapters (the router)
# are skipped. A missing switch is not_found.
function Get-DeepSeaSwitchVlans([object]$P) {
  $sw = Get-DeepSeaSwitchObject $P.switchName
  $out = @()
  foreach ($a in @(Hyper-V\Get-VMNetworkAdapter -All | Where-Object { $_.SwitchId -eq $sw.Id })) {
    $v = Hyper-V\Get-VMNetworkAdapterVlan -VMNetworkAdapter $a
    if ($v.OperationMode.ToString() -eq 'Access' -and [int]$v.AccessVlanId -gt 0) {
      $out += [ordered]@{ vmName = $a.VMName; vlan = [int]$v.AccessVlanId }
    }
  }
  return , $out
}

# Types text on the VM's virtual keyboard (Msvm_Keyboard), one TypeKey per character.
# TypeText is not used: on the Ubuntu 24.04.5 installer it returned 0 but no letters arrived
# (only TypeKey reached the console). The keyboardText rule allows only a-z, CR and LF:
# a-z are sent as the virtual-key code of the upper-case letter (no Shift gives lower case),
# CR and LF as the Enter key (13). A non-zero return value fails the op.
function Send-DeepSeaKey([object]$Kb, [uint32]$Code) {
  $r = Invoke-CimMethod -InputObject $Kb -MethodName 'TypeKey' -Arguments @{ keyCode = $Code }
  if ($r.ReturnValue -ne 0) { throw (New-DeepSeaError 'hyperv' ('TypeKey returned ' + [string]$r.ReturnValue)) }
}

function Send-DeepSeaKeys([object]$P) {
  $vm = Get-DeepSeaVm $P.name
  # Msvm_ComputerSystem.Name is the VM id (a GUID); compare as text, case-insensitively.
  $id = $vm.Id.ToString()
  $cs = @(Get-CimInstance -Namespace 'root\virtualization\v2' -ClassName 'Msvm_ComputerSystem' |
      Where-Object { $_.Name -eq $id })
  if ($cs.Count -eq 0) { throw (New-DeepSeaError 'not_found' 'vm computer system not found') }
  $kb = @(Get-CimAssociatedInstance -InputObject $cs[0] -ResultClassName 'Msvm_Keyboard')
  if ($kb.Count -eq 0) { throw (New-DeepSeaError 'not_found' 'vm keyboard not found') }
  foreach ($ch in $P.text.ToCharArray()) {
    $c = [int]$ch
    if ($c -eq 13 -or $c -eq 10) {
      Send-DeepSeaKey $kb[0] 13
    } elseif ($c -ge 97 -and $c -le 122) {
      Send-DeepSeaKey $kb[0] ([uint32]($c - 32))
    } else {
      throw (New-DeepSeaError 'bad_param' 'text')
    }
  }
  return $null
}

function Convert-DeepSeaVhd([object]$P) {
  Hyper-V\Convert-VHD -Path $P.source -DestinationPath $P.dest -VHDType Dynamic
  return $null
}

function Get-DeepSeaVhd([object]$P) {
  $vhd = Hyper-V\Get-VHD -Path $P.path
  return [ordered]@{ path = $vhd.Path; parentPath = [string]$vhd.ParentPath; vhdType = $vhd.VhdType.ToString(); size = $vhd.Size; fileSize = $vhd.FileSize }
}

function Invoke-DeepSeaHyperVOp {
  param([Parameter(Mandatory)][string]$Op, [Parameter(Mandatory)][object]$Params)
  switch -CaseSensitive ($Op) {
    'createVm' { return New-DeepSeaVm $Params }
    'startVm' { return Start-DeepSeaVm $Params }
    'stopVm' { return Stop-DeepSeaVm $Params }
    'restartVm' { return Restart-DeepSeaVm $Params }
    'removeVm' { return Remove-DeepSeaVm $Params }
    'ejectSeed' { return Dismount-DeepSeaSeed $Params }
    'getVmState' { return Get-DeepSeaVmState $Params }
    'inspectVm' { return Get-DeepSeaVmInfo $Params }
    'listVms' { return , (Get-DeepSeaVmList $Params) }
    'getSwitch' { return Get-DeepSeaSwitch $Params }
    'listSwitches' { return , (Get-DeepSeaSwitchList $Params) }
    'createSwitch' { return New-DeepSeaSwitch $Params }
    'removeSwitch' { return Remove-DeepSeaSwitch $Params }
    'checkSwitchFree' { return Assert-DeepSeaSwitchFree $Params }
    'listSwitchVlans' { return , (Get-DeepSeaSwitchVlans $Params) }
    'createRouterVm' { return New-DeepSeaRouterVm $Params }
    'createBuildVm' { return New-DeepSeaBuildVm $Params }
    'typeText' { return Send-DeepSeaKeys $Params }
    'convertVhd' { return Convert-DeepSeaVhd $Params }
    'getVhd' { return Get-DeepSeaVhd $Params }
  }
  throw (New-DeepSeaError 'bad_param' 'unknown operation')
}

Export-ModuleMember -Function Invoke-DeepSeaHyperVOp
