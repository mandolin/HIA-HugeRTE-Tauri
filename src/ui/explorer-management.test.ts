import { describe, expect, it } from "vitest";
import { CREATABLE_DOCUMENT_KINDS, initialContentForNewDocument, isEntryBlockedByOpenDocument } from "./explorer-management";

describe("可新建的文档类型", () => {
  it("HTML 在首位（默认），三种格式都给到", () => {
    // 中文：原型 v1 §⑦ Q2 定案「给三个子项，默认 HTML」——顺序即默认，不能悄悄换位。
    // English: Prototype v1 §7 Q2 decided "three submenu entries, HTML default" — the order *is* the
    //          default, so it must not change silently.
    expect(CREATABLE_DOCUMENT_KINDS[0].defaultName).toMatch(/\.htm$/);
    const extensions = CREATABLE_DOCUMENT_KINDS.map((kind) => kind.defaultName.split(".").pop());
    expect(extensions).toEqual(["htm", "md", "txt"]);
  });

  it("HTML 新文档带最小完整结构，Markdown 与纯文本为空白", () => {
    // 中文：HTML 必须含 doctype/head，否则 ADR-0006 的 head 保留机制没有东西可保留；
    //       另两种给空串——塞模板等于强加写法，与「我写什么就是什么」冲突。
    // English: HTML must carry doctype/head, otherwise ADR-0006's head preservation has nothing to
    //          preserve; the other two get empty strings — seeding a template imposes a style,
    //          conflicting with "what I write is what is stored".
    const html = initialContentForNewDocument("新建文档.htm");
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<head>");
    expect(html).toContain("<body>");

    expect(initialContentForNewDocument("新建文档.md")).toBe("");
    expect(initialContentForNewDocument("新建文档.txt")).toBe("");
  });
});

describe("已打开文档的条目保护（前端即时提示）", () => {
  const openPaths = ["C:\\docs\\open.html", "D:\\work\\proj\\notes.md"];

  it("同一文件命中", () => {
    expect(isEntryBlockedByOpenDocument("C:\\docs\\open.html", openPaths)).toBe(true);
  });

  it("大小写与分隔符差异仍命中（Windows 不区分大小写）", () => {
    expect(isEntryBlockedByOpenDocument("c:/DOCS/Open.HTML", openPaths)).toBe(true);
  });

  it("包含打开文档的目录命中（该目录不可删除/改名）", () => {
    // 中文：目录改名会让其内部已打开文档的路径失效，因此目录也必须拦。
    // English: Renaming a directory invalidates the paths of documents open inside it, so the
    //          directory must be blocked too.
    expect(isEntryBlockedByOpenDocument("C:\\docs", openPaths)).toBe(true);
    expect(isEntryBlockedByOpenDocument("D:\\work\\proj", openPaths)).toBe(true);
  });

  it("无关条目与相似名前缀不误判", () => {
    expect(isEntryBlockedByOpenDocument("C:\\docs\\other.html", openPaths)).toBe(false);
    // 中文：`C:\doc` 不能被认为包含 `C:\docs\open.html` —— 补分隔符的前缀判定。
    // English: `C:\doc` must not be treated as containing `C:\docs\open.html` — the separator-appended
    //          prefix check.
    expect(isEntryBlockedByOpenDocument("C:\\doc", openPaths)).toBe(false);
    expect(isEntryBlockedByOpenDocument("D:\\work\\other", openPaths)).toBe(false);
  });
});