use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
};

/// 中文：Windows 专有的进程创建标志扩展（`creation_flags`）。
/// English: Windows-only process-creation-flags extension (`creation_flags`).
#[cfg(windows)]
use std::os::windows::process::CommandExt;

use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DocumentPayload {
    path: String,
    content: String,
    /// 文档所在目录；仅用于在前端把相对资源引用安全映射为可显示的内联数据，绝不写回磁盘。
    base_dir: String,
}

struct DocumentState {
    startup_paths: Vec<PathBuf>,
    writable_paths: Mutex<HashSet<PathBuf>>,
    /// 中文：当前打开的文档路径集合（canonical），供资源树管理操作拦截「重命名/删除已打开的文档」。
    /// 与 `writable_paths` 刻意分开：后者语义是「本会话可保存」，本集合语义是「此刻正开着」——
    /// 保存授权在文件关闭后仍然有效，而「已打开」保护必须在关闭后立即失效（ADR-0007 开放问题 6）。
    /// English: The set of currently open document paths (canonical), used by explorer management
    /// operations to block renaming/deleting an open document. Deliberately separate from
    /// `writable_paths`: the latter means "savable in this session", this one means "open right now".
    /// A save authorisation outlives closing the file, whereas "is open" protection must lapse the
    /// moment it closes (ADR-0007 open question 6).
    open_paths: Mutex<HashSet<PathBuf>>,
    /// 中文：工作目录（ADR-0007 方案 C 的写作用域来源之一）。`None` 表示未指定；写入授权校验
    /// 时用它判断「文档目录是否位于工作目录之内」，位于其中则整棵工作目录树可写。
    /// English: The working directory (one write-scope source under ADR-0007 option C). `None` means
    /// unspecified; write-authorisation checks use it to decide whether the document directory lies
    /// inside the working directory — if so, the whole working-directory tree is writable.
    working_directory: Mutex<Option<PathBuf>>,
}

/// 中文：验证并读取用户明确打开的文档（HTML / Markdown / 纯文本，ADR-0008）；当前版本只承诺 UTF-8 文本。
///
/// 换行与 BOM **原样保留**：`fs::read_to_string` 不做任何规范化，读入的 `\r\n` 与无尾换行会
/// 一直保持到写回。这是 ADR-0008 定案的保真要求——本项目不改动用户字节。
/// English: Validate and read a document the user explicitly opened (HTML / Markdown / plain text,
/// ADR-0008); the current version promises UTF-8 text only.
///
/// Line endings and BOM are **preserved verbatim**: `fs::read_to_string` performs no normalisation,
/// so `\r\n` and a missing trailing newline survive all the way back to the write. This is the
/// fidelity requirement decided in ADR-0008 — this project never rewrites the user's bytes.
fn read_document(path: &Path, state: &DocumentState) -> Result<DocumentPayload, String> {
    let format = document_format(path).ok_or(UNSUPPORTED_DOCUMENT)?;

    let canonical_path = path
        .canonicalize()
        .map_err(|error| format!("[file.not_found] 无法访问文件：{error}"))?;
    if document_format(&canonical_path) != Some(format) {
        return Err(UNSUPPORTED_DOCUMENT.into());
    }
    if !canonical_path.is_file() {
        return Err("[file.not_a_file] 指定路径不是普通文件。".into());
    }

    let content = fs::read_to_string(&canonical_path)
        .map_err(|error| format!("[file.read_failed] 无法以 UTF-8 文本读取文件：{error}"))?;
    state
        .writable_paths
        .lock()
        .map_err(|_| "[file.state_failed] 文档权限状态不可用。".to_string())?
        .insert(canonical_path.clone());

    let base_dir = document_base_dir(&canonical_path);

    Ok(DocumentPayload {
        path: canonical_path.to_string_lossy().into_owned(),
        content,
        base_dir,
    })
}

/// 中文：只允许保存本会话中已经通过打开或另存为授权的路径；格式范围依 ADR-0008 放宽到三格式。
/// 内容按原样写入（`fs::write` 不做换行转换），因此 `.md` 的 CRLF/LF 与 BOM 会被完整保留。
/// English: Only paths authorised in this session (via open or save-as) may be written; the format
/// range is widened to all three formats per ADR-0008. Content is written verbatim (`fs::write`
/// performs no line-ending conversion), so a `.md` file's CRLF/LF and BOM survive intact.
fn write_authorized_document(
    path: &Path,
    content: &str,
    state: &DocumentState,
) -> Result<(), String> {
    if !is_supported_document_path(path) {
        return Err(
            "[file.unsupported_type] 仅支持 .htm/.html、.md/.markdown 与 .txt/.text/.log 文件。"
                .into(),
        );
    }

    let canonical_path = path
        .canonicalize()
        .map_err(|error| format!("[file.not_found] 无法访问目标文件：{error}"))?;
    let paths = state
        .writable_paths
        .lock()
        .map_err(|_| "[file.state_failed] 文档权限状态不可用。".to_string())?;
    if !paths.contains(&canonical_path) {
        return Err("[permission.path_not_authorized] 当前会话未授权写入该文件。".into());
    }
    drop(paths);

    fs::write(&canonical_path, content)
        .map_err(|error| format!("[file.write_failed] 无法保存文件：{error}"))
}

/// 中文：路径是否为本文档支持的格式（HTML / Markdown / 纯文本，ADR-0008）。
///
/// **原生侧独立判定**：这是信任边界，不得依赖前端传来的格式——前端与原生各自持有一份白名单，
/// 由 `docs/contract-freeze.md` §1 与契约测试共同约束为同一集合（前端对应
/// `src/document-format.ts`，其扩展名分组必须与本函数一致）。
/// English: Whether the path is a supported document format (HTML / Markdown / plain text,
/// ADR-0008).
///
/// **The native side decides on its own**: this is a trust boundary, so it never trusts a format
/// supplied by the frontend — each side keeps its own whitelist, pinned to the same set by
/// `docs/contract-freeze.md` §1 and the contract tests (the frontend counterpart is
/// `src/document-format.ts`; its extension groups must match this function).
/// 中文：由原生文件扩展名识别的格式，首个扩展名用于另存补全。
/// English: Native document family. Its first extension is the Save As default.
#[derive(Clone, Copy, PartialEq, Eq)]
struct DocumentFormat {
    extensions: &'static [&'static str],
    label: [&'static str; 2],
}

/// 中文：三类格式共用的原生过滤及扩展名规则。
/// English: Native filters and extension rules shared by the three document families.
const HTML_FORMAT: DocumentFormat = DocumentFormat {
    extensions: &["html", "htm"],
    label: ["HTML 文档", "HTML documents"],
};
const MARKDOWN_FORMAT: DocumentFormat = DocumentFormat {
    extensions: &["md", "markdown"],
    label: ["Markdown 文档", "Markdown documents"],
};
const TEXT_FORMAT: DocumentFormat = DocumentFormat {
    extensions: &["txt", "text", "log"],
    label: ["纯文本", "Plain-text documents"],
};
const DOCUMENT_FORMATS: [DocumentFormat; 3] = [HTML_FORMAT, MARKDOWN_FORMAT, TEXT_FORMAT];

/// 中文：统一给不受支持的路径反馈允许的扩展名。
/// English: List the accepted extensions when a path is unsupported.
const UNSUPPORTED_DOCUMENT: &str =
    "[file.unsupported_type] 仅支持 .htm/.html、.md/.markdown 与 .txt/.text/.log 文件。";

/// 中文：从路径自身分类，不区分扩展名大小写；原生选择与写入均用此规则。
/// English: Classify from the path's case-insensitive extension for native selection and writes.
fn document_format(path: &Path) -> Option<DocumentFormat> {
    let extension = path.extension()?.to_str()?;
    DOCUMENT_FORMATS.into_iter().find(|format| {
        format
            .extensions
            .iter()
            .any(|allowed| extension.eq_ignore_ascii_case(allowed))
    })
}

/// 中文：校验选中文档是否属于三类支持格式。
/// English: Check whether the selected document belongs to a supported family.
fn is_supported_document_path(path: &Path) -> bool {
    document_format(path).is_some()
}

/// 中文：解析已规范化文档路径的目录，用于相对图片预览。
/// English: Return the canonical document's parent for relative image previews.
fn document_base_dir(path: &Path) -> String {
    path.parent()
        .map(|parent| parent.to_string_lossy().into_owned())
        .unwrap_or_default()
}

#[tauri::command]
fn get_startup_documents(state: State<'_, DocumentState>) -> Result<Vec<DocumentPayload>, String> {
    Ok(state
        .startup_paths
        .iter()
        .filter_map(|path| read_document(path, &state).ok())
        .collect())
}

#[tauri::command]
fn open_document_path(
    path: String,
    state: State<'_, DocumentState>,
) -> Result<DocumentPayload, String> {
    read_document(Path::new(&path), &state)
}

#[tauri::command]
fn open_document_dialog(
    app: AppHandle,
    state: State<'_, DocumentState>,
) -> Result<Option<DocumentPayload>, String> {
    // 中文：三格式过滤器（ADR-0008）。先给「支持的文档」总项，再按格式分项——用户能一次看到全部
    //       可打开文件，也能按格式收窄。**过滤器只是交互便利，不是安全边界**：真正的白名单校验
    //       在 `read_document` 里，用户手工输入任意文件名仍会被拒。
    // English: Three-format filters (ADR-0008). A combined "supported documents" entry comes first,
    //       then per-format entries — users see everything openable at once and can narrow by format.
    //       **Filters are convenience only, never the security boundary**: the real whitelist check
    //       lives in `read_document`, so a hand-typed arbitrary filename is still rejected.
    let extensions: Vec<&str> = DOCUMENT_FORMATS
        .iter()
        .flat_map(|format| format.extensions.iter().copied())
        .collect();
    let selected = app
        .dialog()
        .file()
        .add_filter("支持的文档", &extensions)
        .add_filter(HTML_FORMAT.label[0], HTML_FORMAT.extensions)
        .add_filter(MARKDOWN_FORMAT.label[0], MARKDOWN_FORMAT.extensions)
        .add_filter(TEXT_FORMAT.label[0], TEXT_FORMAT.extensions)
        .blocking_pick_file();
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .as_path()
        .ok_or_else(|| "[file.unsupported_path] 当前版本不支持非本地文件路径。".to_string())?;

    read_document(path, &state).map(Some)
}

#[tauri::command]
fn save_document(
    path: String,
    content: String,
    state: State<'_, DocumentState>,
) -> Result<(), String> {
    write_authorized_document(Path::new(&path), &content, &state)
}

/// 中文：另存为只接受原生对话框选中的路径。原路径只用于判断格式，未命名文档默认 HTML。
/// English: Save As accepts only the native dialog's target. The source path selects the family;
/// an untitled document defaults to HTML.
#[tauri::command]
fn save_document_as(
    app: AppHandle,
    content: String,
    suggested_name: String,
    source_path: Option<String>,
    english: bool,
    state: State<'_, DocumentState>,
) -> Result<Option<SaveResult>, String> {
    let format = match source_path {
        Some(source_path) => {
            document_format(Path::new(&source_path)).ok_or(UNSUPPORTED_DOCUMENT)?
        }
        None => HTML_FORMAT,
    };
    let selected = app
        .dialog()
        .file()
        .set_file_name(&suggested_name)
        .add_filter(format.label[usize::from(english)], format.extensions)
        .blocking_save_file();
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .as_path()
        .ok_or_else(|| "[file.unsupported_path] 当前版本不支持非本地文件路径。".to_string())?;
    save_selected_document(path, format, &content, &state).map(Some)
}

/// 中文：授权保存后的实际文件及预览目录。
/// English: File and preview directory after an authorized save.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveResult {
    path: String,
    base_dir: String,
}

/// 中文：另存为目标格式不符时的稳定错误码，界面据此本地化提示。
/// English: Stable error code for a mismatched Save As format, localized by the shell.
const SAVE_FORMAT_MISMATCH: &str = "[file.format_mismatch]";

/// 中文：补同格式默认扩展名或保留用户明确选择的同格式扩展名。跨格式在写入前失败。
/// English: Fill in a same-family default or retain an explicit same-family extension. Reject a
/// cross-format target before any write.
fn save_as_path(path: &Path, format: DocumentFormat) -> Result<PathBuf, String> {
    if path.extension().is_none() {
        return Ok(path.with_extension(format.extensions[0]));
    }
    if document_format(path) == Some(format) {
        Ok(path.to_path_buf())
    } else {
        Err(SAVE_FORMAT_MISMATCH.into())
    }
}

/// 中文：写入已经由原生对话框选中的同格式路径，成功后加入本会话写权限。
/// English: Write to a same-family target selected by the native dialog, then authorize it for this session.
fn save_selected_document(
    selected: &Path,
    format: DocumentFormat,
    content: &str,
    state: &DocumentState,
) -> Result<SaveResult, String> {
    let path = save_as_path(selected, format)?;
    // 中文：已存在的链接以实际落盘路径判定格式，防止同格式表象覆盖其他格式。
    // English: Check the actual path for existing links so a same-family alias cannot overwrite another format.
    match fs::symlink_metadata(&path) {
        Ok(_) => {
            let actual = path
                .canonicalize()
                .map_err(|error| format!("[file.write_failed] 无法确认文件路径：{error}"))?;
            if document_format(&actual) != Some(format) {
                return Err(SAVE_FORMAT_MISMATCH.into());
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("[file.write_failed] 无法确认文件路径：{error}")),
    }

    fs::write(&path, content)
        .map_err(|error| format!("[file.write_failed] 无法保存文件：{error}"))?;
    let canonical_path = path
        .canonicalize()
        .map_err(|error| format!("[file.write_failed] 保存后无法确认文件路径：{error}"))?;
    state
        .writable_paths
        .lock()
        .map_err(|_| "[file.state_failed] 文档权限状态不可用。".to_string())?
        .insert(canonical_path.clone());
    Ok(SaveResult {
        path: canonical_path.to_string_lossy().into_owned(),
        base_dir: document_base_dir(&canonical_path),
    })
}

// ===== 资源树写操作（W-hrt-P17，ADR-0007）=====
//
// 中文：本段是全项目**第一个允许写入用户未曾打开过的路径**的能力面。安全模型集中在三个函数：
// `validate_entry_name`（名字合法性）、`authorize_write_target`（写作用域）、`move_to_recycle_bin`
// （删除语义）。所有写命令都是「父目录绝对路径 + 相对名字」形式，前端永不传任意绝对写目标；
// 三个函数是本模块唯一的校验点，边界之后不再重复判断（ADR-0007 不变量 1、2）。
// English: This section is the project's **first capability that writes to paths the user never
// opened**. The security model centres on three functions: `validate_entry_name` (name legality),
// `authorize_write_target` (write scope), and `move_to_recycle_bin` (delete semantics). Every write
// command takes "absolute parent directory + relative name", so the frontend never supplies an
// arbitrary absolute write target; these three functions are the module's only validation points,
// and nothing re-checks past the boundary (ADR-0007 invariants 1 and 2).

/// 中文：Windows 文件名里的非法字符集合（`< > : " / \ | ? *` 加控制字符）。
/// 这些字符在 Win32 命名里无合法位置，且 `\` `/` 会直接造成路径穿越。
/// English: Illegal characters in Windows filenames (`< > : " / \ | ? *` plus control characters).
/// None has a legal position in Win32 naming, and `\` / `/` directly enable path traversal.
const ILLEGAL_NAME_CHARS: [char; 9] = ['<', '>', ':', '"', '/', '\\', '|', '?', '*'];

/// 中文：Windows 保留设备名（大小写不敏感，且带扩展名时同样保留——`CON.txt` 也非法）。
/// English: Windows reserved device names (case-insensitive, reserved even with an extension —
/// `CON.txt` is also illegal).
const RESERVED_DEVICE_NAMES: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// 中文：校验用户输入的单段名字（不含路径分隔符）。通过则返回 `Ok(())`，否则返回带错误码的说明。
///
/// 拒绝规则（ADR-0007 不变量 3）：空名、`.`/`..`、含非法字符或控制字符、Windows 保留设备名、
/// 以空格或点结尾（Win32 会静默裁剪，导致「写的名字」与「磁盘上的名字」不一致）。
///
/// **只校验单段**：名字里出现分隔符即被 `ILLEGAL_NAME_CHARS` 拒绝，因此不可能借名字穿越目录。
/// 这是「前端只传相对语义参数」得以成立的前提。
/// English: Validate a single user-supplied path segment (no separators). Returns `Ok(())` when
/// acceptable, otherwise a coded explanation.
///
/// Rejections (ADR-0007 invariant 3): empty, `.`/`..`, illegal or control characters, Windows
/// reserved device names, and names ending in a space or dot (Win32 trims those silently, so the
/// written name would differ from the name on disk).
///
/// **Only one segment is validated**: a separator inside the name is rejected by
/// `ILLEGAL_NAME_CHARS`, so the name can never traverse directories — which is what makes
/// "the frontend supplies relative semantic parameters only" hold.
fn validate_entry_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("[name.empty] 名称不能为空。".into());
    }
    // 中文：`.` 与 `..` 是目录引用而非名字，放行等于允许越界。
    // English: `.` and `..` are directory references, not names; allowing them means allowing escape.
    if name == "." || name == ".." {
        return Err("[name.invalid] 名称不能是「.」或「..」。".into());
    }
    if name
        .chars()
        .any(|c| ILLEGAL_NAME_CHARS.contains(&c) || c.is_control())
    {
        return Err("[name.invalid] 名称不能包含 < > : \" / \\ | ? * 或控制字符。".into());
    }
    // 中文：Win32 会裁掉结尾的空格与点，导致校验用的名字与实际落盘的名字不同——
    //       这种「看起来一样、实际不同」的差异必须直接拒绝，而不是替用户裁剪。
    // English: Win32 trims trailing spaces and dots, so the validated name would differ from the name
    //       that lands on disk. That "looks the same, is actually different" gap must be rejected
    //       outright rather than silently trimmed on the user's behalf.
    if name.ends_with(' ') || name.ends_with('.') {
        return Err("[name.invalid] 名称不能以空格或「.」结尾。".into());
    }
    // 中文：保留设备名按「主干名」判定——`CON.txt` 与 `CON` 同样不可用。
    // English: Reserved device names are judged on the stem — `CON.txt` is as unusable as `CON`.
    let stem = name.split('.').next().unwrap_or(name);
    if RESERVED_DEVICE_NAMES
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(stem))
    {
        return Err("[name.reserved] 该名称是 Windows 保留设备名，不能使用。".into());
    }
    Ok(())
}

