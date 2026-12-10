using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

internal static partial class Host
{
    static class DeepStorage
    {
        const uint Directory = 0x10;
        const uint SkipAttributes = 0x400 | 0x1000 | 0x40 | 0x40000 | 0x400000; // Reparse, offline, device, recall on open/data.
        const int PageSize = 100;
        const StringComparison IgnoreCase = StringComparison.OrdinalIgnoreCase;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct FindData
        {
            public uint attributes, createdLow, createdHigh, accessedLow, accessedHigh, writtenLow, writtenHigh;
            public uint sizeHigh, sizeLow, reserved0, reserved1;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string alternateName;
            public long Bytes { get { return ((long)sizeHigh << 32) | sizeLow; } }
            public string Modified()
            {
                long ticks = ((long)writtenHigh << 32) | writtenLow;
                if (ticks <= 0 || ticks > DateTime.MaxValue.ToFileTimeUtc()) return null;
                return DateTime.FromFileTimeUtc(ticks).ToString("o", CultureInfo.InvariantCulture);
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        struct FileHandleInfo
        {
            public uint attributes, createdLow, createdHigh, accessedLow, accessedHigh, writtenLow, writtenHigh;
            public uint serial, sizeHigh, sizeLow, links, indexHigh, indexLow;
        }

        sealed class SearchHandle : SafeHandleZeroOrMinusOneIsInvalid
        {
            public SearchHandle() : base(true) { }
            protected override bool ReleaseHandle() { return FindClose(handle); }
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern SearchHandle FindFirstFileW(string pattern, out FindData data);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern bool FindNextFileW(SearchHandle handle, out FindData data);
        [DllImport("kernel32.dll", ExactSpelling = true)]
        static extern bool FindClose(IntPtr handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
        static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileHandleInfo info);

        // Hold an opened directory while reading its children; deny rename/deletion of the opened path.
        static SafeFileHandle OpenDirectory(string path)
        {
            var handle = CreateFileW(path, 0, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero); // BACKUP_SEMANTICS | OPEN_REPARSE_POINT.
            int error = Marshal.GetLastWin32Error();
            if (handle.IsInvalid) { handle.Dispose(); throw new Win32Exception(error); }
            FileHandleInfo info;
            if (!GetFileInformationByHandle(handle, out info))
            {
                error = Marshal.GetLastWin32Error();
                handle.Dispose();
                throw new Win32Exception(error);
            }
            if ((info.attributes & (Directory | SkipAttributes)) != Directory)
            {
                handle.Dispose();
                throw new Win32Exception(5, "已跳过链接、离线项目或非目录项。");
            }
            return handle;
        }

        static IEnumerable<FindData> Entries(string path)
        {
            using (OpenDirectory(path))
            {
                FindData data;
                using (var handle = FindFirstFileW(path.TrimEnd('\\') + @"\*", out data))
                {
                    int error = Marshal.GetLastWin32Error();
                    if (handle.IsInvalid)
                    {
                        if (error == 2) yield break; // An empty directory may have no wildcard match.
                        throw new Win32Exception(error);
                    }
                    do
                    {
                        if (data.name != "." && data.name != "..") yield return data;
                    } while (FindNextFileW(handle, out data));
                    error = Marshal.GetLastWin32Error();
                    if (error != 18) throw new Win32Exception(error); // ERROR_NO_MORE_FILES
                }
            }
        }

        static bool At(string path, string location)
        {
            return path.Equals(location, IgnoreCase) || path.StartsWith(location + "\\", IgnoreCase);
        }

        sealed class Rules
        {
            readonly Dictionary<string, string> locations = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            readonly string shared = ConfiguredFolder(Environment.SpecialFolder.CommonApplicationData);
            readonly string local = ConfiguredFolder(Environment.SpecialFolder.LocalApplicationData);
            readonly string roaming = ConfiguredFolder(Environment.SpecialFolder.ApplicationData);

            public Rules(string root)
            {
                string windows = ConfiguredFolder(Environment.SpecialFolder.Windows);
                if (!String.IsNullOrEmpty(windows))
                {
                    Add(windows, "system");
                    Add(windows + @"\Temp", "system");
                    Add(windows + @"\SoftwareDistribution", "system");
                    Add(windows + @"\WinSxS", "system");
                    Add(windows + @"\System32\winevt\Logs", "diagnostic");
                    Add(windows + @"\Minidump", "diagnostic");
                    if (windows.StartsWith(root, IgnoreCase)) Add(root + "Windows.old", "system");
                }
                if (!String.IsNullOrEmpty(shared))
                {
                    Add(shared, "appData");
                    Add(shared + @"\Microsoft\Windows\DeliveryOptimization", "system");
                }
                Add(root + "ProgramData", "appData");
                Add(root + "$Recycle.Bin", "system");
                Add(root + "System Volume Information", "system");
            }

            void Add(string name, string category) { locations[name] = category; }

            public string Folder(string absolute, string relative, string inherited, out bool adviceRoot)
            {
                string category;
                adviceRoot = true;
                if (locations.TryGetValue(absolute.TrimEnd('\\'), out category)) return category;
                if (relative.Length == 0) { adviceRoot = false; return "unknown"; }
                string[] parts = relative.Split('\\');
                string tail = parts[parts.Length - 1];
                bool userData = parts.Length >= 3 && parts[0].Equals("Users", IgnoreCase) && parts[2].Equals("AppData", IgnoreCase);
                bool localData = !String.IsNullOrEmpty(local) && At(absolute, local);
                bool applicationTree = userData || localData || (!String.IsNullOrEmpty(roaming) && At(absolute, roaming))
                    || (!String.IsNullOrEmpty(shared) && At(absolute, shared)) || parts[0].Equals("ProgramData", IgnoreCase);
                if (inherited == "system" || inherited == "diagnostic") { adviceRoot = false; return inherited; }
                if (applicationTree && (tail.Equals("logs", IgnoreCase) || tail.Equals("dumps", IgnoreCase)
                    || tail.Equals("events", IgnoreCase) || tail.Equals("event", IgnoreCase))) return "diagnostic";

                string underLocal = null;
                if (localData) underLocal = absolute.Substring(local.Length).TrimStart('\\');
                else if (userData && parts.Length >= 4 && parts[3].Equals("Local", IgnoreCase))
                    underLocal = String.Join("\\", parts, 4, parts.Length - 4);
                if (underLocal != null)
                {
                    if (underLocal.Equals("Temp", IgnoreCase)) return "temp";
                    if ((underLocal.StartsWith(@"Google\Chrome\User Data\", IgnoreCase) || underLocal.StartsWith(@"Microsoft\Edge\User Data\", IgnoreCase))
                        && underLocal.Split('\\').Length == 5 && tail.Equals("Cache", IgnoreCase)) return "appCache";
                    // This also identifies app storage whose package manager nests vendors one level deeper.
                    if (underLocal.StartsWith(@"SmartInstall\", IgnoreCase) && underLocal.Split('\\').Length == 2)
                        return "appData";
                }
                if (absolute.Equals(local, IgnoreCase) || absolute.Equals(roaming, IgnoreCase) ||
                    (userData && parts.Length == 3)) return "appData";
                if (inherited != "temp" && inherited != "appCache"
                    && (tail.Equals("Temp", IgnoreCase) || tail.Equals("Tmp", IgnoreCase))) return "tempReview";
                adviceRoot = false;
                return inherited;
            }

            public static string FileCategory(string name, string parent)
            {
                if (name.EndsWith(".dmp", IgnoreCase) || name.EndsWith(".evtx", IgnoreCase) ||
                    name.EndsWith(".etl", IgnoreCase) || name.EndsWith(".log", IgnoreCase)) return "diagnostic";
                if (parent == "unknown" && (name.EndsWith(".tmp", IgnoreCase) || name.EndsWith(".temp", IgnoreCase)))
                    return "tempReview";
                return parent;
            }
        }

        sealed class FolderState : IDisposable
        {
            public readonly string path, category;
            public readonly bool adviceRoot;
            public readonly IEnumerator<FindData> entries;
            public long bytes, files, skipped;

            public FolderState(string root, string relative, Rules rules, string inherited)
            {
                path = relative;
                category = rules.Folder(root + relative, relative, inherited, out adviceRoot);
                entries = Entries(@"\\?\" + root + relative).GetEnumerator();
            }
            public void Dispose() { entries.Dispose(); }
        }

        static void Progress(string path, long files, long folders, long bytes, long skipped)
        {
            Send(new { type = "progress", files, folders, bytes, skipped, path });
        }

        public static void Scan(string id)
        {
            string root = FixedVolume(id).Name;
            var rules = new Rules(root);
            var stack = new Stack<FolderState>();
            var rows = new List<object>();
            int pathCharacters = 0;
            long files = 0, folders = 1, bytes = 0, skipped = 0;
            stack.Push(new FolderState(root, "", rules, "unknown"));
            var watch = Stopwatch.StartNew();
            try
            {
                Progress("", files, folders, bytes, skipped);
                while (stack.Count != 0)
                {
                    var current = stack.Peek();
                    if (watch.ElapsedMilliseconds >= 500)
                    {
                        Progress(current.path, files, folders, bytes, skipped);
                        watch.Restart();
                    }
                    bool next;
                    try { next = current.entries.MoveNext(); }
                    catch (Win32Exception) { skipped++; current.skipped++; next = false; }
                    if (next)
                    {
                        FindData data = current.entries.Current;
                        if ((data.attributes & SkipAttributes) != 0) { skipped++; current.skipped++; }
                        else if ((data.attributes & Directory) != 0)
                        {
                            string child = current.path.Length == 0 ? data.name : current.path + "\\" + data.name;
                            stack.Push(new FolderState(root, child, rules, current.category));
                            folders++;
                        }
                        else
                        {
                            files++; current.files++;
                            bytes += data.Bytes; current.bytes += data.Bytes;
                        }
                        continue;
                    }
                    rows.Add(new { kind = "deepFolder", path = current.path, bytes = current.bytes, files = current.files,
                        skipped = current.skipped, category = current.category, adviceRoot = current.adviceRoot });
                    pathCharacters += current.path.Length;
                    stack.Pop().Dispose();
                    if (stack.Count > 0)
                    {
                        var parent = stack.Peek();
                        parent.files += current.files; parent.bytes += current.bytes; parent.skipped += current.skipped;
                    }
                    if (rows.Count >= 96 || pathCharacters >= 32000 || stack.Count == 0)
                    {
                        Send(new { type = "rows", rows });
                        rows.Clear(); pathCharacters = 0;
                    }
                    if (stack.Count == 0) Progress(current.path, files, folders, bytes, skipped);
                }
            }
            finally { while (stack.Count > 0) stack.Pop().Dispose(); }
        }

        static string[] Components(string relative)
        {
            if (relative == null) throw new InvalidDataException("请指定卷内相对目录。");
            if (relative.Length == 0) return new string[0];
            if (relative.Length > 32760 || relative.IndexOfAny(new[] { '/', ':', '*', '?', '"', '<', '>', '|' }) >= 0)
                throw new InvalidDataException("目录必须位于所选卷内。");
            var parts = relative.Split('\\');
            foreach (var part in parts)
            {
                if (part.Length == 0 || part.Length > 255 || part == "." || part == "..")
                    throw new InvalidDataException("目录必须位于所选卷内。");
                foreach (char c in part) if (c < 32) throw new InvalidDataException("目录名无效。");
            }
            return parts;
        }

        static int CompareNames(string left, string right)
        {
            int order = StringComparer.OrdinalIgnoreCase.Compare(left, right);
            return order == 0 ? StringComparer.Ordinal.Compare(left, right) : order;
        }

        sealed class FileNameOrder : IComparer<FindData>
        {
            public int Compare(FindData left, FindData right) { return CompareNames(left.name, right.name); }
        }

        public static void Files(string id, string relative, string after)
        {
            string root = FixedVolume(id).Name;
            var parts = Components(relative);
            var rules = new Rules(root);
            var ancestors = new Stack<SafeFileHandle>();
            var page = new SortedSet<FindData>(new FileNameOrder());
            long skipped = 0, files = 0, bytes = 0;
            var watch = Stopwatch.StartNew();
            bool more = false, identified;
            string category = "unknown", parent = "", path = @"\\?\" + root;
            try
            {
                foreach (var part in parts)
                {
                    ancestors.Push(OpenDirectory(path));
                    parent = parent.Length == 0 ? part : parent + "\\" + part;
                    path = @"\\?\" + root + parent;
                    category = rules.Folder(root + parent, parent, category, out identified);
                }
                foreach (var data in Entries(path))
                {
                    if (watch.ElapsedMilliseconds >= 750)
                    {
                        Progress(relative, files, 1, bytes, skipped);
                        watch.Restart();
                    }
                    if ((data.attributes & SkipAttributes) != 0) { skipped++; continue; }
                    if ((data.attributes & Directory) != 0) continue;
                    files++; bytes += data.Bytes;
                    if (after != null && CompareNames(data.name, after) <= 0) continue;
                    // Retain only the smallest page AFTER the cursor; memory is independent of directory size.
                    if (page.Count == PageSize)
                    {
                        more = true;
                        FindData last = page.Max;
                        if (CompareNames(data.name, last.name) >= 0) continue;
                        page.Remove(last);
                    }
                    page.Add(data);
                }
            }
            finally { while (ancestors.Count > 0) ancestors.Pop().Dispose(); }
            var rows = new List<object>();
            foreach (var item in page)
                rows.Add(new { kind = "deepFile", name = item.name, bytes = item.Bytes, modified = item.Modified(),
                    category = Rules.FileCategory(item.name, category) });
            rows.Add(new { kind = "deepPage", more, skipped });
            Send(new { type = "rows", rows });
        }
    }
}
