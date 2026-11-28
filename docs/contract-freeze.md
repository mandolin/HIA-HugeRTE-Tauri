# Contract freeze (1.0.0)

This page records the contracts HIA HugeRTE freezes for its `1.0.0` line: what integrators, scripts and downstream tooling may rely on, and what is explicitly not promised. The scope follows the project decision that "1.0" means **feature-complete and contract-stable at the same time**.

Each contract lists its guarantee, the automated evidence guarding it, and the change policy. Anything not listed here is not a contract.

## 1. Document format

**Guaranteed**

- Documents are UTF-8 encoded, with one of these supported extensions (case-insensitive): **HTML** `.htm` / `.html`, **Markdown** `.md` / `.markdown`, **plain text** `.txt` / `.text` / `.log`. Files without a supported extension are rejected rather than guessed.
- The **editing channel depends on the format**: HTML documents use the rich-text (WYSIWYG) editor; Markdown and plain text are edited as **plain text**, byte-for-byte as they are on disk. This is not a preference — a rich-text editor rewrites Markdown syntax and wraps plain text in HTML tags, so the two channels exist to keep those formats faithful.
- **Markdown and plain text preserve untouched line endings and the UTF-8 BOM.** Saving without edits is byte-for-byte. New line breaks use the file's first line-ending style, with LF for files without a line break. A trailing newline changes only if the edit changes it.
- Opening a complete **HTML** document and saving it — **even with no edits** — preserves the document's full structure: the doctype, `<head>` (including `<meta charset>` and `<title>`), the `<body …>` open tag with its attributes, and everything after `</body>` (typically `</body></html>`). This structure guarantee applies to HTML only; Markdown and plain text have no head/body concept.
- The editor surface carries the HTML document **body** only; document-level head content is preserved separately and reassembled on save. Editing the head/doctype is possible through the source views.
- Tabs may carry a display alias; the alias is **never** written into the file or used as a file name.
- **Save As** accepts extensions for the current format, case-insensitively. With no extension, the picker supplies one for the active format. If the picker returns a name without an extension, the app supplies `.html`, `.md` or `.txt` for the current format. A different format or an unsupported extension is rejected before writing.

**Not guaranteed**

- Byte-for-byte preservation of formatting whitespace, attribute ordering, or attribute quoting **in HTML documents**. Content is re-serialized by the editor. (Markdown and plain text are exempt from re-serialization entirely.)
- Legacy encodings (GBK/GB18030/UTF-16).
- **Markdown semantics beyond rendering**: the application renders Markdown for preview but does not promise a CommonMark conformance level, plugin support, or a round-trip through a Markdown AST. The file on disk is the source of truth and is never rewritten from a rendered tree.
- Execution of scripts inside documents (the editor is not a browser sandbox).

**Migration note (v2.0.0)** — The accepted extensions now include Markdown and plain text. Existing HTML files continue to use the rich-text editor and the HTML structure contract. When saving a copy, choose an extension for the current format.

**Evidence** — `src/document.test.ts` covers HTML reassembly, `src/document-format.test.ts` covers classification, `src/plain-text.test.ts` covers editable byte preservation, `src/markdown/render.test.ts` covers HTML escaping and link protocols, and `src/contract-freeze.test.ts` locks the format routing and renderer configuration. The Rust tests cover same-format Save As and byte-for-byte I/O.

## 2. Keyboard shortcuts

**Guaranteed** — the following shortcuts keep their meaning for the whole `1.0.x` line:

| Shortcut | Action |
| --- | --- |
| `Ctrl+N` | New tab (untitled document) |
| `Ctrl+O` | Open an HTML file |
| `Ctrl+S` | Save the active document |
| `Ctrl+F` | Find and replace inside the editor |
| `Esc` | Close the open modal, dropdown or inline editor (the safe, non-committing default) |

In the `v2.0.0` line, `Ctrl+O` also opens Markdown and plain text. Find and replace continues to apply to the HTML editor.

**Policy**: adding shortcuts is allowed in a minor release when it does not conflict with the table above; **changing or removing** an entry requires a major version and a CHANGELOG note.

**Evidence**: menu definitions in `src/main.ts` (shortcut strings) and the Windows regression suite.

