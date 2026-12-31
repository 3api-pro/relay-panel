function Invoke-VerifiedRestore {
    param(
        [Parameter(Mandatory)][ValidateRange(0,4)][int]$Slot,
        [Parameter(Mandatory)][scriptblock]$Operation,
        [Parameter(Mandatory)][string]$Directory,
        [int]$DelaySeconds=60
    )
    $file=Join-Path $Directory "restore-$Slot.json"
    $runs=0
    $previous=''
    if(Test-Path $file){
        $old=Get-Content $file -Raw|ConvertFrom-Json
        $runs=[int]$old.consecutive
        $previous=$old.lastSuccess
    }
    for($attempt=1;$attempt -le 3;$attempt++){
        $ok=$false
        try { & $Operation | Out-Null; $ok=$true } catch { $ok=$false }
        $now=[DateTime]::UtcNow.ToString('o')
        if($ok){$previous=$now;$runs++}
        elseif($attempt -eq 3){$runs=0}
        $state=if($ok){'ok'}elseif($attempt -eq 3){'failed'}else{'retry'}
        $entry=@{slot=$Slot;state=$state;attempt=$attempt;checkedAt=$now;lastSuccess=$previous;consecutive=$runs}
        [IO.File]::WriteAllText("$file.tmp",($entry|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
        Move-Item "$file.tmp" $file -Force
        if($ok){return}
        if($attempt -lt 3){Start-Sleep -Seconds ($DelaySeconds*$attempt)}
    }
    if($DelaySeconds -gt 0){
        Write-EventLog -LogName Application -Source RelayPanelRecovery -EventId 2360 -EntryType Error -Message "Relay Panel recovery slot $Slot failed after three attempts."
    }
    throw "Recovery slot $Slot failed"
}
