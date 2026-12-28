// focus_chrome / hide_chrome / unhide_chrome — control a Chrome lane window.
//
// HIDE is a persistent OFF-SCREEN MOVE, never SW_HIDE. SW_HIDE/SW_MINIMIZE
// toggle a show-state bit that the driving agent's next Page.bringToFront()
// (-> SW_SHOW/SW_RESTORE) flips right back, so a hidden window pops back onto
// the desktop on the agent's very next action. POSITION, by contrast, is never
// changed by activation or z-order calls (SetForegroundWindow/BringWindowToTop
// are pure focus/z-order; SW_SHOW means "in its current size and position").
// So a window left SHOWN but parked at (-32000,-32000) stays off every monitor
// no matter how many times the agent raises it — until the user clicks Unhide.
// This is the same mechanism PortPilot's "background" launch mode uses
// (OFFSCREEN_WINDOW_ARGS), applied post-hoc to a running HWND.
//
// hide_chrome captures the window's WINDOWPLACEMENT (show-state + the normal
// on-screen rect) and returns it so the dashboard can persist it and restore
// the window to exactly where it was on Unhide.
//
// Windows: native Win32 for Show; PowerShell + Win32 P/Invoke for Hide/Unhide.
// macOS/Linux: best-effort (set-visible / wmctrl); the durable off-screen-move
//   analog is a documented follow-up.

use crate::cli::quiet_command;
use crate::target::{verify_live_target, LaneTarget};
use serde_json::{json, Value};

/// The small amount of window metadata needed to decide whether a top-level
/// HWND is Chrome's real browser frame rather than one of its helper windows.
/// Kept platform-neutral so the selection rule is unit-testable.
#[derive(Debug, Clone, PartialEq, Eq)]
struct WindowCandidate {
    class_name: String,
    title: String,
    width: i32,
    height: i32,
}

/// Higher is a better Show target. A real browser frame may be temporarily
/// represented by Windows as a 160x28 minimized placeholder, so size alone
/// cannot reject it.
fn browser_window_rank(candidate: &WindowCandidate) -> Option<u8> {
    if candidate.width <= 0 || candidate.height <= 0 {
        return None;
    }

    // Chrome/Edge's tabbed browser frame is Chrome_WidgetWin_1. Its helper
    // surfaces use other classes (including Chrome_WidgetWin_0) and must never
    // be shown in place of the user's actual tabbed browser.
    if candidate.class_name != "Chrome_WidgetWin_1" {
        return None;
    }

    if candidate.title.trim().is_empty() {
        Some(2)
    } else {
        Some(3)
    }
}

#[cfg(test)]
mod tests {
    use super::{browser_window_rank, WindowCandidate};

    fn candidate(class_name: &str, title: &str, width: i32, height: i32) -> WindowCandidate {
        WindowCandidate {
            class_name: class_name.into(),
            title: title.into(),
            width,
            height,
        }
    }

    #[test]
    fn selects_a_minimized_titled_chrome_frame() {
        // Windows reports a minimized Chrome browser as this 160x28 placeholder.
        // It is still the user's real tabbed frame and Show must restore it.
        assert_eq!(
            browser_window_rank(&candidate(
                "Chrome_WidgetWin_1",
                "Project Cooler - Google Chrome",
                160,
                28,
            )),
            Some(3),
        );
    }

    #[test]
    fn rejects_chrome_helper_windows() {
        assert_eq!(
            browser_window_rank(&candidate("Chrome_WidgetWin_0", "", 160, 28)),
            None,
        );
    }

    #[test]
    fn rejects_zero_sized_windows() {
        assert_eq!(
            browser_window_rank(&candidate("Chrome_WidgetWin_1", "Chrome", 0, 0)),
            None,
        );
    }


