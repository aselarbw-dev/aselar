<#
.SYNOPSIS
  End-to-end test of the Aselar Project Tracker API (every endpoint).

.DESCRIPTION
  Creates test projects, phases, tasks, members, reports (with real photos)
  and expenses, then checks both the happy paths and the rules (permissions,
  budgets, limits, evidence rules). Prints PASS / FAIL for each check.

  Works on Windows PowerShell 5.1 and PowerShell 7. Photo uploads use
  curl.exe, which ships with Windows 10.

.USAGE
  1. Start the service:   node index.js     (in the ProjectTracker folder)
  2. In a SECOND window:
       $token = "PASTE_YOUR_OWNER_TOKEN"
       .\Test-ProjectTracker.ps1 -OwnerToken $token
     If PowerShell blocks the script:
       powershell -ExecutionPolicy Bypass -File .\Test-ProjectTracker.ps1 -OwnerToken $token

.NOTES
  - Run it against LOCAL or a test database, with STORAGE_DRIVER=local or s3.
  - Nothing is ever deleted (by design). The script leaves its test data in
    the database, but marks every project it created as "cancelled" at the
    end so they do not use up your 5 project slots.
  - You need at least 2 free project slots at the start.
  - The member login is rate limited to 20 attempts per 15 minutes per
    address, and this script uses about 15. If you run it twice in a row and
    see login failures, restart the service (it clears the counter) and run
    it again.
#>
param(
  [Parameter(Mandatory = $true)][string]$OwnerToken,
  [string]$Base = "http://localhost:5016"
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$api = "$Base/api"

$script:Pass = 0
$script:Fail = 0
$script:Failures = New-Object System.Collections.ArrayList
$script:CreatedProjects = New-Object System.Collections.ArrayList

$tmp = Join-Path $env:TEMP ("pt-test-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null
$run = Get-Date -Format "HHmmss"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
function Section([string]$title) {
  Write-Host ""
  Write-Host "== $title ==" -ForegroundColor Cyan
}

function Check([string]$name, $condition, [string]$detail = "") {
  if ($condition) {
    $script:Pass++
    Write-Host "  PASS  $name" -ForegroundColor Green
  } else {
    $script:Fail++
    [void]$script:Failures.Add("$name  [$detail]")
    Write-Host "  FAIL  $name" -ForegroundColor Red
    if ($detail) { Write-Host "        $detail" -ForegroundColor DarkYellow }
  }
}

# Stops the run when a setup step fails (later steps would only cascade)
function Require($condition, [string]$message) {
  if (-not $condition) { throw "SETUP FAILED: $message" }
}

function Short($r) {
  $t = "$($r.Raw)"
  if ($t.Length -gt 220) { $t = $t.Substring(0, 220) + "..." }
  return "status $($r.Status): $t"
}

# Calls the API with JSON. Never throws on 4xx/5xx: returns Status, Body, Raw.
function Invoke-Api {
  param([string]$Method, [string]$Path, [string]$Token, $Body = $null)
  $headers = @{}
  if ($Token) { $headers["Authorization"] = "Bearer $Token" }
  $params = @{ Uri = "$api$Path"; Method = $Method; Headers = $headers; UseBasicParsing = $true }
  if ($null -ne $Body) {
    $params["ContentType"] = "application/json"
    $params["Body"] = (ConvertTo-Json -InputObject $Body -Depth 10 -Compress)
  }
  $status = 0
  $text = ""
  try {
    $r = Invoke-WebRequest @params
    $status = [int]$r.StatusCode
    $text = $r.Content
  } catch {
    $resp = $_.Exception.Response
    if ($null -eq $resp) { throw }
    $status = [int]$resp.StatusCode
    $text = $_.ErrorDetails.Message
    if (-not $text) {
      try {
        $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
        $text = $sr.ReadToEnd()
      } catch { $text = "" }
    }
  }
  $json = $null
  if ($text) { try { $json = $text | ConvertFrom-Json } catch { $json = $null } }
  return [pscustomobject]@{ Status = $status; Body = $json; Raw = $text }
}

# Multipart upload with curl.exe. Each text field goes through a temp file so
# quotes and JSON never get mangled by the command line.
function Invoke-Upload {
  param([string]$Path, [string]$Token, [hashtable]$Fields = @{}, [string]$FileField = "", [string[]]$Files = @())
  if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) {
    throw "curl.exe was not found. It ships with Windows 10 (version 1803 and later)."
  }
  $out = Join-Path $tmp ([guid]::NewGuid().ToString("N") + ".out")
  $curlArgs = @("-s", "-o", $out, "-w", "%{http_code}", "-X", "POST")
  if ($Token) { $curlArgs += @("-H", "Authorization: Bearer $Token") }
  foreach ($key in $Fields.Keys) {
    $f = Join-Path $tmp ([guid]::NewGuid().ToString("N") + ".txt")
    [System.IO.File]::WriteAllText($f, [string]$Fields[$key])
    $curlArgs += @("-F", "$key=<$f")
  }
  foreach ($file in $Files) {
    $curlArgs += @("-F", "$FileField=@$file;type=image/jpeg")
  }
  $curlArgs += "$api$Path"
  $code = & curl.exe @curlArgs
  $text = ""
  if (Test-Path $out) { $text = [System.IO.File]::ReadAllText($out) }
  $json = $null
  if ($text) { try { $json = $text | ConvertFrom-Json } catch { $json = $null } }
  return [pscustomobject]@{ Status = [int]$code; Body = $json; Raw = $text }
}

function Get-HttpStatus([string]$url) {
  try {
    $r = Invoke-WebRequest -Uri $url -UseBasicParsing
    return [int]$r.StatusCode
  } catch {
    if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
    return -1
  }
}

Add-Type -AssemblyName System.Drawing
function New-TestImage([string]$path, [string]$label, [string]$format) {
  $bmp = New-Object System.Drawing.Bitmap 1600, 1000
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::FromArgb(30, 80, 150))
  $font = New-Object System.Drawing.Font("Arial", 56)
  $g.DrawString($label, $font, [System.Drawing.Brushes]::White, 40, 40)
  $g.Dispose()
  $font.Dispose()
  $fmt = [System.Drawing.Imaging.ImageFormat]::Jpeg
  if ($format -eq "png") { $fmt = [System.Drawing.Imaging.ImageFormat]::Png }
  $bmp.Save($path, $fmt)
  $bmp.Dispose()
}

