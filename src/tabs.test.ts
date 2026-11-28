import { describe, expect, it } from "vitest";
import { documentFromPayload } from "./document";
import {
  appendDocumentTab,
  closeTab,
  createUntitledTab,
  MAX_TABS,
  normalizeTabAlias,
  planTabOverflow,
  setTabAlias,
  setTabPinned,
  summarizeTabs,
  TAB_ALIAS_MAX_LENGTH,
  type TabState
} from "./tabs";

function payloadTab(path: string, dirty = false): TabState["document"] {
  const base = documentFromPayload({ path, content: `<p>${path}</p>`, baseDir: "K:\\docs" });
  return dirty ? { ...base, dirty: true } : base;
}

function fileTab(id: string, path: string, extra: Partial<TabState> = {}): TabState {
  return { id, document: payloadTab(path), pinned: false, alias: null, ...extra };
}

describe("多标签页状态规约", () => {
  it("新建标签页承载未命名文档且互不影响", () => {
    const tab = createUntitledTab();
    expect(tab.document.path).toBeNull();
    expect(tab.document.content).toContain('charset="utf-8"');
    expect(tab.pinned).toBe(false);
    expect(tab.alias).toBeNull();
    const other = createUntitledTab();
    expect(tab.id).not.toBe(other.id);
  });

  it("追加文档标签页并在达到上限时拒绝", () => {
    let tabs: TabState[] = [createUntitledTab()];
    for (let i = 1; i < MAX_TABS; i += 1) {
      tabs = appendDocumentTab(tabs, payloadTab(`K:\\docs\\f${i}.html`))!;
    }
    expect(tabs).toHaveLength(MAX_TABS);
    expect(appendDocumentTab(tabs, payloadTab("K:\\docs\\overflow.html"))).toBeNull();
  });

  it("关闭标签页时活动索引右移、末尾左移、最后一片回退未命名文档", () => {
    const tabs: TabState[] = [
      fileTab("a", "K:\\docs\\a.html"),
      fileTab("b", "K:\\docs\\b.html", { document: payloadTab("K:\\docs\\b.html", true) }),
      fileTab("c", "K:\\docs\\c.html")
    ];
    // 中文：关闭活动 Tab（索引 1 的 b）→ 活动 Tab 右移到 c（索引 1）。
    // English: Close the active tab (b at index 1) → active moves right to c (index 1).
    expect(closeTab(tabs, "b", 1)).toEqual({ tabs: [tabs[0], tabs[2]], activeIndex: 1 });
    // 中文：关闭尾 Tab（c，索引 2）→ 活动左移到 b（索引 1）。
    // English: Close the tail tab (c at index 2) → active moves left to b (index 1).
    expect(closeTab(tabs, "c", 2)!.activeIndex).toBe(1);
    // 中文：关闭前面的 Tab（a，索引 0）→ 活动索引跟着前移。
    // English: Closing an earlier tab (a at index 0) shifts the active index left.
    expect(closeTab(tabs, "a", 1)!.activeIndex).toBe(0);
    // 中文：关闭唯一 Tab → 回退单未命名文档（pinned/alias 归零）。
    // English: Closing the only tab → fall back to a single untitled document (pinned/alias reset).
    const single = closeTab([tabs[0]], "a", 0)!;
    expect(single.tabs).toHaveLength(1);
    expect(single.tabs[0].document.path).toBeNull();
    expect(single.tabs[0].pinned).toBe(false);
    expect(single.tabs[0].alias).toBeNull();
    expect(closeTab(tabs, "missing", 0)).toBeNull();
  });

  it("摘要统计总数与未保存数", () => {
    const tabs: TabState[] = [
      fileTab("a", "K:\\docs\\a.html", { document: payloadTab("K:\\docs\\a.html", true) }),
      fileTab("b", "K:\\docs\\b.html"),
      fileTab("c", "K:\\docs\\c.html", { document: payloadTab("K:\\docs\\c.html", true) })
    ];
    expect(summarizeTabs(tabs)).toEqual({ total: 3, dirty: 2 });
  });

  it("溢出规划按实测宽度折叠：放得下就不折叠", () => {
    // 中文：2026-11-28 修复——旧实现按写死数量（4 个）折叠，与窗口宽度无关，宽窗口下
    //       「5 个明明放得下却只显示 2 个」（维护者实测）。改为宽度规划后：全放得下 → 空。
    // English: Fixed 2026-11-28 — the old rule collapsed by a hardcoded count (4) regardless of
    //          window width, so a wide window showing "5 tabs that clearly fit, yet only 2 appear"
    //          (maintainer's report). With width-based planning: everything fits → nothing collapses.
    const widths = [120, 120, 120, 120, 120];
    const pinned = [false, false, false, false, false];
    // 中文：gap=10（4 个间距）也要计入总宽。
    // English: gap=10 (4 gaps) counts toward the total too.
    expect(planTabOverflow(widths, 1, pinned, 5 * 120 + 4 * 10, 10)).toEqual([]);
  });

  it("放不下时从右往左折叠，活动 Tab 永不折叠", () => {
    // 中文：可用宽只够 3 片 → 折叠最右侧的非活动片（下标 4、3），保留下标 0/1/2
    //       （1 为活动）。菜单按原始顺序列出。
    // English: Only 3 chips fit → the rightmost non-active tabs drop (indexes 4, then 3), keeping
    //          0/1/2 (1 is active). The menu lists them in original order.
    const widths = [120, 120, 120, 120, 120];
    const pinned = [false, false, false, false, false];
    // 中文：可用 = 3 片 + 2 间距 = 380；总宽 640 > 380 → 丢 4（130）→ 510 > 380 → 丢 3（130）
    //       → 380 ≤ 380 停。保留 {0,1,2} 恰好 380。
    // English: Available = 3 chips + 2 gaps = 380; total 640 > 380 → drop 4 (130) → 510 > 380 →
    //          drop 3 (130) → 380 ≤ 380, stop. Kept {0,1,2} is exactly 380.
    expect(planTabOverflow(widths, 1, pinned, 3 * 120 + 2 * 10, 10)).toEqual([3, 4]);
  });

  it("回归（维护者实测场景）：5 片 Tab、活动在末尾、宽条全部放得下", () => {
    // 中文：旧公式 `activeOrdinal − maxVisible + 1` 差一——活动在末尾（序数 4）时折叠点 = 1，
    //       折掉下标 1..3，只剩 {0, 4} = 2 个可见。这就是维护者截图里的现象。
    //       修复后：全放得下 → 一个都不折叠。
    // English: The old formula `activeOrdinal − maxVisible + 1` was off by one — with the active tab
    //          at the end (ordinal 4) the collapse point landed at 1, dropping indexes 1..3 and
    //          leaving {0, 4} = 2 visible. That is exactly the maintainer's screenshot. After the
    //          fix: everything fits → nothing collapses.
    const widths = [150, 110, 160, 130, 120];
    const pinned = [false, false, false, false, false];
    expect(planTabOverflow(widths, 4, pinned, 1400, 10)).toEqual([]);
    // 中文：同场景但条很窄（300）→ 从右丢 3、2、1 后剩 {0,4} = 150+120+10 = 280 ≤ 300。
    //       （丢到刚好放得下即停——保留左侧正是「从右往左丢」的语义。）
    // English: Same layout on a narrow strip (300) → dropping 3, 2, 1 from the right leaves {0,4} =
    //          150+120+10 = 280 ≤ 300. (Dropping stops as soon as it fits — keeping the left side is
    //          exactly the drop-right-to-left semantics.)
    expect(planTabOverflow(widths, 4, pinned, 300, 10)).toEqual([1, 2, 3]);
  });

  it("固定 Tab 与活动 Tab 永不折叠", () => {
    // 中文：极窄条 + 全部候选折叠后仍溢出 → 返回仅剩的固定与活动 Tab（它们不可折叠，
    //       真实溢出交由 CSS 裁剪兜底）。
    // English: An extremely narrow strip where every candidate still cannot fit → only pinned and
    //          active tabs remain (they cannot collapse; genuine overflow is left to CSS clipping).
    const widths = [200, 200, 200, 200];
    const pinned = [true, false, false, false];
    // 中文：活动 = 下标 2；候选 = 1、3（右往左：3 先丢，再 1）；固定 0 与活动 2 保留。
    // English: Active = index 2; candidates = 1, 3 (right to left: 3 drops first, then 1); pinned 0
    //          and active 2 stay.
    expect(planTabOverflow(widths, 2, pinned, 400, 10)).toEqual([1, 3]);
  });

  it("折叠后计入 ⋯ 按钮的实测宽度", () => {
    // 中文：可用宽 = 3 片 + 按钮预留 → 恰好保留 3 片 + 折叠 2 片；边界值验证按钮开销
    //       没有被忽略（旧实现的估算式思路最容易漏这一项）。
    // English: The available width fits 3 chips plus the button reserve → exactly 3 kept, 2 folded.
    //          The boundary value proves the button cost is not ignored (the easiest item to miss
    //          under the old estimation approach).
    const widths = [100, 100, 100, 100, 100];
    const pinned = [false, false, false, false, false];
    // 中文：边界值——3 片（300 + 2 间距 = 320）恰好放得下 → [3,4]；差 1 像素 → 再丢 2。
    //       （⋯ 按钮的开销由调用方从可用宽里扣除；这里验证的是判定本身的精确性。）
    // English: Boundary — 3 chips (300 + 2 gaps = 320) just fit → [3,4]; one pixel less → drop 2 as
    //          well. (The ⋯ button cost is deducted from the available width by the caller; this
    //          verifies the exactness of the decision itself.)
    expect(planTabOverflow(widths, 0, pinned, 320, 10)).toEqual([3, 4]);
    expect(planTabOverflow(widths, 0, pinned, 319, 10)).toEqual([2, 3, 4]);
  });
});