    /// Needs a throwaway browser: set PAAT_TEST_PID to its pid. Run it with
    /// PAAT_TEST_HIDE=1, open a page with page_newtab, then run it without: every
    /// window must be on-screen with a taskbar button. Takes the keyboard.
    #[cfg(target_os = "windows")]
    #[test]
    #[ignore]
    fn unhide_brings_back_every_window() {
        let pid = std::env::var("PAAT_TEST_PID").unwrap().parse().unwrap();
        let result = if std::env::var("PAAT_TEST_HIDE").is_ok() {
            super::windows_hide(pid)
        } else {
            super::windows_unhide(pid, 1, 100, 100, 1300, 900)
        };
        assert_eq!(result["ok"], true, "{result}");
    }
}

/* -------------------------------------------------------------------------- */
/*  focus_chrome (unchanged behavior): bring a window to the foreground.       */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub async fn focus_chrome(target: LaneTarget) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        verify_live_target(&target)?;
        let pid = target.pid;
        let result = run_focus(pid);
        Ok(match result {
            Ok(()) => json!({ "ok": true, "pid": pid }),
            Err(e) => json!({ "ok": false, "pid": pid, "error": e }),
        })
    })
    .await
    .map_err(|e| format!("focus worker join failed: {}", e))?
}

/* -------------------------------------------------------------------------- */
/*  hide_chrome: persistent off-screen move; returns captured placement.       */
/* -------------------------------------------------------------------------- */

#[tauri::command]
pub async fn hide_chrome(target: LaneTarget) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        verify_live_target(&target)?;
        let pid = target.pid;
        #[cfg(target_os = "windows")]
        {
            Ok(windows_hide(pid))
        }
        #[cfg(not(target_os = "windows"))]
        {
            // Best-effort on macOS/Linux; no placement captured (UI falls back).
            let result = unix_hide(pid);
            Ok(match result {
                Ok(()) => json!({ "ok": true, "pid": pid, "placement": Value::Null }),
                Err(e) => {
                    json!({ "ok": false, "pid": pid, "placement": Value::Null, "error": e })
                }
            })
        }
    })
    .await
    .map_err(|e| format!("hide worker join failed: {}", e))?
}

/* -------------------------------------------------------------------------- */
/*  unhide_chrome: restore the window to its saved on-screen placement.        */
/* -------------------------------------------------------------------------- */

/// Placement the dashboard passes back to restore a hidden window. Comes from
/// the JSON hide_chrome returned, stored verbatim in the frontend. `showCmd`
/// is the Win32 SW_* the window had before hiding (3 = maximized).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WinPlacement {
    pub show_cmd: i32,
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[tauri::command]
pub async fn unhide_chrome(
    target: LaneTarget,
    placement: WinPlacement,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || unhide_verified(target, placement))
        .await
        .map_err(|e| format!("unhide worker join failed: {}", e))?
}

fn unhide_verified(target: LaneTarget, placement: WinPlacement) -> Result<Value, String> {
    // Fail open: the window is off-screen because the dashboard put it there.
    // If the check can't run or the snapshot is stale, still bring it back
    // rather than strand it at (-32000, -32000) with its Show button hidden.
    if let Err(error) = verify_live_target(&target) {
        eprintln!(
            "paat-dashboard: unhiding pid {} without a fresh target check: {}",
            target.pid, error
        );
    }
    let pid = target.pid;
    // Sanity-guard the saved rect: if it is degenerate or itself off-screen
    // (lost/garbled state, monitor unplugged), never restore the window
    // invisibly — fall back to a sensible on-screen box.
    let invalid = placement.left <= -30000
        || placement.top <= -30000
        || placement.right - placement.left <= 0
        || placement.bottom - placement.top <= 0;
    let (sc, l, t, r, b) = if invalid {
        (1, 80, 80, 80 + 1280, 80 + 1000)
    } else {
        (placement.show_cmd, placement.left, placement.top, placement.right, placement.bottom)
    };

    #[cfg(target_os = "windows")]
    {
        Ok(windows_unhide(pid, sc, l, t, r, b))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (sc, l, t, r, b);
        let result = run_focus(pid); // best-effort: just bring it back to front
        Ok(match result {
            Ok(()) => json!({ "ok": true, "pid": pid }),
            Err(e) => json!({ "ok": false, "pid": pid, "error": e }),
        })
    }
}

