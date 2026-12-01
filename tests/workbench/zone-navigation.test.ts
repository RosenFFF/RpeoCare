import assert from "node:assert/strict";
import { test } from "node:test";
import { isView, navigation, resolveViewZone } from "../../src/shared/lib/navigation";

test("导航将工作树与安检指向 /local，并保留全部原有视图入口", () => {
  assert.equal(isView("local"), true);
  const local = navigation.find(item => item.id === "local");
  assert.equal(local?.href, "/local");
  assert.equal(local?.label, "工作树与安检");

  const originalViews = ["chat", "overview", "audit", "issues", "pull-requests", "improvements", "studio", "settings"];
  for (const view of originalViews) {
    const entry = navigation.find(item => item.id === view);
    assert.equal(entry?.href, `/${view}`, `检查 ${view} 的导航入口`);
  }
});

test("对话、工作树与代码工作台默认归属本地分区", () => {
  for (const view of ["chat", "local", "studio"] as const) {
    assert.equal(resolveViewZone(view), "local", view);
  }
});

test("概览、议题、拉取请求与改进视图默认归属远程分区", () => {
  for (const view of ["overview", "issues", "pull-requests", "improvements"] as const) {
    assert.equal(resolveViewZone(view), "remote", view);
    assert.equal(resolveViewZone(view, undefined, "local"), "remote", view);
  }
});

test("项目体检优先使用明确指定的分区", () => {
  assert.equal(resolveViewZone("audit", "local", "remote"), "local");
  assert.equal(resolveViewZone("audit", "remote", "local"), "remote");
});

test("项目体检未指定分区时使用回退分区", () => {
  for (const fallback of ["local", "remote"] as const) {
    assert.equal(resolveViewZone("audit", undefined, fallback), fallback);
  }
});

test("从任一分区进入设置时保留当前分区", () => {
  for (const fallback of ["local", "remote"] as const) {
    assert.equal(resolveViewZone("settings", undefined, fallback), fallback);
  }
});
