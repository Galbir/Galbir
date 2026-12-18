# Refreshes only the Claude plan limits (5h + weekly) in docs/claude.json and pushes them, for the phone widget.
# Light enough to run every 15 minutes from Task Scheduler (run hidden via hidden.vbs, like trigger.ps1).
$ErrorActionPreference = 'Continue'
Set-Location (Split-Path $PSScriptRoot -Parent)
git -c core.safecrlf=false pull -q --rebase --autostash 2>&1 | Out-Null
node scripts/claude-limits.mjs 2>&1 | Out-Null
node scripts/claude-projects.mjs 2>&1 | Out-Null
git -c core.safecrlf=false add docs/claude.json 2>&1 | Out-Null
git diff --cached --quiet
if ($LASTEXITCODE -ne 0) {
  git commit -q -m "chore: update Claude limits" 2>&1 | Out-Null
  git push -q 2>&1 | Out-Null
}
exit 0
