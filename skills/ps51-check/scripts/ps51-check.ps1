# Checks .ps1/.psm1 files for what breaks in Windows PowerShell 5.1. Reads only; never runs the checked files.
param(
    [Parameter(Mandatory = $true, Position = 0, ValueFromRemainingArguments = $true)][string[]]$Path,
    [switch]$Json
)

# a file or folder that cannot be read must never count as checked
$ErrorActionPreference = 'Stop'
trap {
    [Console]::Error.WriteLine("Not checked: $($_.Exception.Message)")
    exit 2
}

if ($PSVersionTable.PSVersion.Major -ne 5) {
    [Console]::Error.WriteLine('Run this with powershell.exe (5.1). It uses the 5.1 parser and cmdlets as the reference.')
    exit 2
}

$newCommands = 'Test-Json', 'Join-String', 'Get-Error', 'Remove-Alias', 'ConvertFrom-Markdown', 'Show-Markdown', 'Get-Uptime', 'Remove-Service'
$newVariables = 'IsWindows', 'IsLinux', 'IsMacOS', 'IsCoreCLR', 'PSStyle', 'PSNativeCommandUseErrorActionPreference'
# exist only on registry or certificate paths, so Get-Command does not list them
$providerParameters = 'Type', 'CodeSigningCert', 'DocumentEncryptionCert', 'DnsName', 'Eku', 'ExpiringInDays', 'SSLServerAuthentication'
$newEncodings = 'utf8NoBOM', 'utf8BOM', 'ansi'
$ansiWriters = 'Set-Content', 'Add-Content'
$commonParameters = [System.Management.Automation.PSCmdlet]::CommonParameters + [System.Management.Automation.PSCmdlet]::OptionalCommonParameters
$builtins = @{}
$findings = New-Object System.Collections.ArrayList

Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility
$PSModuleAutoLoadingPreference = 'None' # looking up unknown names would load every installed module

function Add-Finding($File, $Line, $Rule, $Level, $Message) {
    [void]$findings.Add([pscustomobject]@{ file = $File; line = $Line; rule = $Rule; level = $Level; message = $Message })
}

function Get-BuiltinCommand($Name) {
    if ($builtins.ContainsKey($Name)) { return $builtins[$Name] }
    $command = Get-Command -Name ([WildcardPattern]::Escape($Name)) -CommandType Alias, Cmdlet, Function -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command -is [System.Management.Automation.AliasInfo]) { $command = $command.ResolvedCommand }
    $builtins[$Name] = if ($command -and $command.ModuleName -like 'Microsoft.PowerShell.*') { $command }
    $builtins[$Name]
}

function Test-ParameterName($Command, $Name) {
    if ($providerParameters -contains $Name) { return $true }
    if ($commonParameters | Where-Object { $_ -like "$Name*" }) { return $true }
    foreach ($parameter in $Command.Parameters.Values) {
        if ($parameter.Name -like "$Name*") { return $true }
        if ($parameter.Aliases | Where-Object { $_ -like "$Name*" }) { return $true }
    }
    $false
}

