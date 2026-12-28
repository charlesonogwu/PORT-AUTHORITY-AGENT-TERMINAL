# Handles the window of one browser without activating anything. Takes a fixed
# action and a process ID, never text to run.
#   behind  put its next window behind every other window
#   unlist  take its next window off the taskbar (it is already off-screen)
#   list    undo "unlist" for all its windows
# "behind" and "unlist" print "ready" once they are watching, then wait for the window.
param(
    [Parameter(Mandatory = $true)][ValidateSet('behind', 'unlist', 'list')][string]$Action,
    [Parameter(Mandatory = $true)][ValidateRange(1, 2147483647)][int]$ProcessId
)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PortPilotWindow {
  delegate bool Visit(IntPtr window, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr unused);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint relation);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetStyle(IntPtr window, int which);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetStyle(IntPtr window, int which, IntPtr value);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  const uint Owner = 4, NoSizeNoMoveNoActivate = 0x13;
  const int Hide = 0, ShowNoActivate = 8, ExtendedStyle = -20;
  const long ToolWindow = 0x80;

  static bool IsBrowserWindow(IntPtr window) {
    var name = new StringBuilder(64);
    GetClassName(window, name, name.Capacity);
    return name.ToString() == "Chrome_WidgetWin_1" && GetWindow(window, Owner) == IntPtr.Zero;
  }

  // A tool window has no taskbar button; Windows applies that when the window is
  // shown again. It must not stay hidden: Chrome stops drawing hidden windows,
  // and the first screenshot then hangs for about 20 seconds.
  static bool SetListed(IntPtr window, bool listed) {
    long style = (long)GetStyle(window, ExtendedStyle);
    if (((style & ToolWindow) == 0) == listed) return false;
    ShowWindow(window, Hide);
    SetStyle(window, ExtendedStyle, (IntPtr)(listed ? style & ~ToolWindow : style | ToolWindow));
    ShowWindow(window, ShowNoActivate);
    return true;
  }

  static readonly System.Collections.Generic.HashSet<IntPtr> known = new System.Collections.Generic.HashSet<IntPtr>();

  static bool IsShown(IntPtr window, uint wanted) {
    uint owner;
    GetWindowThreadProcessId(window, out owner);
    return owner == wanted && IsBrowserWindow(window) && IsWindowVisible(window);
  }

  // The windows that are open already may be in use, so "behind" and "unlist" leave them alone.
  public static void Remember(uint wanted) {
    EnumWindows((window, unused) => { if (IsShown(window, wanted)) known.Add(window); return true; }, IntPtr.Zero);
  }

  public static bool Run(string action, uint wanted, int timeoutMs) {
    var clock = System.Diagnostics.Stopwatch.StartNew();
    bool done = false;
    do {
      EnumWindows((window, unused) => {
        if (known.Contains(window) || !IsShown(window, wanted)) return true;
        if (action == "behind") SetWindowPos(window, (IntPtr)1, 0, 0, 0, 0, NoSizeNoMoveNoActivate);
        else SetListed(window, action == "list");
        done = true;
        return true;
      }, IntPtr.Zero);
      if (!done) System.Threading.Thread.Sleep(4);
    } while (!done && clock.ElapsedMilliseconds < timeoutMs);
    return done;
  }
}
'@
if ($Action -eq 'list') { [void][PortPilotWindow]::Run($Action, $ProcessId, 0); exit 0 }
[PortPilotWindow]::Remember($ProcessId)
[Console]::Out.WriteLine('ready')
if (-not [PortPilotWindow]::Run($Action, $ProcessId, 10000)) { exit 1 }
