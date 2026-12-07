param([int]$Port,[string]$Record,[ValidateSet('bound','listener')][string]$Mode)
$ErrorActionPreference='Stop'
$socket=[Net.Sockets.Socket]::new([Net.Sockets.AddressFamily]::InterNetwork,[Net.Sockets.SocketType]::Stream,[Net.Sockets.ProtocolType]::Tcp)
try {
    $socket.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback,$Port))
    if($Mode -eq 'listener'){$socket.Listen(4)}
    [IO.File]::WriteAllText($Record,'ready')
    while($true){Start-Sleep -Milliseconds 250}
} finally {$socket.Dispose()}