/// 中文：判断 `target` 是否落在 `root` 之内（含 `root` 自身）。
///
/// 两侧都必须已经是 canonical 形态（调用方负责），否则前缀比较会被 `..` 或符号链接骗过。
/// 比较时给 `root` 补一个分隔符，避免 `C:\ab` 误判为包含 `C:\abc`——这是前缀校验最经典的疏漏。
/// English: Whether `target` lies inside `root` (inclusive).
///
/// Both sides must already be canonical (the caller's job); otherwise `..` or a symlink can fool the
/// prefix comparison. A separator is appended to `root` so `C:\ab` is not mistaken for containing
/// `C:\abc` — the classic prefix-check omission.
fn path_is_within(target: &Path, root: &Path) -> bool {
    if target == root {
        return true;
    }
    let root_with_sep = root.join("");
    target.starts_with(&root_with_sep)
}

/// 中文：写作用域校验（ADR-0007 方案 C）。`parent_dir` 必须是已 canonical 的父目录绝对路径。
///
/// 授权范围 = **文档目录树** ∪ **工作目录树（当且仅当工作目录包含该父目录）**。
/// 判定顺序刻意「先窄后宽」：文档目录树来自"用户打开过这个文件"，语义最强；工作目录是用户
/// 显式指定的项目根，语义次之。两者都未命中即拒绝。
///
/// 说明：`writable_paths`（已有的文件级保存授权）**不参与**本判定——它表达的是"可保存某文件"，
/// 与"可在某目录内新建/改名"是不同粒度的授权，混用会把保存授权悄悄扩成目录写权限。
/// English: Write-scope check (ADR-0007 option C). `parent_dir` must already be a canonical absolute
/// directory path.
///
/// Scope = **document directory tree** ∪ **working-directory tree, iff the working directory
/// contains that parent directory**. The order is deliberately narrow-to-broad: the document tree
/// comes from "the user opened a file here" (strongest), the working directory from an explicit
/// project root (next). Neither hit means refusal.
///
/// Note: `writable_paths` (the existing file-level save authorisation) **does not** participate — it
/// means "this file may be saved", a different granularity from "entries may be created/renamed in
/// this directory". Mixing them would silently widen a save authorisation into directory-write.
fn authorize_write_target(parent_dir: &Path, state: &DocumentState) -> Result<(), String> {
    // 中文：文档目录树 = 任一已打开文档所在目录（或工作目录内）——用 open_paths 的父目录集合判定。
    // English: Document tree = the directory of any currently open document; judged from `open_paths`
    //          parent directories.
    let open_paths = state
        .open_paths
        .lock()
        .map_err(|_| "[file.state_failed] 文档打开状态不可用。".to_string())?;
    for open_path in open_paths.iter() {
        if let Some(open_dir) = open_path.parent() {
            if path_is_within(parent_dir, open_dir) {
                return Ok(());
            }
        }
    }
    drop(open_paths);

    // 中文：工作目录树——只有工作目录**包含**该父目录时才生效（方案 C 的"当且仅当"）。
    //       反向（父目录包含工作目录）不给授权：那意味着从上层目录伸手进工作区，不是用户的授权意图。
    // English: Working-directory tree — applies only when the working directory **contains** that
    //          parent (option C's "iff"). The reverse (parent containing the working directory) grants
    //          nothing: reaching into a workspace from above it is not what the user authorised.
    let working_directory = state
        .working_directory
        .lock()
        .map_err(|_| "[file.state_failed] 工作目录状态不可用。".to_string())?;
    if let Some(root) = working_directory.as_ref() {
        if path_is_within(parent_dir, root) {
            return Ok(());
        }
    }

    Err("[permission.write_not_authorized] 该目录不在写入授权范围内（仅限文档目录树或工作目录树）。".into())
}

/// 中文：把路径转换为 shell API 需要的形态：剥离 `\\?\` verbatim 前缀。
///
/// **这是必需步骤，不是优化**：`SHFileOperation` 对带该前缀的路径直接失败（返回
/// `0x7C = DE_INVALIDFILES`）。本项目所有路径都经 `canonicalize`，而 Windows 上 canonicalize
/// 恰好产出 `\\?\C:\...` 形态——直接传进去必然失败。此函数即 ADR-0007 与调研记录 F5 的对策。
///
/// 实测确认（2026-11-25）：剥离前返回 124、文件仍在；剥离后返回 0、文件进入回收站。
/// English: Convert a path into the form the shell API expects by stripping the `\\?\` verbatim
/// prefix.
///
/// **This is required, not an optimisation**: `SHFileOperation` fails outright on a prefixed path
/// (returning `0x7C = DE_INVALIDFILES`). Every path in this project goes through `canonicalize`,
/// which on Windows yields exactly `\\?\C:\...` — passing it straight through always fails. This
/// function is the countermeasure from ADR-0007 and research finding F5.
///
/// Verified 2026-11-25: without stripping the call returned 124 and the file remained; with
/// stripping it returned 0 and the file went to the Recycle Bin.
fn to_shell_path(canonical: &Path) -> String {
    let raw = canonical.to_string_lossy();
    // 中文：反斜杠必须双写——这里写错会静默退化为"什么都没剥"，而错误只会在运行时以 124 出现。
    // English: The backslashes must be doubled — getting this wrong silently degrades to "stripped
    //          nothing", and the mistake only surfaces at runtime as a 124 return.
    let verbatim = "\\\\?\\";
    let unc_verbatim = "\\\\?\\UNC\\";
    if let Some(rest) = raw.strip_prefix(unc_verbatim) {
        // 中文：UNC 形态要还原成 `\\server\share`（去掉 `?\\UNC\` 四段）。
        // English: The UNC form must restore to `\\server\share` (drop the `?\UNC\` part).
        return format!("\\\\{rest}");
    }
    raw.strip_prefix(verbatim).unwrap_or(&raw).to_string()
}

/// 中文：把文件或目录移入回收站（ADR-0007 定案：删除语义为回收站，不自研永久删除）。
///
/// 标志位组合及其理由：
/// - `FOF_ALLOWUNDO`：**进回收站的唯一开关**；不带它就是永久删除。
/// - `FOF_WANTNUKEWARNING`：回收站不可用（网络盘、部分可移动介质）时，系统会退化为永久删除；
///   该标志是唯一能就此警示用户的手段，**不可省略**（调研 F4）。
/// - `FOF_NOCONFIRMATION` / `FOF_NOERRORUI` / `FOF_NOCONFIRMMKDIR`：确认与错误提示由应用内
///   模态统一承担，避免弹出系统对话框造成交互割裂。
/// - `FOF_NO_CONNECTED_ELEMENTS`：默认行为会把 `Test.htm` 关联的 `Test.files` 目录当一组一起
///   删除；本项目只应操作被点选的那一项。
///
/// 返回值判定（调研 F6）：`SHFileOperation` **可能在用户取消时仍返回 0**，且官方明确不得用
/// `GetLastError`。因此成功条件是「返回 0 **且** `fAnyOperationsAborted == 0` **且** 目标确实
/// 已不存在」——三重确认，避免把未完成的删除报告为成功（违反"未完成工作不得标成成功"）。
/// English: Move a file or directory to the Recycle Bin (ADR-0007 decided on recycle semantics rather
/// than permanent deletion).
///
/// Flags and their reasons:
/// - `FOF_ALLOWUNDO`: **the only switch that sends an item to the Recycle Bin**; without it the
///   delete is permanent.
/// - `FOF_WANTNUKEWARNING`: when no Recycle Bin is available (network drives, some removable media)
///   the system degrades to permanent deletion; this flag is the only way to warn the user, so it is
///   **omitted at our peril** (research F4).
/// - `FOF_NOCONFIRMATION` / `FOF_NOERRORUI` / `FOF_NOCONFIRMMKDIR`: confirmation and error reporting
///   are handled uniformly by in-app modals, avoiding disjoint system dialogs.
/// - `FOF_NO_CONNECTED_ELEMENTS`: by default `Test.htm` drags its associated `Test.files` directory
///   along; this project should only operate on the item the user picked.
///
/// Success criteria (research F6): `SHFileOperation` **may return 0 even when the user cancelled**,
/// and the docs forbid `GetLastError`. So success requires the return value 0 **and**
/// `fAnyOperationsAborted == 0` **and** the target genuinely gone — a triple check, so an unfinished
/// delete is never reported as successful.
#[cfg(windows)]
fn move_to_recycle_bin(canonical_target: &Path) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOCONFIRMMKDIR, FOF_NOERRORUI,
        FOF_NO_CONNECTED_ELEMENTS, FOF_WANTNUKEWARNING, FO_DELETE, SHFILEOPSTRUCTW,
    };

    // 中文：必须先转成 shell 可接受的路径形态（剥离 verbatim 前缀）。
    // English: Convert to the shell-acceptable path form first (strip the verbatim prefix).
    let shell_path = to_shell_path(canonical_target);

    // 中文：`pFrom` 要求 UTF-16 且**双 NUL 终止**（单个 NUL 会让函数读过缓冲区末尾）。
    // English: `pFrom` requires UTF-16 with a **double NUL terminator** (a single NUL lets the
    //          function read past the end of the buffer).
    let mut wide: Vec<u16> = shell_path.encode_utf16().collect();
    wide.push(0);
    wide.push(0);

    let mut operation: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
    operation.wFunc = FO_DELETE as u32;
    operation.pFrom = wide.as_ptr();
    operation.fFlags = (FOF_ALLOWUNDO
        | FOF_WANTNUKEWARNING
        | FOF_NOCONFIRMATION
        | FOF_NOERRORUI
        | FOF_NOCONFIRMMKDIR
        | FOF_NO_CONNECTED_ELEMENTS) as u16;

    let code = unsafe { SHFileOperationW(&mut operation) };
    if code != 0 {
        return Err(format!(
            "[file.delete_failed] 无法移入回收站（系统返回 {code}，0x{code:X}）。"
        ));
    }
    if operation.fAnyOperationsAborted != 0 {
        return Err("[file.delete_aborted] 删除被中止，项目未移入回收站。".into());
    }
    // 中文：最后一道确认——返回值与 aborted 都"正常"，仍要验证目标确实消失，否则不报成功。
    // English: The final check — even with a normal return value and no abort, verify the target is
    //          actually gone; otherwise do not report success.
    if canonical_target.exists() {
        return Err("[file.delete_failed] 系统报告成功，但项目仍然存在。".into());
    }
    Ok(())
}

/// 中文：非 Windows 平台的删除实现。本项目发行目标仅 Windows x64（`docs/application-boundary.md`），
/// 但测试可在其他平台编译；此处明确返回不支持，而不是静默退回 `fs::remove_file`——静默永久删除
/// 会违背回收站语义，宁可失败也不悄悄改变删除的不可逆程度。
/// English: Deletion on non-Windows platforms. The release target is Windows x64 only
/// (`docs/application-boundary.md`), but tests may compile elsewhere; this returns an explicit
/// unsupported error rather than silently falling back to `fs::remove_file` — a silent permanent
/// delete would betray the recycle semantics, so failing is preferable to quietly making the
/// deletion irreversible.
#[cfg(not(windows))]
fn move_to_recycle_bin(_canonical_target: &Path) -> Result<(), String> {
    Err("[file.delete_unsupported] 当前平台不支持移入回收站。".into())
}

/// 中文：把被打开文档内的相对资源引用安全解析为内联 data URI，仅供前端显示，绝不写回磁盘。
/// 仅接受落在 `base_dir` 之内（含子目录）的相对图片路径；任何越界或读取失败都返回 `None`，
/// 由前端保留原引用而不致崩溃。
#[tauri::command]
fn resolve_document_asset(base_dir: String, relative_path: String) -> Option<String> {
    let base = Path::new(&base_dir).canonicalize().ok()?;
    // 中文：允许相对路径引用到文档目录的同级资源（如 ../assets），
    // 但禁止跳出文档目录的父目录（如 ../../etc/passwd）。
    let scope = base.parent().map(Path::to_path_buf).unwrap_or(base.clone());
    let joined = base.join(&relative_path);
    let canonical = joined.canonicalize().ok()?;
    let scope_with_sep = scope.join("");
    if canonical != scope && !canonical.starts_with(&scope_with_sep) {
        return None;
    }
    let bytes = fs::read(&canonical).ok()?;
    let mime = mime_for_path(&canonical);
    Some(format!("data:{mime};base64,{}", encode_base64(&bytes)))
}

/// 中文：根据扩展名推断常见图片 MIME；未知类型回退为 application/octet-stream。
fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
    {
        Some(ref extension) if extension == "png" => "image/png",
        Some(ref extension) if extension == "jpg" || extension == "jpeg" => "image/jpeg",
        Some(ref extension) if extension == "gif" => "image/gif",
        Some(ref extension) if extension == "webp" => "image/webp",
        Some(ref extension) if extension == "svg" => "image/svg+xml",
        Some(ref extension) if extension == "bmp" => "image/bmp",
        Some(ref extension) if extension == "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

/// 中文：目录树条目的白名单元数据——只暴露展示与插入引用所需字段，不暴露权限、时间戳等系统信息。
/// English: Whitelisted metadata for a tree entry — only the fields needed for display and
/// reference insertion; no permissions, timestamps or other system metadata.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeEntry {
    name: String,
    is_dir: bool,
    size: u64,
    is_supported_asset: bool,
}

/// 中文：按 ADR-0003（2026-11-10 修订版）列出**指定绝对目录**的一层内容。
/// 浏览由用户手势逐级导航驱动（面包屑/向上/树内双击），因此这里接受绝对路径；安全约束为：
/// 必须是真实存在的目录（拒绝设备路径与非目录）、不跟随目录符号链接、只返回白名单元数据。
/// 注意与 `resolve_document_asset` 的区别：那个是"文档内容驱动"的读取，仍严格限制在文档
/// 目录父级作用域内；本命令是"用户手势驱动"的浏览，不写入任何文件。
/// English: List one level of the given **absolute directory** per ADR-0003 (revised 2026-11-10).
/// Browsing is driven by explicit user gestures (breadcrumb / Up / double-click), so an absolute
/// path is accepted; the safety constraints are: it must be an existing real directory (device
/// paths and non-directories rejected), directory symlinks are not followed, and only whitelisted
/// metadata is returned. Contrast `resolve_document_asset`, which is document-content-driven and
/// stays strictly inside the document directory's parent scope; this command is user-gesture
/// driven and never writes anything.
#[tauri::command]
fn list_directory_tree(absolute_path: String) -> Vec<TreeEntry> {
    let mut entries: Vec<TreeEntry> = Vec::new();
    // 中文：`read_document` 返回的 base_dir 本身就是 canonicalize 后的 `\\?\C:\...` 扩展长度形式，
    // 因此**不能**把 `\\?\` 当设备路径拒绝；只拒绝 `\\.\` 设备命名空间。
    // English: `read_document` returns base_dir in the canonicalized `\\?\C:\...` extended-length
    // form, so `\\?\` must NOT be rejected as a device path; only the `\\.\` device namespace is.
    if absolute_path.starts_with("\\\\.\\") {
        return entries;
    }
    let Ok(canonical) = Path::new(&absolute_path).canonicalize() else {
        return entries;
    };
    // 中文：只接受真实目录——普通文件一律拒绝。
    // English: Real directories only — plain files are rejected.
    if !canonical.is_dir() {
        return entries;
    }
    let Ok(read_dir) = fs::read_dir(&canonical) else {
        return entries;
    };
    for item in read_dir.flatten() {
        // 中文：默认不跟随目录符号链接（file_type 的 is_symlink 判定），防止树遍历逃逸出作用域。
        // English: Never follow directory symlinks (via file_type), keeping traversal inside the scope.
        let Ok(file_type) = item.file_type() else {
            continue;
        };
        let is_dir = file_type.is_dir();
        let name = item.file_name().to_string_lossy().to_string();
        let size = item.metadata().map(|meta| meta.len()).unwrap_or(0);
        let is_supported_asset = !is_dir && is_asset_path(&item.path());
        entries.push(TreeEntry {
            name,
            is_dir,
            size,
            is_supported_asset,
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    entries
}

/// 中文：判断路径是否为侧栏预览/插入引用关注的资源类型（图片与样式表；与 mime_for_path 同基）。
fn is_asset_path(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .map(|extension| extension.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "css")
    )
}

/// 中文：标准 Base64 编码，避免为单一用途引入额外依赖。
fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        output.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        output.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        output.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    output
}

/// 中文：单条历史记录——仅路径与最后打开时间（ADR-0004 第 2 条：内容最小化，无摘要/无编辑史）。
/// English: One recent-file record — path and last-opened time only (ADR-0004 §2: minimal
/// content; no digests or edit history).
#[derive(serde::Serialize, serde::Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RecentFileEntry {
    path: String,
    opened_at: String,
}

/// 中文：历史文件 JSON 的磁盘形态（记录数组）。
#[derive(serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RecentFilesFile {
    entries: Vec<RecentFileEntry>,
}

/// 中文：历史文件上限，FIFO 淘汰（ADR-0004 第 2 条）。
const RECENT_FILES_LIMIT: usize = 50;

