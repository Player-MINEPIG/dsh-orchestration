import { join } from "node:path";
export async function testPersonal(browser, { output } = {}) {
  const { startHost } = await import("./browser-native-project.mjs");
  const { Workbench } = await import(
    "../../packages/task-system/dist/workbench.js"
  );
  const { routeStewardIm } = await import(
    "../../packages/task-system/dist/steward-im.js"
  );
  const assert = (await import("node:assert/strict")).default;
  const h = await startHost();
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 980 },
    locale: "zh-CN",
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const { ledger, steward } = h.ctx.taskSystem,
      wb = new Workbench(ledger);
    const names = [
      "DSH Exim",
      "DSH Orchestration",
      "DSH Tavern",
      "雷鸟 IO 眼镜软件",
      "文员 AI 培训",
      "工资核算",
    ];
    for (const [i, title] of names.entries())
      wb.manage("create-" + i, "create_project", {
        projectId: "demo-" + i,
        title,
        goal: "隔离联合验收",
        state: "active",
      });
    const namesB = ["扫码计件", "数据处理", "数据统一"];
    for (const [i, title] of namesB.entries())
      wb.manage("branch-" + i, "create_backlog", {
        backlogId: "branch-" + i,
        projectId: "demo-5",
        title,
      });
    const add = (i, branch, title, due, action = "执行") => {
      const { id } = steward.personalCapture({
        source: "web",
        commandId: "web-" + i,
        text: title,
      });
      steward.personalWrite({
        kind: "file",
        id,
        title,
        commandId: "todo-" + i,
        project: "demo-" + (branch == null ? i : 5),
        branch: branch == null ? null : "branch-" + branch,
        due,
        action,
      });
    };
    for (let i = 0; i < 5; i++)
      add(
        i,
        null,
        [
          "确认群消息转发范围",
          "检查任务回传",
          "选择角色配置",
          "验收眼镜实机",
          "准备培训",
        ][i],
        null,
        i === 3 ? "验收" : "执行",
      );
    add(5, 1, "核对清洗结果", "2026-12-26");
    add(6, 2, "统一字段名称", "2026-12-29");
    const text = "记一下，确认重复扫码判定规则",
      replies = [];
    const event = {
      message: {
        key: "owner-01",
        text,
        sender: { id: "owner", self: false },
        chat: {
          source: "feishu-owner",
          ref: { id: "private-owner", type: "direct" },
        },
      },
      source: { writable: true },
      reply: async (message) => replies.push(message),
    };
    for (let i = 0; i < 2; i++)
      await routeStewardIm(
        event,
        () => assert.fail(),
        [
          {
            sourceId: "feishu-owner",
            userId: "owner",
            chatId: "private-owner",
          },
        ],
        { call: (method, [arg]) => steward[method](arg) },
      );
    assert.equal(replies[0], replies[1]);
    assert.equal(steward.personalInbox({}).items.length, 1);
    await page.goto(h.url);
    await page.waitForFunction(
      () => !document.querySelector("[data-dsh-boot]"),
    );
    const preview = page.getByRole("dialog", {
      name: "预览版说明",
      exact: true,
    });
    if (await preview.isVisible())
      await preview.getByRole("button", { name: "继续", exact: true }).click();
    const frame = page.frameLocator('iframe[title="项目与任务"]'),
      click = (name) =>
        frame.getByRole("button", { name, exact: true }).first().click();
    async function home() {
      await page
        .getByRole("button", { name: "项目与任务", exact: true })
        .click();
      await frame.locator('.primary-nav [data-action="projects"][aria-current="page"]').waitFor();
      await frame.locator(".ov-table").waitFor();
    }
    await home();
    await click("任务");
    await frame.locator(".task-filter-groups").waitFor();
    await page.getByRole("button", { name: "插件", exact: true }).click();
    await home();
    await click("个人收件箱");
    await frame.locator("#personal-text").fill("培训前准备表格练习");
    await click("保存记录");
    await frame.getByText(/已保存 ·/).waitFor();
    assert.equal(steward.personalInbox({}).items.length, 2);
    await frame
      .locator(".archive-row")
      .filter({ hasText: text })
      .getByText("转为本人待办")
      .click();
    await frame.locator("#todo-project").selectOption("demo-5");
    await frame.locator("#todo-branch").selectOption("branch-0");
    await frame.locator("#todo-due").fill("2026-12-23");
    await frame.locator("#todo-action").selectOption({ label: "决策" });
    await click("加入等我处理");
    const row = frame
      .locator(".archive-row")
      .filter({ hasText: "确认重复扫码判定规则" });
    await row.waitFor();
    assert.match(await row.innerText(), /扫码计件/);
    if (output) await page.screenshot({ path: join(output, "personal-a.png") });
    const pay = frame.locator('[data-project="demo-5"]');
    await pay.getByText(/2026-12-23/).waitFor();
    await click("关闭窗口");
    await click("展开工资核算");
    await pay
      .locator(".ov-group button")
      .filter({ hasText: "扫码计件" })
      .click();
    await pay
      .locator(".ov-leaf")
      .getByText("确认重复扫码判定规则", { exact: true })
      .waitFor();
    assert.match(await pay.innerText(), /0 \/ 3/);
    if (output)
      await page.screenshot({ path: join(output, "personal-before.png") });
    await click("等我处理");
    await row.getByText("完成", { exact: true }).click();
    await row.waitFor({ state: "hidden" });
    await click("完成记录");
    await row.waitFor();
    await click("关闭窗口");
    assert.equal(ledger.snapshot().tasks.length, 0);
    assert.equal(h.model.requests.length, 0);
    await pay.getByText(/1 \/ 3/).waitFor();
    assert.match(await pay.innerText(), /2026-12-26/);
    await frame.getByRole("dialog").waitFor({ state: "detached" });
    await click("全局近期窗口 · 7 天");
    await frame.locator("#overview-days").fill("14");
    await click("保存");
    await frame.getByText("全局近期窗口 · 14 天").waitFor();
    const rows = frame.locator(".ov-project"),
      order = () =>
        rows.evaluateAll((els) => els.map((el) => el.dataset.project));
    for (let i = 0; i < 5; i++) {
      const p = frame.locator('[data-project="demo-' + i + '"]');
      await p.locator('[data-action="overview-expand"]').click();
      await p.locator(".ov-group button").first().click();
      await p.locator(".ov-leaf").first().waitFor();
      await p.locator('[data-action="overview-expand"]').click();
      await p.locator(".ov-group").first().waitFor({ state: "hidden" });
    }
    await pay.locator('[data-action="overview-pin"]').click();
    await pay.locator('[data-action="overview-unpin"]').waitFor();
    const other = frame.locator('[data-project="demo-2"]');
    await other.locator('[data-action="overview-pin"]').click();
    await other.locator('[data-action="overview-unpin"]').waitFor();
    await pay.locator('[data-action="overview-up"]').click();
    await frame
      .locator('.ov-project:first-of-type[data-project="demo-5"]')
      .waitFor();
    const manual = await order();
    assert.deepEqual(manual.slice(0, 2), ["demo-5", "demo-2"]);
    for (const col of ["title", "progress", "focus", "due"]) {
      const sort = frame.locator(
        '[data-action="overview-sort"][data-id="' + col + '"]',
      );
      for (let i = 0; i < 3; i++) {
        const before = await sort.getAttribute("aria-label");
        await sort.click();
        await frame
          .locator(
            '[data-action="overview-sort"][data-id="' +
              col +
              '"]:not([aria-label="' +
              before +
              '"])',
          )
          .waitFor();
        assert.equal(
          await frame.locator(".ov-head .selected").count(),
          i === 2 ? 0 : 1,
        );
        assert.deepEqual((await order()).slice(0, 2).sort(), [
          "demo-2",
          "demo-5",
        ]);
      }
      assert.deepEqual(await order(), manual);
    }
    if (output)
      await page.screenshot({ path: join(output, "personal-after.png") });
    await page.reload();
    await page.waitForFunction(
      () => !document.querySelector("[data-dsh-boot]"),
    );
    await home();
    await pay.waitFor();
    assert.deepEqual(await order(), manual);
    await page.setViewportSize({ width: 390, height: 844 });
    await pay.waitFor();
    if (output)
      await page.screenshot({ path: join(output, "personal-mobile.png") });
    assert.equal(ledger.snapshot().tasks.length, 0);

    const { registerExecutor } = await import("../dsh/executor-fixture.mjs");
    registerExecutor(ledger, "fake-worker", {
      nodeId: "worker",
      roles: ["executor"],
      models: [
        { provider: "worker-model", model: "small", reasoningEfforts: ["off"] },
      ],
      capabilities: [],
      workspaceIds: [],
      enabled: true,
      lastSeenAt: new Date().toISOString(),
    });
    const { taskId } = ledger.createTask("authorized", {
      title: "验收隔离计件清单",
    }).value;
    wb.manage("link-agent", "link_backlog_task", {
      backlogId: "branch-1",
      taskId,
    });
    const { runId } = ledger.createRun("authorized-run", {
      taskId,
      route: {
        nodeId: "worker",
        provider: "worker-model",
        model: "small",
        reasoningEffort: "off",
        requiredCapabilities: [],
      },
    }).value;
    const attempt = ledger.claim("claim-pay", {
      runId,
      nodeId: "worker",
      ttlMs: 60000,
    }).value.attempt;
    ledger.submit("agent-review", {
      runId,
      attemptId: attempt.attemptId,
      nodeId: "worker",
      fence: attempt.fence,
      outcome: "partial",
      summary: "模拟差异待验收",
      report: { title: "计件清单", body: "仅隔离示例" },
    });
    await click("等我处理");
    const acceptance = frame
      .locator(".archive-row")
      .filter({ hasText: "验收隔离计件清单" });
    await acceptance.getByText("查看并处理").click();
    await frame.locator('[data-action="task-accept"]').click();
    await frame.locator('[data-action="task-action-confirm"]').click();
    await frame
      .getByText(/2 \/ 4 · 50%/)
      .first()
      .waitFor();
    assert.equal(ledger.getRun(runId).reviewStatus, "accepted");
    assert.equal(ledger.snapshot().runs.length, 1);
    await frame.locator(".task-detail").waitFor();
    await frame
      .getByRole("button", { name: "关闭详情", exact: true })
      .first()
      .click();
    await frame.getByRole("dialog", { name: "等我处理" }).waitFor();
    await acceptance.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
    return { projects: names.length, errors };
  } catch (e) {
    console.log(e.message, errors);
    if (output)
      await page.screenshot({ path: join(output, "personal-fail.png") });
    throw e;
  } finally {
    await ctx.close();
    await h.close();
  }
}
