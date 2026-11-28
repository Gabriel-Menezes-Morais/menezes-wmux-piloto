# Espera um link de pareamento do console remoto na área de transferência e
# pareia na hora, sem fechar a janela de pareamento do wmux (fechar cancela o
# código). Só reage a texto no formato http://127.0.0.1:<porta>/#pair=<segredo>;
# qualquer outro conteúdo é ignorado e nunca impresso nem gravado.
# Ignora o que já estava copiado ao começar (link velho). Desiste sozinho depois de 5 minutos. Limpa a área de transferência ao usar o link.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$linkFile = Join-Path $root 'data\remote-console-link.txt'
$deadline = (Get-Date).AddMinutes(5)
$initial = (Get-Clipboard -Raw -ErrorAction SilentlyContinue)
$pattern = '^http://127\.0\.0\.1:\d{2,5}/#pair=[A-Za-z0-9_-]{20,128}$'
while ((Get-Date) -lt $deadline) {
  $text = (Get-Clipboard -Raw -ErrorAction SilentlyContinue)
  if ($text -and $text -ne $initial -and $text.Trim() -match $pattern) {
    [IO.File]::WriteAllText($linkFile, $text.Trim())
    Set-Clipboard -Value ' '
    $port = ([Uri]$text.Trim()).Port
    & node (Join-Path $root 'bin\pilot.mjs') remote-console pair $linkFile --base "http://127.0.0.1:$port"
    exit $LASTEXITCODE
  }
  Start-Sleep -Milliseconds 300
}
Write-Output 'tempo esgotado: nenhum link de pareamento copiado'
exit 2