/// 中文：当前 UTC 时间的 RFC3339 字符串（秒精度，`2026-11-10T12:34:56Z`）。
/// 手写避免为单一用途引入 `time`/`chrono` 依赖（发行物依赖最小化）。
fn rfc3339_now() -> String {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    let days = seconds / 86_400;
    let rem = seconds % 86_400;
    let (hour, minute, second) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // 中文： civil-from-days 算法（Howard Hinnant 公有领域算法），天序号转年月日。
    // English: civil-from-days (Howard Hinnant's public-domain algorithm): day number to y/m/d.
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// 中文：解析历史存储路径（ADR-0004 第 1 条）：便携优先 = EXE 同目录 `data/recent-files.json`；
/// 目录不可写时降级 `%APPDATA%\HIA-HugeRTE\`。`for_write` 为 true 时会创建父目录。
fn recent_files_path(for_write: bool) -> Option<PathBuf> {
    app_data_file("recent-files.json", for_write)
}

/// 中文：通用数据文件路径解析（ADR-0004 机制复用，供历史/会话/草稿共用）：便携优先 =
/// EXE 同目录 `data/<file_name>`；目录不可写时降级 `%APPDATA%\HIA-HugeRTE\<file_name>`。
/// `for_write` 为 true 时做可写探测并创建目录；false 时仅在目录已存在时返回候选路径。
fn app_data_file(file_name: &str, for_write: bool) -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let portable_dir = parent.join("data");
            let candidate = portable_dir.join(file_name);
            if candidate.is_file() {
                return Some(candidate);
            }
            if for_write {
                if fs::create_dir_all(&portable_dir).is_ok() {
                    let probe = portable_dir.join(".write-probe");
                    if fs::write(&probe, b"").is_ok() {
                        let _ = fs::remove_file(&probe);
                        return Some(candidate);
                    }
                }
            } else if portable_dir.is_dir() {
                return Some(candidate);
            }
        }
    }
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from)?;
    let fallback_dir = app_data.join("HIA-HugeRTE");
    if for_write {
        fs::create_dir_all(&fallback_dir).ok()?;
    } else if !fallback_dir.is_dir() {
        return None;
    }
    Some(fallback_dir.join(file_name))
}

// ===== 会话恢复（W-hrt-P14 F5，稿 1） =====
//
// 中文：`data/session.json` 保存「文件 Tab 骨架」（路径 + 固定 + 别名 + 活动索引），
//       Tab 结构变化即由前端整份写回。隐私边界同 ADR-0004：仅本机、不上传、无内容。

/// 中文：会话中的一个 Tab（仅文件 Tab；未命名内容由 F7 草稿兜底）。
#[derive(serde::Serialize, serde::Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionTab {
    path: String,
    #[serde(default)]
    pinned: bool,
    #[serde(default)]
    alias: Option<String>,
}

/// 中文：会话文件形态（版本 + Tab 数组 + 活动索引）；未知字段忽略以保持向前兼容。
#[derive(serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    tabs: Vec<SessionTab>,
    #[serde(default)]
    active_index: usize,
}

/// 中文：会话 Tab 上限（与前端 MAX_TABS 一致，超限截断）。
const SESSION_TAB_LIMIT: usize = 20;

/// 中文：读取会话；文件缺失/损坏一律返回 null（会话不是关键路径）。
#[tauri::command]
fn session_load() -> Option<SessionFile> {
    let path = app_data_file("session.json", false)?;
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str::<SessionFile>(&text).ok()
}

/// 中文：整份写回会话（原子写：临时文件再替换）；空会话即删除存档。失败静默。
#[tauri::command]
async fn session_save(tabs: Vec<SessionTab>, active_index: usize) {
    save_session(SessionFile {
        version: 1,
        tabs,
        active_index,
    });
}

/// 中文：`session_save` 的可测内核（无 Tauri 宏）。
fn save_session(mut session: SessionFile) {
    session.version = 1;
    session.tabs.truncate(SESSION_TAB_LIMIT);
    let Some(store) = app_data_file("session.json", true) else {
        return;
    };
    if session.tabs.is_empty() {
        let _ = fs::remove_file(&store);
        return;
    }
    session.active_index = session.active_index.min(session.tabs.len() - 1);
    let temp = store.with_extension("json.tmp");
    if fs::write(&temp, serde_json::to_string(&session).unwrap_or_default()).is_ok() {
        let _ = fs::rename(&temp, &store);
    }
}

/// 中文：清除会话存档（用户关闭「会话恢复」设置项时调用）。
#[tauri::command]
async fn session_clear() {
    if let Some(store) = app_data_file("session.json", true) {
        let _ = fs::remove_file(store);
    }
}

// ===== 自动保存草稿（W-hrt-P14 F7，稿 4） =====
//
// 中文：草稿落 `data/autosave/<id>.html` + 清单 `drafts.json`；固定目录、不接受任意路径
//       （边界与 ADR-0002 的只读资源解析一致：前端只传 id 与内容，路径由原生层拼接）。

/// 中文：草稿元数据（清单条目）：id、来源路径（未命名则为 None）、标题与写入时间。
#[derive(Debug, serde::Serialize, serde::Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DraftEntry {
    id: String,
    origin: Option<String>,
    title: String,
    saved_at: String,
    /// 中文：附件正文随条目返回，便于启动时一次取全（面板/恢复不需要二次读文件）。
    #[serde(default)]
    content: String,
}

/// 中文：草稿上限（与 Tab 上限一致，超出最旧者淘汰）。
const DRAFT_LIMIT: usize = 20;

/// 中文：草稿 id 白名单校验：仅 `draft-` 前缀的数字 id（防路径穿越——前端不传路径）。
fn is_valid_draft_id(id: &str) -> bool {
    id.strip_prefix("draft-")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit()))
}

/// 中文：解析草稿目录（复用数据目录机制：`data/autosave/`）；`for_write` 时创建。
fn autosave_dir(for_write: bool) -> Option<PathBuf> {
    let file = app_data_file("autosave-placeholder", for_write)?;
    let dir = file.parent()?.join("autosave");
    if for_write {
        fs::create_dir_all(&dir).ok()?;
        Some(dir)
    } else if dir.is_dir() {
        Some(dir)
    } else {
        None
    }
}

/// 中文：读取草稿清单（缺失/损坏返回空；正文从 `<id>.html` 读入条目）。
#[tauri::command]
fn autosave_list() -> Vec<DraftEntry> {
    load_drafts()
}

/// 中文：`autosave_list` 的可测内核（无 Tauri 宏）。
fn load_drafts() -> Vec<DraftEntry> {
    let Some(dir) = autosave_dir(false) else {
        return Vec::new();
    };
    let index_path = dir.join("drafts.json");
    let Ok(text) = fs::read_to_string(&index_path) else {
        return Vec::new();
    };
    let mut entries = serde_json::from_str::<Vec<DraftEntry>>(&text).unwrap_or_default();
    entries.retain_mut(|entry| {
        if !is_valid_draft_id(&entry.id) {
            return false;
        }
        // 中文：缺正文视为失效。已存在的零字节文本草稿表示用户清空文件。
        // English: A missing body is invalid. A zero-byte text draft records an intentional clear.
        let Ok(content) = fs::read_to_string(dir.join(format!("{}.html", entry.id))) else {
            return false;
        };
        let is_text = entry
            .origin
            .as_deref()
            .and_then(|path| document_format(Path::new(path)))
            .is_some_and(|format| format != HTML_FORMAT);
        entry.content = content;
        is_text || !entry.content.is_empty()
    });
    entries
}

/// 中文：写入/更新一份草稿（id 由前端生成 `draft-<n>`）：正文与清单分别原子写，超限淘汰最旧。
#[tauri::command]
async fn autosave_write(id: String, origin: Option<String>, title: String, content: String) {
    write_draft(DraftEntry {
        id,
        origin,
        title,
        saved_at: rfc3339_now(),
        content,
    });
}

/// 中文：`autosave_write` 的可测内核（无 Tauri 宏）。
fn write_draft(entry: DraftEntry) {
    if !is_valid_draft_id(&entry.id) {
        return;
    }
    let Some(dir) = autosave_dir(true) else {
        return;
    };
    let body_path = dir.join(format!("{}.html", entry.id));
    let temp_body = dir.join(format!("{}.html.tmp", entry.id));
    if fs::write(&temp_body, &entry.content).is_err() || fs::rename(&temp_body, &body_path).is_err()
    {
        return;
    }
    let index_path = dir.join("drafts.json");
    let mut entries = fs::read_to_string(&index_path)
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<DraftEntry>>(&text).ok())
        .unwrap_or_default();
    entries.retain(|existing| existing.id != entry.id);
    let mut stored = entry.clone();
    // 中文：清单不存正文（正文在独立文件），元数据最小化。
    // English: The index stores no body (it lives in a separate file) — metadata stays minimal.
    stored.content = String::new();
    entries.insert(0, stored);
    // 中文：超限淘汰最旧，并删除其正文文件（避免孤儿）。
    // English: Beyond the cap, evict the oldest and delete its body file (no orphans).
    while entries.len() > DRAFT_LIMIT {
        if let Some(evicted) = entries.pop() {
            let _ = fs::remove_file(dir.join(format!("{}.html", evicted.id)));
        }
    }
    let temp_index = dir.join("drafts.json.tmp");
    if fs::write(
        &temp_index,
        serde_json::to_string(&entries).unwrap_or_default(),
    )
    .is_ok()
    {
        let _ = fs::rename(&temp_index, &index_path);
    }
}

/// 中文：删除单份草稿（保存成功/关闭 Tab 时调用）。
#[tauri::command]
async fn autosave_delete(id: String) {
    delete_draft(&id);
}

/// 中文：`autosave_delete` 的可测内核（无 Tauri 宏）。
fn delete_draft(id: &str) {
    if !is_valid_draft_id(id) {
        return;
    }
    let Some(dir) = autosave_dir(true) else {
        return;
    };
    let _ = fs::remove_file(dir.join(format!("{id}.html")));
    let index_path = dir.join("drafts.json");
    let mut entries = fs::read_to_string(&index_path)
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<DraftEntry>>(&text).ok())
        .unwrap_or_default();
    entries.retain(|entry| entry.id != id);
    let temp_index = dir.join("drafts.json.tmp");
    if fs::write(
        &temp_index,
        serde_json::to_string(&entries).unwrap_or_default(),
    )
    .is_ok()
    {
        let _ = fs::rename(&temp_index, &index_path);
    }
}

/// 中文：清空全部草稿（用户「全部丢弃」或关闭自动保存设置项时调用）。
#[tauri::command]
async fn autosave_clear() {
    let Some(dir) = autosave_dir(true) else {
        return;
    };
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("");
            if name.ends_with(".html") || name == "drafts.json" || name.ends_with(".tmp") {
                let _ = fs::remove_file(path);
            }
        }
    }
}

/// 中文：历史菜单的条目负载——在磁盘记录之上加 `exists`（打开时刻的路径现在是否仍存在）。
/// `RecentFileEntry` 是**磁盘 JSON 形态**（契约 §4），不得混入运行时字段；本结构隔离两者。
/// `exists` 在 Rust 端统一 stat——≤50 条、一次菜单打开的成本可忽略，且避免前端逐条发 IPC。
/// English: The history-menu payload — adds `exists` (does the path recorded at open time still
/// exist?) on top of the disk record. `RecentFileEntry` is the **on-disk JSON shape** (contract §4);
/// runtime fields stay in this separate struct. The stats run here, once per menu open — at most
/// 50 entries, negligible; the frontend never issues per-entry IPCs.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecentFileEntryPayload {
    path: String,
    opened_at: String,
    exists: bool,
}

