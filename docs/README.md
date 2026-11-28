# Documentation

This directory contains public documentation for users and contributors.

Current documents:

- [Application boundary](application-boundary.md): current release scope, platform target, safety boundary and the graded (A/B/C) boundary table.
- [Output compatibility contract](output-compatibility.md): what the editor's HTML output guarantees (checklist, special characters, fonts/sizes, normalization) and what it does not.
- [Contract freeze (1.0.0)](contract-freeze.md): the contracts frozen for the `1.0.0` line — document format, keyboard shortcuts, output contract, on-disk data files and interface-state keys — each with its evidence and change policy.
- [Versioning and release](versioning.md): version numbers, CHANGELOG discipline and release gates (Chinese).
- [Portable user guide](../packaging/portable/README.md): extraction, WebView2, tabs, explorer sidebar, history, open and save instructions (Chinese).
- [Contributing guide](../CONTRIBUTING.md): environment, quality gates and submission conventions (Chinese).
- [CHANGELOG](../CHANGELOG.md): user-visible changes per release (English).
- [Promo assets](../promo/README.md): generated screenshots and demo animations, plus how to regenerate them.

The `v2.0.0` line is the current workspace release: multi-tab editing of HTML, Markdown and plain-text documents (the latter two written back byte-for-byte, with Markdown offering a read-only preview), a working folder as a project root with scoped file management (create, rename, delete to the Recycle Bin) and working-folder search, an explorer sidebar with breadcrumb navigation, recent-file history that marks missing files, a Settings panel with authorized "Open with" registration and version info, an application menu bar with an icon toolbar, an About dialog, in-editor find-and-replace with a character/word count, runtime Chinese/English switching, 18 built-in colour themes with a follow-system option, and selectable font stacks. It remains a manual-association portable application: Windows **Open with** may point to the extracted executable, but the application does not silently register or take over file associations.