function New-TestProject([string]$name) {
  $body = @{
    name = $name; budgetTotal = 50000000; startDate = "2027-01-05"; endDate = "2027-06-30"
    client = @{ name = "Test Client"; phone = "+26771000000"; email = "client@example.com" }
  }
  $r = Invoke-Api POST "/projects" $OwnerToken $body
  if ($r.Status -eq 201) { [void]$script:CreatedProjects.Add($r.Body.project._id) }
  return $r
}

# Creates a member as the owner, logs in with the temporary PIN, and changes it
function New-TestMember([string]$projectId, [string]$name, [string]$role, [switch]$Thorough) {
  $phone = "+2677" + (Get-Random -Minimum 1000000 -Maximum 9999999)
  $c = Invoke-Api POST "/project-members" $OwnerToken @{ projectId = $projectId; name = $name; phone = $phone; role = $role }
  Check "owner creates $role -> 201 with a 6-digit temporary PIN" ($c.Status -eq 201 -and $c.Body.temporaryPin -match '^\d{6}$') (Short $c)
  Require ($c.Status -eq 201) "could not create the $role member"
  $tempPin = $c.Body.temporaryPin

  $l = Invoke-Api POST "/project-members/login" $null @{ phone = $phone; pin = $tempPin }
  Check "$role first login -> 200 and must change PIN" ($l.Status -eq 200 -and $l.Body.mustChangePin -eq $true) (Short $l)
  Require ($l.Status -eq 200) "first login failed for $role (rate limit? restart the service and try again)"

  if ($Thorough) {
    $gate = Invoke-Api GET "/project-members/me" $l.Body.token
    Check "temporary PIN cannot reach other routes -> 403 PIN_CHANGE_REQUIRED" ($gate.Status -eq 403 -and $gate.Body.code -eq "PIN_CHANGE_REQUIRED") (Short $gate)
    $weak = Invoke-Api POST "/project-members/change-pin" $l.Body.token @{ currentPin = $tempPin; newPin = "123456" }
    Check "weak PIN 123456 refused -> 400" ($weak.Status -eq 400) (Short $weak)
    $same = Invoke-Api POST "/project-members/change-pin" $l.Body.token @{ currentPin = $tempPin; newPin = $tempPin }
    Check "new PIN equal to the old one refused -> 400" ($same.Status -eq 400) (Short $same)
    $wrong = Invoke-Api POST "/project-members/change-pin" $l.Body.token @{ currentPin = "000111"; newPin = "739204" }
    Check "wrong current PIN refused -> 401" ($wrong.Status -eq 401) (Short $wrong)
  }

  $newPin = "739204"
  $ch = Invoke-Api POST "/project-members/change-pin" $l.Body.token @{ currentPin = $tempPin; newPin = $newPin }
  Check "$role changes PIN -> 200 with a fresh token" ($ch.Status -eq 200 -and $ch.Body.token) (Short $ch)
  Require ($ch.Status -eq 200) "PIN change failed for $role"
  $me = Invoke-Api GET "/project-members/me" $ch.Body.token
  Check "$role /me after PIN change -> 200" ($me.Status -eq 200 -and $me.Body.member.role -eq $role) (Short $me)

  return [pscustomobject]@{ Id = $c.Body.member.id; Phone = $phone; Pin = $newPin; Token = $ch.Body.token; Name = $name; Role = $role }
}

