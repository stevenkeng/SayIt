//! Fork：音檔轉錄的結果存在 App 資料夾的 `lecture-results`，每個音檔一個 `<id>.json`。
//!
//! 內容的格式由前端決定（`src/lib/forkLectureSaved.ts`），這裡只負責寫入、讀出與刪除。
//! 每轉好一段就寫一次。先寫暫存檔、確定進了磁碟才改名：App 被關掉或斷電，舊的存檔也不會壞掉。

use std::io::Write;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager, Runtime};

const RESULTS_DIR: &str = "lecture-results";
const RESULT_EXTENSION: &str = "json";
const TEMP_EXTENSION: &str = "json.tmp";
const MAX_ID_LENGTH: usize = 64;
const ERROR_FAILED: &str = "LECTURE_FAILED";

fn results_root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join(RESULTS_DIR))
        .map_err(|e| format!("{ERROR_FAILED}: {e}"))
}

/// id 只能有英數字與 `-`：拿來當檔名，不能跳出資料夾
fn is_valid_result_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LENGTH
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn check_id(id: &str) -> Result<(), String> {
    if is_valid_result_id(id) {
        Ok(())
    } else {
        Err(format!("{ERROR_FAILED}: invalid result id"))
    }
}

fn write_to_disk(path: &Path, contents: &str) -> std::io::Result<()> {
    let mut file = std::fs::File::create(path)?;
    file.write_all(contents.as_bytes())?;
    file.sync_all()
}

fn save_result(root: &Path, id: &str, contents: &str) -> Result<(), String> {
    check_id(id)?;
    std::fs::create_dir_all(root).map_err(|e| format!("{ERROR_FAILED}: {e}"))?;
    let temp_path = root.join(format!("{id}.{TEMP_EXTENSION}"));
    let final_path = root.join(format!("{id}.{RESULT_EXTENSION}"));
    write_to_disk(&temp_path, contents).map_err(|e| format!("{ERROR_FAILED}: {e}"))?;
    std::fs::rename(&temp_path, &final_path).map_err(|e| {
        let _ = std::fs::remove_file(&temp_path);
        format!("{ERROR_FAILED}: {e}")
    })
}

/// 回傳每個存檔的內容；讀不了的檔案跳過（記在日誌），不讓一個壞檔擋住其他的
fn load_results(root: &Path) -> Result<Vec<String>, String> {
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("{ERROR_FAILED}: {e}")),
    };
    let mut contents_list = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let is_result = path.extension().is_some_and(|ext| ext == RESULT_EXTENSION)
            && path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .is_some_and(is_valid_result_id);
        if !is_result {
            continue;
        }
        match std::fs::read_to_string(&path) {
            Ok(contents) => contents_list.push(contents),
            Err(e) => log::warn!("[lecture] cannot read saved result {}: {e}", path.display()),
        }
    }
    Ok(contents_list)
}

fn delete_result(root: &Path, id: &str) -> Result<(), String> {
    check_id(id)?;
    match std::fs::remove_file(root.join(format!("{id}.{RESULT_EXTENSION}"))) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{ERROR_FAILED}: {e}")),
    }
}

// ========== Tauri commands ==========

#[tauri::command]
pub async fn fork_lecture_save_result<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    contents: String,
) -> Result<(), String> {
    save_result(&results_root(&app)?, &id, &contents)
}

#[tauri::command]
pub async fn fork_lecture_load_results<R: Runtime>(
    app: AppHandle<R>,
) -> Result<Vec<String>, String> {
    load_results(&results_root(&app)?)
}

#[tauri::command]
pub async fn fork_lecture_delete_result<R: Runtime>(
    app: AppHandle<R>,
    id: String,
) -> Result<(), String> {
    delete_result(&results_root(&app)?, &id)
}

// ========== 測試 ==========

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("sayit-lecture-saved-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    #[test]
    fn saves_loads_replaces_and_deletes_a_result() {
        let root = temp_root("roundtrip");
        assert_eq!(load_results(&root).unwrap(), Vec::<String>::new());

        save_result(&root, "a-1", r#"{"v":1}"#).unwrap();
        save_result(&root, "a-1", r#"{"v":2}"#).unwrap();
        save_result(&root, "b-2", r#"{"v":3}"#).unwrap();
        let mut loaded = load_results(&root).unwrap();
        loaded.sort();
        assert_eq!(
            loaded,
            vec![r#"{"v":2}"#.to_string(), r#"{"v":3}"#.to_string()]
        );
        assert!(!root.join("a-1.json.tmp").exists());

        delete_result(&root, "a-1").unwrap();
        delete_result(&root, "a-1").unwrap();
        assert_eq!(load_results(&root).unwrap(), vec![r#"{"v":3}"#.to_string()]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_an_id_that_could_leave_the_folder() {
        let root = temp_root("ids");
        for id in ["", "../x", "a/b", "a.b", &"x".repeat(MAX_ID_LENGTH + 1)] {
            assert!(save_result(&root, id, "{}").is_err(), "{id}");
            assert!(delete_result(&root, id).is_err(), "{id}");
        }
        assert!(!root.exists());
    }

    #[test]
    fn skips_temporary_and_other_files_when_loading() {
        let root = temp_root("skip");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("half.json.tmp"), "partial").unwrap();
        std::fs::write(root.join("notes.txt"), "x").unwrap();
        std::fs::write(root.join("bad name.json"), "x").unwrap();
        save_result(&root, "good", "{}").unwrap();
        assert_eq!(load_results(&root).unwrap(), vec!["{}".to_string()]);
        std::fs::remove_dir_all(root).unwrap();
    }
}
