param([string]$Endpoint)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$dll = Join-Path $PSScriptRoot NAudio.dll
Add-Type -Path $dll
if (!$Endpoint) {
    $enumerator = New-Object NAudio.CoreAudioApi.MMDeviceEnumerator
    try {
        $items = @($enumerator.EnumerateAudioEndPoints('Render','Active') | ForEach-Object {
            [pscustomobject]@{ id = $_.ID; label = $_.FriendlyName }
        })
        ConvertTo-Json -Compress -InputObject $items
    } finally { $enumerator.Dispose() }
    exit
}
Add-Type -ReferencedAssemblies $dll -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Threading;
using NAudio.CoreAudioApi;
using NAudio.Wave;

public static class PinkieLoopback {
    public static void Run(string id) {
        using (var enumerator = new MMDeviceEnumerator())
        using (var endpoint = enumerator.GetDevice(id))
        using (var capture = new WasapiLoopbackCapture(endpoint))
        using (var finished = new ManualResetEvent(false)) {
            var format = capture.WaveFormat;
            var ext = format as WaveFormatExtensible;
            bool ieee = format.Encoding == WaveFormatEncoding.IeeeFloat ||
                (ext != null && ext.SubFormat == new Guid("00000003-0000-0010-8000-00aa00389b71"));
            if (format.BitsPerSample != 16 && format.BitsPerSample != 24 && format.BitsPerSample != 32)
                throw new InvalidOperationException("Unsupported loopback sample format.");
            Stream output = Console.OpenStandardOutput();
            byte[] header = Encoding.ASCII.GetBytes(format.SampleRate + "," + format.Channels + "," +
                format.BitsPerSample + "," + (ieee ? "1" : "0") + "\n");
            Exception failure = null;
            capture.DataAvailable += (sender, data) => {
                output.Write(data.Buffer, 0, data.BytesRecorded);
                output.Flush();
            };
            capture.RecordingStopped += (sender, stopped) => { failure = stopped.Exception; finished.Set(); };
            output.Write(header, 0, header.Length);
            output.Flush();
            capture.StartRecording();
            finished.WaitOne();
            if (failure != null) throw failure;
        }
    }
}
'@
[PinkieLoopback]::Run($Endpoint)
