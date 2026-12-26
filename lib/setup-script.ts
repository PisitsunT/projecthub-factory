import { panelUrl } from "./panel-url";

// The one command that sets a machine up: these scripts only fetch factory-runner, check it against
// the release's SHA-256 and hand over to `factory-runner setup` (scripts/setup-machine.ts). The panel
// serves them with its own address filled in, at /setup.sh and /setup.ps1, without a sign-in.

/** Where the releases of this factory are; Vercel names the repository it deployed. */
export function downloadUrl(env: Readonly<Record<string, string | undefined>> = process.env) {
  const { VERCEL_GIT_REPO_OWNER: owner = "<you>", VERCEL_GIT_REPO_SLUG: slug = "projecthub-factory" } = env;
  return `https://github.com/${owner}/${slug}/releases/latest/download`;
}

export type Addresses = { panel: string; downloads: string };
export const addresses = (): Addresses => ({ panel: panelUrl(), downloads: downloadUrl() });

const shQuoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const psQuoted = (text: string) => `'${text.replaceAll("'", "''")}'`;

export const setupSh = ({ panel, downloads }: Addresses) => `#!/bin/sh
# Sets this Mac or Linux machine up for the factory.
set -eu

fail() {
  echo "setup: $1" >&2
  exit 1
}

main() {
  panel=${shQuoted(panel)}
  downloads=${shQuoted(downloads)}
  dir="$HOME/.config/projecthub-factory/bin"
  program="$dir/factory-runner"

  case "$(uname -s)" in
    Darwin | Linux) ;;
    *) fail "this command is for a Mac or Linux. On Windows, run the other one in PowerShell." ;;
  esac
  command -v curl >/dev/null 2>&1 || fail "curl is not installed"

  if [ -x "$program" ]; then
    "$program" update || fail "the runner that is here could not be updated"
  else
    asset="factory-runner-$(uname -s)-$(uname -m)"
    mkdir -p "$dir"
    next="$program.download"
    trap 'rm -f "$next" "$next.json"' EXIT
    echo "Downloading $asset"
    curl -fsSL -o "$next.json" "$downloads/release.json" || fail "no release at $downloads"
    expected="$(sed -n "s/.*\\"$asset\\": *\\"\\([0-9a-f]*\\)\\".*/\\1/p" "$next.json")"
    [ -n "$expected" ] || fail "the latest release has no $asset"
    curl -fL --progress-bar -o "$next" "$downloads/$asset" || fail "the download failed"
    if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$next")"; else actual="$(shasum -a 256 "$next")"; fi
    [ "\${actual%% *}" = "$expected" ] || fail "the download is not what the release lists; try again"
    chmod 755 "$next"
    mv -f "$next" "$program"
    rm -f "$next.json"
    trap - EXIT
  fi
  exec "$program" setup --panel "$panel" "$@"
}

main "$@"
`;

/** For Windows PowerShell 5.1, which every Windows has: plain ASCII, and nothing left behind in the session it runs in. */
export const setupPs1 = ({ panel, downloads }: Addresses) => `# Sets this Windows PC up for the factory.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $panel = ${psQuoted(panel)}
  $downloads = ${psQuoted(downloads)}
  $dir = Join-Path $env:USERPROFILE '.config\\projecthub-factory\\bin'
  $program = Join-Path $dir 'factory-runner.exe'
  $asset = 'factory-runner-windows-x64.exe'
  try {
    if (Test-Path -LiteralPath $program) {
      & $program update
      if ($LASTEXITCODE -ne 0) { throw 'the runner that is here could not be updated' }
    } else {
      New-Item -ItemType Directory -Force -Path $dir | Out-Null
      $next = "$program.download"
      try {
        Write-Host "Downloading $asset"
        Invoke-WebRequest -UseBasicParsing -Uri "$downloads/release.json" -OutFile "$next.json"
        $expected = (Get-Content -Raw -LiteralPath "$next.json" | ConvertFrom-Json).files.$asset
        if (-not $expected) { throw "the latest release has no $asset" }
        Invoke-WebRequest -UseBasicParsing -Uri "$downloads/$asset" -OutFile $next
        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $next).Hash -ne $expected) { throw 'the download is not what the release lists; try again' }
        Move-Item -Force -LiteralPath $next -Destination $program
      } finally {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $next, "$next.json"
      }
    }
    & $program setup --panel $panel @args
  } catch {
    Write-Host "setup: $($_.Exception.Message)" -ForegroundColor Red
  }
} @args
`;
