//! Fork：音檔還在轉錄時，關閉 App 之前先問。
//!
//! 關閉有兩條路，都要攔：
//! - 選單列圖示的「結束」與 `app.exit()`：Tauri 送 `RunEvent::ExitRequested`，可以取消（lib.rs 接到這裡）。
//! - macOS 的 ⌘Q、Dock 的「結束」、登出：系統呼叫 `terminate:`，tao 沒有實作
//!   `applicationShouldTerminate:`，會直接結束。這裡替它的 delegate 補上這個方法。
//!
//! 攔下後叫出主視窗，由前端（components/fork/LectureExitGuard.vue）問；同意了就呼叫 `fork_quit_app`。

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Emitter, Manager};

pub const QUIT_REQUESTED_EVENT: &str = "fork:quit-requested";
const MAIN_WINDOW: &str = "main-window";

static IS_BUSY: AtomicBool = AtomicBool::new(false);

/// 要先問就叫出主視窗、通知前端，回傳 true（這次不要關閉）。
/// 沒有在忙、或問不了（主視窗不在、事件送不出去）就回傳 false，不把使用者困在 App 裡。
pub fn ask_first(app: &AppHandle) -> bool {
    if !IS_BUSY.load(Ordering::SeqCst) || app.get_webview_window(MAIN_WINDOW).is_none() {
        return false;
    }
    if let Err(e) = app.emit_to(MAIN_WINDOW, QUIT_REQUESTED_EVENT, ()) {
        log::error!("[exit-guard] cannot ask before quitting: {e}");
        return false;
    }
    log::info!("[exit-guard] Quit requested while a transcription is running: asking first");
    crate::show_main_window(app);
    true
}

#[tauri::command]
pub fn fork_exit_guard_set(is_busy: bool) {
    IS_BUSY.store(is_busy, Ordering::SeqCst);
}

/// 使用者已經同意關閉
#[tauri::command]
pub fn fork_quit_app(app: AppHandle) {
    IS_BUSY.store(false, Ordering::SeqCst);
    app.exit(0);
}

#[cfg(target_os = "macos")]
pub use macos::install;

#[cfg(target_os = "macos")]
mod macos {
    use std::sync::OnceLock;

    use objc::runtime::{class_addMethod, Class, Object, Sel, NO};
    use objc::{class, msg_send, sel, sel_impl};
    use tauri::AppHandle;

    /// NSApplicationTerminateReply
    const TERMINATE_CANCEL: usize = 0;
    const TERMINATE_NOW: usize = 1;

    type AskFirst = Box<dyn Fn() -> bool + Send + Sync>;
    static ASK_FIRST: OnceLock<AskFirst> = OnceLock::new();

    extern "C" fn should_terminate(_: &Object, _: Sel, _: *mut Object) -> usize {
        if ASK_FIRST.get().is_some_and(|ask_first| ask_first()) {
            TERMINATE_CANCEL
        } else {
            TERMINATE_NOW
        }
    }

    /// 回傳 false＝這個 class 自己已經有這個方法（tao 之後的版本可能會加），沒有動它
    unsafe fn add_should_terminate(class: *const Class) -> bool {
        let method: extern "C" fn(&Object, Sel, *mut Object) -> usize = should_terminate;
        // NSUInteger (id self, SEL _cmd, id sender)
        class_addMethod(
            class as *mut Class,
            sel!(applicationShouldTerminate:),
            std::mem::transmute::<
                extern "C" fn(&Object, Sel, *mut Object) -> usize,
                unsafe extern "C" fn(),
            >(method),
            c"Q@:@".as_ptr(),
        ) != NO
    }

    /// 在 setup 呼叫一次（主執行緒，tao 已經設好 delegate）
    pub fn install(app: &AppHandle) {
        let handle = app.clone();
        if ASK_FIRST
            .set(Box::new(move || super::ask_first(&handle)))
            .is_err()
        {
            return;
        }
        // Safety: NSApplication 與它的 delegate 在主執行緒上取用
        let is_added = unsafe {
            let ns_app: *mut Object = msg_send![class!(NSApplication), sharedApplication];
            let delegate: *mut Object = msg_send![ns_app, delegate];
            !delegate.is_null() && add_should_terminate((*delegate).class())
        };
        if !is_added {
            log::error!("[exit-guard] cannot intercept Cmd+Q: the app delegate did not accept the method");
        }
    }

    #[cfg(test)]
    mod tests {
        use std::sync::atomic::{AtomicBool, Ordering};

        use objc::declare::ClassDecl;

        use super::*;

        static MUST_ASK: AtomicBool = AtomicBool::new(true);

        #[test]
        fn a_delegate_without_the_method_gets_it_and_cancels_only_when_it_must_ask() {
            let _ = ASK_FIRST.set(Box::new(|| MUST_ASK.load(Ordering::SeqCst)));
            unsafe {
                let class = ClassDecl::new("SayItExitGuardTestDelegate", class!(NSObject))
                    .unwrap()
                    .register();
                let delegate: *mut Object = msg_send![class, new];
                assert!(add_should_terminate(class));
                assert!(!add_should_terminate(class), "an existing method stays");

                let sender: *mut Object = std::ptr::null_mut();
                let reply: usize = msg_send![delegate, applicationShouldTerminate: sender];
                assert_eq!(reply, TERMINATE_CANCEL);
                MUST_ASK.store(false, Ordering::SeqCst);
                let reply: usize = msg_send![delegate, applicationShouldTerminate: sender];
                assert_eq!(reply, TERMINATE_NOW);
                let _: () = msg_send![delegate, release];
            }
        }
    }
}