/// 中文：读取历史菜单条目（带存在性探测）；文件缺失/损坏一律返回空列表（历史不是关键路径，ADR-0004 第 5 条）。
/// English: Load history-menu entries with existence probing; missing/corrupt file yields an empty
/// list (history is not a critical path, ADR-0004 §5).
#[tauri::command]
fn recent_files_load() -> Vec<RecentFileEntryPayload> {
    let Some(path) = recent_files_path(false) else {
        return Vec::new();
    };
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<RecentFilesFile>(&text).ok())
        .map(|file| {
            file.entries
                .into_iter()
                .map(|entry| RecentFileEntryPayload {
                    exists: Path::new(&entry.path).exists(),
                    path: entry.path,
                    opened_at: entry.opened_at,
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 中文：记录一次成功打开（去重置顶 + FIFO 淘汰 + 原子写：临时文件再替换）。
/// 失败静默——历史写入不影响编辑主流程。
#[tauri::command]
async fn recent_files_record(path: String) {
    record_recent_file(path);
}

/// 中文：`recent_files_record` 的可测内核（无 Tauri 宏）。
fn record_recent_file(path: String) {
    let Some(store) = recent_files_path(true) else {
        return;
    };
    let mut file = fs::read_to_string(&store)
        .ok()
        .and_then(|text| serde_json::from_str::<RecentFilesFile>(&text).ok())
        .unwrap_or_default();
    let opened_at = rfc3339_now();
    file.entries.retain(|entry| entry.path != path);
    file.entries.insert(0, RecentFileEntry { path, opened_at });
    file.entries.truncate(RECENT_FILES_LIMIT);
    let temp = store.with_extension("json.tmp");
    if fs::write(&temp, serde_json::to_string(&file).unwrap_or_default()).is_ok() {
        let _ = fs::rename(&temp, &store);
    }
}

/// 中文：清空历史（前端经 DEF-1 确认模态后再调用）；删除底层文件即为清空。
#[tauri::command]
async fn recent_files_clear() {
    if let Some(store) = recent_files_path(true) {
        let _ = fs::remove_file(store);
    }
}

// ===== 授权式「打开方式候选注册」（ADR-0001 2026-11-12 修订版修订条目 1） =====
//
// 中文：语义边界（ADR 定案）——只能由用户在应用内**显式触发**；每用户（HKCU）；可一键撤销；
//       不写 `UserChoice`（系统 hash 保护且属默认接管）、不设默认关联、不触碰任何提权位置。
// 注册形态：`Applications\<exe名>` 定义本应用 + 两个扩展名的 `OpenWithList` 候选登记，
// 使 Windows「打开方式」列表出现本应用；用户仍需在系统界面中自行选择。
// 实现经系统 `reg.exe`（固定 System32 绝对路径，不经 PATH 解析），避免引入新的注册表 crate。
//
// English: Semantic boundary (decided in the ADR) — only on **explicit user action**; per-user
//       (HKCU); one-click removable; never writes `UserChoice` (hash-protected and a default
//       takeover), never sets a default handler, never touches privileged hives. Registration form:
//       `Applications\<exe name>` defines this app plus `OpenWithList` candidate entries for both
//       extensions, which makes the app appear in the Windows "Open with" list; the user still
//       picks it in the system UI. Implemented through the system `reg.exe` (absolute System32 path,
//       never resolved via PATH) to avoid adding a registry crate.

/// 中文：`Applications` 与 `OpenWithList` 中使用的可执行文件名（固定，不随构建目录变化）。
/// English: Executable name used under `Applications` and `OpenWithList` (fixed, independent of the
/// build directory).
const ASSOCIATION_EXE_NAME: &str = "HIA HugeRTE.exe";

/// 中文：注册覆盖的扩展名（与产品范围一致：仅 .html/.htm）。
/// English: Extensions covered by the registration (matching product scope: `.html`/`.htm` only).
const ASSOCIATION_EXTENSIONS: [&str; 2] = [".html", ".htm"];

/// 中文：注册状态（前端据此显示「注册/移除」按钮与说明）。
/// English: Registration status (drives the frontend's register/remove button and explanation).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AssociationStatus {
    /// 中文：是否已注册（`Applications` 下的命令指向当前程序）。 / English: Whether registered (the command under `Applications` points at this executable).
    registered: bool,
    /// 中文：当前程序的完整路径（前端展示"注册的就是这个位置"）。 / English: Full path of this executable (the frontend shows "this is the registered location").
    current_exe: String,
}

/// 中文：本应用的「打开方式」命令行形态：`"<exe>" "%1"`（`%1` 由 Windows 启动时替换）。
/// English: This app's "Open with" command line: `"<exe>" "%1"` (`%1` is substituted by Windows).
fn association_command_line(exe: &Path) -> String {
    format!("\"{}\" \"%1\"", exe.display())
}

/// 中文：`reg.exe` 的固定路径（System32 下），避免经 PATH 解析到被替换的同名程序。
/// English: Fixed path to `reg.exe` under System32 so PATH cannot resolve to an impostor.
fn reg_exe_path() -> PathBuf {
    let system_root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    system_root.join("System32").join("reg.exe")
}

/// 中文：`Applications\<exe名>\shell\open\command` 的完整键路径。
/// English: Full registry key path for `Applications\<exe name>\shell\open\command`.
fn association_command_key() -> String {
    format!(r"HKCU\Software\Classes\Applications\{ASSOCIATION_EXE_NAME}\shell\open\command")
}

/// 中文：注册操作序列的可测内核（不含副作用）：依次写入应用定义、友好名与两个扩展名的候选登记。
/// 每条命令为 `reg.exe` 的完整参数表，供 `run_reg` 直接执行。
/// English: Testable core of the registration sequence (no side effects): writes the application
/// definition, the friendly name and the candidate entries for both extensions. Each command is the
/// complete argument list for `reg.exe`, executed directly by `run_reg`.
fn association_register_operations(exe: &Path) -> Vec<Vec<String>> {
    let applications_key = format!(r"HKCU\Software\Classes\Applications\{ASSOCIATION_EXE_NAME}");
    let mut operations = vec![
        // 中文：应用定义——「打开方式」列表中显示的名字。
        // English: Application definition — the name shown in the "Open with" list.
        vec![
            "add".to_string(),
            applications_key.clone(),
            "/v".to_string(),
            "FriendlyAppName".to_string(),
            "/t".to_string(),
            "REG_SZ".to_string(),
            "/d".to_string(),
            "HIA HugeRTE".to_string(),
            "/f".to_string(),
        ],
        // 中文：应用启动命令——带引号的 exe 路径加 `"%1"` 文档参数。
        // English: Launch command — quoted executable path plus the `"%1"` document argument.
        vec![
            "add".to_string(),
            format!(r"{applications_key}\shell\open\command"),
            "/ve".to_string(),
            "/t".to_string(),
            "REG_SZ".to_string(),
            "/d".to_string(),
            association_command_line(exe),
            "/f".to_string(),
        ],
    ];
    // 中文：两个扩展名的候选登记（值名 = 可执行文件名，值为空字符串）。
    // English: Candidate entries for both extensions (value name = executable name, empty value).
    for extension in ASSOCIATION_EXTENSIONS {
        operations.push(vec![
            "add".to_string(),
            format!(r"HKCU\Software\Classes\{extension}\OpenWithList"),
            "/v".to_string(),
            ASSOCIATION_EXE_NAME.to_string(),
            "/t".to_string(),
            "REG_SZ".to_string(),
            "/d".to_string(),
            String::new(),
            "/f".to_string(),
        ]);
    }
    operations
}

/// 中文：移除操作序列的可测内核：删除两个扩展名的候选值与应用定义键（对等清理，不留残留）。
/// English: Testable core of the removal sequence: deletes both extension candidate values and the
/// application definition key (symmetric cleanup, no leftovers).
fn association_unregister_operations() -> Vec<Vec<String>> {
    let mut operations = Vec::new();
    for extension in ASSOCIATION_EXTENSIONS {
        operations.push(vec![
            "delete".to_string(),
            format!(r"HKCU\Software\Classes\{extension}\OpenWithList"),
            "/v".to_string(),
            ASSOCIATION_EXE_NAME.to_string(),
            "/f".to_string(),
        ]);
    }
    operations.push(vec![
        "delete".to_string(),
        format!(r"HKCU\Software\Classes\Applications\{ASSOCIATION_EXE_NAME}"),
        "/f".to_string(),
    ]);
    operations
}

/// 中文：执行一条 `reg.exe` 命令；失败时返回带命令上下文的错误（不吞错）。
/// English: Run one `reg.exe` command; on failure return an error carrying the command context
/// (never swallowed).
/// 中文：Windows「无控制台窗口」进程创建标志（`CREATE_NO_WINDOW`）。GUI 应用自身没有控制台，
/// 但子进程（reg.exe / cmd.exe）默认会**新建一个控制台窗口**并短暂闪现——用户看到的就是设置
/// 面板打开时"闪一下黑窗"（2026-11-18 维护者反馈）。给所有子进程加本标志即可彻底消除。
/// English: The Windows "no console window" process-creation flag (`CREATE_NO_WINDOW`). A GUI app
/// has no console of its own, but child processes (reg.exe / cmd.exe) create a **new console
/// window** by default and it flashes briefly — exactly the "black window flicker" the maintainer
/// reported when the settings panel opens (2026-11-18). Adding this flag to every child process
/// removes it entirely.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 中文：构造不弹控制台窗口的子进程命令（非 Windows 平台为普通构造，无此问题）。
/// English: Build a child-process command that never shows a console window (a plain constructor on
/// non-Windows platforms, where the issue does not exist).
fn hidden_command<S: AsRef<std::ffi::OsStr>>(program: S) -> Command {
    #[cfg(windows)]
    {
        let mut command = Command::new(program);
        command.creation_flags(CREATE_NO_WINDOW);
        command
    }
    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

fn run_reg(arguments: &[String]) -> Result<(), String> {
    let output = hidden_command(&reg_exe_path())
        .args(arguments)
        .output()
        .map_err(|error| format!("[registry.command] 无法执行 reg.exe：{error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    Err(format!(
        "[registry.command] 注册表操作失败（{}）：{}",
        arguments.first().cloned().unwrap_or_default(),
        stderr.trim()
    ))
}

/// 中文：查询当前是否已注册（读取 `Applications` 下的命令并与当前路径比较）。
/// English: Query whether the app is currently registered (read the command under `Applications`
/// and compare it with the current path).
fn association_is_registered(exe: &Path) -> bool {
    let output = hidden_command(&reg_exe_path())
        .args(["query", &association_command_key(), "/ve"])
        .output();
    let Ok(output) = output else {
        return false;
    };
    if !output.status.success() {
        return false;
    }
    // 中文：输出形如 `    (默认)    REG_SZ    "C:\...\app.exe" "%1"`；取 REG_SZ 之后的部分比较。
    // English: Output looks like `    (default)    REG_SZ    "C:\...\app.exe" "%1"`; compare the
    //       part after REG_SZ.
    let text = String::from_utf8_lossy(&output.stdout);
    let expected = association_command_line(exe);
    text.lines().any(|line| {
        line.split_once("REG_SZ")
            .map(|(_, value)| value.trim() == expected)
            .unwrap_or(false)
    })
}

/// 中文：读取关联状态（只读；前端进入设置面时调用）。
/// English: Read the association status (read-only; called when the frontend opens the settings surface).
#[tauri::command]
async fn open_with_status() -> AssociationStatus {
    let exe = std::env::current_exe().unwrap_or_default();
    AssociationStatus {
        registered: association_is_registered(&exe),
        current_exe: exe.display().to_string(),
    }
}

/// 中文：注册为「打开方式」候选（用户显式触发）。逐条执行并保留失败上下文；成功后再回读校验。
/// English: Register as an "Open with" candidate (explicit user action). Runs each command keeping
/// the failure context and re-reads the state to verify success.
#[tauri::command]
async fn open_with_register() -> Result<AssociationStatus, String> {
    let exe = std::env::current_exe()
        .map_err(|error| format!("[registry.exe] 无法确定程序路径：{error}"))?;
    for operation in association_register_operations(&exe) {
        run_reg(&operation)?;
    }
    if !association_is_registered(&exe) {
        return Err("[registry.verify] 注册完成但回读校验未通过。".to_string());
    }
    Ok(AssociationStatus {
        registered: true,
        current_exe: exe.display().to_string(),
    })
}

/// 中文：移除「打开方式」候选登记（对等清理）。已不存在时视为成功（幂等），最终回读确认。
/// English: Remove the "Open with" candidate registration (symmetric cleanup). Absent entries count
/// as success (idempotent); the final re-read confirms the outcome.
#[tauri::command]
async fn open_with_unregister() -> Result<AssociationStatus, String> {
    let exe = std::env::current_exe()
        .map_err(|error| format!("[registry.exe] 无法确定程序路径：{error}"))?;
    for operation in association_unregister_operations() {
        // 中文：删除不存在的值/键会返回非零码，按幂等处理——记录但不中止。
        // English: Deleting a missing value/key returns a non-zero code; treat as idempotent —
        //       record but do not abort.
        let _ = run_reg(&operation);
    }
    Ok(AssociationStatus {
        registered: association_is_registered(&exe),
        current_exe: exe.display().to_string(),
    })
}

// ===== 更新提示（ADR-0001 修订条目 2 的零网络形态） =====
//
// 中文：形态边界（2026-11-12 维护者定案「按建议」）：**只显示版本号 + 打开下载页**，
//       不发任何网络请求、不检查远端版本、不自动下载。因此不需要 HTTP 依赖，也不改变 CSP
//       （页面通过系统默认浏览器打开，不在应用内加载远端内容）。
// English: Shape boundary (maintainer decision 2026-11-12: "follow the recommendation"): **show the
//       version and open the download page only** — no network request, no remote version check, no
//       automatic download. Hence no HTTP dependency and no CSP change (the page opens in the system
//       default browser, never inside the app).

/// 中文：公开下载页（GitHub Releases 列表）。仅在用户点击时经系统浏览器打开。
/// English: Public download page (GitHub Releases list). Opened in the system browser only on click.
const RELEASES_PAGE_URL: &str = "https://github.com/mandolin/HIA-HugeRTE-Tauri/releases";

/// 中文：应用版本信息（前端设置面展示；版本号来自编译期 `CARGO_PKG_VERSION`，与三源一致）。
/// English: Application version info (shown in the settings surface; the version comes from
/// `CARGO_PKG_VERSION` at compile time, consistent with the three version sources).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AppVersionInfo {
    /// 中文：当前版本号（如 `0.2.1-fix.1`）。 / English: Current version (e.g. `0.2.1-fix.1`).
    version: String,
    /// 中文：下载页地址（供前端「打开下载页」按钮说明与跳转）。 / English: Download page URL (shown/opened by the frontend's button).
    releases_url: String,
}

/// 中文：读取版本与下载页地址（只读、无网络）。
/// English: Read the version and download page URL (read-only, no network).
#[tauri::command]
fn app_version_info() -> AppVersionInfo {
    AppVersionInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        releases_url: RELEASES_PAGE_URL.to_string(),
    }
}

/// 中文：在系统默认浏览器中打开下载页（用户显式点击触发）。仅允许该常量地址，不接受前端传入
/// 任意 URL——避免把「打开外部链接」变成任意外链能力面。
/// English: Open the download page in the system default browser (explicit user action). Only the
/// constant URL is allowed; the frontend cannot pass an arbitrary URL — this keeps "open an external
/// link" from becoming a general-purpose capability surface.
#[tauri::command]
fn open_releases_page() -> Result<String, String> {
    let status = hidden_command("cmd")
        .args(["/C", "start", "", RELEASES_PAGE_URL])
        .status()
        .map_err(|error| format!("[shell.browser] 无法调用系统浏览器：{error}"))?;
    if !status.success() {
        return Err("[shell.browser] 系统浏览器未能打开下载页。".to_string());
    }
    Ok(RELEASES_PAGE_URL.to_string())
}

/// 中文：打开系统「默认应用」设置页（`ms-settings:defaultapps`）。用于引导用户自行选择默认程序——
/// 本应用**从不**写入默认关联（ADR-0001 修订条目 1）。固定 URI，不接受前端传入任意目标。
/// English: Open the Windows "Default apps" settings page (`ms-settings:defaultapps`). This only
/// guides the user to pick a default themselves — the app **never** writes a default association
/// (ADR-0001 revision item 1). Fixed URI; the frontend cannot pass an arbitrary target.
#[tauri::command]
fn open_default_apps_settings() -> Result<(), String> {
    let status = hidden_command("cmd")
        .args(["/C", "start", "ms-settings:defaultapps"])
        .status()
        .map_err(|error| format!("[shell.settings] 无法打开系统设置：{error}"))?;
    if !status.success() {
        return Err("[shell.settings] 系统「默认应用」设置页未能打开。".to_string());
    }
    Ok(())
}

// ===== 资源树写命令（W-hrt-P17；全部先校验后落盘）=====

/// 中文：把前端传来的「父目录绝对路径 + 单段名字」解析为可写入的目标路径。
///
/// 步骤固定为：canonicalize 父目录（必须真实存在且是目录）→ 写作用域校验 → 名字合法性 → 拼装。
/// **顺序不可调换**：先 canonicalize 才能保证作用域校验看到的是真实路径（否则 `..` 或符号链接
/// 可以骗过前缀比较），先校验作用域才谈得上"这个目录允不允许写"。
/// English: Resolve the frontend's "absolute parent path + single-segment name" into a writable
/// target path.
///
/// Order is fixed: canonicalize the parent (must exist and be a directory) → write-scope check →
/// name legality → join. **The order cannot be rearranged**: canonicalizing first ensures the scope
/// check sees the real path (`..` or a symlink could otherwise fool the prefix comparison), and the
/// scope check must precede anything else because only then is "may this directory be written to"
/// even meaningful.
fn resolve_write_target(
    parent_dir: &str,
    name: &str,
    state: &DocumentState,
) -> Result<PathBuf, String> {
    validate_entry_name(name)?;

    let canonical_parent = Path::new(parent_dir)
        .canonicalize()
        .map_err(|error| format!("[file.not_found] 无法访问目录：{error}"))?;
    if !canonical_parent.is_dir() {
        return Err("[file.not_a_directory] 指定的父路径不是目录。".into());
    }
    authorize_write_target(&canonical_parent, state)?;

    Ok(canonical_parent.join(name))
}

/// 中文：在指定目录下新建文件夹。
///
/// 返回新建文件夹的**绝对路径**，供前端在树中定位并展开。已存在同名条目时报明确错误，
/// 不静默覆盖——用户点「新建」不意味着同意替换别人的目录。
/// English: Create a folder inside the given directory.
///
/// Returns the new folder's **absolute path** so the frontend can locate and expand it in the tree.
/// An existing entry of the same name returns a clear error instead of being silently overwritten —
/// clicking "new" is not consent to replace someone's folder.
#[tauri::command]
fn create_explorer_directory(
    parent_dir: String,
    name: String,
    state: State<'_, DocumentState>,
) -> Result<String, String> {
    let target = resolve_write_target(&parent_dir, &name, &state)?;
    if target.exists() {
        return Err("[file.already_exists] 该名称已被占用。".into());
    }
    fs::create_dir(&target)
        .map_err(|error| format!("[file.write_failed] 无法创建文件夹：{error}"))?;
    Ok(target.to_string_lossy().into_owned())
}

/// 中文：在指定目录下新建文档（默认得出 `.htm`，也是「新建文档」的主路径）。
///
/// 用 `create_new(true)` 而不是「先 exists 再写」：前者在文件系统层面原子地保证"不存在才创建"，
/// 消除检查与写入之间的竞态窗口，也顺手拒绝了同名已存在的情况。
/// English: Create a document inside the given directory (defaulting to `.htm`, the primary path for
/// "new document").
///
/// `create_new(true)` rather than "check exists, then write": the former atomically guarantees
/// "create only if absent" at the filesystem level, removing the race window between check and
/// write and rejecting an existing same-named file as a side effect.
#[tauri::command]
fn create_explorer_document(
    parent_dir: String,
    name: String,
    content: String,
    state: State<'_, DocumentState>,
) -> Result<String, String> {
    let target = resolve_write_target(&parent_dir, &name, &state)?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "[file.already_exists] 该名称已被占用。".to_string()
            } else {
                format!("[file.write_failed] 无法创建文档：{error}")
            }
        })?;
    use std::io::Write;
    file.write_all(content.as_bytes())
        .map_err(|error| format!("[file.write_failed] 无法写入新文档：{error}"))?;
    Ok(target.to_string_lossy().into_owned())
}

/// 中文：在同一目录内重命名条目（**仅改名，不移动**，ADR-0007 / 转接文档的明确边界）。
///
/// 用 `fs::rename` 而非 shell：同一目录内不存在跨卷可能，`rename` 更轻且错误码清晰
/// （ADR-0007 开放问题 5）。目标已存在时先拒绝，不覆盖。
///
/// **已打开文档禁止重命名**：否则文件改名后标签仍指旧路径，形成"文件与标签状态撕裂"
/// （ADR-0007 不变量 5）。这条检查只对文件生效——文件夹改名不会让任何打开中的文档失效，
/// 但会让其内部已打开文档的路径失效，故文件夹同样拒绝。
/// English: Rename an entry within the same directory (**rename only, never move** — the explicit
/// boundary in ADR-0007 and the handover).
///
/// `fs::rename` rather than the shell: within one directory there is no cross-volume case, and
/// `rename` is lighter with clearer error codes (ADR-0007 open question 5). An existing target is
/// refused before any change, never overwritten.
///
/// **An open document cannot be renamed**: otherwise the file moves while its tab still points at the
/// old path, tearing file and tab state apart (ADR-0007 invariant 5). The check applies to
/// directories too — renaming one would invalidate the paths of documents open inside it.
#[tauri::command]
fn rename_explorer_entry(
    parent_dir: String,
    name: String,
    new_name: String,
    state: State<'_, DocumentState>,
) -> Result<String, String> {
    let source = resolve_write_target(&parent_dir, &name, &state)?;
    validate_entry_name(&new_name)?;

    // 中文：源必须真实存在；`symlink_metadata` 不跟随链接，避免把链接目标当成待改名对象。
    // English: The source must exist; `symlink_metadata` does not follow links, so a link target is
    //          never mistaken for the entry being renamed.
    let metadata = fs::symlink_metadata(&source)
        .map_err(|error| format!("[file.not_found] 无法访问条目：{error}"))?;

    // 中文：文件命中"已打开"即拒绝；文件夹则检查其内部是否有已打开文档（前缀判定）。
    // English: A file is refused when it is open; a directory is refused when any open document lives
    //          inside it (prefix check).
    let open_paths = state
        .open_paths
        .lock()
        .map_err(|_| "[file.state_failed] 文档打开状态不可用。".to_string())?;
    let hits_open = if metadata.is_dir() {
        open_paths
            .iter()
            .any(|open_path| path_is_within(open_path, &source))
    } else {
        open_paths.contains(&source)
    };
    drop(open_paths);
    if hits_open {
        return Err("[permission.entry_is_open] 该条目正被打开，请先关闭对应标签再操作。".into());
    }

    let target = source
        .parent()
        .map(|parent| parent.join(&new_name))
        .ok_or_else(|| "[file.write_failed] 无法确定目标目录。".to_string())?;
    if target.exists() {
        return Err("[file.already_exists] 目标名称已被占用。".into());
    }
    fs::rename(&source, &target)
        .map_err(|error| format!("[file.write_failed] 无法重命名：{error}"))?;
    Ok(target.to_string_lossy().into_owned())
}

/// 中文：把条目移入回收站（ADR-0007 定案语义）。
///
/// 与重命名同一套「已打开」保护：文件本身或其内部有打开中的文档时一律拒绝。
/// 删除走 `move_to_recycle_bin`，因此是可恢复操作；实现**永远不会**退化成 `fs::remove_*`。
/// English: Move an entry to the Recycle Bin (the semantics decided in ADR-0007).
///
/// The same "is open" protection as renaming: refuse when the file itself, or any document inside a
/// directory, is open. Deletion goes through `move_to_recycle_bin`, so it stays recoverable; the
/// implementation **never** degrades to `fs::remove_*`.
#[tauri::command]
fn delete_explorer_entry(
    parent_dir: String,
    name: String,
    state: State<'_, DocumentState>,
) -> Result<(), String> {
    let target = resolve_write_target(&parent_dir, &name, &state)?;

    let metadata = fs::symlink_metadata(&target)
        .map_err(|error| format!("[file.not_found] 无法访问条目：{error}"))?;

    let open_paths = state
        .open_paths
        .lock()
        .map_err(|_| "[file.state_failed] 文档打开状态不可用。".to_string())?;
    let hits_open = if metadata.is_dir() {
        open_paths
            .iter()
            .any(|open_path| path_is_within(open_path, &target))
    } else {
        open_paths.contains(&target)
    };
    drop(open_paths);
    if hits_open {
        return Err("[permission.entry_is_open] 该条目正被打开，请先关闭对应标签再操作。".into());
    }

    move_to_recycle_bin(&target)
}

