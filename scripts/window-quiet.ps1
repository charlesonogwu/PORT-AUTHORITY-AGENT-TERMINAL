# Handles the window of one browser without activating anything. Takes a fixed
# action and a process ID, never text to run.
#   behind  put its first window behind every other window
#   hide    take its first window off the taskbar (it is already off-screen)
#   show    undo "hide"
# "behind" and "hide" print "ready" once they are watching, then wait for the window.
param(
    [Parameter(Mandatory = $true)][ValidateSet('behind', 'hide', 'show')][string]$Action,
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
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  const uint Owner = 4, NoSizeNoMoveNoActivate = 0x13;
  const int Hide = 0, ShowNoActivate = 8;

  static bool IsBrowserWindow(IntPtr window) {
    var name = new StringBuilder(64);
    GetClassName(window, name, name.Capacity);
    return name.ToString() == "Chrome_WidgetWin_1" && GetWindow(window, Owner) == IntPtr.Zero;
  }

  public static bool Run(string action, uint wanted, int timeoutMs) {
    var clock = System.Diagnostics.Stopwatch.StartNew();
    bool done = false;
    do {
      EnumWindows((window, unused) => {
        uint owner;
        GetWindowThreadProcessId(window, out owner);
        if (owner != wanted || !IsBrowserWindow(window)) return true;
        bool visible = IsWindowVisible(window);
        if (action == "show") { if (!visible && GetWindowTextLength(window) > 0) { ShowWindow(window, ShowNoActivate); done = true; } }
        else if (visible) {
          if (action == "hide") ShowWindow(window, Hide);
          else SetWindowPos(window, (IntPtr)1, 0, 0, 0, 0, NoSizeNoMoveNoActivate);
          done = true;
        }
        return true;
      }, IntPtr.Zero);
      if (!done) System.Threading.Thread.Sleep(4);
    } while (!done && clock.ElapsedMilliseconds < timeoutMs);
    return done;
  }
}
'@
if ($Action -eq 'show') { [void][PortPilotWindow]::Run($Action, $ProcessId, 0); exit 0 }
[Console]::Out.WriteLine('ready')
if (-not [PortPilotWindow]::Run($Action, $ProcessId, 10000)) { exit 1 }
