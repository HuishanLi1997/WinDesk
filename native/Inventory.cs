using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Security;
using System.Security.Cryptography;
using System.Threading;
using System.Xml;
using Microsoft.Win32;

internal static partial class Host
{
    const int SampleMilliseconds = 1000;
    const double MiB = 1024.0 * 1024.0;
    const double GiB = MiB * 1024.0;

    [DllImport("kernel32.dll")] static extern uint GetActiveProcessorCount(ushort group);
    [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);

    [StructLayout(LayoutKind.Sequential)]
    struct MemoryStatus
    {
        public uint Length, Load;
        public ulong Physical, AvailablePhysical, PageFile, AvailablePageFile, Virtual, AvailableVirtual, Extended;
    }
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

    static string LocalPath(string text)
    {
        if (String.IsNullOrWhiteSpace(text)) return "";
        text = text.Trim();
        if (text.Length > 1 && text[0] == '"' && text[text.Length - 1] == '"')
            text = text.Substring(1, text.Length - 2);
        // Expand only machine-wide Windows directory variables. A scheduled task may run as a different user.
        string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        foreach (string prefix in new[] { "%SystemRoot%\\", "%windir%\\", @"\SystemRoot\" })
            if (text.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) { text = Path.Combine(windows, text.Substring(prefix.Length)); break; }
        if (text.Length < 4 || !Char.IsLetter(text[0]) || text[1] != ':' || text[2] != '\\' || text.IndexOfAny(new[] { '"', '%', '*', '?', '\0' }) >= 0)
            return "";
        try { return Path.GetFullPath(text); }
        catch (Exception e) { if (!FileReadError(e)) throw; return ""; }
    }

    static string ServiceExecutable(string command)
    {
        if (String.IsNullOrWhiteSpace(command)) return "";
        command = command.Trim();
        string candidate;
        if (command[0] == '"')
        {
            int end = command.IndexOf('"', 1);
            if (end == -1 || (end + 1 < command.Length && !Char.IsWhiteSpace(command[end + 1]))) return "";
            candidate = command.Substring(1, end - 1);
        }
        else
        {
            int space = command.IndexOfAny(new[] { ' ', '\t' });
            candidate = space == -1 ? command : command.Substring(0, space);
        }
        if (!candidate.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return "";
        return LocalPath(candidate);
    }

    static bool FileReadError(Exception e)
    {
        return e is IOException || e is UnauthorizedAccessException || e is SecurityException ||
               e is ArgumentException || e is NotSupportedException || e is Win32Exception;
    }

    static readonly Dictionary<string, FileVersionInfo> VersionInfoCache = new Dictionary<string, FileVersionInfo>(StringComparer.OrdinalIgnoreCase);

    static FileVersionInfo VersionFor(string path)
    {
        if (String.IsNullOrEmpty(path)) return null;
        FileVersionInfo info;
        if (!VersionInfoCache.TryGetValue(path, out info))
        {
            try
            {
                if (new DriveInfo(Path.GetPathRoot(path)).DriveType == DriveType.Fixed)
                    info = FileVersionInfo.GetVersionInfo(path);
            }
            catch (Exception e) { if (!FileReadError(e)) throw; }
            VersionInfoCache[path] = info;
        }
        return info;
    }

    sealed class ServiceEvidence
    {
        public string Publisher = "", ModulePath = "", Source = "待确认", Reason = "缺少可核对的来源记录。";
    }

    static ServiceEvidence IdentifyService(string id, string path)
    {
        var result = new ServiceEvidence();
        string component = path;
        if (String.Equals(Path.GetFileName(path), "svchost.exe", StringComparison.OrdinalIgnoreCase))
        {
            // A shared Microsoft host can load third-party service DLLs.
            component = "";
            try
            {
                using (var key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\" + id + @"\Parameters"))
                    if (key != null) component = LocalPath(Convert.ToString(key.GetValue("ServiceDll", "", RegistryValueOptions.DoNotExpandEnvironmentNames)));
            }
            catch (Exception e) { if (!FileReadError(e)) throw; }
            result.ModulePath = component;
        }
        FileVersionInfo info = VersionFor(component);
        if (info != null) result.Publisher = Shorten(info.CompanyName).Trim();
        if (path.Length > 0)
        {
            try
            {
                using (var records = Registry.CurrentUser.OpenSubKey(@"Software\WinDesk\ServiceRegistrations"))
                {
                    string registered = records == null ? "" : Convert.ToString(records.GetValue(id, "", RegistryValueOptions.DoNotExpandEnvironmentNames));
                    if (String.Equals(LocalPath(registered), path, StringComparison.OrdinalIgnoreCase))
                    {
                        result.Source = "自行注册";
                        result.Reason = "本账户的 WinDesk 注册记录与当前服务名及程序路径一致。";
                        return result;
                    }
                }
            }
            catch (Exception e) { if (!FileReadError(e)) throw; }
        }
        if (result.Publisher.Length == 0) return result;
        string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        bool microsoft = String.Equals(result.Publisher, "Microsoft Corporation", StringComparison.OrdinalIgnoreCase);
        if (microsoft && windows.Length > 0 && component.StartsWith(windows + "\\", StringComparison.OrdinalIgnoreCase)
            && (info.ProductName ?? "").IndexOf("Windows", StringComparison.OrdinalIgnoreCase) >= 0)
        {
            result.Source = "Windows 组件";
            result.Reason = "依据 Windows 目录和文件版本中的公司、产品信息推定。";
        }
        else if (!microsoft)
        {
            result.Source = "第三方软件";
            result.Reason = "文件版本信息声明的公司为 " + result.Publisher + "，注册人未知。";
        }
        return result;
    }

    const string TaskNamespace = "http://schemas.microsoft.com/windows/2004/02/mit/task";
    sealed class TaskEvidence
    {
        public List<string> Paths = new List<string>();
        public string Triggers = "无法读取", TriggerKey = "", Account = "";
        public bool OnLogon;
    }

    static TaskEvidence ReadTaskEvidence(dynamic task)
    {
        try { return DecodeTaskXml((string)task.Xml); }
        catch (Exception e) { if (!Inaccessible(e) && !(e is XmlException)) throw; return new TaskEvidence(); }
    }

    static string NodeText(XmlNode parent, string xpath, XmlNamespaceManager namespaces)
    {
        XmlNode node = parent.SelectSingleNode(xpath, namespaces);
        return node == null ? "" : node.InnerText;
    }

    static string CalendarLabel(XmlNode node, XmlNamespaceManager ns)
    {
        XmlNode schedule = node.SelectSingleNode("t:ScheduleByDay | t:ScheduleByWeek", ns);
        if (schedule == null) return "按月";
        bool daily = schedule.LocalName == "ScheduleByDay";
        string interval = NodeText(schedule, daily ? "t:DaysInterval" : "t:WeeksInterval", ns);
        string label = String.IsNullOrEmpty(interval) || interval == "1" ? "每" : "每 " + interval + " ";
        label += daily ? "天" : "周";
        var days = new List<string>();
        foreach (XmlNode day in schedule.SelectNodes("t:DaysOfWeek/t:*", ns))
        {
            DayOfWeek value;
            if (Enum.TryParse(day.LocalName, out value)) days.Add("日一二三四五六"[(int)value].ToString());
        }
        return days.Count == 0 ? label : label + "（" + String.Join("、", days.ToArray()) + "）";
    }

    static string TriggerLabel(XmlNode node, XmlNamespaceManager ns)
    {
        string label;
        switch (node.LocalName)
        {
            case "LogonTrigger": label = "登录时"; break;
            case "BootTrigger": label = "启动时"; break;
            case "TimeTrigger": label = "指定时间"; break;
            case "EventTrigger": label = "事件发生时"; break;
            case "IdleTrigger": label = "空闲时"; break;
            case "RegistrationTrigger": label = "注册时"; break;
            case "SessionStateChangeTrigger": label = "会话状态变化"; break;
            case "CalendarTrigger": label = CalendarLabel(node, ns); break;
            default: label = node.LocalName; break;
        }
        string start = NodeText(node, "t:StartBoundary", ns);
        if (start.Length > 0) label += " · " + start.Replace('T', ' ');
        if (NodeText(node, "t:Enabled", ns) == "false") label += "（触发器已禁用）";
        return label;
    }

    static TaskEvidence DecodeTaskXml(string xml)
    {
        var result = new TaskEvidence();
        if (String.IsNullOrEmpty(xml)) return result;
        var doc = new XmlDocument { XmlResolver = null };
        var settings = new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersInDocument = 4 * 1024 * 1024 };
        using (var reader = XmlReader.Create(new StringReader(xml), settings)) doc.Load(reader);
        var ns = new XmlNamespaceManager(doc.NameTable);
        ns.AddNamespace("t", TaskNamespace);
        foreach (XmlNode command in doc.SelectNodes("/t:Task/t:Actions/t:Exec/t:Command", ns))
        {
            string path = LocalPath(command.InnerText);
            if (path.Length > 0 && !result.Paths.Contains(path)) result.Paths.Add(path);
        }
        result.Account = Shorten(NodeText(doc, "/t:Task/t:Principals/t:Principal/t:UserId | /t:Task/t:Principals/t:Principal/t:GroupId", ns));
        XmlNode triggers = doc.SelectSingleNode("/t:Task/t:Triggers", ns);
        string triggerXml = triggers == null ? "" : triggers.OuterXml;
        using (var hash = SHA256.Create()) result.TriggerKey = Convert.ToBase64String(hash.ComputeHash(Utf8.GetBytes(triggerXml)));
        var labels = new List<string>();
        if (triggers != null)
        {
            foreach (XmlNode node in triggers.SelectNodes("t:*", ns))
            {
                if (node.LocalName == "LogonTrigger") result.OnLogon = true;
                labels.Add(TriggerLabel(node, ns));
            }
        }
        result.Triggers = labels.Count == 0 ? "无触发器" : Shorten(String.Join("；", labels.ToArray()));
        return result;
    }

    sealed class ProcessReading
    {
        public int Pid;
        public string Name, Path, Creation;
        public ulong? Ticks;
        public double? Memory;
    }

    static ulong? Unsigned(object value)
    {
        return value == null ? (ulong?)null : Convert.ToUInt64(value, CultureInfo.InvariantCulture);
    }

    static List<ProcessReading> ProcessSnapshot()
    {
        const string query = "SELECT ProcessId,Name,ExecutablePath,CreationDate,KernelModeTime,UserModeTime,WorkingSetSize FROM Win32_Process";
        var readings = new List<ProcessReading>();
        using (var search = new ManagementObjectSearcher(@"root\cimv2", query))
        using (var results = search.Get())
        {
            foreach (ManagementObject proc in results)
            using (proc)
            {
                int pid = Convert.ToInt32(proc["ProcessId"]);
                if (pid == 0) continue; // System Idle Process measures unused CPU.
                ulong? ticks = Unsigned(proc["KernelModeTime"]) + Unsigned(proc["UserModeTime"]);
                ulong? bytes = Unsigned(proc["WorkingSetSize"]);
                readings.Add(new ProcessReading {
                    Pid = pid, Name = Convert.ToString(proc["Name"]), Path = LocalPath(Convert.ToString(proc["ExecutablePath"])),
                    Creation = Convert.ToString(proc["CreationDate"]), Ticks = ticks,
                    Memory = bytes.HasValue ? (double?)Math.Round(bytes.Value / MiB, 1) : null
                });
            }
        }
        return readings;
    }

    static string ProcessStart(string dmtf)
    {
        if (String.IsNullOrEmpty(dmtf)) return "";
        try { return ManagementDateTimeConverter.ToDateTime(dmtf).ToUniversalTime().ToString("o", CultureInfo.InvariantCulture); }
        catch (ArgumentException) { return ""; }
    }

    static double ClockMilliseconds()
    {
        return Stopwatch.GetTimestamp() * (1000.0 / Stopwatch.Frequency);
    }

    static long UtcMilliseconds()
    {
        return (DateTime.UtcNow.Ticks - 621355968000000000L) / TimeSpan.TicksPerMillisecond;
    }

    static void ListProcesses(Action<object> add, bool snapshotOnly)
    {
        var first = new Dictionary<int, ProcessReading>();
        double firstAt = ClockMilliseconds();
        if (!snapshotOnly)
        {
            foreach (var p in ProcessSnapshot()) first[p.Pid] = p;
            firstAt = (firstAt + ClockMilliseconds()) / 2;
            Thread.Sleep(SampleMilliseconds);
        }
        double beforeSecond = ClockMilliseconds();
        var second = ProcessSnapshot();
        double afterSecond = ClockMilliseconds();
        double observed = (beforeSecond + afterSecond) / 2;
        long observedUtc = UtcMilliseconds() - (long)(afterSecond - observed);
        uint processors = GetActiveProcessorCount(0xffff);
        double capacity = (observed - firstAt) * TimeSpan.TicksPerMillisecond * processors;
        foreach (var p in second)
        {
            ProcessReading old;
            double? cpu = null;
            if (p.Creation.Length > 0 && first.TryGetValue(p.Pid, out old) && old.Creation == p.Creation
                && old.Ticks.HasValue && p.Ticks.HasValue && p.Ticks.Value >= old.Ticks.Value && capacity > 0)
                cpu = Math.Min(100, (p.Ticks.Value - old.Ticks.Value) / capacity * 100);
            FileVersionInfo info = VersionFor(p.Path);
            add(new { kind = "process", id = p.Pid.ToString(CultureInfo.InvariantCulture), pid = p.Pid, name = p.Name,
                path = p.Path, publisher = info == null ? "" : Shorten(info.CompanyName), cpu = cpu, memory = p.Memory, started = ProcessStart(p.Creation),
                cpuTicks = p.Ticks.HasValue ? p.Ticks.Value.ToString(CultureInfo.InvariantCulture) : null,
                cpuClockMs = observed, cpuAt = observedUtc, cpuWindowMs = snapshotOnly ? (double?)null : observed - firstAt,
                logicalProcessors = processors });
        }
    }

    static double? PerformanceValue(string query, string field, double divisor)
    {
        try
        {
            using (var search = new ManagementObjectSearcher(@"root\cimv2", query))
            using (var results = search.Get())
                foreach (ManagementObject row in results)
                using (row)
                {
                    if (row[field] != null) return Math.Round(Convert.ToDouble(row[field], CultureInfo.InvariantCulture) / divisor, 2);
                }
        }
        catch (Exception e) { if (!(e is ManagementException) && !Inaccessible(e)) throw; }
        return null;
    }

    sealed class SystemCpuReading
    {
        public long Idle, Total;
        public string Source;
        public double At;
    }

    static SystemCpuReading ReadSystemCpu(uint processors)
    {
        long idle, kernel, user;
        if (processors > 0 && processors <= 64 && GetSystemTimes(out idle, out kernel, out user))
            return new SystemCpuReading { Idle = idle, Total = kernel + user, Source = "systemTimes", At = ClockMilliseconds() };

        // GetSystemTimes covers only one processor group. The WMI _Total instance spans all groups.
        const string query = "SELECT PercentProcessorTime,Timestamp_Sys100NS FROM Win32_PerfRawData_Counters_ProcessorInformation WHERE Name='_Total'";
        try
        {
            using (var search = new ManagementObjectSearcher(@"root\cimv2", query))
            using (var results = search.Get())
                foreach (ManagementObject row in results)
                using (row)
                {
                    if (row["PercentProcessorTime"] == null || row["Timestamp_Sys100NS"] == null) continue;
                    return new SystemCpuReading { Idle = Convert.ToInt64(row["PercentProcessorTime"]),
                        Total = Convert.ToInt64(row["Timestamp_Sys100NS"]), Source = "processorInformation", At = ClockMilliseconds() };
                }
        }
        catch (Exception e) { if (!(e is ManagementException) && !Inaccessible(e)) throw; }
        return null;
    }

    static int ListDevice(Action<object> add, bool snapshotOnly)
    {
        uint processors = GetActiveProcessorCount(0xffff);
        SystemCpuReading first = null;
        if (!snapshotOnly) { first = ReadSystemCpu(processors); Thread.Sleep(SampleMilliseconds); }
        SystemCpuReading current = ReadSystemCpu(processors);
        long observedUtc = UtcMilliseconds();
        double? cpu = null, window = null;
        if (first != null && current != null && first.Source == current.Source)
        {
            long elapsed = current.Total - first.Total, idle = current.Idle - first.Idle;
            if (elapsed > 0 && idle >= 0 && idle <= elapsed)
            {
                cpu = Math.Round(100.0 * (elapsed - idle) / elapsed, 1);
                window = current.At - first.At;
            }
        }
        if (current == null)
            cpu = PerformanceValue("SELECT PercentProcessorTime FROM Win32_PerfFormattedData_Counters_ProcessorInformation WHERE Name='_Total'", "PercentProcessorTime", 1);
        double? utility = PerformanceValue("SELECT PercentProcessorUtility FROM Win32_PerfFormattedData_Counters_ProcessorInformation WHERE Name='_Total'", "PercentProcessorUtility", 1);
        double? disk = PerformanceValue("SELECT DiskBytesPersec FROM Win32_PerfFormattedData_PerfDisk_PhysicalDisk WHERE Name='_Total'", "DiskBytesPersec", MiB);
        var memory = new MemoryStatus();
        memory.Length = (uint)Marshal.SizeOf(typeof(MemoryStatus));
        if (!GlobalMemoryStatusEx(ref memory)) throw new Win32Exception(Marshal.GetLastWin32Error());
        add(new { kind = "system", cpu = cpu, cpuUtility = utility, cpuAt = observedUtc, cpuWindowMs = window,
                  cpuClockMs = current == null ? (double?)null : current.At, logicalProcessors = processors,
                  cpuSource = current == null ? "formattedCounter" : current.Source,
                  cpuIdle = current == null ? null : current.Idle.ToString(CultureInfo.InvariantCulture),
                  cpuTotal = current == null ? null : current.Total.ToString(CultureInfo.InvariantCulture),
                  diskRate = disk, memUsed = Math.Round((memory.Physical - memory.AvailablePhysical) / GiB, 2),
                  memTotal = Math.Round(memory.Physical / GiB, 2) });
        int skipped = 0;
        foreach (DriveInfo drive in DriveInfo.GetDrives())
        {
            try
            {
                if (drive.DriveType != DriveType.Fixed && drive.DriveType != DriveType.Removable) continue;
                if (!drive.IsReady) continue;
                string id = drive.Name.TrimEnd('\\');
                add(new { kind = "drive", id = id, name = id, driveType = drive.DriveType.ToString(), total = Math.Round(drive.TotalSize / GiB, 3),
                          free = Math.Round(drive.TotalFreeSpace / GiB, 3) });
            }
            catch (Exception e) { if (!FileReadError(e)) throw; skipped++; }
        }
        return skipped;
    }
}
