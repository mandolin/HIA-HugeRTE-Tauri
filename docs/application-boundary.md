# Application boundary

## Current release scope

The workspace release line is a Windows local HTML editor built around HugeRTE and Tauri. It creates new documents, opens existing `.htm` / `.html` files, edits them in multiple tabs within one window, and saves the result. It also accepts document paths from Windows Explorer, from drag-drop, and from recent-file history. The release target is an extractable ZIP containing a runnable application directory. In Windows **Open with**, browse to the extracted executable; Windows passes the selected document path to the application. The portable application does not silently register file associations or change the default handler.

The `2.0` line widens the supported formats: **HTML remains the primary format** (edited in the rich-text editor), and **Markdown** (`.md` / `.markdown`) and **plain text** (`.txt` / `.text` / `.log`) are additionally supported. Markdown and plain text are edited as plain text, with Markdown offering a read-only rendered preview; the file on disk is always the source of truth and is never rewritten from a rendered tree. The `2.0` line also adds scoped write operations on the explorer tree (new folder, new document, rename within a directory, delete to the Recycle Bin) — see the grading table.

## Safety boundary

Opening a document does not imply that its scripts, network requests, embedded frames or local-file references are trusted. The application distinguishes the editor shell from document content: document resources are resolved through scoped, read-only native commands (see the graded boundary table), the filesystem stays behind explicit native commands, and no document content ever gains arbitrary filesystem or network permissions. Any change to this boundary is a major change requiring an architecture decision record and a prominent CHANGELOG note.

**Explorer write operations** are the first capability that writes to paths the user never opened, so they are constrained deliberately (ADR-0007): the frontend supplies only a parent directory plus a single-segment name (never an arbitrary absolute write target); the native layer canonicalizes the parent, checks it against the authorised write scope (the open document's directory tree, or the working-directory tree when that directory lies inside it), validates the name against an allow-list, and refuses to touch any document that is currently open. Deletion always goes to the **Recycle Bin**, never to permanent deletion — if the Recycle Bin is unavailable, the system warns rather than silently destroying the file. No general-purpose filesystem plugin is added; each operation is a purpose-built native command.

**Markdown rendering** treats the document as untrusted: raw HTML inside Markdown is escaped rather than executed, and the renderer's link-protocol allow-list rejects `javascript:`, `vbscript:`, `file:` and non-image `data:` schemes. These settings are pinned by contract tests, so enabling raw HTML would be an explicit security decision rather than an incidental edit.

## Boundary grading

Boundaries are graded rather than listed as permanent exclusions: **A (hard boundary)** conflicts with the project's positioning, security or compliance baseline and is excluded; **B (deferred)** is not implemented now but is scheduled for re-evaluation with documented restart conditions; **C (extension candidate)** is out of the product's body but may live in a future independent extension.

| Grade | Boundary | Notes / restart conditions |
| --- | --- | --- |
| **A** | Document content never gains arbitrary filesystem or network permissions; scripts in opened documents are never auto-executed as trusted code. | Enforced by scoped, read-only resolution commands and path canonicalization (document directory parent scope for content references). Unchanged by the `2.0` write capability: write authorisation is granted to *directory* targets by the native layer, never to document content. |
| **A** | No silent file-association takeover; the registry is never written by the portable build. | Explicit, user-initiated association registration is **not** itself excluded — it is graded B below; what is excluded is doing it silently or without user control. |
| **A** | No automatic document execution, arbitrary shell execution or remote-content download. | Core trust model. Markdown rendering introduces no network fetch and no code execution: it is a string-to-string transform. |
| **B** | File-association registration (authorized, user-initiated, reversible) | **Implemented (ADR-0001 2026-11-12 revision; UI confirmed 2026-11-13):** the Settings panel registers the app as a per-user candidate in the system "Open with" list — explicit, one-click removable, never setting the default; `UserChoice` is never read for writing nor modified (verified by a registry before/after regression). |
| **B** | Automatic update channel | **Implemented in its zero-network form (ADR-0001 revision item 2; maintainer decision 2026-11-13):** the Settings panel shows the current version and opens the download page in the system browser. The app never requests the network, never downloads, and never replaces itself; no HTTP capability was added. |
| **B** | Traditional installer packaging | Restart condition: distribution research (the portable ZIP remains the primary form). |
| **B** | Legacy (non-UTF-8) encoding support | Deferred; UTF-8-only is a stated limitation of the alpha. |
| **B** | Multi-platform release | Windows x64 is the target; other platforms are not planned for the current horizon. |
| **B** | Explorer management operations (rename/new/delete) | **Implemented (ADR-0007, 2026-11-25):** scoped, native-validated write commands; delete goes to the Recycle Bin; open documents are protected from rename/delete. |
| **B** | Session restore (reopening the last tab set) | Deferred per the tabbed-documents ADR; restart condition: privacy design consistent with the recent-files record. |
| **B** | Markdown math formulas, diagrams and syntax highlighting | Not implemented. Restart condition: the resources must be **bundled locally** (the project has no network capability, and the mainstream Markdown editor components load KaTeX/mermaid from a CDN by default); see the research record on math and chart rendering, and the `3.0` cycle-group blueprint. |
| **C** | Cloud synchronization, accounts and collaboration | Out of the local portable editor's body; candidate for a future independent extension. |
| **C** | Multi-instance editing of large documents (one iframe per tab) | Deferred alternative per the tabbed-documents ADR; re-evaluate only if large-document concurrent editing demand appears. |
| **C** | A Markdown plugin ecosystem (Obsidian-style extensions, backlinks, graph, index) | Out of this product's body. The maintainer decided on 2026-11-25 that a multi-purpose editor is a **separate project**; its tech stack (including whether Rust is used) is undecided. Restart condition: that project's own architecture decisions. |

## Compatibility commitments

- Only UTF-8-encoded documents are supported, with extensions `.htm` / `.html` (HTML), `.md` / `.markdown` (Markdown) or `.txt` / `.text` / `.log` (plain text); legacy encodings are neither detected nor converted.
- Line endings and byte-order marks are preserved verbatim; the application never normalises them.
- No lossless round-trip is promised for **HTML** features outside the tested HugeRTE editing contract; editor output follows HugeRTE behaviour and the registered compatibility configuration. Markdown and plain text are not re-serialized at all — their bytes are written back as read.
- Markdown rendering is a preview convenience, not a conformance claim: no CommonMark level, plugin support or AST round-trip is promised.