/* -------------------------------------------------------------------------- */
/*  Windows implementations                                                    */
/* -------------------------------------------------------------------------- */

#[cfg(target_os = "windows")]
fn run_focus(pid: u32) -> Result<(), String> {
    // Native Show path: find the actual Chrome tabbed frame, restore it before
    // moving it on-screen, then raise it. Unlike the old PowerShell path, this
    // never opens a console host.
    win_focus::focus_browser_window(pid)
}

#[cfg(target_os = "windows")]
mod win_focus {
    use super::{browser_window_rank, WindowCandidate};
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT, TRUE};
    use windows::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, EnumWindows, GetClassNameW, GetWindowLongPtrW, GetWindowRect,
        GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow,
        SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE, SWP_NOACTIVATE, SWP_NOSIZE,
        SWP_NOZORDER, SW_HIDE, SW_RESTORE, SW_SHOWNA, WS_EX_TOOLWINDOW,
    };

    struct FoundWindow {
        hwnd: HWND,
        candidate: WindowCandidate,
    }

    struct Collected {
        target_pid: u32,
        windows: Vec<FoundWindow>,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut Collected);
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid != ctx.target_pid {
            return TRUE;
        }

        let mut rect = RECT::default();
        if GetWindowRect(hwnd, &mut rect).is_err() {
            return TRUE;
        }
        let mut class_name = [0_u16; 256];
        let mut title = [0_u16; 512];
        let class_len = GetClassNameW(hwnd, &mut class_name).max(0) as usize;
        let title_len = GetWindowTextW(hwnd, &mut title).max(0) as usize;
        ctx.windows.push(FoundWindow {
            hwnd,
            candidate: WindowCandidate {
                class_name: String::from_utf16_lossy(&class_name[..class_len]),
                title: String::from_utf16_lossy(&title[..title_len]),
                width: rect.right - rect.left,
                height: rect.bottom - rect.top,
            },
        });
        TRUE
    }

    /// Bring back every window of a browser that sits off-screen, and its taskbar
    /// button, without activating any. An agent's pages each have their own
    /// window, and Hide parks them all. Minimized windows are left alone: Windows
    /// keeps those around -32000 too.
    pub fn bring_back_parked(pid: u32) -> Result<(), String> {
        let mut moved = 0;
        for window in browser_windows(pid)? {
            unsafe {
                let hwnd = window.hwnd;
                let mut rect = RECT::default();
                if browser_window_rank(&window.candidate).is_none()
                    || !IsWindowVisible(hwnd).as_bool()
                    || IsIconic(hwnd).as_bool()
                    || GetWindowRect(hwnd, &mut rect).is_err()
                    || rect.left > -30000
                {
                    continue;
                }
                let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                let tool_window = WS_EX_TOOLWINDOW.0 as isize;
                if style & tool_window != 0 {
                    // Windows updates the taskbar when the window is shown again.
                    let _ = ShowWindow(hwnd, SW_HIDE);
                    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style & !tool_window);
                    let _ = ShowWindow(hwnd, SW_SHOWNA);
                }
                let place = 80 + 30 * (moved % 10);
                moved += 1;
                let flags = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE;
                let _ = SetWindowPos(hwnd, HWND::default(), place, place, 0, 0, flags);
            }
        }
        Ok(())
    }

    pub fn focus_browser_window(pid: u32) -> Result<(), String> {
        bring_back_parked(pid)?;
        unsafe {
            let target = find_browser_window(pid)?;

            // Windows first represents a minimized Chrome browser as a small
            // placeholder at -32000. Restore it before checking/moving bounds;
            // moving that placeholder does not move the restored browser.
            let _ = ShowWindow(target, SW_RESTORE);

            let mut rect = RECT::default();
            GetWindowRect(target, &mut rect)
                .map_err(|e| format!("could not read browser window bounds: {e}"))?;
            if rect.left <= -30000 || rect.top <= -30000 {
                SetWindowPos(target, HWND::default(), 80, 80, 1280, 1000, SWP_NOZORDER)
                    .map_err(|e| format!("could not move browser window on-screen: {e}"))?;
            }

            let _ = BringWindowToTop(target);
            let _ = SetForegroundWindow(target);
            Ok(())
        }
    }

    fn browser_windows(pid: u32) -> Result<Vec<FoundWindow>, String> {
        let mut ctx = Collected {
            target_pid: pid,
            windows: Vec::new(),
        };
        unsafe { EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut _ as isize)) }
            .map_err(|e| format!("could not enumerate browser windows: {e}"))?;
        Ok(ctx.windows)
    }

    fn find_browser_window(pid: u32) -> Result<HWND, String> {
        let windows = browser_windows(pid)?;
        let found = windows
            .iter()
            .map(|window| format!(
                "{} {:?} {}x{}",
                window.candidate.class_name,
                window.candidate.title,
                window.candidate.width,
                window.candidate.height
            ))
            .collect::<Vec<_>>()
            .join(", ");
        windows
            .into_iter()
            .filter_map(|found| browser_window_rank(&found.candidate).map(|rank| (rank, found)))
            // Of equals, the topmost: the one used last.
            .rev()
            .max_by_key(|(rank, _)| *rank)
            .map(|(_, found)| found.hwnd)
            .ok_or_else(|| format!(
                "PID {pid} has no Chrome browser window (headless browsers have none; found: {found})"
            ))
    }
}