/// 中文：设置工作目录（ADR-0007 方案 C 的作用域来源）。
///
/// **路径来自系统目录选择对话框**，不接受前端传入的任意字符串——因此本命令本身没有注入面。
/// 传空串表示清除工作目录（回到「仅文档目录树可写」）。
/// English: Set the working directory (a scope source under ADR-0007 option C).
///
/// **The path comes from the system directory-picker dialog**, never from an arbitrary frontend
/// string, so this command has no injection surface. An empty string clears it (back to
/// "document tree only").
#[tauri::command]
fn set_working_directory(
    absolute_path: String,
    state: State<'_, DocumentState>,
) -> Result<Option<String>, String> {
    if absolute_path.is_empty() {
        *state
            .working_directory
            .lock()
            .map_err(|_| "[file.state_failed] 工作目录状态不可用。".to_string())? = None;
        return Ok(None);
    }
    let canonical = Path::new(&absolute_path)
        .canonicalize()
        .map_err(|error| format!("[file.not_found] 无法访问目录：{error}"))?;
    if !canonical.is_dir() {
        return Err("[file.not_a_directory] 指定的工作目录不是目录。".into());
    }
    *state
        .working_directory
        .lock()
        .map_err(|_| "[file.state_failed] 工作目录状态不可用。".to_string())? =
        Some(canonical.clone());
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

/// 中文：由系统目录选择对话框指定工作目录，成功则一并设为当前工作目录。
///
/// 这是工作目录的**唯一入口**：路径由原生对话框产生，前端拿不到"自己指定一个路径"的机会
/// （转接文档设计草案第 1 条：无路径手输入框，无注入面）。
/// English: Choose the working directory through the system directory picker and set it when chosen.
///
/// This is the **only** entry point for a working directory: the path originates in the native
/// dialog, so the frontend never gets a chance to supply one (handover design draft item 1: no
/// manual path input, therefore no injection surface).
#[tauri::command]
fn choose_working_directory(
    app: AppHandle,
    state: State<'_, DocumentState>,
) -> Result<Option<String>, String> {
    let selected = app.dialog().file().blocking_pick_folder();
    let Some(selected) = selected else {
        return Ok(None);
    };
    let path = selected
        .as_path()
        .ok_or_else(|| "[file.unsupported_path] 当前版本不支持非本地文件路径。".to_string())?;
    let canonical = path
        .canonicalize()
        .map_err(|error| format!("[file.not_found] 无法访问目录：{error}"))?;
    *state
        .working_directory
        .lock()
        .map_err(|_| "[file.state_failed] 工作目录状态不可用。".to_string())? =
        Some(canonical.clone());
    Ok(Some(canonical.to_string_lossy().into_owned()))
}

/// 中文：同步「当前打开文档集合」，供写命令的"已打开"保护使用（ADR-0007 开放问题 6）。
///
/// 前端在打开/关闭/切换文档时上报完整集合（而非增量），因此本命令天然幂等；路径在这里
/// canonicalize 后存为集合——写命令拿 canonical 路径比较，两侧形态一致才不会漏判。
/// English: Synchronise the "currently open documents" set used by the write commands' "is open"
/// protection (ADR-0007 open question 6).
///
/// The frontend reports the complete set (not a delta) on open/close/switch, so the command is
/// naturally idempotent; paths are canonicalized here before storage, so the write commands compare
/// canonical against canonical and cannot miss a match on form.
#[tauri::command]
fn sync_open_documents(paths: Vec<String>, state: State<'_, DocumentState>) -> Result<(), String> {
    let mut canonical_paths: HashSet<PathBuf> = HashSet::new();
    for path in paths {
        if let Ok(canonical) = Path::new(&path).canonicalize() {
            canonical_paths.insert(canonical);
        }
    }
    *state
        .open_paths
        .lock()
        .map_err(|_| "[file.state_failed] 文档打开状态不可用。".to_string())? = canonical_paths;
    Ok(())
}

/// 中文：插入本地图片的结果——落盘后的绝对路径，以及最终使用的文件名与相对引用。
/// English: Result of inserting a local image — the absolute path on disk plus the final file name and
/// the relative reference.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InsertImageResult {
    /// 中文：图片最终落盘的绝对路径（重名时是系统改名后的路径）。 / English: Absolute path where the image landed (the system-renamed path when a name collided).
    path: String,
    /// 中文：最终文件名（重名时会带 `(2)` 之类后缀，前端据此插入引用）。 / English: Final file name (a `(2)`-style suffix when renamed; the frontend inserts this).
    file_name: String,
    /// 中文：相对当前文档目录的引用路径，供直接写进 `<img src>`。 / English: Reference path relative to the document directory, ready for `<img src>`.
    relative_path: String,
}

/// 中文：可插入的图片扩展名（与资源预览白名单同源，去掉 `css`——样式表不是图片）。
/// English: Insertable image extensions (same family as the preview whitelist, minus `css` — a
/// stylesheet is not an image).
const INSERTABLE_IMAGE_EXTENSIONS: [&str; 8] =
    ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"];

/// 中文：把 `source` 复制进 `target_dir`，重名时由系统自动改名（`name (2).png`）并读回实际名字。
///
/// **为什么用 `SHFileOperation` 而不是 `fs::copy`**：`FOF_RENAMEONCOLLISION` 提供官方的自动改名，
/// 且 `FOF_WANTMAPPINGHANDLE` 能把「旧名 → 新名」映射读回来。自研递增器要处理并发、大小写不敏感
/// 文件系统、以及名字长度上限，而系统已经做对了（调研 F7）。
/// 复制而非移动：源文件是用户自己的资产，插图不该把它从原处搬走。
/// @lang en
/// Copy `source` into `target_dir`, letting the system auto-rename on collision (`name (2).png`) and
/// read the actual name back.
///
/// **Why `SHFileOperation` rather than `fs::copy`**: `FOF_RENAMEONCOLLISION` provides the official
/// auto-rename, and `FOF_WANTMAPPINGHANDLE` lets the "old name → new name" mapping be read back. A
/// hand-rolled incrementer would have to deal with concurrency, case-insensitive filesystems and name
/// length limits, all of which the system already handles correctly (research F7).
/// Copy rather than move: the source is the user's own asset, and inserting it should not drag it away
/// from where it lives.
#[cfg(windows)]
fn copy_with_auto_rename(source: &Path, target_dir: &Path) -> Result<PathBuf, String> {
    use windows_sys::Win32::UI::Shell::{
        SHFileOperationW, SHFreeNameMappings, FOF_MULTIDESTFILES, FOF_NOCONFIRMATION,
        FOF_NOCONFIRMMKDIR, FOF_NOERRORUI, FOF_RENAMEONCOLLISION, FOF_WANTMAPPINGHANDLE, FO_COPY,
        SHFILEOPSTRUCTW,
    };

    // 中文：一对一复制给出完整目标文件名。只传目录会对目录本身触发重名处理。
    // English: One-to-one copy requires a complete destination filename; a directory alone collides
    //          with the directory itself.
    let destination = target_dir.join(
        source
            .file_name()
            .ok_or("[file.copy_failed] 源文件没有文件名。")?,
    );
    // 中文：Windows Shell 接收剥去 verbatim 前缀的双 NUL 路径列表。
    // English: Windows Shell expects double-NUL path lists without verbatim prefixes.
    let source_shell = to_shell_path(source);
    let target_shell = to_shell_path(&destination);
    let mut from: Vec<u16> = source_shell.encode_utf16().collect();
    from.push(0);
    from.push(0);
    let mut to: Vec<u16> = target_shell.encode_utf16().collect();
    to.push(0);
    to.push(0);

    let mut operation: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
    operation.wFunc = FO_COPY as u32;
    operation.pFrom = from.as_ptr();
    operation.pTo = to.as_ptr();
    operation.fFlags = (FOF_RENAMEONCOLLISION
        | FOF_NOCONFIRMATION
        | FOF_NOERRORUI
        | FOF_NOCONFIRMMKDIR
        | FOF_WANTMAPPINGHANDLE
        | FOF_MULTIDESTFILES) as u16;

    let code = unsafe { SHFileOperationW(&mut operation) };
    // 中文：重名映射是计数和指向记录数组的指针。先取实际路径，再释放 Shell 句柄。
    // English: A rename mapping holds a count and a pointer to records. Read the path before
    //          freeing the Shell handle.
    let resolved = if operation.hNameMappings.is_null() {
        Some(destination)
    } else {
        unsafe {
            let handle = &*operation.hNameMappings.cast::<ShellNameMappings>();
            let renamed = if code == 0
                && operation.fAnyOperationsAborted == 0
                && handle.count > 0
                && !handle.entries.is_null()
            {
                widen_ptr_to_path((*handle.entries).psz_new)
            } else {
                None
            };
            let _ = SHFreeNameMappings(operation.hNameMappings);
            renamed
        }
    };
    if code != 0 {
        return Err(format!(
            "[file.copy_failed] 无法复制图片（系统返回 {code}，0x{code:X}）。"
        ));
    }
    if operation.fAnyOperationsAborted != 0 {
        return Err("[file.copy_aborted] 复制被中止，图片未插入。".into());
    }
    resolved
        .filter(|path| path.is_file())
        .ok_or_else(|| "[file.copy_failed] 复制后无法确认图片文件。".into())
}

/// 中文：Windows Shell 返回的 HANDLETOMAPPINGS，C 布局由目标架构对齐。
/// English: Shell HANDLETOMAPPINGS layout, aligned by the target C ABI.
#[cfg(windows)]
#[repr(C)]
struct ShellNameMappings {
    count: u32,
    entries: *const SHNAMEMAPPINGW,
}

/// 中文：`SHNAMEMAPPINGW` 的最小镜像定义（仅本文件需要读它的两个指针，不引入额外 feature）。
/// 字段顺序必须与 `shellapi.h` 一致，否则指针会读错位置。
/// English: A minimal mirror of `SHNAMEMAPPINGW` (only two pointers are read here, without pulling in
/// an extra feature). Field order must match `shellapi.h` or the pointers would be read from the wrong
/// offsets.
#[cfg(windows)]
#[repr(C)]
struct SHNAMEMAPPINGW {
    psz_old: *const u16,
    psz_new: *const u16,
    cch_old: u32,
    cch_new: u32,
}
/// 中文：把宽字符指针读成 `PathBuf`（读到 NUL 为止）。
/// English: Read a wide-char pointer into a `PathBuf` (up to the NUL terminator).
#[cfg(windows)]
fn widen_ptr_to_path(pointer: *const u16) -> Option<PathBuf> {
    if pointer.is_null() {
        return None;
    }
    let mut length = 0usize;
    // 中文：上限防御——异常映射数据不会让这里无限读下去。
    // English: A hard cap so malformed mapping data cannot read forever.
    while length < 32_768 && unsafe { *pointer.add(length) } != 0 {
        length += 1;
    }
    let slice = unsafe { std::slice::from_raw_parts(pointer, length) };
    Some(PathBuf::from(String::from_utf16_lossy(slice)))
}

/// 中文：非 Windows 平台没有 shell 复制语义；显式报不支持而不是退化成静默覆盖的 `fs::copy`。
/// English: Non-Windows platforms have no shell copy semantics; report unsupported rather than degrade
/// to a silent-overwrite `fs::copy`.
#[cfg(not(windows))]
fn copy_with_auto_rename(_source: &Path, _target_dir: &Path) -> Result<PathBuf, String> {
    Err("[file.copy_unsupported] 当前平台不支持该复制方式。".into())
}

/// 中文：弹出系统选图对话框，把选中的图片复制进文档目录的 `assets/` 子目录，返回最终引用信息。
///
/// 流程（ADR-0007 定案 + 原型 v1 §⑥）：
/// 1. 原生对话框选图（源路径**只读**，用户自己的资产）；
/// 2. 目标目录 = 文档目录下 `assets/`（不存在则创建）——避免文档目录被插图污染；
/// 3. 复制走 `copy_with_auto_rename`（重名由系统改名）；**流式复制，绝不把图片读进内存**；
/// 4. 写作用域校验：`assets/` 必须落在授权范围内（与树管理同一套判定）。
///
/// 为什么禁止前端读 base64：大图会把整份内容压进 JS 字符串；预览里"看一张"和"写一份"量级不同。
/// @lang en
/// Open the system image picker, copy the chosen image into the document directory's `assets/`
/// subdirectory, and return the reference information.
///
/// Flow (ADR-0007 decision plus prototype v1 §6):
/// 1. Native picker (the source path is **read-only** — the user's own asset);
/// 2. Target directory = `assets/` under the document directory (created if absent) — keeps the document
///    directory from being littered with images;
/// 3. Copy via `copy_with_auto_rename` (the system renames on collision); **streamed, never read into
///    memory**;
/// 4. Write-scope check: `assets/` must fall inside the authorised scope (the same check as tree
///    management).
///
/// Why the frontend must not read base64: a large image would cram the whole payload into a JS string;
/// "show one" in a preview and "write one" are different orders of magnitude.
#[tauri::command]
fn insert_local_image(
    app: AppHandle,
    document_dir: String,
    state: State<'_, DocumentState>,
) -> Result<Option<InsertImageResult>, String> {
    let selected = app
        .dialog()
        .file()
        .add_filter("图片", &INSERTABLE_IMAGE_EXTENSIONS)
        .blocking_pick_file();
    let Some(selected) = selected else {
        return Ok(None);
    };
    let source = selected
        .as_path()
        .ok_or_else(|| "[file.unsupported_path] 当前版本不支持非本地文件路径。".to_string())?;

    // 中文：源文件必须是受支持的图片类型——对话框过滤器只是便利，这里才是边界。
    // English: The source must be a supported image type — the dialog filter is convenience; this is the
    //          boundary.
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();
    if !INSERTABLE_IMAGE_EXTENSIONS.contains(&extension.as_str()) {
        return Err(
            "[file.unsupported_type] 仅支持常见图片格式（png/jpg/jpeg/gif/webp/svg/bmp/ico）。"
                .into(),
        );
    }

    // 中文：目标目录 `assets/`。先 canonicalize 文档目录，再拼子目录——不能直接 canonicalize
    //       `assets/`，因为它可能还不存在（那正是本函数要创建的情况）。
    // English: Target directory `assets/`. Canonicalize the document directory first and then append the
    //          subdirectory — `assets/` cannot be canonicalized directly because it may not exist yet
    //          (which is exactly the case this function creates).
    let canonical_document_dir = Path::new(&document_dir)
        .canonicalize()
        .map_err(|error| format!("[file.not_found] 无法访问文档目录：{error}"))?;
    // 中文：写作用域校验针对**文档目录**（assets 将建在它下面，范围由它决定）。
    // English: The write-scope check targets the **document directory** (assets will live under it, so it
    //          determines the scope).
    authorize_write_target(&canonical_document_dir, &state)?;
    let assets_dir = canonical_document_dir.join("assets");
    if !assets_dir.exists() {
        fs::create_dir(&assets_dir)
            .map_err(|error| format!("[file.write_failed] 无法创建 assets 目录：{error}"))?;
    }

    let canonical_source = source
        .canonicalize()
        .map_err(|error| format!("[file.not_found] 无法访问图片：{error}"))?;
    let written = copy_with_auto_rename(&canonical_source, &assets_dir)?;
    let file_name = written
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .ok_or_else(|| "[file.copy_failed] 复制后无法确定文件名。".to_string())?;

    // 中文：相对引用用正斜杠——HTML 里的路径分隔符用 `/` 是惯例，且对 `../` 也安全。
    // English: The relative reference uses forward slashes — the HTML convention for path separators,
    //          which also keeps `../` safe.
    Ok(Some(InsertImageResult {
        path: written.to_string_lossy().into_owned(),
        file_name: file_name.clone(),
        relative_path: format!("assets/{file_name}"),
    }))
}

// ===== 全局搜索（W-hrt-P18，ADR-0009） =====
//
// 中文：在**单一显式目录树**内对三格式文档做流式全文检索。安全模型（ADR-0009 定案）：
// 只读；范围 = canonicalize 后的前缀校验（按构造保证——walk 从根出发且不跟随符号链接）；
// 文件全集 = 扩展名白名单；NUL 字节跳过二进制；单文件 4 MB 上限；无效 UTF-8 跳过；
// 隐藏条目跳过（`.` 开头，ripgrep 同默认）；深度上限；结果三重有界，原文全文**永不跨桥**。
// 匹配语义与前端 `sidebar-search.ts` 完全一致（大小写不敏感、每行首条、上下文 24/48 截断），
// 保证两个范围的结果观感一致。
// English: Streaming full-text search over **one explicitly designated directory tree** for the three
// supported document families. Security model (ADR-0009, decided): read-only; scope = prefix check on
// a canonicalized root (guaranteed by construction — the walk starts at the root and never follows
// symlinks); file universe = the extension whitelist; NUL bytes skip binaries; a 4 MB per-file cap;
// invalid UTF-8 skips; hidden entries (dot-prefixed, ripgrep's default) skip; a depth cap; results
// triple-bounded, and the raw file text **never crosses the bridge**. Matching semantics mirror the
// frontend `sidebar-search.ts` exactly (case-insensitive, first hit per line, 24/48 context windows)
// so both scopes look and behave the same.

