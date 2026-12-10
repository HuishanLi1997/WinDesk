using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security;

internal static partial class Host
{
    static DriveInfo FixedVolume(string id)
    {
        DriveInfo volume = DriveInfo.GetDrives().FirstOrDefault(d => d.DriveType == DriveType.Fixed &&
            String.Equals(d.Name.TrimEnd('\\'), (id ?? "").TrimEnd('\\'), StringComparison.OrdinalIgnoreCase));
        if (volume == null || !volume.IsReady) throw new InvalidDataException("请选择可读取的本地固定卷。");
        return volume;
    }

    static void ScanDrive(string id)
    {
        DriveInfo volume = FixedVolume(id);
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

    sealed class CleanupFile
    {
        public string name { get; set; }
        public long bytes { get; set; }
    }

    sealed class CleanupRow
    {
        public string kind { get { return "cleanup"; } }
        public string category { get; set; }
        public string path { get; set; }
        public long? bytes { get; set; }
        public long? count { get; set; }
        public bool partial { get; set; }
        public List<CleanupFile> examples { get; private set; }

        public CleanupRow(string category, string path)
        {
            this.category = category;
            this.path = path ?? "";
            examples = new List<CleanupFile>();
        }
    }

    [DllImport("shell32.dll", ExactSpelling = true)]
    static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);

    // SHQUERYRBINFO aligns its two 64-bit fields at byte 4 on x86 and byte 8 on x64/ARM64.
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int SHQueryRecycleBinW(string root, [In, Out] byte[] info);

    static string DownloadsPath()
    {
        var downloads = new Guid("374DE290-123F-4565-9164-39C4925E467B");
        IntPtr path = IntPtr.Zero;
        try
        {
            const uint dontVerify = 0x4000;
            return SHGetKnownFolderPath(ref downloads, dontVerify, IntPtr.Zero, out path) == 0
                ? Marshal.PtrToStringUni(path) : null;
        }
        finally { Marshal.FreeCoTaskMem(path); }
    }

    static CleanupRow RecycleAdvice(string root)
    {
        var row = new CleanupRow("recycle", root);
        int offset = IntPtr.Size;
        byte[] info = new byte[offset + sizeof(long) * 2];
        BitConverter.GetBytes(info.Length).CopyTo(info, 0);
        if (SHQueryRecycleBinW(root, info) == 0)
        {
            long size = BitConverter.ToInt64(info, offset);
            long items = BitConverter.ToInt64(info, offset + sizeof(long));
            if (size >= 0 && items >= 0) { row.bytes = size; row.count = items; return row; }
        }
        row.partial = true;
        return row;
    }