// The Win32 helper class + Park() routine shared by hide and park_windows.
// EnumWindows -> every VISIBLE, non-zero-size top-level window owned by the pid
// (the main browser window AND any independent popups: OAuth/sign-in windows,
// "Restore pages?" bubbles, etc. — these are separate top-level windows that do
// NOT follow the main window off-screen on their own). Park() applies the
// flash-hardened off-screen move to one HWND: move off-screen + send to bottom
// while still maximized/snapped (X/Y ignored when maximized, but bottom +
// NOACTIVATE occludes any frame), un-maximize without activating if needed,
// then re-assert the off-screen position with SetWindowPos (never
// SetWindowPlacement — it clamps a fully-off-screen rect back on-screen).
#[cfg(target_os = "windows")]
const PPWIN_PREAMBLE: &str = r#"Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Collections.Generic;
public class PpWin {
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int X, int Y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT { public int length; public int flags; public int showCmd; public POINT a; public POINT b; public RECT rcNormalPosition; }
  public static IntPtr[] TopLevelVisible(uint pid) {
    var list = new List<IntPtr>();
    EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h, out p); if (p!=pid) return true; if (!IsWindowVisible(h)) return true; RECT r; GetWindowRect(h, out r); if (r.Right-r.Left<=0 || r.Bottom-r.Top<=0) return true; list.Add(h); return true; }, IntPtr.Zero);
    return list.ToArray();
  }
  [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  // The window Show should target. INCLUDES HIDDEN windows: background-mode
  // lanes spawn Chrome with the initial show-state SW_HIDE, so the real
  // browser window is invisible AND off-screen. Filter to real-sized windows
  // (>=200x200 — excludes IME/compositor helpers) and prefer a titled one
  // (Chrome's actual browser window carries the page title; its similarly
  // sized compositor sibling does not).
  public static IntPtr BestShowTarget(uint pid) {
    IntPtr first = IntPtr.Zero; IntPtr titled = IntPtr.Zero;
    EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h, out p); if (p!=pid) return true; RECT r; GetWindowRect(h, out r); if (r.Right-r.Left<200 || r.Bottom-r.Top<200) return true; if (first==IntPtr.Zero) first=h; if (titled==IntPtr.Zero) { var sb=new System.Text.StringBuilder(4); GetWindowText(h, sb, 4); if (sb.Length>0) titled=h; } return true; }, IntPtr.Zero);
    return titled != IntPtr.Zero ? titled : first;
  }
}
'@
$OFF=-32000
function Park($h) {
  $wp = New-Object "PpWin+WINDOWPLACEMENT"; $wp.length=[System.Runtime.InteropServices.Marshal]::SizeOf($wp)
  [void][PpWin]::GetWindowPlacement($h,[ref]$wp)
  [void][PpWin]::SetWindowPos($h,[System.IntPtr]1,$OFF,$OFF,0,0,(0x1 -bor 0x10))
  if ($wp.showCmd -eq 3) { [void][PpWin]::ShowWindow($h,4) }
  [void][PpWin]::SetWindowPos($h,[System.IntPtr]::Zero,$OFF,$OFF,0,0,(0x1 -bor 0x4 -bor 0x10))
}
"#;

