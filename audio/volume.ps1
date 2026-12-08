# Windows default input / output: volume, mute and peak level (what the Windows Volume Mixer shows).
# Writes one JSON line about every 80 ms; reads commands on stdin: "render volume 0.42", "capture mute 1".
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$dll = Join-Path $PSScriptRoot NAudio.dll
Add-Type -Path $dll
Add-Type -ReferencedAssemblies $dll -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Globalization;
using System.Threading;
using NAudio.CoreAudioApi;

public static class PinkieVolume {
    static readonly CultureInfo C = CultureInfo.InvariantCulture;
    static MMDeviceEnumerator enumerator = new MMDeviceEnumerator();
    static MMDevice Default(DataFlow flow) {
        try { return enumerator.GetDefaultAudioEndpoint(flow, Role.Multimedia); } catch { return null; }
    }
    static string Json(string text) {
        return "\"" + (text ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
    }
    static string Describe(MMDevice device) {
        if (device == null) return "null";
        try {
            var volume = device.AudioEndpointVolume;
            return "{\"name\":" + Json(device.FriendlyName) +
                ",\"volume\":" + volume.MasterVolumeLevelScalar.ToString("0.###", C) +
                ",\"mute\":" + (volume.Mute ? "true" : "false") +
                ",\"peak\":" + device.AudioMeterInformation.MasterPeakValue.ToString("0.###", C) + "}";
        } catch { return "null"; }
    }
    public static void Run() {
        var commands = new ConcurrentQueue<string>();
        var reader = new Thread(() => {
            string line;
            while ((line = Console.In.ReadLine()) != null) commands.Enqueue(line);
            Environment.Exit(0);
        });
        reader.IsBackground = true;
        reader.Start();
        MMDevice render = null, capture = null;
        DateTime refresh = DateTime.MinValue;
        var output = Console.Out;
        while (true) {
            if (DateTime.UtcNow >= refresh) {
                refresh = DateTime.UtcNow.AddSeconds(2);
                var r = Default(DataFlow.Render);
                var c = Default(DataFlow.Capture);
                if (r == null || render == null || r.ID != render.ID) render = r;
                if (c == null || capture == null || c.ID != capture.ID) capture = c;
            }
            string command;
            while (commands.TryDequeue(out command)) {
                try {
                    var parts = command.Trim().Split(' ');
                    if (parts.Length < 3) continue;
                    var device = parts[0] == "render" ? render : parts[0] == "capture" ? capture : null;
                    if (device == null) continue;
                    if (parts[1] == "volume") {
                        float value = float.Parse(parts[2], C);
                        device.AudioEndpointVolume.MasterVolumeLevelScalar = Math.Max(0f, Math.Min(1f, value));
                    } else if (parts[1] == "mute") {
                        device.AudioEndpointVolume.Mute = parts[2] == "1";
                    }
                } catch { }
            }
            output.WriteLine("{\"render\":" + Describe(render) + ",\"capture\":" + Describe(capture) + "}");
            output.Flush();
            Thread.Sleep(80);
        }
    }
}
'@
[PinkieVolume]::Run()