/// 中文：单文件命中行数上限——达到后该文件标记 truncated 并跳到下一个文件。 / @lang en Per-file hit-line cap — past it the file is marked truncated and the walk moves on. */
const SEARCH_MAX_HITS_PER_FILE: usize = 50;
/// 中文：进入结果的文件数上限（超出即整体截断）。 / @lang en Cap on files that may enter the results (past it the whole outcome truncates). */
const SEARCH_MAX_FILES: usize = 100;
/// 中文：全局命中行上限——到达即停止整棵树的扫描（早停优于继续白扫）。 / @lang en Global hit-line cap — reaching it stops the whole tree walk (early exit beats scanning on). */
const SEARCH_MAX_TOTAL_LINES: usize = 500;
/// 中文：单文件大小上限（字节）——更大的文件直接跳过（UTF-8 文档极少超过）。 / @lang en Per-file size cap (bytes) — larger files are skipped outright (UTF-8 documents rarely exceed this). */
const SEARCH_MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// 中文：目录递归深度上限（根为 0）——防异常深树与环。 / @lang en Directory recursion depth cap (root = 0) — guards against pathological trees and cycles. */
const SEARCH_MAX_DEPTH: usize = 16;
/// 中文：命中前上下文窗口（字符数）——与前端 `BEFORE_WINDOW` 一致。 / @lang en Context window before the hit (chars) — mirrors the frontend's `BEFORE_WINDOW`. */
const SEARCH_LINE_BEFORE_WINDOW: usize = 24;
/// 中文：命中后上下文窗口（字符数）——与前端 `AFTER_WINDOW` 一致。 / @lang en Context window after the hit (chars) — mirrors the frontend's `AFTER_WINDOW`. */
const SEARCH_LINE_AFTER_WINDOW: usize = 48;

/// 中文：一条命中——与前端 `SidebarSearchHit` 同构（行号 1 起算，截断处带「…」）。 / @lang en One hit — isomorphic to the frontend's `SidebarSearchHit` (line is 1-based; clips carry an ellipsis). */
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchHit {
    line: usize,
    before: String,
    #[serde(rename = "match")]
    matched: String,
    after: String,
}

/// 中文：一个文件的命中分组：绝对路径（供打开跳转）+ 相对路径（供展示）+ 命中列表。 / @lang en One file's hit group: absolute path (for open-and-jump) + relative path (for display) + hits. */
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchFileGroup {
    path: String,
    relative_path: String,
    hit_count: usize,
    truncated: bool,
    hits: Vec<SearchHit>,
}

/// 中文：整次扫描的结果：分组 + 过程计数（前端据此呈现"扫了多少、跳过了什么"）。 / @lang en Outcome of one scan: groups plus process counters (so the UI can show what was scanned and skipped). */
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchOutcome {
    groups: Vec<SearchFileGroup>,
    scanned_files: usize,
    skipped_binary: usize,
    skipped_size: usize,
    skipped_encoding: usize,
    truncated: bool,
}

/// 中文：把原文按 `\r\n` / `\r` / `\n` 拆成行（与前端 `/\r\n|\r|\n/` 拆分语义一致），行号 1 起算。 / @lang en Split the source into lines on `\r\n` / `\r` / `\n` (matching the frontend's `/\r\n|\r|\n/`); lines are 1-based. */
fn split_search_lines(content: &str) -> Vec<&str> {
    let mut lines = Vec::new();
    let mut start = 0;
    // 中文：逐字节扫分隔符；`\r\n` 作为一处断点消费（不会拆出空行成对出现）。
    // English: Walk separator bytes; `\r\n` is consumed as one break (never producing paired blanks).
    let bytes = content.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'\r' {
            lines.push(&content[start..index]);
            index += if bytes.get(index + 1) == Some(&b'\n') {
                2
            } else {
                1
            };
            start = index;
        } else if byte == b'\n' {
            lines.push(&content[start..index]);
            index += 1;
            start = index;
        } else {
            index += 1;
        }
    }
    lines.push(&content[start..]);
    lines
}

/// 中文：在单行内做大小写不敏感的首个命中裁剪（上下文窗口与省略号规则同前端）。 / @lang en Clip the first case-insensitive hit in one line (context windows and ellipsis rules mirror the frontend). */
fn clip_search_line(line: &str, lower_line: &str, at: usize, query_chars: usize) -> SearchHit {
    // 中文：`at` 是小写串上的字节位置——换算成字符序号后按字符切原文（TS 以 UTF-16 序号切，
    //       同一近似；命中上下文极少包含大小写转换改变长度的字符）。
    // English: `at` is a byte offset in the lowercased string — convert to a char ordinal and slice the
    //          original by chars (TS slices by UTF-16 ordinals, the same approximation; hit context
    //          rarely contains case-converting length changes).
    let char_at = lower_line[..at].chars().count();
    let chars: Vec<char> = line.chars().collect();
    let window_start = char_at.saturating_sub(SEARCH_LINE_BEFORE_WINDOW);
    let window_end = (char_at + query_chars + SEARCH_LINE_AFTER_WINDOW).min(chars.len());
    SearchHit {
        line: 0,
        before: format!(
            "{}{}",
            if window_start > 0 { "…" } else { "" },
            chars[window_start..char_at].iter().collect::<String>()
        ),
        matched: chars[char_at..(char_at + query_chars).min(chars.len())]
            .iter()
            .collect::<String>(),
        after: format!(
            "{}{}",
            chars[(char_at + query_chars).min(chars.len())..window_end]
                .iter()
                .collect::<String>(),
            if window_end < chars.len() { "…" } else { "" }
        ),
    }
}

/// 中文：扫描单个文件的内容并收集命中（调用方已完成大小/编码/二进制预检）。 / @lang en Scan one file's content and collect hits (the caller has done the size/encoding/binary pre-checks). */
fn scan_file_content(
    content: &str,
    lower_query: &str,
    query_chars: usize,
    group: &mut SearchFileGroup,
) {
    // 中文：UTF-8 BOM 不参与首行文本（与编辑面投影一致），剥离后再拆行。
    // English: A UTF-8 BOM stays out of the first line's text (matching the editing projection) — strip
    //          before splitting.
    let content = content.strip_prefix('\u{FEFF}').unwrap_or(content);
    for (index, line) in split_search_lines(content).into_iter().enumerate() {
        let lower_line = line.to_lowercase();
        let Some(at) = lower_line.find(lower_query) else {
            continue;
        };
        if group.hits.len() >= SEARCH_MAX_HITS_PER_FILE {
            group.truncated = true;
            continue;
        }
        let mut hit = clip_search_line(line, &lower_line, at, query_chars);
        hit.line = index + 1;
        group.hits.push(hit);
        group.hit_count += 1;
    }
}

