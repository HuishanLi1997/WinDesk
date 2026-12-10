using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

internal static partial class Host
{
    const string Origin = "chrome-extension://fdmiodpeccglicekolpejijjoajnfhmc/";
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly Stream Output = Console.OpenStandardOutput();

    // One request per browser port. Listing responses are batched so each frame stays below 1 MiB.
    static void Send(object value)
    {
        byte[] body = Utf8.GetBytes(Json.Serialize(value));
        if (body.Length > 1024 * 1024) throw new InvalidDataException("返回的数据过长。");
        byte[] size = BitConverter.GetBytes(body.Length);
        Output.Write(size, 0, size.Length);
        Output.Write(body, 0, body.Length);
        Output.Flush();
    }

    static byte[] ReadBytes(Stream input, int count)
    {
        byte[] buffer = new byte[count];
        int pos = 0;
        while (pos < count)
        {
            int n = input.Read(buffer, pos, count - pos);
            if (n == 0) throw new EndOfStreamException();
            pos += n;
        }
        return buffer;
    }

    static string Field(Dictionary<string, object> request, string key)
    {
        object value;
        return request.TryGetValue(key, out value) ? value as string : null;
    }

    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "--reminder") return ShowReminder(args[1]);
        if (args.Length == 0 || args[0] != Origin) return 1;
        try
        {
            Stream input = Console.OpenStandardInput();
            int size = BitConverter.ToInt32(ReadBytes(input, 4), 0);
            // A UTF-8 or JSON-escaped Windows long path can use more than 64 KiB.
            if (size < 2 || size > 262144) throw new InvalidDataException("无效的请求长度。");
            var request = Json.Deserialize<Dictionary<string, object>>(Utf8.GetString(ReadBytes(input, size)));
            if (request == null || Field(request, "version") != "1") throw new InvalidDataException("组件版本不匹配，请重新安装 WinDesk。");
            if (size > 65536 && Field(request, "op") != "deepFiles") throw new InvalidDataException("无效的请求长度。");
            string kind = Field(request, "kind");
            bool managedItem = kind == "task" || kind == "service";
            string createdId = null;
            int skipped = 0;
            switch (Field(request, "op"))
            {
                case "list":
                    var batch = new List<object>();
                    Action<object> add = row => {
                        batch.Add(row);
                        if (batch.Count == 12) { Send(new { type = "rows", rows = batch }); batch.Clear(); }
                    };
                    if (kind == "task") skipped = ListTasks(add);
                    else if (kind == "service") ListServices(add);
                    else if (kind == "process") ListProcesses(add, Field(request, "sample") == "counter");
                    else if (kind == "device") skipped = ListDevice(add, Field(request, "sample") == "counter");
                    else throw new InvalidDataException("未知的项目类型。");
                    if (batch.Count > 0) Send(new { type = "rows", rows = batch });
                    break;
                case "diskScan":
                    if (kind != "device") throw new InvalidDataException("只能扫描本机磁盘。");
                    ScanDrive(Field(request, "id"));
                    break;
                case "deepScan":
                    if (kind != "device") throw new InvalidDataException("只能分析本机磁盘。");
                    DeepStorage.Scan(Field(request, "id"));
                    break;
                case "deepFiles":
                    if (kind != "device") throw new InvalidDataException("只能读取本机目录。");
                    DeepStorage.Files(Field(request, "id"), Field(request, "path"), Field(request, "after"));
                    break;
                case "cleanupAdvice":
                    if (kind != "device") throw new InvalidDataException("只能分析本机磁盘。");
                    CleanupAdvice(Field(request, "id"));
                    break;
                case "createDialog":
                    if (!managedItem) throw new InvalidDataException("此项目类型不支持创建。");
                    createdId = ShowCreation(kind, Field(request, "template"), args);
                    break;
                case "act":
                    if (!managedItem) throw new InvalidDataException("此项目类型不支持变更。");
                    object elevate;
                    bool elevated = request.TryGetValue("elevated", out elevate) && Object.Equals(elevate, true);
                    Act(kind, Field(request, "id"), Field(request, "action"), elevated);
                    break;
                default: throw new InvalidDataException("未知的请求。");
            }
            Send(new { type = "done", skipped = skipped, machine = Environment.MachineName, apiLevel = 2, supportsCleanup = true, supportsDeepScan = true, createdId = createdId });
        }
        catch (Exception e)
        {
            int hr = Marshal.GetHRForException(e);
            var win = e as Win32Exception;
            bool denied = e is UnauthorizedAccessException || hr == unchecked((int)0x80041003) || hr == unchecked((int)0x80070005) || (win != null && win.NativeErrorCode == 5);
            bool canceled = win != null && win.NativeErrorCode == 1223;
            string message = denied ? "Windows 拒绝了当前权限下的操作。" : canceled ? "已取消 Windows 授权。" : e.Message;
            try { Send(new { type = "error", code = denied ? "access" : canceled ? "cancel" : "failed", message = message }); }
            catch (IOException) { }
            return 1;
        }
        return 0;
    }

    static dynamic Scheduler()
    {
        dynamic scheduler = Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service", true));
        scheduler.Connect();
        return scheduler;
    }

    static bool Inaccessible(Exception e)
    {
        return e is COMException || e is UnauthorizedAccessException || e is FileNotFoundException || e is DirectoryNotFoundException;
    }

    static string OptionalText(Func<object> get)
    {
        try { return Shorten(get()); }
        catch (Exception e) { if (!Inaccessible(e)) throw; return ""; }
    }

    static bool CanRunOnDemand(dynamic task)
    {
        try { return (bool)task.Definition.Settings.AllowDemandStart; }
        catch (Exception e) { if (!Inaccessible(e)) throw; return false; }
    }

    static string Shorten(object value)
    {
        string text = Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
        return text.Length > 1600 ? text.Substring(0, 1600) + "…" : text;
    }

    static string TimeText(object value)
    {
        if (!(value is DateTime)) return "";
        DateTime when = (DateTime)value;
        return when.Year < 1901 ? "" : when.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture);
    }

    static int ListTasks(Action<object> add)
    {
        dynamic scheduler = Scheduler();
        var folders = new Stack<object>();
        folders.Push(scheduler.GetFolder(@"\"));
        string[] states = { "unknown", "disabled", "queued", "ready", "running" };
        int skipped = 0;
        while (folders.Count > 0)
        {
            dynamic folder = folders.Pop();
            try
            {
                foreach (dynamic subfolder in folder.GetFolders(0)) folders.Push(subfolder);
            }
            catch (Exception e) { if (!Inaccessible(e)) throw; skipped++; }
            try
            {
                foreach (dynamic task in folder.GetTasks(1)) // Include hidden tasks visible to this account.
                {
                    try
                    {
                        int state = (int)task.State;
                        TaskEvidence evidence = ReadTaskEvidence((object)task);
                        add(new {
                            kind = "task", id = (string)task.Path, name = (string)task.Name,
                            state = state >= 0 && state < states.Length ? states[state] : "unknown",
                            enabled = (bool)task.Enabled, canRun = CanRunOnDemand((object)task),
                            paths = evidence.Paths, triggers = evidence.Triggers, onLogon = evidence.OnLogon,
                            triggerKey = evidence.TriggerKey, account = evidence.Account,
                            next = OptionalText(() => TimeText(task.NextRunTime)),
                            last = OptionalText(() => (int)task.LastTaskResult == 0x41303 ? "" : TimeText(task.LastRunTime)),
                            author = OptionalText(() => task.Definition.RegistrationInfo.Author),
                            description = OptionalText(() => task.Definition.RegistrationInfo.Description)
                        });
                    }
                    catch (Exception e) { if (!Inaccessible(e)) throw; skipped++; }
                }
            }
            catch (Exception e) { if (!Inaccessible(e)) throw; skipped++; }
        }
        return skipped;
    }

    static void ListServices(Action<object> add)
    {
        const string query = "SELECT Name, DisplayName, State, StartMode, DelayedAutoStart, Description, StartName, AcceptStop, PathName, ProcessId FROM Win32_Service";
        using (var search = new ManagementObjectSearcher(@"root\cimv2", query))
        using (var results = search.Get())
        {
            foreach (ManagementObject service in results)
            using (service)
            {
                string startup = Convert.ToString(service["StartMode"]);
                if (startup == "Auto" && Object.Equals(service["DelayedAutoStart"], true)) startup = "Delayed";
                string path = ServiceExecutable(Convert.ToString(service["PathName"]));
                ServiceEvidence info = IdentifyService((string)service["Name"], path);
                add(new {
                    path = path, pid = Convert.ToInt32(service["ProcessId"]), publisher = info.Publisher,
                    modulePath = info.ModulePath, source = info.Source, evidence = info.Reason,
                    kind = "service", id = (string)service["Name"], name = (string)service["DisplayName"],
                    state = Convert.ToString(service["State"]).ToLowerInvariant(), startup = startup,
                    canStop = Object.Equals(service["AcceptStop"], true),
                    account = Shorten(service["StartName"]), description = Shorten(service["Description"])
                });
            }
        }
    }

    static void Act(string kind, string id, string action, bool elevated)
    {
        if (String.IsNullOrEmpty(id) || id.Length > 8192 || id.IndexOfAny(new[] { '"', '\0', '\r', '\n' }) >= 0)
            throw new InvalidDataException("无效的项目名称。");
        if (kind == "task")
        {
            if (!id.StartsWith(@"\") || id.Contains(@"\\") || id.Contains("/") || id.EndsWith(@"\"))
                throw new InvalidDataException("需要本机任务的完整路径。");
            string verb;
            switch (action)
            {
                case "run": verb = "/Run"; break;
                case "stop": verb = "/End"; break;
                case "enable": verb = "/Change"; break;
                case "disable": verb = "/Change"; break;
                default: throw new InvalidDataException("未知的任务操作。");
            }
            if (elevated)
            {
                string suffix = action == "enable" ? " /ENABLE" : action == "disable" ? " /DISABLE" : "";
                SystemTool("schtasks.exe", verb + " /TN \"" + id + "\"" + suffix, true);
                return;
            }
            dynamic task = Scheduler().GetFolder(@"\").GetTask(id);
            switch (action)
            {
                case "run":
                    if (!task.Enabled || !CanRunOnDemand((object)task) || (int)task.State == 4 || (int)task.State == 2)
                        throw new InvalidOperationException("当前任务无法按需运行，请刷新并检查设置。");
                    task.Run(null);
                    break;
                case "stop": task.Stop(0); break;
                case "enable": task.Enabled = true; break;
                case "disable": task.Enabled = false; break;
            }
        }
        else
        {
            if (id.Length > 256 || id.Contains(@"\") || id.Contains("/"))
                throw new InvalidDataException("需要本机服务的内部名称。");
            string target = "\"" + id + "\"";
            string arguments;
            switch (action)
            {
                case "start": arguments = "start " + target; break;
                case "stop": arguments = "stop " + target; break;
                case "auto": arguments = "config " + target + " start= auto"; break;
                case "delayed": arguments = "config " + target + " start= delayed-auto"; break;
                case "manual": arguments = "config " + target + " start= demand"; break;
                case "disable": arguments = "config " + target + " start= disabled"; break;
                default: throw new InvalidDataException("未知的服务操作。");
            }
            SystemTool("sc.exe", arguments, elevated);
        }
    }

    static void SystemTool(string tool, string arguments, bool elevated)
    {
        string directory = Environment.SystemDirectory;
        var start = new ProcessStartInfo(Path.Combine(directory, tool), arguments);
        start.WorkingDirectory = directory;
        start.UseShellExecute = elevated;
        start.WindowStyle = ProcessWindowStyle.Hidden;
        if (elevated) start.Verb = "runas";
        else
        {
            start.CreateNoWindow = true;
            start.RedirectStandardOutput = true; // Keep child output out of the native messaging stream.
            start.RedirectStandardInput = true;
        }
        using (var child = Process.Start(start))
        {
            if (!elevated) { child.StandardInput.Close(); child.StandardOutput.ReadToEnd(); }
            child.WaitForExit();
            if (child.ExitCode == 0) return;
            if (tool == "sc.exe") throw new Win32Exception(child.ExitCode);
            throw new InvalidOperationException("任务计划程序未接受此操作（退出码 " + child.ExitCode + "）。请刷新并检查该任务的状态和权限。");
        }
    }
}