# ===========================================================================
# THE TESTS
# ===========================================================================
try {

# --------------------------------------------------------------------------
Section "0. Service is up"
$h = Invoke-WebRequest -Uri "$Base/health" -UseBasicParsing
$hj = $h.Content | ConvertFrom-Json
Check "GET /health -> ok and database connected" ($hj.status -eq "ok" -and $hj.dbState -eq 1) $h.Content
Require ($hj.dbState -eq 1) "the database is not connected. Check MONGO_URI and Atlas access."

# --------------------------------------------------------------------------
Section "1. Authentication basics"
$r = Invoke-Api GET "/projects" $null
Check "no token -> 401" ($r.Status -eq 401) (Short $r)
$r = Invoke-Api GET "/projects" "garbage.token.value"
Check "garbage token -> 401" ($r.Status -eq 401) (Short $r)
$r = Invoke-Api GET "/nothing-here" $OwnerToken
Check "unknown route -> 404" ($r.Status -eq 404) (Short $r)

# --------------------------------------------------------------------------
Section "2. Projects (owner)"
$r = Invoke-Api GET "/projects" $OwnerToken
Check "list projects -> 200 with slots" ($r.Status -eq 200 -and $null -ne $r.Body.slots) (Short $r)
Require ($r.Status -eq 200) "could not list projects. Is the owner token valid?"
Require (($r.Body.slots.max - $r.Body.slots.used) -ge 2) "you need at least 2 free project slots (complete or cancel a project first)"

$r = New-TestProject "TEST House $run"
Check "create project -> 201, starts as planning" ($r.Status -eq 201 -and $r.Body.project.status -eq "planning") (Short $r)
Require ($r.Status -eq 201) "could not create the main test project"
$projId = $r.Body.project._id

$r = Invoke-Api POST "/projects" $OwnerToken @{ budgetTotal = 1000; startDate = "2027-01-05" }
Check "missing name -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects" $OwnerToken @{ name = "x"; budgetTotal = "5000"; startDate = "2027-01-05" }
Check "budget as text '5000' -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects" $OwnerToken @{ name = "x"; budgetTotal = 10.5; startDate = "2027-01-05" }
Check "fractional budget -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects" $OwnerToken @{ name = "x"; budgetTotal = 1000; startDate = "31-01-2027" }
Check "bad date format -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects" $OwnerToken @{ name = "x"; budgetTotal = 1000; startDate = "2027-02-01"; endDate = "2027-01-01" }
Check "end date before start date -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects" $OwnerToken @{ name = "x"; budgetTotal = 1000; startDate = "2027-02-01"; status = "completed" }
Check "new project cannot start as completed -> 400" ($r.Status -eq 400) (Short $r)

$r = Invoke-Api GET "/projects/$projId" $OwnerToken
Check "get project -> 200, progress 0, nothing allocated yet" ($r.Status -eq 200 -and $r.Body.project.progress -eq 0 -and $r.Body.project.budgetAllocated -eq 0) (Short $r)
$r = Invoke-Api GET "/projects/000000000000000000000000" $OwnerToken
Check "unknown project id -> 404" ($r.Status -eq 404) (Short $r)
$r = Invoke-Api GET "/projects/not-an-id" $OwnerToken
Check "malformed project id -> 404" ($r.Status -eq 404) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId" $OwnerToken @{ name = "TEST House $run (renamed)"; status = "active" }
Check "update name and activate -> 200" ($r.Status -eq 200 -and $r.Body.project.status -eq "active") (Short $r)
$r = Invoke-Api GET "/projects?status=active" $OwnerToken
Check "filter projects by status -> 200" ($r.Status -eq 200 -and (@($r.Body.projects | Where-Object { $_._id -eq $projId }).Count -eq 1)) (Short $r)
$r = Invoke-Api GET "/projects?status=nonsense" $OwnerToken
Check "unknown status filter -> 400" ($r.Status -eq 400) (Short $r)

# --------------------------------------------------------------------------
Section "3. Phases (owner)"
$r = Invoke-Api POST "/projects/$projId/phases" $OwnerToken @{
  name = "Foundation"; startDate = "2027-01-05"; endDate = "2027-02-28"
  budgetLines = @(@{ category = "materials"; amount = 8000000 }, @{ category = "labour"; amount = 2000000 })
}
Check "create phase with cost lines -> 201, budget is the sum" ($r.Status -eq 201 -and $r.Body.phase.budget -eq 10000000 -and $r.Body.phase.order -eq 1) (Short $r)
Require ($r.Status -eq 201) "could not create phase 1"
$phase1Id = $r.Body.phase._id

$r = Invoke-Api POST "/projects/$projId/phases" $OwnerToken @{ name = "No target date" }
Check "phase without target end date -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases" $OwnerToken @{ name = "Backwards"; startDate = "2027-03-01"; endDate = "2027-02-01" }
Check "phase end before start -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases" $OwnerToken @{ name = "Too big"; endDate = "2027-05-01"; budget = 41000000 }
Check "phase budgets above project budget -> 409" ($r.Status -eq 409 -and $r.Body.message -like "*exceed*") (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases" $OwnerToken @{ name = "Bad line"; endDate = "2027-05-01"; budgetLines = @(@{ category = "magic"; amount = 100 }) }
Check "unknown cost category -> 400" ($r.Status -eq 400) (Short $r)

$r = Invoke-Api POST "/projects/$projId/phases" $OwnerToken @{ name = "Walls"; startDate = "2027-03-01"; endDate = "2027-04-30"; budget = 5000000 }
Check "create phase with a plain budget -> 201, order 2" ($r.Status -eq 201 -and $r.Body.phase.order -eq 2) (Short $r)
$phase2Id = $r.Body.phase._id
$r = Invoke-Api POST "/projects/$projId/phases" $OwnerToken @{ name = "Old target"; endDate = "2020-01-01" }
Check "create phase with a past target date -> 201" ($r.Status -eq 201) (Short $r)
$phaseOldId = $r.Body.phase._id

$r = Invoke-Api GET "/projects/$projId/phases" $OwnerToken
$old = $r.Body.phases | Where-Object { $_._id -eq $phaseOldId }
Check "list phases -> 200, three phases" ($r.Status -eq 200 -and @($r.Body.phases).Count -eq 3) (Short $r)
Check "past target date is flagged overdue" ($old.isOverdue -eq $true -and $old.daysOverdue -gt 0) (Short $r)
$f1 = $r.Body.phases | Where-Object { $_._id -eq $phase1Id }
Check "future target date is not overdue" ($f1.isOverdue -eq $false) (Short $r)

$r = Invoke-Api PATCH "/projects/$projId/phases/$phase2Id" $OwnerToken @{ budgetLines = @(@{ category = "materials"; amount = 3000000 }, @{ category = "labour"; amount = 1000000 }) }
Check "replace cost lines -> 200, budget becomes 4,000,000" ($r.Status -eq 200 -and $r.Body.phase.budget -eq 4000000) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/phases/$phase2Id" $OwnerToken @{ budget = 1 }
Check "plain budget on a phase that has cost lines -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/phases/$phaseOldId" $OwnerToken @{ budget = 60000000 }
Check "raise a phase budget above the project budget -> 409" ($r.Status -eq 409) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/phases/$phase1Id" $OwnerToken @{ name = "Foundation works"; status = "in_progress" }
Check "rename and start a phase -> 200" ($r.Status -eq 200 -and $r.Body.phase.status -eq "in_progress") (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/phases/$phase1Id" $OwnerToken @{ status = "flying" }
Check "unknown phase status -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId" $OwnerToken @{ budgetTotal = 1000 }
Check "project budget below what phases already hold -> 409" ($r.Status -eq 409) (Short $r)
$r = Invoke-Api GET "/projects/$projId" $OwnerToken
Check "project shows allocated 14,000,000 of 50,000,000" ($r.Body.project.budgetAllocated -eq 14000000 -and $r.Body.project.budgetUnallocated -eq 36000000) (Short $r)

# --------------------------------------------------------------------------
Section "4. Team members and phone + PIN login"
$manager = New-TestMember $projId "Manager Mpho" "manager" -Thorough
$foreman = New-TestMember $projId "Foreman Kabo" "foreman"
$worker = New-TestMember $projId "Worker Tebo" "worker"
$accountant = New-TestMember $projId "Accountant Neo" "accountant"

$r = Invoke-Api POST "/project-members" $OwnerToken @{ projectId = $projId; name = "Duplicate"; phone = $manager.Phone; role = "worker" }
Check "same phone twice on one project -> 409" ($r.Status -eq 409) (Short $r)
$r = Invoke-Api POST "/project-members" $OwnerToken @{ projectId = $projId; name = "Odd"; phone = "+26771234567"; role = "king" }
Check "invalid role -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/project-members" $OwnerToken @{ projectId = $projId; name = "Odd"; phone = "abc"; role = "worker" }
Check "invalid phone -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/project-members" $OwnerToken @{ projectId = "000000000000000000000000"; name = "Odd"; phone = "+26771234567"; role = "worker" }
Check "member on an unknown project -> 404" ($r.Status -eq 404) (Short $r)
$r = Invoke-Api POST "/project-members" $manager.Token @{ projectId = $projId; name = "Sneaky"; phone = "+26771234567"; role = "worker" }
Check "a manager cannot create members (owner only) -> 401" ($r.Status -eq 401) (Short $r)

$r = Invoke-Api POST "/project-members/login" $null @{ phone = $manager.Phone; pin = "999888" }
Check "wrong PIN -> 401" ($r.Status -eq 401) (Short $r)
$r = Invoke-Api POST "/project-members/login" $null @{ phone = "+26770000001"; pin = $manager.Pin }
Check "unknown phone number -> 401 (same answer as a wrong PIN)" ($r.Status -eq 401) (Short $r)
$r = Invoke-Api POST "/project-members/login" $null @{ phone = $manager.Phone; pin = "12" }
Check "PIN of the wrong length -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/project-members/login" $null @{ phone = $manager.Phone; pin = $manager.Pin }
Check "login with the new PIN -> 200, no forced change" ($r.Status -eq 200 -and $r.Body.mustChangePin -eq $false) (Short $r)

# Lockout and owner reset (uses a throwaway member)
$lock = Invoke-Api POST "/project-members" $OwnerToken @{ projectId = $projId; name = "LockTest"; phone = ("+2677" + (Get-Random -Minimum 1000000 -Maximum 9999999)); role = "worker" }
Require ($lock.Status -eq 201) "could not create the lockout test member"
$lockPhone = $lock.Body.member.phone
$lockPin = $lock.Body.temporaryPin
$lockId = $lock.Body.member.id
$codes = @()
for ($i = 1; $i -le 5; $i++) {
  $a = Invoke-Api POST "/project-members/login" $null @{ phone = $lockPhone; pin = "000111" }
  $codes += $a.Status
}
Check "5 wrong PINs in a row -> 401 each time" (@($codes | Where-Object { $_ -eq 401 }).Count -eq 5) ($codes -join ",")
$a = Invoke-Api POST "/project-members/login" $null @{ phone = $lockPhone; pin = $lockPin }
Check "even the correct PIN is now refused -> 429 (account locked)" ($a.Status -eq 429) (Short $a)
$reset = Invoke-Api POST "/project-members/$lockId/reset-pin" $OwnerToken
Check "owner resets the PIN -> 200 with a new temporary PIN" ($reset.Status -eq 200 -and $reset.Body.temporaryPin -match '^\d{6}$') (Short $reset)
$a = Invoke-Api POST "/project-members/login" $null @{ phone = $lockPhone; pin = $reset.Body.temporaryPin }
Check "login works again after the reset -> 200" ($a.Status -eq 200 -and $a.Body.mustChangePin -eq $true) (Short $a)
$a = Invoke-Api POST "/project-members/$lockId/reset-pin" $manager.Token
Check "a manager cannot reset PINs (owner only) -> 401" ($a.Status -eq 401) (Short $a)

# --------------------------------------------------------------------------
Section "5. One PIN across projects, and switching project"
$r = New-TestProject "TEST Second site $run"
Require ($r.Status -eq 201) "could not create the second test project"
$proj2Id = $r.Body.project._id
$r = Invoke-Api POST "/project-members" $OwnerToken @{ projectId = $proj2Id; name = $manager.Name; phone = $manager.Phone; role = "manager" }
Check "same person added to a second project reuses their PIN (no new PIN)" ($r.Status -eq 201 -and $r.Body.pinReused -eq $true -and $null -eq $r.Body.temporaryPin) (Short $r)
$l = Invoke-Api POST "/project-members/login" $null @{ phone = $manager.Phone; pin = $manager.Pin }
Check "login lists both memberships" ($l.Status -eq 200 -and @($l.Body.memberships).Count -eq 2) (Short $l)
$target = $l.Body.memberships | Where-Object { $_.projectId -eq $proj2Id }
$r = Invoke-Api POST "/project-members/switch" $l.Body.token @{ memberId = $target.memberId }
Check "switch to the second project -> 200" ($r.Status -eq 200 -and $r.Body.token) (Short $r)
$me = Invoke-Api GET "/project-members/me" $r.Body.token
Check "/me now shows the second project" ($me.Status -eq 200 -and $me.Body.project._id -eq $proj2Id) (Short $me)
$r = Invoke-Api POST "/project-members/switch" $foreman.Token @{ memberId = $target.memberId }
Check "cannot switch into someone else's membership -> 404" ($r.Status -eq 404) (Short $r)

# --------------------------------------------------------------------------
Section "6. Tasks, assignment and role rules"
$r = Invoke-Api POST "/projects/$projId/phases/$phase1Id/tasks" $manager.Token @{ title = "Excavate trenches"; plannedEnd = "2027-01-20"; weight = 3; assignedTo = @($foreman.Id) }
Check "manager creates a task and assigns the foreman -> 201" ($r.Status -eq 201 -and @($r.Body.task.assignedTo).Count -eq 1) (Short $r)
Require ($r.Status -eq 201) "could not create task 1"
$task1Id = $r.Body.task._id
$r = Invoke-Api POST "/projects/$projId/phases/$phase1Id/tasks" $OwnerToken @{ title = "Pour slab"; plannedEnd = "2027-02-10"; weight = 1 }
Check "owner creates a task too -> 201" ($r.Status -eq 201) (Short $r)
$task2Id = $r.Body.task._id

$r = Invoke-Api POST "/projects/$projId/phases/$phase1Id/tasks" $foreman.Token @{ title = "Not allowed" }
Check "foreman cannot create tasks -> 403" ($r.Status -eq 403) (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases/$phase1Id/tasks" $worker.Token @{ title = "Not allowed" }
Check "worker cannot create tasks -> 403" ($r.Status -eq 403) (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases/$phase1Id/tasks" $manager.Token @{ plannedEnd = "2027-01-20" }
Check "task without a title -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases/$phase1Id/tasks" $manager.Token @{ title = "x"; weight = 0 }
Check "weight 0 -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases/$phase1Id/tasks" $manager.Token @{ title = "x"; plannedStart = "2027-02-01"; plannedEnd = "2027-01-01" }
Check "planned end before planned start -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases/$phase1Id/tasks" $manager.Token @{ title = "x"; assignedTo = @("000000000000000000000001") }
Check "assigning someone who is not on the project -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases/000000000000000000000000/tasks" $manager.Token @{ title = "x" }
Check "task in an unknown phase -> 404" ($r.Status -eq 404) (Short $r)

$r = Invoke-Api PATCH "/projects/$projId/tasks/$task1Id" $manager.Token @{ title = "Excavate trenches (east)" }
Check "manager edits a task -> 200" ($r.Status -eq 200 -and $r.Body.task.title -like "*east*") (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/tasks/$task1Id" $manager.Token @{ progress = 50 }
Check "progress cannot be edited directly -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/tasks/$task1Id" $manager.Token @{ status = "done" }
Check "status cannot be set to done by hand -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/tasks/$task1Id" $manager.Token @{ status = "blocked" }
Check "manager blocks a task -> 200" ($r.Status -eq 200 -and $r.Body.task.status -eq "blocked") (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/tasks/$task1Id" $manager.Token @{ status = "in_progress"; assignedTo = @($foreman.Id, $worker.Id) }
Check "manager reopens it and assigns foreman and worker -> 200" ($r.Status -eq 200 -and @($r.Body.task.assignedTo).Count -eq 2) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/tasks/$task1Id" $foreman.Token @{ title = "hack" }
Check "foreman cannot edit tasks -> 403" ($r.Status -eq 403) (Short $r)

$r = Invoke-Api GET "/projects/$projId/tasks" $foreman.Token
Check "foreman sees only the task assigned to him (1)" ($r.Status -eq 200 -and @($r.Body.tasks).Count -eq 1) (Short $r)
$r = Invoke-Api GET "/projects/$projId/tasks" $worker.Token
Check "worker sees the task assigned to him (1)" ($r.Status -eq 200 -and @($r.Body.tasks).Count -eq 1) (Short $r)
$r = Invoke-Api GET "/projects/$projId/tasks" $manager.Token
Check "manager sees every task (2)" ($r.Status -eq 200 -and @($r.Body.tasks).Count -eq 2) (Short $r)
$r = Invoke-Api GET "/projects/$projId/tasks?phase=$phase1Id&status=in_progress" $OwnerToken
Check "owner filters tasks by phase and status (1)" ($r.Status -eq 200 -and @($r.Body.tasks).Count -eq 1) (Short $r)
$r = Invoke-Api GET "/projects/$projId/members" $manager.Token
Check "manager lists the team -> 200 (5 people)" ($r.Status -eq 200 -and @($r.Body.members).Count -eq 5) (Short $r)
$r = Invoke-Api GET "/projects/$projId/members" $foreman.Token
Check "foreman cannot list the team -> 403" ($r.Status -eq 403) (Short $r)

$r = Invoke-Api GET "/projects/$projId" $foreman.Token
Check "foreman sees the project but not the budget or the client" ($r.Status -eq 200 -and $null -eq $r.Body.project.budgetTotal -and $null -eq $r.Body.project.client) (Short $r)
$r = Invoke-Api GET "/projects/$projId" $manager.Token
Check "manager sees the budget" ($r.Status -eq 200 -and $r.Body.project.budgetTotal -eq 50000000) (Short $r)
$r = Invoke-Api GET "/projects/$projId/phases" $foreman.Token
Check "foreman sees phases without budgets" ($r.Status -eq 200 -and $null -eq $r.Body.phases[0].budget -and $null -eq $r.Body.phases[0].budgetLines) (Short $r)
$r = Invoke-Api GET "/projects" $foreman.Token
Check "foreman lists only his own project (1)" ($r.Status -eq 200 -and @($r.Body.projects).Count -eq 1 -and $null -eq $r.Body.slots) (Short $r)
$r = Invoke-Api GET "/projects/$proj2Id" $foreman.Token
Check "foreman cannot open another project -> 404" ($r.Status -eq 404) (Short $r)
$r = Invoke-Api POST "/projects" $foreman.Token @{ name = "x"; budgetTotal = 1000; startDate = "2027-01-01" }
Check "foreman cannot create projects (owner only) -> 401" ($r.Status -eq 401) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId" $manager.Token @{ name = "hack" }
Check "manager cannot edit the project (owner only) -> 401" ($r.Status -eq 401) (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases" $manager.Token @{ name = "hack"; endDate = "2027-05-01" }
Check "manager cannot create phases (owner only) -> 401" ($r.Status -eq 401) (Short $r)

# --------------------------------------------------------------------------
Section "7. Daily reports with photos"
$img1 = Join-Path $tmp "site1.jpg"
$img2 = Join-Path $tmp "site2.png"
$img3 = Join-Path $tmp "site3.jpg"
$fake = Join-Path $tmp "fake.jpg"
New-TestImage $img1 "Trench east" "jpeg"
New-TestImage $img2 "Site sign" "png"
New-TestImage $img3 "Slab" "jpeg"
[System.IO.File]::WriteAllText($fake, "this is just text pretending to be a photo")

$tu40 = ConvertTo-Json -InputObject @(@{ taskId = $task1Id; progress = 40; note = "Trenches dug" }) -Compress -Depth 5
$meta = ConvertTo-Json -InputObject @(@{ caption = "East trench"; deviceCapturedAt = "2027-01-10T09:30:00Z"; gps = @{ lat = -24.6541; lng = 25.9087; accuracyM = 12 } }, @{ caption = "Site sign" }) -Compress -Depth 5

$r1 = Invoke-Upload "/projects/$projId/reports" $foreman.Token @{ workSummary = "Excavation started on the east side"; issues = "Rain in the afternoon"; workersOnSite = "5"; taskUpdates = $tu40; photoMeta = $meta } "photos" @($img1, $img2)
Check "foreman files a report with a JPEG and a PNG -> 201" ($r1.Status -eq 201) (Short $r1)
Require ($r1.Status -eq 201) "the first report failed. Is multer/sharp installed and the storage driver set?"
$rep1Id = $r1.Body.report._id
$reportDay = $r1.Body.report.reportDate
Check "both photos are stored as JPEG, original types kept" ((@($r1.Body.report.photos).Count -eq 2) -and $r1.Body.report.photos[0].mimeType -eq "image/jpeg" -and $r1.Body.report.photos[1].mimeType -eq "image/jpeg" -and $r1.Body.report.photos[1].originalMimeType -eq "image/png") (Short $r1)
Check "each photo has two different hashes and a signed link" ($r1.Body.report.photos[0].sha256 -match '^[0-9a-f]{64}$' -and $r1.Body.report.photos[0].originalSha256 -ne $r1.Body.report.photos[0].sha256 -and $r1.Body.report.photos[0].url) (Short $r1)
Check "the storage key is not exposed" ($null -eq $r1.Body.report.photos[0].storageKey) (Short $r1)
Check "report date is set by the server" ($reportDay -match '^\d{4}-\d{2}-\d{2}$') (Short $r1)

$r = Invoke-Upload "/projects/$projId/reports" $foreman.Token @{ workSummary = "Second try" } "photos" @($img1)
Check "second original report the same day -> 409" ($r.Status -eq 409) (Short $r)
$r = Invoke-Upload "/projects/$projId/reports" $worker.Token @{ workSummary = "No photo here" } "photos" @()
Check "report without a photo -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Upload "/projects/$projId/reports" $worker.Token @{ workSummary = "Fake photo" } "photos" @($fake)
Check "a text file renamed .jpg is rejected -> 400" ($r.Status -eq 400 -and $r.Body.message -like "*supported image*") (Short $r)
$r = Invoke-Upload "/projects/$projId/reports" $worker.Token @{ workSummary = "" } "photos" @($img1)
Check "report without a work summary -> 400" ($r.Status -eq 400) (Short $r)
$tuLow = ConvertTo-Json -InputObject @(@{ taskId = $task1Id; progress = 20 }) -Compress
$r = Invoke-Upload "/projects/$projId/reports" $worker.Token @{ workSummary = "Going backwards"; taskUpdates = $tuLow } "photos" @($img1)
Check "progress lower than the current 40% -> 409" ($r.Status -eq 409) (Short $r)
$tuOther = ConvertTo-Json -InputObject @(@{ taskId = $task2Id; progress = 10 }) -Compress
$r = Invoke-Upload "/projects/$projId/reports" $worker.Token @{ workSummary = "Not my task"; taskUpdates = $tuOther } "photos" @($img1)
Check "reporting on a task not assigned to the worker -> 403" ($r.Status -eq 403) (Short $r)
$nine = @($img1, $img1, $img1, $img1, $img1, $img1, $img1, $img1, $img1)
$r = Invoke-Upload "/projects/$projId/reports" $manager.Token @{ workSummary = "Too many photos" } "photos" $nine
Check "nine photos -> 400 (limit is 8)" ($r.Status -eq 400) (Short $r)
$r = Invoke-Upload "/projects/$projId/reports" $OwnerToken @{ workSummary = "Owner is not a member" } "photos" @($img1)
Check "the owner cannot file reports (members only) -> 401" ($r.Status -eq 401) (Short $r)

$tu60 = ConvertTo-Json -InputObject @(@{ taskId = $task1Id; progress = 60 }) -Compress
$r3 = Invoke-Upload "/projects/$projId/reports" $worker.Token @{ workSummary = "Trenches deepened"; taskUpdates = $tu60 } "photos" @($img3)
Check "worker files a report on his assigned task (60%) -> 201" ($r3.Status -eq 201) (Short $r3)
$rep3Id = $r3.Body.report._id

$tu30 = ConvertTo-Json -InputObject @(@{ taskId = $task1Id; progress = 30; note = "Corrected figure" }) -Compress
$r = Invoke-Upload "/projects/$projId/reports" $worker.Token @{ workSummary = "Amending someone else"; amends = $rep1Id; amendReason = "Not mine"; taskUpdates = $tu30 } "photos" @($img3)
Check "a worker cannot amend another person's report -> 403" ($r.Status -eq 403) (Short $r)
$r = Invoke-Upload "/projects/$projId/reports" $foreman.Token @{ workSummary = "Amending without a reason"; amends = $rep1Id; taskUpdates = $tu30 } "photos" @($img3)
Check "amendment without a reason -> 400" ($r.Status -eq 400) (Short $r)
$ra = Invoke-Upload "/projects/$projId/reports" $foreman.Token @{ workSummary = "Corrected the progress figure"; amends = $rep1Id; amendReason = "Misjudged the depth"; taskUpdates = $tu30 } "photos" @($img3)
Check "the author amends his report and lowers progress to 30% -> 201" ($ra.Status -eq 201 -and $ra.Body.report.isAmendment -eq $true -and $ra.Body.report.amends -eq $rep1Id) (Short $ra)

$r = Invoke-Api GET "/projects/$projId/tasks?phase=$phase1Id" $manager.Token
$t1now = $r.Body.tasks | Where-Object { $_._id -eq $task1Id }
Check "task now stands at 30% (the amendment applied)" ($t1now.progress -eq 30 -and $t1now.status -eq "in_progress") (Short $r)

$tu100 = ConvertTo-Json -InputObject @(@{ taskId = $task1Id; progress = 100; note = "Trenches complete" }) -Compress
$r4 = Invoke-Upload "/projects/$projId/reports" $manager.Token @{ workSummary = "Manager confirms the trenches are complete"; taskUpdates = $tu100 } "photos" @($img1)
Check "manager reports the task complete (100%) -> 201" ($r4.Status -eq 201) (Short $r4)
$r = Invoke-Api GET "/projects/$projId/tasks?status=done" $OwnerToken
Check "the task is now done, with a completion time" ($r.Status -eq 200 -and @($r.Body.tasks).Count -eq 1 -and $r.Body.tasks[0].completedAt) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/tasks/$task1Id" $manager.Token @{ status = "in_progress" }
Check "a completed task cannot be reopened by hand -> 400" ($r.Status -eq 400) (Short $r)

Write-Host "  ... reading reports back" -ForegroundColor DarkGray
$r = Invoke-Api GET "/projects/$projId/reports/$rep1Id" $OwnerToken
Check "owner reads a report with photo links -> 200" ($r.Status -eq 200 -and @($r.Body.report.photos).Count -eq 2) (Short $r)
$url = $r.Body.report.photos[0].url
$img = Invoke-WebRequest -Uri $url -UseBasicParsing
Check "the signed photo link returns a JPEG" ($img.StatusCode -eq 200 -and $img.Headers["Content-Type"] -match "image/jpeg" -and $img.RawContentLength -gt 1000)
if ($url -like "*/api/files/local*") {
  $bad = $url -replace "sig=[0-9a-f]{4}", "sig=0000"
  Check "a tampered photo link is refused -> 403" ((Get-HttpStatus $bad) -eq 403)
} else {
  Write-Host "  SKIP  tampered-link test (only for STORAGE_DRIVER=local)" -ForegroundColor DarkGray
}
$r = Invoke-Api GET "/projects/$projId/reports/$rep3Id" $foreman.Token
Check "foreman cannot read the worker's report -> 404" ($r.Status -eq 404) (Short $r)
$r = Invoke-Api GET "/projects/$projId/reports/$rep1Id" $foreman.Token
Check "foreman reads his own report -> 200" ($r.Status -eq 200) (Short $r)

$r = Invoke-Api GET "/projects/$projId/reports" $OwnerToken
Check "owner lists all 4 reports" ($r.Status -eq 200 -and @($r.Body.reports).Count -eq 4 -and $null -ne $r.Body.reports[0].photoCount) (Short $r)
$r = Invoke-Api GET "/projects/$projId/reports" $foreman.Token
Check "foreman lists only his own (original + amendment = 2)" ($r.Status -eq 200 -and @($r.Body.reports).Count -eq 2) (Short $r)
$r = Invoke-Api GET "/projects/$projId/reports" $worker.Token
Check "worker lists only his own (1)" ($r.Status -eq 200 -and @($r.Body.reports).Count -eq 1) (Short $r)
$r = Invoke-Api GET "/projects/$projId/reports" $accountant.Token
Check "accountant can read all reports (4)" ($r.Status -eq 200 -and @($r.Body.reports).Count -eq 4) (Short $r)
$r = Invoke-Api GET "/projects/$projId/reports?date=$reportDay" $OwnerToken
Check "filter reports by date (4)" ($r.Status -eq 200 -and @($r.Body.reports).Count -eq 4) (Short $r)
$r = Invoke-Api GET "/projects/$projId/reports?date=2020-01-01" $OwnerToken
Check "a day with no reports (0)" ($r.Status -eq 200 -and @($r.Body.reports).Count -eq 0) (Short $r)
$r = Invoke-Api GET "/projects/$projId/reports?date=yesterday" $OwnerToken
Check "bad date filter -> 400" ($r.Status -eq 400) (Short $r)

$r = Invoke-Api GET "/projects/$projId/reports/status" $manager.Token
Check "who filed today: foreman, worker and manager filed (3)" ($r.Status -eq 200 -and @($r.Body.filed).Count -eq 3) (Short $r)
Check "who is missing today: only the lockout-test worker (1)" (@($r.Body.missing).Count -eq 1 -and $r.Body.missing[0].name -eq "LockTest") (Short $r)
$r = Invoke-Api GET "/projects/$projId/reports/status" $foreman.Token
Check "foreman cannot see the filing status -> 403" ($r.Status -eq 403) (Short $r)

$r = Invoke-Api GET "/projects/$projId/phases" $OwnerToken
$phase1Row = $r.Body.phases | Where-Object { $_._id -eq $phase1Id }
Check "phase progress is weighted: (3 x 100 + 1 x 0) / 4 = 75" ($phase1Row.progress -eq 75 -and $phase1Row.taskCount -eq 2 -and $phase1Row.tasksDone -eq 1) (Short $r)
$r = Invoke-Api GET "/projects/$projId" $OwnerToken
Check "project progress is 75" ($r.Body.project.progress -eq 75) (Short $r)

# --------------------------------------------------------------------------
Section "8. Expenses"
$e1 = Invoke-Upload "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "materials"; description = "Cement and sand"; amount = "3000000"; expenseDate = "2026-12-15" } "receipt" @($img1)
Check "manager records an expense with a receipt (multipart) -> 201, no warnings" ($e1.Status -eq 201 -and @($e1.Body.warnings).Count -eq 0 -and $e1.Body.expense.hasReceipt -eq $true) (Short $e1)
Require ($e1.Status -eq 201) "could not record the first expense"
$exp1Id = $e1.Body.expense._id
Check "the receipt storage key is not exposed" ($null -eq $e1.Body.expense.receiptPhoto) (Short $e1)

$r = Invoke-Api POST "/projects/$projId/expenses" $accountant.Token @{ phaseId = $phase1Id; category = "labour"; description = "Casual labour week 1"; amount = 1500000 }
Check "accountant records an expense (JSON) -> 201" ($r.Status -eq 201) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "materials"; description = "Extra steel"; amount = 6000000 }
$exp3Id = $r.Body.expense._id
$types = @($r.Body.warnings | ForEach-Object { $_.type })
Check "overspending is allowed but warned: category and phase over budget" ($r.Status -eq 201 -and ($types -contains "category_over_budget") -and ($types -contains "phase_over_budget")) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $OwnerToken @{ phaseId = $phase1Id; category = "equipment"; description = "Hired compactor"; amount = 100000 }
Check "owner records an expense -> 201, recorder name filled" ($r.Status -eq 201 -and $r.Body.expense.recordedByName -and $r.Body.expense.recordedByUser) (Short $r)

$r = Invoke-Api POST "/projects/$projId/expenses" $foreman.Token @{ phaseId = $phase1Id; category = "labour"; description = "x"; amount = 100 }
Check "foreman cannot record expenses -> 403" ($r.Status -eq 403) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $worker.Token @{ phaseId = $phase1Id; category = "labour"; description = "x"; amount = 100 }
Check "worker cannot record expenses -> 403" ($r.Status -eq 403) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "snacks"; description = "x"; amount = 100 }
Check "unknown category -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "labour"; description = "x"; amount = 0 }
Check "amount 0 -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "labour"; description = "x"; amount = -5 }
Check "negative amount -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "labour"; description = "x"; amount = 10.5 }
Check "fractional amount -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "labour"; description = "x"; amount = 100; expenseDate = "2999-01-01" }
Check "expense dated in the future -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "labour"; description = ""; amount = 100 }
Check "expense without a description -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $manager.Token @{ phaseId = "000000000000000000000000"; category = "labour"; description = "x"; amount = 100 }
Check "expense on an unknown phase -> 404" ($r.Status -eq 404) (Short $r)
$r = Invoke-Upload "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "labour"; description = "Fake receipt"; amount = "100" } "receipt" @($fake)
Check "a fake receipt photo is rejected -> 400" ($r.Status -eq 400) (Short $r)

$r = Invoke-Api GET "/projects/$projId/expenses" $OwnerToken
Check "list expenses -> 200, 4 in total" ($r.Status -eq 200 -and $r.Body.total -eq 4) (Short $r)
$r = Invoke-Api GET "/projects/$projId/expenses?category=materials" $OwnerToken
Check "filter by category (2)" ($r.Status -eq 200 -and $r.Body.total -eq 2) (Short $r)
$r = Invoke-Api GET "/projects/$projId/expenses?phase=$phase1Id&from=2026-12-01&to=2026-12-16" $OwnerToken
Check "filter by phase and date range (1)" ($r.Status -eq 200 -and $r.Body.total -eq 1) (Short $r)
$r = Invoke-Api GET "/projects/$projId/expenses" $foreman.Token
Check "foreman cannot list expenses -> 403" ($r.Status -eq 403) (Short $r)
$r = Invoke-Api GET "/projects/$projId/expenses" $null
Check "expenses without a token -> 401" ($r.Status -eq 401) (Short $r)
$r = Invoke-Api GET "/projects/$projId/expenses/$exp1Id" $accountant.Token
Check "read one expense with a receipt link -> 200" ($r.Status -eq 200 -and $r.Body.expense.receiptPhoto.url) (Short $r)
$rec = Invoke-WebRequest -Uri $r.Body.expense.receiptPhoto.url -UseBasicParsing
Check "the receipt link returns a JPEG" ($rec.StatusCode -eq 200 -and $rec.Headers["Content-Type"] -match "image/jpeg")

$r = Invoke-Api POST "/projects/$projId/expenses/$exp3Id/void" $manager.Token @{ reason = "Duplicate invoice" }
Check "a manager cannot void an expense -> 403" ($r.Status -eq 403) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses/$exp3Id/void" $accountant.Token @{ }
Check "voiding without a reason -> 400" ($r.Status -eq 400) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses/$exp3Id/void" $accountant.Token @{ reason = "Entered the wrong supplier invoice" }
Check "accountant voids the 6,000,000 expense -> 200, status voided" ($r.Status -eq 200 -and $r.Body.expense.status -eq "voided" -and $r.Body.expense.voidedByName) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses/$exp3Id/void" $OwnerToken @{ reason = "again" }
Check "voiding twice -> 409" ($r.Status -eq 409) (Short $r)
$r = Invoke-Api GET "/projects/$projId/expenses?status=voided" $OwnerToken
Check "voided entries stay on record (1)" ($r.Status -eq 200 -and $r.Body.total -eq 1) (Short $r)

$r = Invoke-Api POST "/projects/$projId/expenses" $accountant.Token @{ phaseId = $phase2Id; category = "labour"; description = "Gang advance"; amount = 3000000 }
Check "expense on the second phase -> 201" ($r.Status -eq 201) (Short $r)

$r = Invoke-Api GET "/projects/$projId/expenses/summary" $accountant.Token
$s = $r.Body
$sp1 = $s.phases | Where-Object { $_.phaseId -eq $phase1Id }
$sp2 = $s.phases | Where-Object { $_.phaseId -eq $phase2Id }
Check "summary -> 200" ($r.Status -eq 200) (Short $r)
Check "voided expense is left out: project spent 7,600,000" ($s.project.spent -eq 7600000 -and $s.project.remaining -eq 42400000) (Short $r)
Check "phase 1 spent 4,600,000 = 46%, not over budget" ($sp1.spent -eq 4600000 -and $sp1.percentSpent -eq 46 -and $sp1.overBudget -eq $false) (Short $r)
Check "phase 1 is not burning money faster than its work (progress 75%)" ($sp1.progress -eq 75 -and $sp1.spendingAheadOfProgress -eq $false) (Short $r)
Check "phase 2 spent 75% of its budget with 0% progress -> flagged" ($sp2.percentSpent -eq 75 -and $sp2.progress -eq 0 -and $sp2.spendingAheadOfProgress -eq $true) (Short $r)
$eq = $sp1.categories | Where-Object { $_.category -eq "equipment" }
Check "spending in a category with no budget shows as over budget" ($eq.budget -eq 0 -and $eq.spent -eq 100000 -and $eq.overBudget -eq $true) (Short $r)
$r = Invoke-Api GET "/projects/$projId/expenses/summary" $foreman.Token
Check "foreman cannot read the summary -> 403" ($r.Status -eq 403) (Short $r)

# --------------------------------------------------------------------------
Section "9. Project lifecycle"
$r = Invoke-Api PATCH "/projects/$projId" $OwnerToken @{ status = "completed" }
Check "owner completes the project -> 200" ($r.Status -eq 200 -and $r.Body.project.status -eq "completed") (Short $r)
$r = Invoke-Upload "/projects/$projId/reports" $worker.Token @{ workSummary = "After completion" } "photos" @($img1)
Check "reports are refused on a completed project -> 409" ($r.Status -eq 409 -and $r.Body.message -like "*cannot be filed*") (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases" $OwnerToken @{ name = "Late phase"; endDate = "2027-06-01" }
Check "new phases are refused on a completed project -> 409" ($r.Status -eq 409) (Short $r)
$r = Invoke-Api POST "/projects/$projId/phases/$phase1Id/tasks" $manager.Token @{ title = "Late task" }
Check "new tasks are refused on a completed project -> 409" ($r.Status -eq 409) (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "other"; description = "Final supplier bill"; amount = 50000 }
Check "a late supplier bill is still accepted on a completed project -> 201" ($r.Status -eq 201) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId" $OwnerToken @{ status = "active" }
Check "owner reopens the project -> 200" ($r.Status -eq 200 -and $r.Body.project.status -eq "active") (Short $r)

# --------------------------------------------------------------------------
Section "10. The concurrent project limit"
$r = Invoke-Api GET "/projects" $OwnerToken
$free = $r.Body.slots.max - $r.Body.slots.used
$max = $r.Body.slots.max
for ($i = 1; $i -le $free; $i++) {
  $x = New-TestProject "TEST filler $i $run"
  Check "filler project $i of $free -> 201" ($x.Status -eq 201) (Short $x)
}
$x = New-TestProject "TEST one too many $run"
Check "project number $($max + 1) -> 409 (limit is $max)" ($x.Status -eq 409 -and $x.Body.message -like "*at most*") (Short $x)

# --------------------------------------------------------------------------
Section "11. Cancelled projects"
$r = Invoke-Api PATCH "/projects/$projId" $OwnerToken @{ status = "cancelled" }
Check "owner cancels the project -> 200" ($r.Status -eq 200 -and $r.Body.project.status -eq "cancelled") (Short $r)
$r = Invoke-Api POST "/projects/$projId/expenses" $manager.Token @{ phaseId = $phase1Id; category = "other"; description = "x"; amount = 100 }
Check "expenses are refused on a cancelled project -> 409" ($r.Status -eq 409) (Short $r)
$r = Invoke-Api PATCH "/projects/$projId/phases/$phase1Id" $OwnerToken @{ name = "x" }
Check "phase edits are refused on a cancelled project -> 409" ($r.Status -eq 409) (Short $r)
$r = Invoke-Api GET "/projects/$projId" $OwnerToken
Check "a cancelled project can still be read" ($r.Status -eq 200) (Short $r)

}
catch {
  Write-Host ""
  Write-Host "STOPPED EARLY: $($_.Exception.Message)" -ForegroundColor Red
  $script:Fail++
  [void]$script:Failures.Add("Run stopped early: $($_.Exception.Message)")
}
finally {
  # ----- clean up: cancel every project this run created so slots are freed -----
  Write-Host ""
  Write-Host "== Cleanup ==" -ForegroundColor Cyan
  foreach ($id in $script:CreatedProjects) {
    try { [void](Invoke-Api PATCH "/projects/$id" $OwnerToken @{ status = "cancelled" }) } catch { }
  }
  Write-Host "  Marked $($script:CreatedProjects.Count) test project(s) as cancelled. Their data stays in the database (nothing is deleted by design)."
  try { Remove-Item -Recurse -Force $tmp } catch { }
}

# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "==================== RESULT ====================" -ForegroundColor Cyan
Write-Host "  Passed: $($script:Pass)" -ForegroundColor Green
if ($script:Fail -gt 0) {
  Write-Host "  Failed: $($script:Fail)" -ForegroundColor Red
  foreach ($f in $script:Failures) { Write-Host "   - $f" -ForegroundColor Red }
  exit 1
} else {
  Write-Host "  Failed: 0" -ForegroundColor Green
  Write-Host "  All checks passed." -ForegroundColor Green
}