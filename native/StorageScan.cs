using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security;

internal static partial class Host
{
    static void ScanDrive(string id)
    {
        DriveInfo volume = DriveInfo.GetDrives().FirstOrDefault(d => d.DriveType == DriveType.Fixed &&
            String.Equals(d.Name.TrimEnd('\\'), (id ?? "").TrimEnd('\\'), StringComparison.OrdinalIgnoreCase));
        if (volume == null || !volume.IsReady) throw new InvalidDataException("请选择可读取的本地固定卷。");
        var watch = Stopwatch.StartNew();
        var sizes = new Dictionary<string,long>(StringComparer.OrdinalIgnoreCase);
        var remaining = new Queue<KeyValuePair<DirectoryInfo,string>>();
        remaining.Enqueue(new KeyValuePair<DirectoryInfo,string>(volume.RootDirectory, null));
        int seen = 0, skipped = 0;
        bool limited = false;
        while (remaining.Count > 0 && !limited)
        {
            var current = remaining.Dequeue();
            try
            {
                foreach (FileSystemInfo child in current.Key.EnumerateFileSystemInfos())
                {
                    if (++seen > 180000 || watch.Elapsed.TotalSeconds > 15) { limited = true; break; }
                    try
                    {
                        if ((child.Attributes & FileAttributes.ReparsePoint) != 0) { skipped++; continue; }
                        string group = current.Value ?? (child is DirectoryInfo ? child.FullName : volume.Name + "（根目录文件）");
                        if (!sizes.ContainsKey(group)) sizes[group] = 0;
                        if (child is DirectoryInfo) remaining.Enqueue(new KeyValuePair<DirectoryInfo,string>((DirectoryInfo)child,group));
                        else sizes[group] += ((FileInfo)child).Length;
                    }
                    catch (Exception e) { if (!ScanUnavailable(e)) throw; skipped++; }
                }
            }
            catch (Exception e) { if (!ScanUnavailable(e)) throw; skipped++; }
            if (watch.Elapsed.TotalSeconds > 15 && remaining.Count > 0) limited = true;
        }
        var rows = sizes.OrderByDescending(kv => kv.Value).Take(15).Select(kv =>
            (object)new { kind="folder", name=kv.Key, bytes=kv.Value }).ToList();
        rows.Add(new { kind="scanInfo", limited=limited, skipped=skipped, seen=seen });
        Send(new { type="rows", rows=rows });
    }

    static bool ScanUnavailable(Exception e)
    {
        return e is UnauthorizedAccessException || e is IOException || e is SecurityException;
    }
}