function Test-File($File) {
    $bytes = [System.IO.File]::ReadAllBytes($File)
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) -or
        ($bytes.Length -ge 2 -and (($bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) -or ($bytes[0] -eq 0xFE -and $bytes[1] -eq 0xFF)))
    if (-not $hasBom) {
        try {
            $text = (New-Object System.Text.UTF8Encoding($false, $true)).GetString($bytes)
            $match = [regex]::Match($text, '[^\x00-\x7F]')
            if ($match.Success) {
                $line = $text.Substring(0, $match.Index).Split("`n").Count
                Add-Finding $File $line 'no-bom' 'error' 'Non-ASCII text in UTF-8 without BOM: 5.1 reads it with the system code page and corrupts it. Save as UTF-8 with BOM, or keep the file ASCII.'
            }
        } catch {
            # not UTF-8, so it is already in an ANSI code page
            Add-Finding $File 1 'ansi-file' 'warning' 'Saved in an ANSI code page: it reads differently on a computer with another language. Save as UTF-8 with BOM.'
        }
    }

    $tokens = $null
    $parseErrors = $null
    # same decoding as the message above assumes, so that a missing BOM does not also show up as syntax errors
    $source = if ($hasBom) { [System.IO.File]::ReadAllText($File) } elseif ($text) { $text } else { [System.Text.Encoding]::Default.GetString($bytes) }
    # with the file name, 'using module .\X.psm1' is found
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($source, $File, [ref]$tokens, [ref]$parseErrors)
    foreach ($parseError in $parseErrors) {
        Add-Finding $File $parseError.Extent.StartLineNumber 'syntax' 'error' $parseError.Message
    }

    $functions = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true))
    foreach ($function in $functions) {
        if ($function.Parent -is [System.Management.Automation.Language.FunctionMemberAst]) { continue } # a method of a class
        $alias = Get-Alias -Name $function.Name -ErrorAction SilentlyContinue
        if ($alias) {
            Add-Finding $File $function.Extent.StartLineNumber 'alias-wins' 'error' "Function '$($function.Name)' never runs: the built-in alias for $($alias.Definition) has priority. Rename it."
        }
    }

    foreach ($variable in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.VariableExpressionAst] }, $true)) {
        $name = $variable.VariablePath.UserPath
        if ($newVariables -contains $name) {
            Add-Finding $File $variable.Extent.StartLineNumber 'new-variable' 'warning' "`$$name does not exist in 5.1: it is empty, with no error. Fine only behind a version check."
        }
    }

    foreach ($command in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true)) {
        $name = $command.GetCommandName()
        $line = $command.Extent.StartLineNumber
        foreach ($redirection in $command.Redirections) {
            if ($redirection -isnot [System.Management.Automation.Language.FileRedirectionAst]) { continue }
            $target = $redirection.Location.Extent.Text
            if ($target -notin '$null', 'NUL') {
                Add-Finding $File $line 'redirect-utf16' 'warning' "'>' writes UTF-16 in 5.1, which many tools cannot read. Use Out-File -Encoding, or [IO.File]::WriteAllText for UTF-8 without BOM."
            }
        }
        if (-not $name -or $functions.Name -contains $name) { continue }

        if ($newCommands -contains $name) {
            Add-Finding $File $line 'new-command' 'error' "$name does not exist in 5.1."
            continue
        }

        $builtin = Get-BuiltinCommand $name
        $parameters = @($command.CommandElements | Where-Object { $_ -is [System.Management.Automation.Language.CommandParameterAst] })
        if ($builtin) {
            foreach ($parameter in $parameters) {
                if (-not (Test-ParameterName $builtin $parameter.ParameterName)) {
                    Add-Finding $File $line 'new-parameter' 'error' "$($builtin.Name) has no -$($parameter.ParameterName) in 5.1."
                }
                if ($parameter.ParameterName -like 'en*') {
                    $value = $parameter.Argument
                    if (-not $value) { $value = $command.CommandElements[$command.CommandElements.IndexOf($parameter) + 1] }
                    if ($value -and $newEncodings -contains $value.Extent.Text.Trim("'", '"')) {
                        Add-Finding $File $line 'new-parameter' 'error' "-Encoding $($value.Extent.Text) does not exist in 5.1. For UTF-8 without BOM use [IO.File]::WriteAllText."
                    }
                }
            }
            $splat = $command.CommandElements | Where-Object { $_ -is [System.Management.Automation.Language.VariableExpressionAst] -and $_.Splatted }
            $hasEncoding = $splat -or ($parameters | Where-Object { $_.ParameterName -like 'en*' })
            if ($ansiWriters -contains $builtin.Name -and -not $hasEncoding) {
                Add-Finding $File $line 'ansi-output' 'warning' "$($builtin.Name) without -Encoding writes in the ANSI code page. State the encoding."
            }
            if ($builtin.Name -eq 'Out-File' -and -not $hasEncoding) {
                Add-Finding $File $line 'redirect-utf16' 'warning' 'Out-File without -Encoding writes UTF-16 in 5.1. State the encoding.'
            }
            continue
        }

        $isNative = $name -match '\.(exe|cmd|bat)$' -or $name -notmatch '^[A-Za-z]+-[A-Za-z]' -and -not (Get-Alias -Name $name -ErrorAction SilentlyContinue)
        $merges = $command.Redirections | Where-Object {
            $_ -is [System.Management.Automation.Language.MergingRedirectionAst] -and $_.FromStream -eq 'Error'
        }
        if ($isNative -and $merges) {
            Add-Finding $File $line 'native-stderr' 'warning' "2>&1 on '$name': 5.1 turns each stderr line into an error record. With `$ErrorActionPreference = 'Stop' the script dies even if the program succeeded. Check `$LASTEXITCODE instead."
        }
    }
}

$files = foreach ($item in $Path) {
    if (-not (Test-Path -LiteralPath $item)) {
        [Console]::Error.WriteLine("Not found: $item")
        exit 2
    }
    if (Test-Path -LiteralPath $item -PathType Container) {
        Get-ChildItem -LiteralPath $item -Recurse -File |
            Where-Object { $_.Extension -in '.ps1', '.psm1' -and $_.FullName -notmatch '[\\/](node_modules|\.git)[\\/]' } |
            ForEach-Object { $_.FullName }
    } else {
        (Resolve-Path -LiteralPath $item).ProviderPath
    }
}
$files = @($files)
foreach ($file in $files) { Test-File $file }

$errors = @($findings | Where-Object { $_.level -eq 'error' }).Count
if ($Json) {
    ConvertTo-Json -InputObject @($findings) -Depth 3
} else {
    foreach ($finding in $findings) { "$($finding.file):$($finding.line) [$($finding.level)] $($finding.rule): $($finding.message)" }
    "$($files.Count) files, $errors errors, $($findings.Count - $errors) warnings"
}
if (-not $files.Count) { exit 2 }
if ($errors) { exit 1 }
exit 0