#[cfg(target_os = "windows")]
fn windows_hide(pid: u32) -> Value {
    // Capture the MAIN window's original placement BEFORE parking (so the rect
    // returned for Unhide is the on-screen one), then park EVERY top-level
    // window the process owns.
    let script = format!(
        r#"$ErrorActionPreference='Stop'
try {{
  $proc = Get-Process -Id {pid} -ErrorAction Stop
{preamble}
  $main = $proc.MainWindowHandle
  $mainWp = $null
  if ($main -ne [System.IntPtr]::Zero) {{
    $mainWp = New-Object "PpWin+WINDOWPLACEMENT"; $mainWp.length=[System.Runtime.InteropServices.Marshal]::SizeOf($mainWp)
    [void][PpWin]::GetWindowPlacement($main,[ref]$mainWp)
  }}
  foreach ($h in [PpWin]::TopLevelVisible([uint32]{pid})) {{ Park ([System.IntPtr]$h) }}
  if ($mainWp -ne $null) {{
    @{{ showCmd=$mainWp.showCmd; left=$mainWp.rcNormalPosition.Left; top=$mainWp.rcNormalPosition.Top; right=$mainWp.rcNormalPosition.Right; bottom=$mainWp.rcNormalPosition.Bottom }} | ConvertTo-Json -Compress | Write-Output
  }} else {{ Write-Output '{{}}' }}
  exit 0
}} catch {{ [Console]::Error.WriteLine($_.Exception.Message); exit 1 }}"#,
        pid = pid,
        preamble = PPWIN_PREAMBLE,
    );

    match run_powershell(&script) {
        Ok(stdout) => {
            let placement = serde_json::from_str::<Value>(stdout.trim()).unwrap_or(Value::Null);
            json!({ "ok": true, "pid": pid, "placement": placement })
        }
        Err(e) => json!({ "ok": false, "pid": pid, "placement": Value::Null, "error": e }),
    }
}

// Note: continuous off-screen enforcement (catching popup/sign-in windows and
// re-hiding restarted Chromes) is handled natively by hide_watcher.rs, not by a
// per-pid PowerShell loop. hide_chrome below is only the one-shot "Hide click"
// that captures placement for a later Unhide and parks immediately.

#[cfg(target_os = "windows")]
fn windows_unhide(pid: u32, show_cmd: i32, left: i32, top: i32, right: i32, bottom: i32) -> Value {
    // Reverse of hide: move back to the saved on-screen rect (no clamp issue,
    // coords are on-screen), restore the original show-state (re-maximize if it
    // was maximized; else normal), then bring to front + focus (intentional —
    // Unhide is a "show me this window" action).
    let script = r#"$ErrorActionPreference='Stop'
try {
  $proc = Get-Process -Id __PID__ -ErrorAction Stop
  $hwnd = $proc.MainWindowHandle
  if ($hwnd -eq [System.IntPtr]::Zero) { [Console]::Error.WriteLine("no window for PID __PID__"); exit 1 }
  Add-Type -Name PpShow -Namespace PpNs -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr after, int X, int Y, int cx, int cy, uint f);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int n);
