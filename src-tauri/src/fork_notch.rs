//! Fork：讀取螢幕的瀏海寬度，讓 HUD 中間的空隙蓋過瀏海（src/lib/notchLayout.ts）。
//! 上游固定只留 40px，14／16 吋 MacBook Pro 的瀏海約 180–240pt，右欄的模式標籤會被蓋住。

/// 由螢幕寬度與瀏海左右兩塊可用區算出瀏海寬度；沒有瀏海或數值不合理回 None
pub fn notch_width_from_areas(screen_width: f64, left_width: f64, right_width: f64) -> Option<f64> {
    if !(left_width > 0.0 && right_width > 0.0) {
        return None;
    }
    let width = screen_width - left_width - right_width;
    if width > 0.0 && width < screen_width / 2.0 {
        Some(width)
    } else {
        None
    }
}

/// Cocoa 的 frame（左下角原點、y 向上）換成左上角原點的 y；`primary_height` 是主螢幕高度
pub fn top_left_y(primary_height: f64, frame_y: f64, frame_height: f64) -> f64 {
    primary_height - (frame_y + frame_height)
}

/// 指定螢幕（左上角原點的 logical 座標與大小）的瀏海寬度。
/// 用 macOS 12+ 的 `auxiliaryTopLeftArea`／`auxiliaryTopRightArea`；較舊系統回 None。
/// 由同步 command 呼叫（Tauri 在主執行緒執行），AppKit 呼叫在自己的 autorelease pool 裡。
#[cfg(target_os = "macos")]
pub fn notch_width_for_screen(
    origin_x: f64,
    origin_y: f64,
    width: f64,
    height: f64,
) -> Option<f64> {
    use objc::runtime::{Class, Object, BOOL, NO};

    #[repr(C)]
    #[derive(Copy, Clone)]
    struct NSPoint {
        x: f64,
        y: f64,
    }
    #[repr(C)]
    #[derive(Copy, Clone)]
    struct NSSize {
        width: f64,
        height: f64,
    }
    #[repr(C)]
    #[derive(Copy, Clone)]
    struct NSRect {
        origin: NSPoint,
        size: NSSize,
    }

    let screen_class = Class::get("NSScreen")?;
    let pool_class = Class::get("NSAutoreleasePool")?;
    unsafe {
        let pool: *mut Object = objc::msg_send![pool_class, new];
        let result = (|| {
            let screens: *mut Object = objc::msg_send![screen_class, screens];
            if screens.is_null() {
                return None;
            }
            let count: usize = objc::msg_send![screens, count];
            if count == 0 {
                return None;
            }
            let primary: *mut Object = objc::msg_send![screens, objectAtIndex: 0_usize];
            let primary_frame: NSRect = objc::msg_send![primary, frame];
            for index in 0..count {
                let screen: *mut Object = objc::msg_send![screens, objectAtIndex: index];
                let frame: NSRect = objc::msg_send![screen, frame];
                let frame_top =
                    top_left_y(primary_frame.size.height, frame.origin.y, frame.size.height);
                let same_screen = (frame.origin.x - origin_x).abs() < 1.0
                    && (frame_top - origin_y).abs() < 1.0
                    && (frame.size.width - width).abs() < 1.0
                    && (frame.size.height - height).abs() < 1.0;
                if !same_screen {
                    continue;
                }
                let responds: BOOL = objc::msg_send![
                    screen,
                    respondsToSelector: objc::sel!(auxiliaryTopLeftArea)
                ];
                if responds == NO {
                    return None;
                }
                let left: NSRect = objc::msg_send![screen, auxiliaryTopLeftArea];
                let right: NSRect = objc::msg_send![screen, auxiliaryTopRightArea];
                return notch_width_from_areas(frame.size.width, left.size.width, right.size.width);
            }
            None
        })();
        let _: () = objc::msg_send![pool, drain];
        result
    }
}

#[cfg(not(target_os = "macos"))]
pub fn notch_width_for_screen(
    _origin_x: f64,
    _origin_y: f64,
    _width: f64,
    _height: f64,
) -> Option<f64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notch_width_from_areas_returns_middle_gap() {
        // 16 吋 MacBook Pro 預設縮放：1728pt 寬，左右各約 764pt 可用
        assert_eq!(notch_width_from_areas(1728.0, 764.0, 764.0), Some(200.0));
        // 沒有瀏海：兩塊可用區為 0
        assert_eq!(notch_width_from_areas(1920.0, 0.0, 0.0), None);
        assert_eq!(notch_width_from_areas(1728.0, 764.0, 0.0), None);
        // 不合理的值不採用
        assert_eq!(notch_width_from_areas(1728.0, 900.0, 900.0), None);
        assert_eq!(notch_width_from_areas(1728.0, 400.0, 400.0), None);
    }

    #[test]
    fn top_left_y_flips_cocoa_frames() {
        // 主螢幕 1117pt 高：自己的頂端是 0
        assert_eq!(top_left_y(1117.0, 0.0, 1117.0), 0.0);
        // 接在主螢幕上方、1080pt 高的外接螢幕：頂端是 -1080
        assert_eq!(top_left_y(1117.0, 1117.0, 1080.0), -1080.0);
        // 接在主螢幕下方：頂端是 1117
        assert_eq!(top_left_y(1117.0, -1080.0, 1080.0), 1117.0);
    }
}