    static bool SameOrBelow(string path, string parent)
    {
        if (String.IsNullOrEmpty(path) || String.IsNullOrEmpty(parent)) return false;
        parent = parent.TrimEnd(Path.DirectorySeparatorChar);
        return String.Equals(path, parent, StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith(parent + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    static string ConfiguredFolder(Environment.SpecialFolder folder)
    {
        return Environment.GetFolderPath(folder, Environment.SpecialFolderOption.DoNotVerify);
    }

    // Resolve each directory component in order so even a junction above the starting folder is skipped.
    static bool LocalDirectoryTree(DirectoryInfo directory)
    {
        var ancestors = new Stack<DirectoryInfo>();
        for (; directory != null; directory = directory.Parent) ancestors.Push(directory);
        foreach (var ancestor in ancestors)
        {
            var attrs = File.GetAttributes(ancestor.FullName);
            if ((attrs & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Offline)) != FileAttributes.Directory)
                return false;
        }
        return true;
    }

    static void MeasureFolder(CleanupRow row)
    {
        const int maxEntries = 30000, maxSeconds = 4;
        const long minDownloadSize = 100L * 1024 * 1024;
        bool temp = row.category == "temp";
        DateTime cutoff = DateTime.UtcNow.AddDays(-7);
        var pending = new Queue<DirectoryInfo>();
        var watch = Stopwatch.StartNew();
        pending.Enqueue(new DirectoryInfo(row.path));
        long bytes = 0, count = 0;
        int seen = 0;
        bool limited = false;
        while (pending.Count > 0 && !limited)
        {
            if (watch.Elapsed.TotalSeconds >= maxSeconds) { limited = true; break; }
            DirectoryInfo directory = pending.Dequeue();
            try
            {
                if (!LocalDirectoryTree(directory)) { row.partial = true; continue; }
                foreach (var entry in directory.EnumerateFileSystemInfos())
                {
                    if (++seen > maxEntries || watch.Elapsed.TotalSeconds >= maxSeconds) { limited = true; break; }
                    try
                    {
                        if ((entry.Attributes & (FileAttributes.ReparsePoint | FileAttributes.System | FileAttributes.Offline | FileAttributes.Device)) != 0)
                        { row.partial = true; continue; }
                        var child = entry as DirectoryInfo;
                        if (child != null) { pending.Enqueue(child); continue; }
                        var file = (FileInfo)entry;
                        if (temp && file.LastWriteTimeUtc > cutoff) continue;
                        long length = file.Length;
                        if (!temp && length < minDownloadSize) continue;
                        bytes += length;
                        count++;
                        int index = row.examples.FindIndex(f => f.bytes < length);
                        if (index < 0) index = row.examples.Count;
                        if (index < 5)
                        {
                            row.examples.Insert(index, new CleanupFile { name = file.FullName.Substring(row.path.Length + 1), bytes = length });
                            if (row.examples.Count > 5) row.examples.RemoveAt(5);
                        }
                    }
                    catch (Exception e) { if (!ScanUnavailable(e)) throw; row.partial = true; }
                }
            }
            catch (Exception e) { if (!ScanUnavailable(e)) throw; row.partial = true; }
        }
        row.partial |= limited;
        if (count > 0 || !row.partial) { row.bytes = bytes; row.count = count; }
    }

    static CleanupRow FolderAdvice(string category, string path, string root, string downloads)
    {
        var unknown = new CleanupRow(category, "") { partial = true };
        if (String.IsNullOrEmpty(path)) return unknown;
        // Compare the original root before touching the filesystem; reject network, device and relative paths.
        if (!path.StartsWith(root, StringComparison.OrdinalIgnoreCase)) return null;
        try
        {
            string folder = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
            var row = new CleanupRow(category, folder);
            if (!folder.StartsWith(root, StringComparison.OrdinalIgnoreCase)) { row.partial = true; return row; }
            string[] protectedTrees = {
                ConfiguredFolder(Environment.SpecialFolder.Windows),
                ConfiguredFolder(Environment.SpecialFolder.ProgramFiles),
                ConfiguredFolder(Environment.SpecialFolder.ProgramFilesX86),
                Environment.GetEnvironmentVariable("ProgramW6432"),
                ConfiguredFolder(Environment.SpecialFolder.CommonApplicationData),
                Path.Combine(root, "Windows.old"), Path.Combine(root, "$Recycle.Bin"), Path.Combine(root, "System Volume Information")
            };
            string profile = ConfiguredFolder(Environment.SpecialFolder.UserProfile);
            string appData = ConfiguredFolder(Environment.SpecialFolder.LocalApplicationData);
            string[] personalFolders = { downloads, ConfiguredFolder(Environment.SpecialFolder.MyDocuments),
                ConfiguredFolder(Environment.SpecialFolder.DesktopDirectory), ConfiguredFolder(Environment.SpecialFolder.MyPictures),
                ConfiguredFolder(Environment.SpecialFolder.MyMusic), ConfiguredFolder(Environment.SpecialFolder.MyVideos) };
            if (protectedTrees.Any(p => SameOrBelow(folder, p) || SameOrBelow(p, folder)) ||
                SameOrBelow(profile, folder) || SameOrBelow(appData, folder) ||
                (category == "temp" && (personalFolders.Any(p => SameOrBelow(p, folder)) || SameOrBelow(folder, downloads))))
            { row.partial = true; return row; }
            MeasureFolder(row);
            return row;
        }
        catch (Exception e)
        {
            if (!ScanUnavailable(e) && !(e is ArgumentException) && !(e is NotSupportedException)) throw;
            return unknown;
        }
    }

    static CleanupRow PreviousWindowsAdvice(string root)
    {
        string windows = ConfiguredFolder(Environment.SpecialFolder.Windows);
        if (!String.Equals(Path.GetPathRoot(windows), root, StringComparison.OrdinalIgnoreCase)) return null;
        var row = new CleanupRow("previousWindows", Path.Combine(root, "Windows.old"));
        try
        {
            // Only inspect the marker directory. Windows calculates the removable size in Storage settings.
            if (!LocalDirectoryTree(new DirectoryInfo(row.path))) return null;
        }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
        catch (Exception e) { if (!ScanUnavailable(e)) throw; row.partial = true; }
        return row;
    }

    static void CleanupAdvice(string id)
    {
        string root = FixedVolume(id).Name;
        string downloads = DownloadsPath();
        string temp = null;
        try { temp = Path.GetTempPath(); }
        catch (Exception e) { if (!ScanUnavailable(e)) throw; }
        var rows = new[] {
            FolderAdvice("temp", temp, root, downloads), RecycleAdvice(root),
            FolderAdvice("downloads", downloads, root, downloads), PreviousWindowsAdvice(root)
        };
        Send(new { type = "rows", rows = rows.Where(row => row != null).ToArray() });
    }
}
