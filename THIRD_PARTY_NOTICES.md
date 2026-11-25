# Third-party notices

The `v0.2.0` portable release contains the following direct runtime components. Exact resolved dependency graphs and integrity information are locked in `package-lock.json` and `src-tauri/Cargo.lock`.

| Component | Resolved version | License | Source / role |
| --- | --- | --- | --- |
| HugeRTE | 1.0.12 | MIT | Local HTML editor bundle from npm; includes the selected theme, icons and plugins. |
| Tauri Rust runtime | 2.11.5 | MIT OR Apache-2.0 | Native desktop host compiled into the Windows executable. |
| Tauri JavaScript API | 2.11.1 | MIT OR Apache-2.0 | Local frontend bridge package. |
| Tauri Dialog plugin | 2.7.2 | MIT OR Apache-2.0 | Native open/save dialog integration. |
| serde_json (Rust) | 1.0.145 | MIT OR Apache-2.0 | Recent-file history persistence (added in v0.2.0). |
| Tabler Icons | outline set, selection taken 2026-11-16 | MIT — Copyright (c) 2020-2026 Paweł Kuna | Application menu/toolbar icons, inlined as SVG path data in `src/ui/icons.ts` (no npm dependency, no font files). Source: https://github.com/tabler/tabler-icons. Icons used: file-plus, folder-open, device-floppy, file-download, history, layout-sidebar-left-collapse, layout-sidebar-left-expand, settings. |
| markdown-it | 15.0.3 | MIT | Markdown renderer for `.md` preview; not on the HTML editing path. Configured with `html: false` so raw HTML inside a document is escaped rather than executed; see `src/markdown/render.ts`. Source: https://github.com/markdown-it/markdown-it. |
| markdown-it → `linkify-it` | 6.1.0 | MIT | Transitive dependency of markdown-it (autolinking disabled in our configuration). |
| markdown-it → `mdurl` | 2.1.0 | MIT | Transitive dependency of markdown-it (URL encoding). |
| markdown-it → `uc.micro` | 3.0.0 | MIT | Transitive dependency of markdown-it (regular-expression micro-library). |
| markdown-it → `punycode.js` | 2.3.1 | MIT | Transitive dependency of markdown-it (IDN handling). |
| markdown-it → `entities` | 8.1.0 | BSD-2-Clause | Transitive dependency of markdown-it (HTML entity encoding/decoding). |
| markdown-it → `argparse` | 3.0.4 | PSF-2.0 | Transitive dependency of markdown-it; used only by its command-line entry point. |

Microsoft Edge WebView2 Runtime is not included in the portable ZIP; it is a system dependency. The portable package includes no third-party fonts, images or copied reference-project assets other than the inlined Tabler icon path data listed above.

The project source is distributed under the MIT License; see [LICENSE](LICENSE). This notice records direct runtime components of the portable release. Future releases must reconcile bundled transitive components and required notice text against their final artifacts.
