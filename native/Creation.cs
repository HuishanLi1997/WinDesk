using Microsoft.Win32;
using System;
using System.ComponentModel;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Windows.Forms;

internal static partial class Host
{
    enum ScheduleChoice { Once, Daily, Weekdays, Logon }

    sealed class BrowserWindow : IWin32Window
    {
        public IntPtr Handle { get; private set; }
        public BrowserWindow(long handle) { Handle = new IntPtr(handle); }
    }

    static string ShowCreation(string kind, string template, string[] args)
    {
        if (kind != "task" && kind != "service") throw new InvalidDataException("未知的注册类型。");
        Application.EnableVisualStyles();
        IWin32Window owner = null;
        const string prefix = "--parent-window=";
        foreach (string arg in args)
        {
            long handle;
            if (arg.StartsWith(prefix, StringComparison.Ordinal) &&
                long.TryParse(arg.Substring(prefix.Length), out handle) && handle > 0)
                owner = new BrowserWindow(handle);
        }
        using (var wizard = new CreationWizard(kind == "service", template))
        {
            DialogResult result = owner == null ? wizard.ShowDialog() : wizard.ShowDialog(owner);
            return result == DialogResult.OK ? wizard.CreatedId : null;
        }
    }

    static int ShowReminder(string message)
    {
        if (String.IsNullOrWhiteSpace(message) || message.Length > 240) return 1;
        MessageBox.Show(message, "WinDesk · 提醒", MessageBoxButtons.OK, MessageBoxIcon.Information);
        return 0;
    }

    sealed class CreationWizard : Form
    {
        readonly bool service, reminder;
        readonly TableLayoutPanel fields = new TableLayoutPanel();
        readonly TextBox nameBox = new TextBox(), displayBox = new TextBox();
        readonly TextBox programBox = new TextBox(), reminderBox = new TextBox();
        readonly ComboBox modeBox = new ComboBox();
        readonly DateTimePicker dateBox = new DateTimePicker();
        readonly Button submit = new Button();
        readonly string account;
        public string CreatedId { get; private set; }

        public CreationWizard(bool forService, string template)
        {
            service = forService;
            reminder = !service && template == "weekday";
            if ((service && template != "custom") ||
                (!service && template != "login" && template != "schedule" && !reminder && template != "custom"))
                throw new InvalidDataException("不支持此向导，请更新浏览器扩展与本机组件。");
            using (var identity = WindowsIdentity.GetCurrent()) account = identity.Name;
            Text = "WinDesk · " + (service ? "注册系统服务" : reminder ? "工作日提醒" : "创建计划任务");
            StartPosition = FormStartPosition.CenterScreen;
            MinimizeBox = MaximizeBox = false;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;
            Font = SystemFonts.MessageBoxFont;

            fields.Padding = new Padding(16);
            fields.AutoSize = true;
            fields.AutoSizeMode = AutoSizeMode.GrowAndShrink;
            fields.ColumnCount = 1;
            fields.Dock = DockStyle.Fill;
            fields.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 400));
            Controls.Add(fields);

            nameBox.MaxLength = 200;
            if (reminder) nameBox.Text = "工作日备份提醒";
            AddField(service ? "服务内部名称" : "任务名称", nameBox);
            if (service)
            {
                displayBox.MaxLength = 200;
                AddField("服务显示名称（可选）", displayBox);
            }
            if (reminder)
            {
                reminderBox.MaxLength = 240;
                reminderBox.Text = "记得备份今天的工作文件。";
                AddField("提醒内容", reminderBox);
            }
            else
            {
                programBox.ReadOnly = true;
                var choose = new Button { Text = "浏览…", AutoSize = true, Dock = DockStyle.Fill };
                choose.Click += ChooseProgram;
                var picker = new TableLayoutPanel { AutoSize = true, ColumnCount = 2, Margin = Padding.Empty };
                picker.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
                picker.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
                programBox.Dock = DockStyle.Fill;
                picker.Controls.Add(programBox, 0, 0);
                picker.Controls.Add(choose, 1, 0);
                AddField(service ? "支持 Windows 服务协议的程序" : "要打开的程序", picker);
            }
            modeBox.DropDownStyle = ComboBoxStyle.DropDownList;
            if (service)
            {
                modeBox.Items.AddRange(new object[] { "手动启动", "开机自动启动" });
                modeBox.SelectedIndex = 0;
                AddField("启动方式", modeBox);
            }
            else
            {
                modeBox.Items.AddRange(new object[] { "仅一次", "每天", "每周一至周五", "我登录时" });
                modeBox.SelectedIndex = (int)(reminder ? ScheduleChoice.Weekdays :
                    template == "login" ? ScheduleChoice.Logon : ScheduleChoice.Daily);
                modeBox.Enabled = !reminder;
                AddField("触发方式", modeBox);
                dateBox.Format = DateTimePickerFormat.Custom;
                dateBox.CustomFormat = "yyyy-MM-dd HH:mm";
                dateBox.Value = reminder ? NextWorkdayAtSix(DateTime.Now) : DateTime.Now.AddMinutes(10);
                AddField("起始日期和本地时间", dateBox);
                dateBox.Enabled = modeBox.SelectedIndex != (int)ScheduleChoice.Logon;
                modeBox.SelectedIndexChanged += delegate { dateBox.Enabled = modeBox.SelectedIndex != (int)ScheduleChoice.Logon; };
            }

