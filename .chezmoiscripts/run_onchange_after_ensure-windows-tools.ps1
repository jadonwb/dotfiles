#Requires -Version 5.1
# Windows bootstrap for user-level OpenCode MCP tools and Neovim theme fallback.
# Skips optional integrations with a warning when prerequisites are absent.
$ErrorActionPreference = 'Stop'

$localBin = Join-Path $env:USERPROFILE '.local\bin'
New-Item -ItemType Directory -Force -Path $localBin | Out-Null

# Ensure ~/.local/bin is in the user's persistent PATH and current process PATH.
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($userPath -notlike "*$localBin*") {
    $newPath = if ($userPath) { "$localBin;$userPath" } else { $localBin }
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
}
if ($env:Path -notlike "*$localBin*") {
    $env:Path = "$localBin;$env:Path"
}

# Point tree-sitter-cli at gcc/g++ when MinGW/WinLibs is installed without MSVC cl.exe.
if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue) -and (Get-Command gcc.exe -ErrorAction SilentlyContinue)) {
    if (-not [Environment]::GetEnvironmentVariable('CC', 'User')) {
        [Environment]::SetEnvironmentVariable('CC', 'gcc', 'User')
    }
    if ((Get-Command g++.exe -ErrorAction SilentlyContinue) -and -not [Environment]::GetEnvironmentVariable('CXX', 'User')) {
        [Environment]::SetEnvironmentVariable('CXX', 'g++', 'User')
    }
}

$uv = Get-Command uv.exe -ErrorAction SilentlyContinue
if ($uv) {
    if (-not (Get-Command personal-memory -ErrorAction SilentlyContinue)) {
        Write-Host 'personal-memory: installing via uv tool'
        & $uv.Source tool install --python 3.13 'git+ssh://git@github.com/jadonwb/personal-memory.git'
        if ($LASTEXITCODE -ne 0) {
            Write-Warning 'personal-memory: uv tool install failed; continuing without it'
        }
    }

    if (-not (Get-Command pdf-mcp -ErrorAction SilentlyContinue)) {
        Write-Host 'pdf-mcp: installing via uv tool'
        & $uv.Source tool install --python 3.14 pdf-mcp
        if ($LASTEXITCODE -ne 0) {
            Write-Warning 'pdf-mcp: uv tool install failed; continuing without it'
        }
    }
} else {
    Write-Warning 'uv not found; skipping personal-memory and pdf-mcp installs'
}

if (-not (Get-Command browse -ErrorAction SilentlyContinue)) {
    Write-Host 'browse: installing binary via opencode.ai/browse/install.ps1'
    try {
        & ([scriptblock]::Create((Invoke-RestMethod 'https://opencode.ai/browse/install.ps1'))) --no-setup
    } catch {
        Write-Warning "browse: install failed ($_); continuing without it"
    }
}

# Provide default arrowlake-light theme.lua on Windows (gitignored in jadonwb/nvim;
# on Linux desktops Omarchy generates this file).
$nvimPluginsDir = Join-Path $env:LOCALAPPDATA 'nvim\lua\plugins'
$themeFile = Join-Path $nvimPluginsDir 'theme.lua'
if ((Test-Path -LiteralPath $nvimPluginsDir) -and -not (Test-Path -LiteralPath $themeFile)) {
    $themeContent = @'
vim.g.arrowlake_colorscheme = "arrowlake-light"

return {
	{
		"jadonwb/arrowlake.nvim",
		dev = true,
		priority = 1000,
	},
}
'@
    [System.IO.File]::WriteAllText($themeFile, $themeContent + "`n", [System.Text.UTF8Encoding]::new($false))
}