## 3. Output contract

The editor's HTML output contract is documented in [output compatibility](output-compatibility.md) and remains in force: checklist semantics, the pinned character set, the pinned font/size sets and the normalized comparison rules. The dynamic-identifier normalization is a *comparison* tool only; it never rewrites user documents.

**Evidence**: `src/editor/hugerte-compatibility.test.ts`, `src/editor/html-output-normalizer.test.ts`.

## 4. On-disk data files

All application data lives beside the executable when that directory is writable, and otherwise under `%APPDATA%\HIA-HugeRTE\`. Nothing is uploaded and no network capability exists.

| File | Content | Written by |
| --- | --- | --- |
| `data/recent-files.json` | Recent-file list: path + last-opened timestamp (max 50, newest first) | Every successful open |
| `data/session.json` | Restorable tab group: path, pinned flag, alias, active index (max 20) | Tab-structure changes |
| `data/autosave/drafts.json` + `data/autosave/draft-<n>.html` | Unsaved-draft index and bodies (max 20) | Debounced edits (1 s) |

Draft body files keep these storage names for every format. A draft with a text-document origin can contain zero bytes when the document was cleared.

**Guaranteed**: the file names, locations and top-level shapes above. Unknown fields in these files are ignored when reading (forward compatibility); corrupt or missing files degrade to empty state instead of failing startup.

**Not guaranteed**: internal field ordering, or that a future minor release adds no new optional fields.

**Security boundary**: the draft id is the only path-adjacent value the frontend may supply, and it must match `draft-<digits>`; the native layer builds every path itself. Drafts and sessions are plaintext on the local machine, at the same privacy level as the recent-files list.

**Evidence**: `src-tauri/src/lib.rs` tests (`草稿_id_白名单拒绝路径穿越`, `会话保存截断到上限且活动索引夹取`, `会话与草稿结构可往返序列化`), `src/session.test.ts`.

## 5. Interface state persistence

Interface preferences persist in the WebView profile (`localStorage`) under these keys. They are a compatibility promise for `1.0.x`: a key is never silently repurposed, and renaming requires a migration note.

| Key | Meaning |
| --- | --- |
| `hia-hugerte.ui-font-scale` | Interface font scale (shell only) |
| `hia-hugerte.editor-font-size` | Editor body font size |
| `hia-hugerte.explorer-hidden` | Explorer visibility |
| `hia-hugerte.explorer-width` | Explorer width (px) |
| `hia-hugerte.sidebar-mode` | Sidebar view (`files` / `outline` / `search`) |
| `hia-hugerte.source-view` | Source view form (`modal` / `split` / `full`) |
| `hia-hugerte.source-width` | Source pane width (px) |
| `hia-hugerte.source-sync-scroll` | Source split sync-scroll toggle |
| `hia-hugerte.menubar-mode` | Menu bar mode (`full` / `compact` / `hidden`) |
| `hia-hugerte.history-disabled` | Recent-files no-record mode |
| `hia-hugerte.session-restore` | Session restore toggle |
| `hia-hugerte.autosave` | Autosave-drafts toggle |
| `hia-hugerte.language` | Interface language (`zh-Hans` default / `en`) |
| `hia-hugerte.theme` | Colour theme (`system` default, or one of the built-in theme ids) |
| `hia-hugerte.font-stack` | Font stack (`system` default / `hia`) |
| `hia-hugerte.working-directory` | Working directory path (empty/absent = unset). Added in `2.0.0`; a new key, never a repurposed one |
| `hia-hugerte.markdown-split` | Source pane width as a percentage in side-by-side Markdown view. Added in `2.0.0`. |
| `hia-hugerte.search-scope` | Sidebar search scope (`tabs` default / `workspace`). Added in `2.0.0`. |

**Evidence** — `src/contract-freeze.test.ts` locks the keys used by `src/main.ts`, `src/ui/themes.ts`, `src/ui/strings.ts` and `src/ui/plain-text-view.ts`.

## 6. Not contracted

Explicitly outside the freeze: visual styling details (colours, spacing, icon shapes), the internal module layout, the exact wording of status messages, and anything the source views expose beyond the document-format guarantee in §1.
