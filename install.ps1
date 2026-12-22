# glance installer for Windows (PowerShell 5.1+):  irm <your-glance-instance>/api/install.ps1 | iex
# Same contract as install.sh: gzipped binary + sha256 of the UNCOMPRESSED bytes.
$apiUrl = $env:GLANCE_API_URL

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue' # the progress bar makes Invoke-WebRequest crawl on 5.1
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    function Say($m) { Write-Host "  glance: $m" -ForegroundColor Green }
    function Warn($m) { Write-Host "  glance: $m" -ForegroundColor Yellow }

    # Overridable (like the CLI's self-update) so CI can point at a local release host.
    $base = if ($env:GLANCE_RELEASE_BASE) { $env:GLANCE_RELEASE_BASE } else { 'https://github.com/plivo-labs/glance/releases' }
    $dir = if ($env:GLANCE_INSTALL_DIR) { $env:GLANCE_INSTALL_DIR } else { Join-Path $HOME '.local\bin' }

    # Windows on ARM runs the x64 build under emulation.
    if ($env:PROCESSOR_ARCHITECTURE -notin 'AMD64', 'ARM64') { throw "unsupported architecture: $env:PROCESSOR_ARCHITECTURE" }
    $artifact = 'glance-x64-windows'

    # <base>/latest redirects to .../releases/tag/<tag> - no GitHub API, no rate limit.
    $req = [Net.WebRequest]::Create("$base/latest")
    $req.Method = 'HEAD'
    $resp = $req.GetResponse()
    $final = $resp.ResponseUri.AbsoluteUri
    $resp.Close()
    if ($final -notmatch '/tag/([^/?#]+)') { throw 'could not determine latest version - has a release been published?' }
    $version = [uri]::UnescapeDataString($Matches[1])
    Say "Installing glance $version (x64-windows)"

    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("glance-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Force $tmp | Out-Null
    try {
        $url = "$base/download/$version/$artifact"
        Say "Downloading $url.gz"
        Invoke-WebRequest -UseBasicParsing "$url.gz" -OutFile "$tmp\glance.gz"
        Invoke-WebRequest -UseBasicParsing "$url.sha256" -OutFile "$tmp\glance.sha256"

        $in = [IO.File]::OpenRead("$tmp\glance.gz")
        $out = [IO.File]::Create("$tmp\glance.exe")
        try {
            $gz = New-Object IO.Compression.GZipStream($in, [IO.Compression.CompressionMode]::Decompress)
            $gz.CopyTo($out)
        } finally { $out.Close(); $in.Close() }

        $expected = ((Get-Content "$tmp\glance.sha256" -Raw).Trim() -split '\s+')[0]
        $actual = (Get-FileHash "$tmp\glance.exe" -Algorithm SHA256).Hash.ToLower()
        if ($actual -ne $expected) { throw "checksum mismatch - download may be corrupt or tampered with`n    expected: $expected`n    actual:   $actual" }
        Say 'Checksum verified'

        New-Item -ItemType Directory -Force $dir | Out-Null
        $exe = Join-Path $dir 'glance.exe'
        # A running glance.exe cannot be overwritten, but it can be renamed aside (as self-update does).
        Remove-Item "$exe.old" -Force -ErrorAction SilentlyContinue
        if (Test-Path $exe) { Move-Item $exe "$exe.old" -Force }
        Move-Item "$tmp\glance.exe" $exe
        Say "Installed glance to $exe"
    } finally { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }

    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (($userPath -split ';') -notcontains $dir) {
        [Environment]::SetEnvironmentVariable('Path', (@($dir, $userPath) | Where-Object { $_ }) -join ';', 'User')
        Say "Added $dir to your user PATH (new terminals pick it up)"
    }
    if (($env:Path -split ';') -notcontains $dir) { $env:Path = "$dir;$env:Path" }

    # Seed the CLI config so `glance login` targets this instance. Never clobber an existing one: it
    # may hold a login token. WriteAllText writes no BOM (Set-Content on 5.1 does; JSON parsers choke).
    if ($apiUrl) {
        $cfg = Join-Path $HOME '.glance\config.json'
        if (Test-Path $cfg) {
            Say "Existing config left as-is: $cfg"
        } else {
            New-Item -ItemType Directory -Force (Split-Path $cfg) | Out-Null
            [IO.File]::WriteAllText($cfg, (@{ apiUrl = $apiUrl } | ConvertTo-Json))
            Say "Configured instance: $apiUrl"
        }
    }

    # Never fatal: the binary is what matters.
    & $exe skill install
    if ($LASTEXITCODE -ne 0) { Warn 'Skill install skipped - add later with: glance skill install' }

    Say ''
    Say "Done! Run 'glance login' to get started."
}