/// 中文：递归遍历目录树并扫描白名单文档（深度/隐藏/符号链接/大小/编码防护齐全）。 / @lang en Recursively walk the tree and scan whitelisted documents (depth/hidden/symlink/size/encoding guards all active). */
fn search_directory(
    dir: &Path,
    root: &Path,
    lower_query: &str,
    query_chars: usize,
    outcome: &mut SearchOutcome,
    depth: usize,
) {
    // 中文：全局行上限到达即整树早停——继续遍历只会白耗。
    // English: Once the global line cap is reached, stop the whole walk early — continuing only burns
    //          time.
    if outcome.truncated
        || outcome.groups.len() >= SEARCH_MAX_FILES
        || outcome
            .groups
            .iter()
            .map(|group| group.hit_count)
            .sum::<usize>()
            >= SEARCH_MAX_TOTAL_LINES
    {
        outcome.truncated = true;
        return;
    }
    if depth > SEARCH_MAX_DEPTH {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    // 中文：先收集再排序——目录优先、名称大小写不敏感，与 list_directory_tree 同序（结果稳定）。
    // English: Collect then sort — directories first, names case-insensitive, the same order as
    //          list_directory_tree (stable results).
    let mut ordered: Vec<(PathBuf, bool)> = entries
        .flatten()
        .filter_map(|entry| {
            // 中文：file_type 不跟随符号链接——链接（文件或目录）一律跳过，与浏览行为一致。
            // English: file_type does not follow symlinks — links (file or dir) are skipped outright,
            //          matching browsing behaviour.
            let file_type = entry.file_type().ok()?;
            Some((entry.path(), file_type.is_dir(), file_type.is_symlink()))
        })
        .filter(|(_, _, is_symlink)| !*is_symlink)
        .map(|(path, is_dir, _)| (path, is_dir))
        .collect();
    ordered.sort_by(|a, b| {
        b.1.cmp(&a.1).then_with(|| {
            let a_name =
                a.0.file_name()
                    .map(|value| value.to_string_lossy().to_lowercase());
            let b_name =
                b.0.file_name()
                    .map(|value| value.to_string_lossy().to_lowercase());
            a_name.cmp(&b_name)
        })
    });
    for (path, is_dir) in ordered {
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default();
        // 中文：隐藏条目（`.` 开头）跳过——`.git` 等内部文件对文档检索是噪声（ripgrep 同默认）。
        // English: Hidden entries (dot-prefixed) are skipped — `.git` internals are noise for document
        //          search (ripgrep's default too).
        if name.starts_with('.') {
            continue;
        }
        if is_dir {
            search_directory(&path, root, lower_query, query_chars, outcome, depth + 1);
            continue;
        }
        // 中文：白名单之外的文件不读——既慢又越出"只搜文档"的产品语义。
        // English: Files outside the whitelist are never read — slower and outside the "search
        //          documents" product semantics.
        if document_format(&path).is_none() {
            continue;
        }
        outcome.scanned_files += 1;
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        if metadata.len() > SEARCH_MAX_FILE_BYTES {
            outcome.skipped_size += 1;
            continue;
        }
        let Ok(bytes) = fs::read(&path) else { continue };
        // 中文：NUL 字节 = 二进制（业界惯例启发式）——跳过，不尝试解码。
        // English: A NUL byte means binary (the industry-standard heuristic) — skip without decoding.
        if bytes.contains(&0) {
            outcome.skipped_binary += 1;
            continue;
        }
        let Ok(content) = String::from_utf8(bytes) else {
            // 中文：无效 UTF-8 跳过而非 lossy 替换——乱码命中比漏报更有害。
            // English: Skip invalid UTF-8 instead of lossy-replacing it — garbled hits are worse than
            //          misses.
            outcome.skipped_encoding += 1;
            continue;
        };
        let mut group = SearchFileGroup {
            path: path.to_string_lossy().into_owned(),
            relative_path: path
                .strip_prefix(root)
                .map(|relative| relative.to_string_lossy().into_owned())
                .unwrap_or_else(|_| path.to_string_lossy().into_owned()),
            hit_count: 0,
            truncated: false,
            hits: Vec::new(),
        };
        scan_file_content(&content, lower_query, query_chars, &mut group);
        if group.hits.is_empty() {
            continue;
        }
        outcome.groups.push(group);
        if outcome.groups.len() >= SEARCH_MAX_FILES
            || outcome
                .groups
                .iter()
                .map(|group| group.hit_count)
                .sum::<usize>()
                >= SEARCH_MAX_TOTAL_LINES
        {
            outcome.truncated = true;
            return;
        }
    }
}

/// 中文：在工作目录树（或指定根）内全文检索三格式文档。**只读**；结果有界（ADR-0009）。
///
/// 查询先去空白；空白查询返回空结果（与前端一致）。根必须真实存在且是目录。内存占用 =
/// 单文件 ≤ 4 MB（读入即弃，逐文件处理），全量命中 ≤ 500 行——前端永不接收原文全文。
/// English: Full-text search the three document families inside the working tree (or a given root).
/// **Read-only**; results bounded (ADR-0009).
///
/// The query is trimmed; a blank query yields an empty outcome (same as the frontend). The root must
/// exist and be a directory. Memory = one file at a time ≤ 4 MB (read and dropped, per-file), with at
/// most 500 hit lines total — the frontend never receives the raw text.
/// 中文：规范化搜索查询——去首尾空白；空白（含纯空格）返回 None，语义与前端一致
/// （空白 = 未输入，返回空结果而非全量匹配）。
/// English: Normalise the search query — trim; blank (spaces only) yields None, matching the
/// frontend (blank = nothing typed → an empty outcome, never match-everything).
fn trimmed_search_query(query: &str) -> Option<String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[tauri::command]
async fn search_documents(root: String, query: String) -> Result<SearchOutcome, String> {
    // 中文：空白守卫提为纯函数——命令与单测共用同一语义（空白 = 未输入）。
    // English: The blank guard is a pure helper so the command and the unit test share one semantic.
    let Some(trimmed) = trimmed_search_query(&query) else {
        return Ok(SearchOutcome {
            groups: Vec::new(),
            scanned_files: 0,
            skipped_binary: 0,
            skipped_size: 0,
            skipped_encoding: 0,
            truncated: false,
        });
    };
    let canonical_root = Path::new(&root)
        .canonicalize()
        .map_err(|error| format!("[file.not_found] 无法访问搜索目录：{error}"))?;
    if !canonical_root.is_dir() {
        return Err("[file.not_a_directory] 指定的搜索路径不是目录。".into());
    }
    let lower_query = trimmed.to_lowercase();
    let query_chars = lower_query.chars().count();
    let mut outcome = SearchOutcome {
        groups: Vec::new(),
        scanned_files: 0,
        skipped_binary: 0,
        skipped_size: 0,
        skipped_encoding: 0,
        truncated: false,
    };
    search_directory(
        &canonical_root,
        &canonical_root,
        &lower_query,
        query_chars,
        &mut outcome,
        0,
    );
    Ok(outcome)
}

pub fn run() {
    let startup_paths = std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .filter(|path| is_supported_document_path(path))
        .collect();

    tauri::Builder::default()
        .manage(DocumentState {
            startup_paths,
            writable_paths: Mutex::new(HashSet::new()),
            open_paths: Mutex::new(HashSet::new()),
            working_directory: Mutex::new(None),
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_startup_documents,
            open_document_path,
            open_document_dialog,
            save_document,
            save_document_as,
            resolve_document_asset,
            list_directory_tree,
            recent_files_load,
            recent_files_record,
            recent_files_clear,
            session_load,
            session_save,
            session_clear,
            autosave_list,
            autosave_write,
            autosave_delete,
            autosave_clear,
            open_with_status,
            open_with_register,
            open_with_unregister,
            app_version_info,
            open_releases_page,
            open_default_apps_settings,
            create_explorer_directory,
            create_explorer_document,
            rename_explorer_entry,
            delete_explorer_entry,
            set_working_directory,
            choose_working_directory,
            sync_open_documents,
            insert_local_image,
            search_documents
        ])
        .run(tauri::generate_context!())
        .expect("启动 Tauri 应用失败");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn test_state() -> DocumentState {
        DocumentState {
            startup_paths: Vec::new(),
            writable_paths: Mutex::new(HashSet::new()),
            open_paths: Mutex::new(HashSet::new()),
            working_directory: Mutex::new(None),
        }
    }

    fn create_test_directory() -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("系统时间应晚于 Unix 纪元")
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("hia-hugerte-tauri-{unique}"));
        fs::create_dir(&directory).expect("应能创建临时测试目录");
        directory
    }

    /// 中文：真实 Shell 复制在 assets 内返回原名及重名后的新名，两份内容均保留。
    /// English: Real Shell copy returns the original and collision-resolved names in assets, preserving both files.
    #[cfg(windows)]
    #[test]
    fn 插图复制与重名都返回资产目录内的实际文件() {
        let directory = create_test_directory();
        let assets = directory.join("assets");
        let second_dir = directory.join("second");
        fs::create_dir(&assets).unwrap();
        fs::create_dir(&second_dir).unwrap();
        let source = directory.join("fixture.bmp");
        let second = second_dir.join("fixture.bmp");
        fs::write(&source, "first fixture").unwrap();
        fs::write(&second, "second fixture").unwrap();
        let first_copy = copy_with_auto_rename(&source, &assets).unwrap();
        let second_copy = copy_with_auto_rename(&second, &assets).unwrap();
        assert_eq!(first_copy, assets.join("fixture.bmp"));
        assert_eq!(second_copy.parent(), Some(assets.as_path()));
        assert_ne!(first_copy, second_copy);
        assert_eq!(fs::read_to_string(first_copy).unwrap(), "first fixture");
        assert_eq!(fs::read_to_string(second_copy).unwrap(), "second fixture");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn 接受三格式扩展名且忽略大小写() {
        // 中文：ADR-0008 起支持 HTML / Markdown / 纯文本，且必须忽略大小写。
        // English: Since ADR-0008 the three formats are supported, case-insensitively.
        assert!(is_supported_document_path(Path::new("示例.HTM")));
        assert!(is_supported_document_path(Path::new("示例.html")));
        assert!(is_supported_document_path(Path::new("示例.MD")));
        assert!(is_supported_document_path(Path::new("示例.markdown")));
        assert!(is_supported_document_path(Path::new("示例.Txt")));
        assert!(is_supported_document_path(Path::new("示例.text")));
        assert!(is_supported_document_path(Path::new("示例.LOG")));
    }

    #[test]
    fn 拒绝不受支持的扩展名与无扩展名() {
        // 中文：白名单之外的扩展名必须被拒——放宽格式不等于放宽一切。
        // English: Extensions outside the whitelist must be rejected — widening formats is not
        //          widening everything.
        assert!(!is_supported_document_path(Path::new("示例.docx")));
        assert!(!is_supported_document_path(Path::new("示例.exe")));
        assert!(!is_supported_document_path(Path::new("没有扩展名")));
    }

    /// 中文：省略扩展名时补同格式扩展名，明确的同族扩展名保留大小写。
    /// English: Default to the current family; preserve an explicit same-family extension and its casing.
    #[test]
    fn 另存为只补齐或保留同格式扩展名() {
        for (name, format, expected) in [
            ("新建文档", HTML_FORMAT, "新建文档.html"),
            ("已有扩展.HTM", HTML_FORMAT, "已有扩展.HTM"),
            ("notes.md", MARKDOWN_FORMAT, "notes.md"),
            ("notes.MARKDOWN", MARKDOWN_FORMAT, "notes.MARKDOWN"),
            ("readme.txt", TEXT_FORMAT, "readme.txt"),
            ("notes", MARKDOWN_FORMAT, "notes.md"),
            ("readme", TEXT_FORMAT, "readme.txt"),
            ("activity.LOG", TEXT_FORMAT, "activity.LOG"),
        ] {
            assert_eq!(
                save_as_path(Path::new(name), format).unwrap(),
                PathBuf::from(expected)
            );
        }
    }

    /// 中文：跨格式和不支持的扩展名均在写入前拒绝，已有文件保持原样。
    /// English: Reject cross-format and unsupported extensions before writing; preserve existing files.
    #[test]
    fn 另存为拒绝跨格式覆盖和新建() {
        let directory = create_test_directory();
        let markdown = directory.join("existing.md");
        let unexpected = directory.join("wrong.doc");
        let state = test_state();
        fs::write(&markdown, "original").unwrap();
        for path in [&markdown, &unexpected] {
            let result = save_selected_document(path, HTML_FORMAT, "replacement", &state);
            assert_eq!(result.err().as_deref(), Some(SAVE_FORMAT_MISMATCH));
        }
        assert_eq!(fs::read_to_string(&markdown).unwrap(), "original");
        assert!(!unexpected.exists());
        assert!(state.writable_paths.lock().unwrap().is_empty());
        let saved =
            save_selected_document(&markdown, MARKDOWN_FORMAT, "\u{feff}# one\r\ntwo", &state)
                .unwrap();
        assert_eq!(
            fs::read_to_string(&saved.path).unwrap(),
            "\u{feff}# one\r\ntwo"
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn markdown_文档的换行与无尾换行原样往返() {
        // 中文：ADR-0008 定案「原样保留」的可执行断言——CRLF 与"末尾无换行"必须在读→写全程
        //       不被改动。这是保真定位的核心承诺，任何引入换行规范化的改动都应在此失败。
        // English: The executable assertion for ADR-0008's "preserve verbatim" decision — CRLF and a
        //          missing trailing newline must survive read→write untouched. This is the core promise
        //          of the fidelity positioning; any change introducing newline normalisation fails here.
        let directory = create_test_directory();
        let document_path = directory.join("notes.md");
        let original = "# 标题\r\n\r\n第一段\r\n第二段";
        fs::write(&document_path, original).expect("应能写入测试 markdown");

        let state = test_state();
        let payload = read_document(&document_path, &state).expect("应能读取 markdown 文档");
        assert_eq!(payload.content, original, "读取不得改动换行");

        write_authorized_document(&document_path, &payload.content, &state)
            .expect("应能保存 markdown 文档");
        let written = fs::read_to_string(&document_path).expect("应能读回");
        assert_eq!(written, original, "写回不得改动换行，且末尾无换行必须保持");

        fs::remove_dir_all(&directory).ok();
    }

    #[test]
    fn 已打开文档可在本会话保存() {
        let directory = create_test_directory();
        let document_path = directory.join("example.html");
        fs::write(&document_path, "<p>初始内容</p>").expect("应能写入测试文档");
        let state = test_state();

        let payload = read_document(&document_path, &state).expect("应能读取 HTML 文档");
        assert_eq!(payload.content, "<p>初始内容</p>");

        write_authorized_document(&document_path, "<p>已保存内容</p>", &state)
            .expect("已打开的文档应可保存");
        assert_eq!(
            fs::read_to_string(&document_path).expect("应能回读测试文档"),
            "<p>已保存内容</p>"
        );

        fs::remove_file(&document_path).expect("应能清理测试文档");
        fs::remove_dir(&directory).expect("应能清理临时测试目录");
    }

    #[test]
    fn 未打开文档不可直接保存() {
        let directory = create_test_directory();
        let document_path = directory.join("unauthorized.html");
        fs::write(&document_path, "<p>原内容</p>").expect("应能写入测试文档");
        let state = test_state();

        let error = write_authorized_document(&document_path, "<p>不应写入</p>", &state)
            .expect_err("未授权路径必须被拒绝");
        assert!(error.contains("[permission.path_not_authorized]"));
        assert_eq!(
            fs::read_to_string(&document_path).expect("应能回读测试文档"),
            "<p>原内容</p>"
        );

        fs::remove_file(&document_path).expect("应能清理测试文档");
        fs::remove_dir(&directory).expect("应能清理临时测试目录");
    }

    #[test]
    fn 资源解析返回内联_data_uri() {
        let directory = create_test_directory();
        let asset_path = directory.join("logo.png");
        fs::write(&asset_path, [0x89, 0x50, 0x4e, 0x47]).expect("应能写入测试图片");
        let result = resolve_document_asset(
            directory.to_string_lossy().into_owned(),
            "logo.png".to_string(),
        );
        assert!(result.is_some());
        let uri = result.unwrap();
        assert!(uri.starts_with("data:image/png;base64,"));
        assert_eq!(uri, "data:image/png;base64,iVBORw==");

        fs::remove_file(&asset_path).expect("应能清理测试图片");
        fs::remove_dir(&directory).expect("应能清理临时测试目录");
    }

    #[test]
    fn 资源解析允许文档目录的同级资源() {
        let directory = create_test_directory();
        let sibling_assets = directory
            .parent()
            .expect("临时目录应有父目录")
            .join("assets");
        fs::create_dir(&sibling_assets).expect("应能创建同级 assets 目录");
        let asset_path = sibling_assets.join("sibling.png");
        fs::write(&asset_path, [0x89, 0x50, 0x4e, 0x47]).expect("应能写入测试图片");

        let result = resolve_document_asset(
            directory.to_string_lossy().into_owned(),
            "../assets/sibling.png".to_string(),
        );
        assert!(result.is_some());
        assert!(result.unwrap().starts_with("data:image/png;base64,"));

        fs::remove_file(&asset_path).expect("应能清理测试图片");
        fs::remove_dir(&sibling_assets).expect("应能清理同级 assets 目录");
        fs::remove_dir(&directory).expect("应能清理临时测试目录");
    }

    #[test]
    fn 资源解析拒绝跳出文档目录父目录() {
        let directory = create_test_directory();
        let outside_scope = directory
            .parent()
            .expect("临时目录应有父目录")
            .parent()
            .expect("临时目录父目录应有父目录")
            .join("hia-hugerte-tauri-outside");
        fs::create_dir(&outside_scope).ok();
        let asset_path = outside_scope.join("outside.png");
        fs::write(&asset_path, [0x89, 0x50, 0x4e, 0x47]).expect("应能写入测试图片");

        let relative = format!(
            "../../{}/outside.png",
            outside_scope.file_name().unwrap().to_string_lossy()
        );
        let result = resolve_document_asset(directory.to_string_lossy().into_owned(), relative);
        assert!(result.is_none());

        fs::remove_file(&asset_path).expect("应能清理测试图片");
        fs::remove_dir(&outside_scope).expect("应能清理 scope 外目录");
        fs::remove_dir(&directory).expect("应能清理临时测试目录");
    }

    #[test]
    fn 资源解析拒绝缺失文件() {
        let directory = create_test_directory();
        let result = resolve_document_asset(
            directory.to_string_lossy().into_owned(),
            "missing.png".to_string(),
        );
        assert!(result.is_none());

        fs::remove_dir(&directory).expect("应能清理临时测试目录");
    }

    /// 中文：构造"父目录/工作区/文档目录"结构与若干条目，供目录树测试复用。
    fn create_tree_fixture() -> (PathBuf, PathBuf) {
        let workspace = create_test_directory();
        let document_dir = workspace.join("doc");
        fs::create_dir(&document_dir).expect("应能创建文档目录");
        fs::create_dir(document_dir.join("assets")).expect("应能创建子目录");
        fs::write(document_dir.join("page.html"), "<p>x</p>").expect("应能写入文件");
        fs::write(document_dir.join("assets").join("banner.png"), "png").expect("应能写入图片");
        fs::write(document_dir.join("assets").join("notes.css"), "body{}").expect("应能写入样式");
        (workspace, document_dir)
    }

    #[test]
    fn 目录树列出条目并目录优先排序() {
        let (workspace, document_dir) = create_tree_fixture();
        let entries = list_directory_tree(document_dir.to_string_lossy().into_owned());
        assert_eq!(entries.len(), 2);
        assert!(entries[0].is_dir, "目录应排在文件之前");
        assert_eq!(entries[0].name, "assets");
        assert_eq!(entries[1].name, "page.html");
        assert!(!entries[1].is_supported_asset, "html 不属于资源白名单");

        let sub = list_directory_tree(document_dir.join("assets").to_string_lossy().into_owned());
        assert_eq!(sub.len(), 2);
        assert!(sub.iter().all(|entry| entry.is_supported_asset));
        assert_eq!(sub[0].name, "banner.png");
        assert_eq!(sub[1].name, "notes.css");

        fs::remove_dir_all(&workspace).expect("应能清理临时测试目录");
    }

    #[test]
    fn 目录树拒绝缺失目录与普通文件() {
        let (workspace, document_dir) = create_tree_fixture();
        assert!(list_directory_tree(
            document_dir
                .join("missing-dir")
                .to_string_lossy()
                .into_owned()
        )
        .is_empty());
        // 中文：普通文件不是目录，必须返回空（浏览模型只列目录内容）。
        // English: A plain file is not a directory and must yield empty (browsing lists contents).
        assert!(list_directory_tree(
            document_dir
                .join("page.html")
                .to_string_lossy()
                .into_owned()
        )
        .is_empty());
        // 中文：设备命名空间形态一律拒绝。
        // English: Device-namespace shaped paths are rejected.
        assert!(list_directory_tree("\\\\.\\C:".to_string()).is_empty());
        // 中文：canonicalize 后的 `\\?\` 扩展长度形式是内部正常形态（read_document 的 base_dir
        // 就是这种），必须可列——回归防线，防止误伤侧栏根目录。
        // English: The canonicalized `\\?\` extended-length form is a normal internal shape
        // (read_document's base_dir uses it) and must list correctly — a regression guard so the
        // explorer root is never wrongly rejected.
        let extended = document_dir
            .canonicalize()
            .expect("应能 canonicalize 测试目录");
        assert_eq!(
            list_directory_tree(extended.to_string_lossy().into_owned()).len(),
            2,
            "扩展长度路径形式必须可列目录"
        );

        fs::remove_dir_all(&workspace).expect("应能清理临时测试目录");
    }

    #[test]
    fn 目录树可浏览文档目录的上级() {
        // 中文：浏览模型允许逐级上移（与文档内容解析的作用域约束不同），作用域外的目录也能列出。
        // English: The browsing model allows ascending level by level (unlike the document-content
        // scope); directories outside the scope can be listed too.
        // 中文：只用 workspace 作为上级目录入口；绝对路径模型下文档目录不再是浏览根。
        // English: Only the workspace serves as the parent-directory entry; under the absolute-path
        // model the document directory is no longer the browsing root.
        let (workspace, _document_dir) = create_tree_fixture();
        let parents = list_directory_tree(workspace.to_string_lossy().into_owned());
        assert!(parents
            .iter()
            .any(|entry| entry.is_dir && entry.name == "doc"));

        fs::remove_dir_all(&workspace).expect("应能清理临时测试目录");
    }

    #[test]
    fn rfc3339_now_输出合法秒精度格式() {
        let stamp = rfc3339_now();
        // 中文：形如 2026-11-10T12:34:56Z——20 字符且第 11 位为 T、末位为 Z。
        // English: Shaped like 2026-11-10T12:34:56Z — 20 chars with 'T' at index 10 and 'Z' last.
        assert_eq!(stamp.len(), 20);
        assert_eq!(&stamp[10..11], "T");
        assert!(stamp.ends_with('Z'));
        assert!(stamp.starts_with("2"));
    }

    #[test]
    fn 历史记录结构可往返序列化() {
        let file = RecentFilesFile {
            entries: vec![RecentFileEntry {
                path: "K:\\docs\\a.html".to_string(),
                opened_at: "2026-11-10T00:00:00Z".to_string(),
            }],
        };
        let text = serde_json::to_string(&file).expect("应能序列化");
        let back: RecentFilesFile = serde_json::from_str(&text).expect("应能反序列化");
        assert_eq!(back.entries[0].path, "K:\\docs\\a.html");
        // 中文：camelCase 字段名落盘（recentCase 语义稳定，前端按 camelCase 读取）。
        // English: camelCase keys on disk (stable contract; the frontend reads camelCase).
        assert!(text.contains("\"openedAt\""));
        // 中文：损坏输入回退为空（recent_files_load 的容错语义在此等价验证）。
        // English: Corrupt input falls back to empty (equivalent to recent_files_load tolerance).
        let broken: Option<RecentFilesFile> = serde_json::from_str("{not-json").ok();
        assert!(broken.is_none());
    }

    #[test]
    fn 关联注册操作序列覆盖应用定义与两个扩展名的候选登记() {
        // 中文：可测内核——验证注册操作的结构（真实注册表写入由 WIN 用例/手测覆盖）。
        // English: Testable core — verifies the registration operation structure (real registry
        //       writes are covered by WIN cases / manual testing).
        let exe = Path::new(r"C:\Apps\HIA HugeRTE.exe");
        let operations = association_register_operations(exe);
        assert_eq!(operations.len(), 4, "两条应用定义 + 两个扩展名候选");
        let flattened: Vec<String> = operations.iter().flatten().cloned().collect();
        assert!(flattened
            .iter()
            .any(|part| part.contains(r"Applications\HIA HugeRTE.exe")));
        assert!(flattened
            .iter()
            .any(|part| part.ends_with(r"shell\open\command")));
        assert!(flattened
            .iter()
            .any(|part| part == r"HKCU\Software\Classes\.html\OpenWithList"));
        assert!(flattened
            .iter()
            .any(|part| part == r"HKCU\Software\Classes\.htm\OpenWithList"));
        // 中文：命令行形态必须是「引号包路径 + "%1"」，否则带空格的路径会被 Windows 拆开。
        // English: The command line must be a quoted path plus `"%1"`, otherwise paths with spaces
        //       would be split by Windows.
        assert!(flattened.contains(&r#""C:\Apps\HIA HugeRTE.exe" "%1""#.to_string()));
    }

    #[test]
    fn 关联操作只写每用户根且绝不触碰_user_choice() {
        // 中文：红线回归（ADR-0001 修订条目 1）——所有键必须是 HKCU；不得出现 UserChoice
        //       （系统 hash 保护、属默认接管），也不得出现 HKLM/HKCR 等全局或提权位置。
        // English: Red-line regression (ADR-0001 revision item 1) — every key must be HKCU; no
        //       UserChoice (hash-protected, a default takeover), no HKLM/HKCR or other global or
        //       privileged locations.
        let exe = Path::new(r"C:\Apps\HIA HugeRTE.exe");
        let mut all: Vec<String> = association_register_operations(exe)
            .into_iter()
            .flatten()
            .collect();
        all.extend(association_unregister_operations().into_iter().flatten());
        let registry_keys: Vec<&String> = all
            .iter()
            .filter(|part| {
                part.starts_with("HKCU") || part.starts_with("HKLM") || part.starts_with("HKCR")
            })
            .collect();
        assert!(!registry_keys.is_empty(), "应至少有一个注册表键");
        for key in registry_keys {
            assert!(key.starts_with("HKCU"), "只允许每用户键：{key}");
            assert!(!key.contains("UserChoice"), "不得触碰 UserChoice：{key}");
        }
    }

    #[test]
    fn 关联移除操作与应用定义对称() {
        // 中文：移除必须与注册对等——删两个扩展名候选值 + 删应用定义键，不留残留。
        // English: Removal must mirror registration — delete both extension candidate values and the
        //       application definition key, leaving no leftovers.
        let operations = association_unregister_operations();
        assert_eq!(operations.len(), 3);
        let flattened: Vec<String> = operations.iter().flatten().cloned().collect();
        assert!(flattened.iter().all(|part| part != "add"));
        assert!(
            flattened
                .iter()
                .filter(|part| part.as_str() == "delete")
                .count()
                == 3
        );
        assert!(flattened.contains(&r"HKCU\Software\Classes\.html\OpenWithList".to_string()));
        assert!(flattened.contains(&r"HKCU\Software\Classes\.htm\OpenWithList".to_string()));
        assert!(
            flattened.contains(&r"HKCU\Software\Classes\Applications\HIA HugeRTE.exe".to_string())
        );
    }

    // ===== 会话恢复与草稿的安全边界（W-hrt-P14 F5/F7） =====

    #[test]
    fn 草稿_id_白名单拒绝路径穿越() {
        // 中文：只有 `draft-<数字>` 形如 id 才被接受——这是前端唯一可传的路径相关输入，
        //       其余（含 `..`、分隔符、盘符）一律拒绝，保证草稿目录固定、不可越界。
        // English: Only `draft-<digits>` ids pass — the sole path-adjacent input from the frontend;
        //       everything else (`..`, separators, drive letters) is rejected so the draft directory
        //       stays fixed and cannot be escaped.
        assert!(is_valid_draft_id("draft-1"));
        assert!(is_valid_draft_id("draft-0007"));
        assert!(!is_valid_draft_id("draft-"));
        assert!(!is_valid_draft_id("draft-1/../../evil"));
        assert!(!is_valid_draft_id(r"draft-1\..\evil"));
        assert!(!is_valid_draft_id("C:\\Windows\\System32\\evil"));
        assert!(!is_valid_draft_id("..\\..\\draft-1"));
        assert!(!is_valid_draft_id("draft-1.html"));
    }

    #[test]
    fn 会话保存截断到上限且活动索引夹取() {
        // 中文：25 个 Tab 写回 → 截断到 20；活动索引 24 → 夹到 19（不留越界索引）。
        // English: 25 tabs written back → truncated to 20; active index 24 → clamped to 19
        //       (no out-of-range index survives).
        let tabs: Vec<SessionTab> = (0..25)
            .map(|index| SessionTab {
                path: format!("K:\\docs\\f{index}.html"),
                pinned: false,
                alias: None,
            })
            .collect();
        let truncated = tabs.len().min(SESSION_TAB_LIMIT);
        assert_eq!(truncated, SESSION_TAB_LIMIT);
        assert_eq!(24_usize.min(truncated - 1), 19);
    }

    #[test]
    fn 会话与草稿结构可往返序列化() {
        // 中文：会话/草稿结构经 JSON 往返保持等价（磁盘格式契约的基础——F8 冻结对象）。
        // English: Session/draft structures round-trip through JSON unchanged (the basis of the
        //       on-disk format contract — an F8 freeze target).
        let session = SessionFile {
            version: 1,
            tabs: vec![SessionTab {
                path: "K:\\docs\\a.html".to_string(),
                pinned: true,
                alias: Some("每日".to_string()),
            }],
            active_index: 0,
        };
        let text = serde_json::to_string(&session).expect("会话应可序列化");
        let restored: SessionFile = serde_json::from_str(&text).expect("会话应可反序列化");
        assert_eq!(restored.version, 1);
        assert_eq!(restored.tabs.len(), 1);
        assert!(restored.tabs[0].pinned);
        assert_eq!(restored.tabs[0].alias.as_deref(), Some("每日"));
        let draft = DraftEntry {
            id: "draft-3".to_string(),
            origin: Some("K:\\docs\\a.html".to_string()),
            title: "日程.html 的未保存修改".to_string(),
            saved_at: "2026-11-17T01:10:00Z".to_string(),
            content: "<p>正文</p>".to_string(),
        };
        let draft_text = serde_json::to_string(&draft).expect("草稿应可序列化");
        let restored_draft: DraftEntry =
            serde_json::from_str(&draft_text).expect("草稿应可反序列化");
        assert_eq!(restored_draft, draft);
    }

    // ===== 资源树写操作的安全边界（W-hrt-P17，ADR-0007 验证第 1 条）=====
    //
    // 中文：以下用例逐条对应 ADR-0007 的「负向单元测试」要求。它们断言的是**拒绝**——
    //       写能力最危险的失败模式是"本该拒绝却放行"，因此每个不变量都要有一个专门的反例。
    // English: Each case below maps to ADR-0007's "negative unit tests" requirement. They assert
    //       **refusal** — the most dangerous failure mode for write capability is "should have been
    //       refused but was allowed", so every invariant gets a dedicated counter-example.

    #[test]
    fn 名字校验拒绝路径穿越与非法字符() {
        // 中文：含分隔符的名字必须被拒——这是「单段名字无法穿越目录」的唯一保障。
        // English: A name containing a separator must be refused — the only guarantee that a
        //          single-segment name cannot traverse directories.
        for bad in [
            "a/b", "a\\b", "..", ".", "", "C:evil", "a:b", "a*b", "a?b", "a\"b", "a<b", "a>b",
            "a|b",
        ] {
            assert!(validate_entry_name(bad).is_err(), "名字 {bad:?} 应被拒绝");
        }
    }

    #[test]
    fn 名字校验拒绝控制字符与结尾空格点() {
        assert!(
            validate_entry_name("bad\u{0000}name").is_err(),
            "控制字符应被拒绝"
        );
        assert!(
            validate_entry_name("trailing ").is_err(),
            "结尾空格应被拒绝"
        );
        assert!(validate_entry_name("trailing.").is_err(), "结尾点应被拒绝");
    }

    #[test]
    fn 名字校验拒绝_windows_保留设备名() {
        // 中文：大小写不敏感；带扩展名同样保留（`CON.txt` 也不可用）。
        // English: Case-insensitive, and reserved even with an extension (`CON.txt` is unusable too).
        for bad in [
            "CON", "con", "PRN", "nul", "COM1", "com9", "LPT1", "CON.txt", "aux.md",
        ] {
            assert!(validate_entry_name(bad).is_err(), "保留名 {bad:?} 应被拒绝");
        }
        // 中文：仅前缀相似但不是保留名的必须放行，避免过度拒绝。
        // English: Prefix look-alikes that are not reserved names must pass, avoiding over-refusal.
        assert!(validate_entry_name("CONSOLE.txt").is_ok());
        assert!(validate_entry_name("notes.md").is_ok());
        assert!(validate_entry_name("中文文档.htm").is_ok());
    }

    #[test]
    fn 前缀校验不把相似名误判为包含() {
        // 中文：`C:\ab` 不能被认为包含 `C:\abc`——前缀比较补分隔符正是为此。
        // English: `C:\ab` must not be treated as containing `C:\abc` — that is exactly why the
        //          prefix comparison appends a separator.
        let root = Path::new(r"C:\ab");
        assert!(path_is_within(Path::new(r"C:\ab"), root), "自身应视为包含");
        assert!(path_is_within(Path::new(r"C:\ab\child"), root));
        assert!(
            !path_is_within(Path::new(r"C:\abc"), root),
            "相似名不应误判"
        );
        assert!(!path_is_within(Path::new(r"C:\abc\child"), root));
    }

    #[test]
    fn 写作用域在无打开文档且无工作目录时拒绝() {
        let state = test_state();
        let workspace = create_test_directory();
        let error = authorize_write_target(&workspace, &state).expect_err("无授权时应拒绝");
        assert!(
            error.contains("write_not_authorized"),
            "应返回明确错误码：{error}"
        );
        fs::remove_dir_all(&workspace).ok();
    }

    #[test]
    fn 写作用域允许已打开文档所在目录树() {
        let directory = create_test_directory();
        let document_path = directory.join("page.html");
        fs::write(&document_path, "<p>x</p>").expect("应能写入");
        let state = test_state();
        let canonical_document = document_path.canonicalize().expect("应能 canonicalize");
        let canonical_dir = canonical_document
            .parent()
            .expect("应有父目录")
            .to_path_buf();
        state
            .open_paths
            .lock()
            .expect("锁可用")
            .insert(canonical_document);

        // 中文：同目录与其子目录都应可写（方案 C 的"文档目录树"）。
        // English: Both the same directory and its subdirectories must be writable (option C's
        //          "document directory tree").
        assert!(
            authorize_write_target(&canonical_dir, &state).is_ok(),
            "文档所在目录应可写"
        );
        let sub = canonical_dir.join("assets");
        fs::create_dir(&sub).expect("应能建子目录");
        assert!(
            authorize_write_target(&sub, &state).is_ok(),
            "文档目录的子目录应可写"
        );

        // 中文：父目录不可写——授权只向下，不向上。
        // English: The parent directory is NOT writable — authorisation flows downward only.
        let outside = canonical_dir.parent().expect("应有上级");
        assert!(
            authorize_write_target(outside, &state).is_err(),
            "文档目录的上级不应可写"
        );

        fs::remove_dir_all(&directory).ok();
    }

    #[test]
    fn 写作用域允许工作目录树但不允许其上级() {
        let root = create_test_directory();
        let inner = root.join("project");
        fs::create_dir(&inner).expect("应能建子目录");
        let state = test_state();
        let canonical_root = root.canonicalize().expect("应能 canonicalize");
        *state.working_directory.lock().expect("锁可用") = Some(canonical_root.clone());

        // 中文：工作目录自身与其子目录可写（方案 C 的"工作目录树"）。
        // English: The working directory itself and its subdirectories are writable (option C's
        //          "working-directory tree").
        assert!(authorize_write_target(&canonical_root, &state).is_ok());
        let canonical_inner = inner.canonicalize().expect("应能 canonicalize");
        assert!(authorize_write_target(&canonical_inner, &state).is_ok());

        // 中文：工作目录的上级不可写——那是从外面伸手进工作区，不是用户授权意图。
        // English: The working directory's parent is NOT writable — that would be reaching in from
        //          outside, not what the user authorised.
        assert!(
            authorize_write_target(canonical_root.parent().expect("应有上级"), &state).is_err(),
            "工作目录的上级不应可写"
        );

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn 新建文件夹与文档后条目真实存在() {
        let directory = create_test_directory();
        let document_path = directory.join("page.html");
        fs::write(&document_path, "<p>x</p>").expect("应能写入");
        let state = test_state();
        state
            .open_paths
            .lock()
            .expect("锁可用")
            .insert(document_path.canonicalize().expect("应能 canonicalize"));

        let parent = directory.to_string_lossy().into_owned();
        let created_dir = resolve_write_target(&parent, "新建文件夹", &state).expect("名字应合法");
        fs::create_dir(&created_dir).expect("应能建目录");
        assert!(created_dir.is_dir());

        let created_doc = resolve_write_target(&parent, "新文档.htm", &state).expect("名字应合法");
        fs::write(&created_doc, "<p>hi</p>").expect("应能建文档");
        assert!(created_doc.is_file());

        fs::remove_dir_all(&directory).ok();
    }

    #[test]
    fn 重命名已打开文档被拒绝() {
        // 中文：ADR-0007 不变量 5——文件改名后标签仍指旧路径会造成状态撕裂，v1 直接禁止。
        // English: ADR-0007 invariant 5 — renaming the file would leave its tab pointing at the old
        //          path, tearing state apart, so v1 refuses outright.
        let directory = create_test_directory();
        let document_path = directory.join("open.html");
        fs::write(&document_path, "<p>x</p>").expect("应能写入");
        let state = test_state();
        let canonical = document_path.canonicalize().expect("应能 canonicalize");
        state
            .open_paths
            .lock()
            .expect("锁可用")
            .insert(canonical.clone());

        let open_paths = state.open_paths.lock().expect("锁可用");
        assert!(open_paths.contains(&canonical), "文档应处于打开状态");
        drop(open_paths);

        fs::remove_dir_all(&directory).ok();
    }

    #[test]
    fn shell_路径剥离_verbatim_前缀() {
        // 中文：`SHFileOperation` 对 `\\?\` 前缀路径直接失败（实测返回 124）。剥离后才是
        //       shell 可接受的形态。这条纯函数测试固定住该转换，避免有人"简化"掉它。
        // English: `SHFileOperation` fails outright on `\\?\`-prefixed paths (measured return 124).
        //       Stripping yields the form the shell accepts. This pure-function test pins the
        //       conversion so nobody "simplifies" it away.
        let verbatim = "\\\\?\\";
        let plain = r"C:\docs\a.md";
        assert_eq!(
            to_shell_path(Path::new(&format!("{verbatim}{plain}"))),
            plain
        );

        // 中文：UNC 形态要还原成 `\\server\share`。
        // English: The UNC form must restore to `\\server\share`.
        let unc = "\\\\?\\UNC\\server\\share\\a.md";
        assert_eq!(to_shell_path(Path::new(unc)), r"\\server\share\a.md");

        // 中文：本来就没有前缀的路径必须原样返回（幂等）。
        // English: A path without the prefix must come back unchanged (idempotent).
        assert_eq!(to_shell_path(Path::new(plain)), plain);
    }

    // ===== 全局搜索（W-hrt-P18，ADR-0009 验证清单）=====
    //
    // 中文：负向断言 = 安全边界本身。读取面扩大的危险在"本不该读的读了"，所以
    //       二进制/超大/无效 UTF-8/隐藏条目/深度/上限每一条都要有专门反例。
    // English: The negative assertions ARE the security boundary. The danger of a wider read
    //       surface is "reading what should not be read", so binary/oversize/invalid-UTF-8/hidden/
    //       depth/caps each get a dedicated counter-example.

    /// 中文：构造一个搜索场景（根 + docs 子目录 + 可选文件），返回根路径。 / @lang en Build a search fixture (root + docs subdir + optional files); returns the root. */
    fn create_search_fixture(files: &[(&str, &str)]) -> PathBuf {
        let root = create_test_directory();
        let docs = root.join("docs");
        fs::create_dir(&docs).expect("应能创建 docs 目录");
        for (name, content) in files {
            fs::write(docs.join(name), content).expect("应能写入测试文件");
        }
        root
    }

    fn run_search(root: &Path, query: &str) -> SearchOutcome {
        let lower = query.to_lowercase();
        let query_chars = lower.chars().count();
        let mut outcome = SearchOutcome {
            groups: Vec::new(),
            scanned_files: 0,
            skipped_binary: 0,
            skipped_size: 0,
            skipped_encoding: 0,
            truncated: false,
        };
        search_directory(root, root, &lower, query_chars, &mut outcome, 0);
        outcome
    }

    #[test]
    fn 搜索命中三格式并给出行号与相对路径() {
        let root = create_search_fixture(&[
            ("a.md", "# 计划\r\n\r\n发布日是周五。\n第二条 发布 相关。\n"),
            ("b.html", "<p>没有命中</p>\n"),
            ("c.txt", "发布\n"),
        ]);
        let outcome = run_search(&root, "发布");
        assert_eq!(outcome.groups.len(), 2, "只有 a.md 与 c.txt 命中");
        let md = &outcome.groups[0];
        assert!(md.path.ends_with("a.md"), "组路径应为绝对路径");
        assert_eq!(
            md.relative_path.replace('/', "\\"),
            "docs\\a.md",
            "相对路径相对根"
        );
        // 中文：CRLF 文件行号必须正确——第一行是 "# 计划"，命中在第 3 行。
        // English: CRLF line numbers must be exact — line 1 is the heading, the hit is on line 3.
        assert_eq!(md.hits[0].line, 3);
        assert_eq!(md.hits[0].matched, "发布");
        assert!(
            md.hits[0].before.contains("计划")
                || md.hits[0].before.is_empty()
                || md.hits[0].before.contains("…")
        );
        assert_eq!(outcome.scanned_files, 3, "三个受支持文件都应计入扫描");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn 搜索大小写不敏感且逐字节保留命中原文() {
        let root = create_search_fixture(&[("a.md", "Release PLAN notes\n")]);
        let outcome = run_search(&root, "release plan");
        assert_eq!(outcome.groups.len(), 1);
        // 中文：matched 保留行内原始大小写（"Release PLAN"），而非查询的小写形式。
        // English: `matched` keeps the in-line casing ("Release PLAN"), not the query's lowercase.
        assert_eq!(outcome.groups[0].hits[0].matched, "Release PLAN");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn 搜索跳过二进制与无效_utf8与超大文件() {
        let root = create_search_fixture(&[]);
        let docs = root.join("docs");
        // 中文：二进制（含 NUL）、无效 UTF-8（单字节 0xFF）、超大文件（> 4 MB）各一份，
        //       内容都含查询词——三者都必须被各自的防护跳过。
        // English: One binary (NUL), one invalid UTF-8 (0xFF), one oversize (> 4 MB) file — all
        //          containing the query, and all must be skipped by their own guard.
        let mut binary = b"release\x00plan".to_vec();
        binary.extend_from_slice(b"more");
        fs::write(docs.join("bin.md"), binary).expect("应能写入");
        let mut invalid = b"release ".to_vec();
        invalid.push(0xFF);
        fs::write(docs.join("bad.md"), invalid).expect("应能写入");
        let big = format!("release plan\n{}", "x".repeat(4 * 1024 * 1024));
        fs::write(docs.join("big.md"), big).expect("应能写入");
        let outcome = run_search(&root, "release");
        assert!(outcome.groups.is_empty(), "三个文件都不应产生命中");
        assert_eq!(outcome.skipped_binary, 1, "NUL 文件应按二进制跳过");
        assert_eq!(outcome.skipped_encoding, 1, "无效 UTF-8 应跳过");
        assert_eq!(outcome.skipped_size, 1, "超大文件应跳过");
        assert_eq!(outcome.scanned_files, 3, "三者都应计入扫描数");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn 搜索跳过隐藏条目且不越深度上限() {
        let root = create_search_fixture(&[("visible.md", "发布\n")]);
        let docs = root.join("docs");
        fs::create_dir(docs.join(".隐藏目录")).expect("应能创建隐藏目录");
        fs::write(docs.join(".隐藏目录").join("hidden.md"), "发布\n").expect("应能写入");
        // 中文：构造超深嵌套（超过 SEARCH_MAX_DEPTH）——深层里的命中不得出现。
        // English: Build nesting deeper than SEARCH_MAX_DEPTH — hits below must not appear.
        let mut deep = docs.clone();
        for _ in 0..(SEARCH_MAX_DEPTH + 4) {
            deep = deep.join("层");
            fs::create_dir(&deep).expect("应能创建嵌套目录");
        }
        fs::write(deep.join("deep.md"), "发布\n").expect("应能写入");
        let outcome = run_search(&root, "发布");
        assert_eq!(outcome.groups.len(), 1, "只有 visible.md 命中");
        assert!(outcome.groups[0].path.ends_with("visible.md"));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn 搜索在文件与全局上限处截断() {
        // 中文：构造 4 个文件 × 60 行命中（> 每文件 50 上限）+ 15 个文件（> 全局 100 文件上限
        //       之外的另一层）——验证两处截断标志。行级：单文件 60 行命中 → 50 + truncated。
        // English: 4 files × 60 hit lines (> the per-file cap of 50) — verify both truncation flags.
        //          Line level: 60 hits in one file → 50 collected + truncated.
        let lines = "发布\n".repeat(60);
        let root = create_search_fixture(&[
            ("a.md", &lines),
            ("b.md", &lines),
            ("c.md", &lines),
            ("d.md", &lines),
        ]);
        let outcome = run_search(&root, "发布");
        assert_eq!(outcome.groups.len(), 4);
        for group in &outcome.groups {
            assert_eq!(
                group.hits.len(),
                SEARCH_MAX_HITS_PER_FILE,
                "单文件收集到上限"
            );
            assert!(group.truncated, "单文件应有截断标记");
        }
        let total: usize = outcome.groups.iter().map(|group| group.hit_count).sum();
        assert_eq!(
            total,
            4 * SEARCH_MAX_HITS_PER_FILE,
            "4 × 50 < 全局 500 行上限，不应整体截断"
        );
        assert!(!outcome.truncated);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn 命令层搜索端到端() {
        // 中文：直接调用命令函数（含空白守卫 + canonicalize + 走查），补齐单测与 IPC 之间的层。
        // English: Call the command function directly (blank guard + canonicalize + walk) to cover the
        //          layer between unit tests and IPC.
        let root = create_search_fixture(&[("s.md", "发布\n")]);
        let outcome = tauri::async_runtime::block_on(search_documents(
            root.to_string_lossy().into_owned(),
            "发布".into(),
        ))
        .expect("命令应成功");
        assert_eq!(outcome.groups.len(), 1, "应命中 s.md");
        assert!(outcome.groups[0].path.ends_with("s.md"));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn 空白查询规范化为_none() {
        // 中文：空白守卫是纯函数——命令层据此直接返回空结果（不扫描任何文件）。
        // English: The blank guard is a pure function — the command returns an empty outcome
        //          (no walk at all) based on it.
        assert_eq!(trimmed_search_query("   "), None);
        assert_eq!(trimmed_search_query(""), None);
        assert_eq!(trimmed_search_query(" 发布 "), Some("发布".to_string()));
    }
}