[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
'@
  $SWP_NOZORDER=0x4; $SWP_NOACTIVATE=0x10
  $SW_SHOWMAXIMIZED=3; $SW_SHOWNORMAL=1
  $L=__LEFT__; $T=__TOP__; $W=(__RIGHT__ - __LEFT__); $H=(__BOTTOM__ - __TOP__)
  [void][PpNs.PpShow]::SetWindowPos($hwnd, [System.IntPtr]::Zero, $L, $T, $W, $H, ($SWP_NOZORDER -bor $SWP_NOACTIVATE))
  if (__SHOWCMD__ -eq 3) { [void][PpNs.PpShow]::ShowWindow($hwnd, $SW_SHOWMAXIMIZED) } else { [void][PpNs.PpShow]::ShowWindow($hwnd, $SW_SHOWNORMAL) }
  [void][PpNs.PpShow]::SetForegroundWindow($hwnd)
  exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }"#
        .replace("__PID__", &pid.to_string())
        .replace("__SHOWCMD__", &show_cmd.to_string())
        .replace("__LEFT__", &left.to_string())
        .replace("__TOP__", &top.to_string())
        .replace("__RIGHT__", &right.to_string())
        .replace("__BOTTOM__", &bottom.to_string());

    // Parked windows first: the script moves one on-screen, and it would then be
    // skipped with its taskbar button still missing.
    match win_focus::bring_back_parked(pid).and_then(|_| run_powershell(&script)) {
        Ok(_) => json!({ "ok": true, "pid": pid }),
        Err(e) => json!({ "ok": false, "pid": pid, "error": e }),
    }
}

/// Run a PowerShell script (console suppressed) and return trimmed stdout on
/// success, or a formatted error on non-zero exit / spawn failure.
#[cfg(target_os = "windows")]
fn run_powershell(script: &str) -> Result<String, String> {
    let output = quiet_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .output()
        .map_err(|e| format!("failed to spawn powershell: {}", e))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "powershell exit {}: {}",
            output.status.code().unwrap_or(-1),
            stderr.trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/* -------------------------------------------------------------------------- */
/*  macOS implementations (best-effort)                                        */
/* -------------------------------------------------------------------------- */

#[cfg(target_os = "macos")]
fn run_focus(pid: u32) -> Result<(), String> {
    let script = format!(
        "tell application \"System Events\" to set frontmost of (first process whose unix id is {}) to true",
        pid
    );
    run_osascript(&script)
}

#[cfg(target_os = "macos")]
fn unix_hide(pid: u32) -> Result<(), String> {
    // Durable-ish: move the front window off-screen rather than set-visible
    // false (which the agent re-shows). Best-effort; not flash-hardened.
    let script = format!(
        "tell application \"System Events\" to set position of front window of (first process whose unix id is {}) to {{-32000, -32000}}",
        pid
    );
    run_osascript(&script)
}

#[cfg(target_os = "macos")]
fn run_osascript(script: &str) -> Result<(), String> {
    let output = quiet_command("osascript")
        .args(["-e", script])
        .output()
        .map_err(|e| format!("failed to spawn osascript: {}", e))?;
    if !output.status.success() {
        return Err(format!("osascript failed: {}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    Ok(())
}

/* -------------------------------------------------------------------------- */
/*  Linux implementations (best-effort)                                        */
/* -------------------------------------------------------------------------- */

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn run_focus(pid: u32) -> Result<(), String> {
    let output = quiet_command("wmctrl")
        .args(["-i", "-x", "-p", &pid.to_string(), "-a"])
        .output()
        .map_err(|e| format!("wmctrl not available: {}", e))?;
    if !output.status.success() {
        return Err(format!("wmctrl exit {}", output.status.code().unwrap_or(-1)));
    }
    Ok(())
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn unix_hide(pid: u32) -> Result<(), String> {
    // Best-effort: move off-screen via wmctrl -e (gravity,x,y,w,h = keep size).
    let output = quiet_command("wmctrl")
        .args(["-i", "-x", "-p", &pid.to_string(), "-e", "0,-32000,-32000,-1,-1"])
        .output()
        .map_err(|e| format!("wmctrl not available: {}", e))?;
    if !output.status.success() {
        return Err(format!("wmctrl exit {}", output.status.code().unwrap_or(-1)));
    }
    Ok(())
}