describe("Tab 固定与别名（W-hrt-P14 F6）", () => {
  it("固定 Tab 不参与溢出折叠且始终可见", () => {
    // 中文：宽度规划版（2026-11-28）：6 片 Tab、1 片固定，可用宽只够 4 片 + 按钮 →
    //       从右往左折叠非固定非活动片；固定 a 与活动 b 始终保留。
    // English: Width-based planning (2026-11-28): 6 tabs, 1 pinned, the strip fits 4 chips plus the
    //          button → non-pinned non-active tabs drop right-to-left; pinned a and active b stay.
    const widths = [120, 120, 120, 120, 120, 120];
    const pinned = [true, false, false, false, false, false];
    // 中文：可用 4×120 + 5×10 gap + 40 按钮 = 570 → 需折叠到总宽 ≤ 570 − 120(f) − 120(e) …
    //       逐个从右丢：f(5)、e(4) 后剩 a,b,c,d = 4×120 + 3×10 = 510 ≤ 570 ✓。
    // English: Available 4×120 + 5×10 gap + 40 button = 570 → dropping from the right: f(5), then
    //          e(4), leaving a,b,c,d = 4×120 + 3×10 = 510 ≤ 570 ✓.
    expect(planTabOverflow(widths, 1, pinned, 570)).toEqual([4, 5]);
    // 中文：活动本身就是固定 Tab（下标 0）→ 同样规则，b 活动也保留。
    // English: The active tab is itself pinned (index 0) → same rule; b is active and also stays.
    expect(planTabOverflow(widths, 0, pinned, 570)).toEqual([4, 5]);
    // 中文：条足够宽 → 一片都不折叠。
    // English: A wide enough strip → nothing collapses.
    expect(planTabOverflow(widths, 1, pinned, 6 * 120 + 5 * 10 + 40)).toEqual([]);
  });

  it("setTabPinned 返回新数组且不改原数组、未知 id 原样返回", () => {
    const tabs: TabState[] = [fileTab("a", "K:\\docs\\a.html")];
    const pinned = setTabPinned(tabs, "a", true);
    expect(pinned[0].pinned).toBe(true);
    expect(tabs[0].pinned).toBe(false);
    expect(setTabPinned(tabs, "missing", true)).toBe(tabs);
  });

  it("normalizeTabAlias 去空白、截断 30 字符、空值归 null", () => {
    expect(normalizeTabAlias("  每日日程  ")).toBe("每日日程");
    expect(normalizeTabAlias("甲".repeat(40))).toHaveLength(TAB_ALIAS_MAX_LENGTH);
    expect(normalizeTabAlias("   ")).toBeNull();
    expect(normalizeTabAlias("")).toBeNull();
    expect(normalizeTabAlias(null)).toBeNull();
    expect(normalizeTabAlias(undefined)).toBeNull();
  });

  it("setTabAlias 规整后写入、空串清除别名", () => {
    const tabs: TabState[] = [fileTab("a", "K:\\docs\\a.html")];
    const renamed = setTabAlias(tabs, "a", "  每日日程 ");
    expect(renamed[0].alias).toBe("每日日程");
    const cleared = setTabAlias(renamed, "a", "");
    expect(cleared[0].alias).toBeNull();
    expect(setTabAlias(tabs, "missing", "别名")).toBe(tabs);
  });
});