            AddRow(new Label {
                Text = service ? "服务以 LocalService 账户运行，请选择该账户可读取的已安装程序。" :
                    "任务使用 " + account + " 的普通权限，在该用户已登录时运行。",
                AutoSize = true, MaximumSize = new Size(385, 0), Margin = new Padding(3, 8, 3, 8)
            });
            var buttons = new FlowLayoutPanel { AutoSize = true, FlowDirection = FlowDirection.RightToLeft };
            submit.Text = "核对并创建…";
            submit.AutoSize = true;
            submit.Click += Submit;
            var cancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel, AutoSize = true };
            buttons.Controls.Add(submit);
            buttons.Controls.Add(cancel);
            AddRow(buttons);
            AcceptButton = submit;
            CancelButton = cancel;
        }

        static DateTime NextWorkdayAtSix(DateTime now)
        {
            DateTime next = now.Date.AddHours(18);
            if (next <= now) next = next.AddDays(1);
            while (next.DayOfWeek == DayOfWeek.Saturday || next.DayOfWeek == DayOfWeek.Sunday)
                next = next.AddDays(1);
            return next;
        }

        void AddRow(Control control)
        {
            int row = fields.RowCount++;
            fields.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            control.Dock = DockStyle.Fill;
            fields.Controls.Add(control, 0, row);
        }

        void AddField(string label, Control control)
        {
            AddRow(new Label { Text = label, AutoSize = true, Margin = new Padding(3, 7, 3, 0) });
            control.AccessibleName = label;
            AddRow(control);
        }

        void ChooseProgram(object sender, EventArgs ev)
        {
            using (var picker = new OpenFileDialog {
                Filter = "Windows 程序 (*.exe)|*.exe", CheckFileExists = true,
                RestoreDirectory = true, Multiselect = false, Title = "选择本机程序"
            })
            {
                if (picker.ShowDialog(this) != DialogResult.OK) return;
                programBox.Text = picker.FileName;
                if (String.IsNullOrWhiteSpace(nameBox.Text)) nameBox.Text = Path.GetFileNameWithoutExtension(picker.FileName);
            }
        }

        void Submit(object sender, EventArgs ev)
        {
            submit.Enabled = false;
            try
            {
                string name = nameBox.Text.Trim(), display = displayBox.Text.Trim();
                if (name.Length == 0 || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                    name.EndsWith(".", StringComparison.Ordinal))
                    throw new InvalidDataException("请使用有效的单个名称，去掉斜杠、引号和末尾的句点。");
                if (display.Length == 0) display = name;
                string text = reminderBox.Text.Trim();
                if (reminder && text.Length == 0) throw new InvalidDataException("请填写要显示的提醒内容。");
                string file = reminder ? Application.ExecutablePath : VerifiedProgram(programBox.Text);
                string description;
                var choice = (ScheduleChoice)modeBox.SelectedIndex;
                DateTime when = dateBox.Value.Date.AddHours(dateBox.Value.Hour).AddMinutes(dateBox.Value.Minute);
                if (service)
                {
                    description = "注册服务“" + display + "”（" + name + "），由 LocalService 账户" +
                        modeBox.SelectedItem + "。注册后服务处于停止状态。\n\n服务程序：" + file;
                }
                else
                {
                    string timing = "在我登录 Windows 时";
                    if (choice != ScheduleChoice.Logon)
                    {
                        if (when <= DateTime.Now || TimeZoneInfo.Local.IsInvalidTime(when))
                            throw new InvalidDataException("请选择未来有效的本地日期和时间。");
                        timing = when.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
                        if (choice == ScheduleChoice.Daily) timing = "从 " + timing + " 起，每天此时";
                        if (choice == ScheduleChoice.Weekdays) timing = "从 " + timing + " 起，每周一至周五此时";
                    }
                    description = "创建任务“" + name + "”。当 " + account + " 已登录，" + timing +
                        (reminder ? "显示提醒：“" + text + "”。" : "打开程序：\n" + file);
                }
                if (MessageBox.Show(this, description, "请核对即将创建的项目", MessageBoxButtons.OKCancel,
                    MessageBoxIcon.Information, MessageBoxDefaultButton.Button2) != DialogResult.OK) return;

                if (service)
                {
                    var args = "create " + QuoteWindows(name) + " type= own start= " +
                        (modeBox.SelectedIndex == 0 ? "demand" : "auto") + " obj= " + QuoteWindows(@"NT AUTHORITY\LocalService") +
                        " displayname= " + QuoteWindows(display) + " binPath= " + QuoteWindows(QuoteWindows(file));
                    try { SystemTool("sc.exe", args, false); }
                    catch (Win32Exception error)
                    {
                        if (error.NativeErrorCode != 5) throw;
                        SystemTool("sc.exe", args, true);
                    }
                    CreatedId = name;
                    try
                    {
                        using (var key = Registry.CurrentUser.CreateSubKey(@"Software\WinDesk\ServiceRegistrations"))
                            key.SetValue(name, file, RegistryValueKind.String);
                    }
                    catch (Exception ex)
                    {
                        MessageBox.Show(this, "服务已创建；保存注册来源时遇到问题。\n" + ex.Message,
                            "WinDesk", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                }
                else
                {
                    RegisterUserTask(name, file, reminder ? "--reminder " + QuoteWindows(text) : "",
                        account, choice, when, description);
                    CreatedId = @"\" + name;
                }
                DialogResult = DialogResult.OK;
            }
            catch (Exception error)
            {
                var win = error as Win32Exception;
                int hr = Marshal.GetHRForException(error);
                string message = error.Message;
                if ((win != null && (win.NativeErrorCode == 1073 || win.NativeErrorCode == 1078)) ||
                    hr == unchecked((int)0x800700B7) || hr == unchecked((int)0x80070050))
                    message = "名称已被占用，请更换名称。";
                if (win != null && win.NativeErrorCode == 1223) message = "已取消 Windows 授权。";
                MessageBox.Show(this, message, "创建未完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            finally { submit.Enabled = true; }
        }
    }

    static string VerifiedProgram(string file)
    {
        if (String.IsNullOrWhiteSpace(file) || file.Length < 4 || !Char.IsLetter(file[0]) ||
            file[1] != ':' || file[2] != '\\' || !String.Equals(Path.GetExtension(file), ".exe", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("请选择本机磁盘上的 .exe 文件。");
        string full = Path.GetFullPath(file);
        if (!File.Exists(full) || new DriveInfo(Path.GetPathRoot(full)).DriveType == DriveType.Network)
            throw new InvalidDataException("所选文件不存在或位于网络驱动器。");
        int firstPercent = full.IndexOf('%');
        if (firstPercent >= 0 && full.LastIndexOf('%') > firstPercent + 1)
            throw new InvalidDataException("程序路径含有类似 %NAME% 的环境变量引用，Windows 启动时可能将它展开为其他路径。");
        return full;
    }

    // Escape one Windows command-line argument, including quotes and terminal backslashes.
    static string QuoteWindows(string value)
    {
        var result = new StringBuilder("\"");
        int slash = 0;
        foreach (char ch in value)
        {
            if (ch == '\\') { slash++; continue; }
            if (ch == '"') result.Append('\\', slash + 1);
            result.Append('\\', slash);
            result.Append(ch);
            slash = 0;
        }
        result.Append('\\', slash * 2);
        return result.Append('"').ToString();
    }

    static void RegisterUserTask(string name, string file, string arguments, string account,
        ScheduleChoice choice, DateTime when, string description)
    {
        const int createOnly = 2, interactiveToken = 3, leastPrivilege = 0;
        dynamic scheduler = Scheduler();
        dynamic definition = scheduler.NewTask(0);
        definition.RegistrationInfo.Author = account;
        definition.RegistrationInfo.Description = description;
        definition.Principal.UserId = account;
        definition.Principal.LogonType = interactiveToken;
        definition.Principal.RunLevel = leastPrivilege;

        int triggerType = 1; // TASK_TRIGGER_TIME
        if (choice == ScheduleChoice.Daily) triggerType = 2;
        if (choice == ScheduleChoice.Weekdays) triggerType = 3;
        if (choice == ScheduleChoice.Logon) triggerType = 9;
        dynamic trigger = definition.Triggers.Create(triggerType);
        if (choice == ScheduleChoice.Logon) trigger.UserId = account;
        else trigger.StartBoundary = when.ToString("yyyy-MM-dd'T'HH:mm:ss", CultureInfo.InvariantCulture);
        if (choice == ScheduleChoice.Daily) trigger.DaysInterval = (short)1;
        if (choice == ScheduleChoice.Weekdays)
        {
            trigger.WeeksInterval = (short)1;
            trigger.DaysOfWeek = (short)62; // Monday through Friday
        }
        definition.Settings.DisallowStartIfOnBatteries = false;
        definition.Settings.StopIfGoingOnBatteries = false;
        dynamic action = definition.Actions.Create(0);
        action.Path = file;
        action.WorkingDirectory = Path.GetDirectoryName(file);
        action.Arguments = arguments;
        scheduler.GetFolder(@"\").RegisterTaskDefinition(name, definition, createOnly, account, null, interactiveToken, null);
    }
}
