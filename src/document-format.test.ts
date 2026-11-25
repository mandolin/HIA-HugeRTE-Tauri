import { describe, expect, it } from "vitest";
import {
  DEFAULT_DOCUMENT_EXTENSION,
  MARKDOWN_DOCUMENT_EXTENSIONS,
  SUPPORTED_DOCUMENT_EXTENSIONS,
  TEXT_DOCUMENT_EXTENSIONS,
  ensureDocumentExtension,
  getDocumentFormat,
  getPathExtension,
  hasRenderedPreview,
  isSupportedDocumentPath,
  preferredExtension,
  usesRichTextEditor
} from "./document-format";

describe("文档格式判定", () => {
  it("按扩展名区分三种格式，且忽略大小写", () => {
    expect(getDocumentFormat("K:\\docs\\a.html")).toBe("html");
    expect(getDocumentFormat("K:\\docs\\a.HTM")).toBe("html");
    expect(getDocumentFormat("K:\\docs\\a.md")).toBe("markdown");
    expect(getDocumentFormat("K:\\docs\\a.MARKDOWN")).toBe("markdown");
    expect(getDocumentFormat("K:\\docs\\a.txt")).toBe("text");
    expect(getDocumentFormat("K:\\docs\\a.LOG")).toBe("text");
  });

  it("不受支持的扩展名与无扩展名返回 null", () => {
    expect(getDocumentFormat("K:\\docs\\a.docx")).toBeNull();
    expect(getDocumentFormat("K:\\docs\\a")).toBeNull();
    expect(getDocumentFormat("K:\\docs\\")).toBeNull();
    expect(getDocumentFormat("")).toBeNull();
  });

  it("同时接受反斜杠与正斜杠分隔符", () => {
    expect(getDocumentFormat("/home/u/a.md")).toBe("markdown");
    expect(getDocumentFormat("C:/docs/a.txt")).toBe("text");
  });

  it("取扩展名时不把目录名里的点当扩展名", () => {
    expect(getPathExtension("K:\\my.docs\\readme")).toBe("");
    expect(getPathExtension("K:\\my.docs\\a.md")).toBe("md");
    expect(getPathExtension("K:\\archive.tar.gz")).toBe("gz");
  });

  it("以点开头的隐藏文件不算有扩展名", () => {
    expect(getPathExtension("K:\\docs\\.gitignore")).toBe("");
    expect(getDocumentFormat("K:\\docs\\.gitignore")).toBeNull();
  });

  it("格式判定与支持的扩展名集合一致", () => {
    for (const extension of SUPPORTED_DOCUMENT_EXTENSIONS) {
      expect(getDocumentFormat(`K:\\docs\\sample.${extension}`)).not.toBeNull();
    }
    for (const extension of MARKDOWN_DOCUMENT_EXTENSIONS) {
      expect(getDocumentFormat(`K:\\docs\\sample.${extension}`)).toBe("markdown");
    }
    for (const extension of TEXT_DOCUMENT_EXTENSIONS) {
      expect(getDocumentFormat(`K:\\docs\\sample.${extension}`)).toBe("text");
    }
  });

  it("isSupportedDocumentPath 等价于格式判定非空", () => {
    expect(isSupportedDocumentPath("K:\\docs\\a.md")).toBe(true);
    expect(isSupportedDocumentPath("K:\\docs\\a.exe")).toBe(false);
  });
});

describe("格式与编辑通道", () => {
  it("只有 HTML 走 WYSIWYG 通道", () => {
    expect(usesRichTextEditor("html")).toBe(true);
    expect(usesRichTextEditor("markdown")).toBe(false);
    expect(usesRichTextEditor("text")).toBe(false);
  });

  it("只有 Markdown 有渲染预览", () => {
    expect(hasRenderedPreview("markdown")).toBe(true);
    expect(hasRenderedPreview("html")).toBe(false);
    expect(hasRenderedPreview("text")).toBe(false);
  });
});

describe("扩展名补全", () => {
  it("缺扩展名时补 html（本项目仍以 HTML 为默认格式）", () => {
    expect(DEFAULT_DOCUMENT_EXTENSION).toBe("html");
    expect(ensureDocumentExtension("K:\\docs\\new-file")).toBe("K:\\docs\\new-file.html");
  });

  it("已有受支持扩展名时原样返回，不改写 markdown 与文本", () => {
    expect(ensureDocumentExtension("K:\\docs\\a.htm")).toBe("K:\\docs\\a.htm");
    expect(ensureDocumentExtension("K:\\docs\\notes.md")).toBe("K:\\docs\\notes.md");
    expect(ensureDocumentExtension("K:\\docs\\log.txt")).toBe("K:\\docs\\log.txt");
  });

  it("给出各格式的首选扩展名", () => {
    expect(preferredExtension("html")).toBe("html");
    expect(preferredExtension("markdown")).toBe("md");
    expect(preferredExtension("text")).toBe("txt");
  });
});