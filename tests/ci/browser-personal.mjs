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
    for (const [domainId, title, projects] of [
      ["org", "万金公司数字化", [4, 5]],
      ["infra", "AI 基础设施", [0]],
    ]) {
      wb.manage("create-" + domainId, "create_domain", {
        domainId,
        title,
        position: domainId === "org" ? 0 : 1,
      });
      for (const i of projects)
        wb.manage("link-" + domainId + i, "link_domain_project", {
          domainId,
          projectId: "demo-" + i,
        });
    }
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
      await frame
        .locator('.primary-nav [data-action="projects"][aria-current="page"]')
        .waitFor();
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
    await pay.locator('time[datetime="2026-12-23"]').waitFor();
    await click("关闭窗口");
    assert.equal(
      await pay.locator(".ov-main .ov-copy small").innerText(),
      namesB.join("、"),
    );
    const scan = pay.locator(".ov-group").filter({ hasText: "扫码计件" });
    const shared = frame.locator('[data-project="demo-1"]');
    const field = shared.locator(".ov-domain-field");
    const toggle = frame.locator('[data-action="overview-by-domain"]');
    const area = (id) =>
      frame.locator('.ov-domain-block[data-domain="' + id + '"]');
    const title = (id) => area(id).locator(".ov-domain-title");
    const edit = frame.getByRole("dialog", { name: "所属领域", exact: true });
    const choice = (name) => edit.getByRole("checkbox", { name, exact: true });
    assert.deepEqual(await frame.locator(".ov-head button").allTextContents(), [
      "项目",
      "完成比例",
      "当前关注",
      "所属领域",
      "目标日",
    ]);
    await field.click();
    await choice("万金公司数字化").check();
    await choice("AI 基础设施").check();
    assert.equal(
      steward.personalOverview({ project: "demo-1" }).summary.domainCount,
      0,
    );
    await edit.getByRole("button", { name: "保存", exact: true }).click();
    await field.locator(".ov-domain-label").nth(1).waitFor();
    assert.equal(
      await shared.locator(".ov-main").getAttribute("aria-expanded"),
      "false",
    );
    const membership = () =>
      steward.personalOverview({ project: "demo-1" }).summary.domains;
    assert.deepEqual(membership(), ["万金公司数字化", "AI 基础设施"]);
    await field.click();
    await choice("AI 基础设施").uncheck();
    await edit.locator("#domain-create").fill("取消时不创建");
    await edit.getByRole("button", { name: "取消", exact: true }).click();
    assert.deepEqual(membership(), ["万金公司数字化", "AI 基础设施"]);
    assert.equal(
      steward.personalRead({ kind: "domains", project: "demo-1" }).total,
      2,
    );
    // Hold normal background reads too. The row and its tasks must remain
    // interactive even when the central service has not replied.
    const reads =
      /\/api\/taskPluginSettings\/(readBootstrap|personalOverview)$/;
    const gate = Promise.withResolvers();
    const delay = async (route) => {
      await gate.promise;
      await route.continue();
    };
    await page.route(reads, delay);
    try {
      await toggle.click();
      await title("infra").click();
      await shared.waitFor();
      assert.equal(await frame.locator(".ov-project").count(), 2);
      await title("").click();
      assert.deepEqual(
        (
          await frame
            .locator(".ov-project")
            .evaluateAll((els) => els.map((el) => el.dataset.project))
        ).sort(),
        [h.created.projectId, "demo-2", "demo-3"].sort(),
      );
      await title("org").click();
      assert.equal(await frame.locator(".ov-project").count(), 3);
      assert.equal(
        await frame.locator(".ov-domain-title[aria-expanded=true]").count(),
        1,
      );
      await shared.waitFor();
      const main = pay.locator(".ov-main .ov-subject");
      await main.click();
      await pay.locator('.ov-main[aria-expanded="true"]').waitFor();
      await scan.locator(".ov-meter").click();
      const leaf = pay
        .locator(".ov-leaf")
        .getByText("确认重复扫码判定规则", { exact: true });
      await leaf.waitFor();
      await main.click();
      await leaf.waitFor({ state: "hidden" });
      await main.click();
      await leaf.waitFor();
    } finally {
      gate.resolve();
      await page.unrouteAll({ behavior: "wait" });
    }
    assert.match(await pay.innerText(), /0 \/ 3/);
    // This project has no coordinator session. Its detail and return path still
    // work without requesting access to chat-only linked topics.
    await pay.locator('[data-action="project"]').click();
    await frame
      .locator(".project-detail-summary")
      .getByText("隔离联合验收")
      .waitFor();
    assert.equal(await frame.locator('[data-action="chat"]').count(), 0);
    const back = frame.locator('.topbar [data-action="nav-back"]');
    await back.click();
    await pay.locator(".ov-leaf").getByText("确认重复扫码判定规则").waitFor();
    assert.equal(await title("org").getAttribute("aria-expanded"), "true");
    if (output)
      await page.screenshot({ path: join(output, "personal-by-domain.png") });
    await title("org").click();
    assert.equal(await frame.locator(".ov-project").count(), 0);
    const beforeOrder = steward.personalOverview({}).revision;
    const source = await area("infra").locator(".ov-grip").boundingBox();
    const destination = await title("org").boundingBox();
    await page.mouse.move(
      source.x + source.width / 2,
      source.y + source.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(destination.x + 65, destination.y + 10, { steps: 7 });
    await frame.locator(".ov-ghost").waitFor();
    await page.mouse.up();
    await frame
      .locator('.ov-domain-block:first-of-type[data-domain="infra"]')
      .waitFor();
    assert.deepEqual(membership(), ["AI 基础设施", "万金公司数字化"]);
    assert.equal(steward.personalOverview({}).revision, beforeOrder);
    await toggle.click();
    await pay.locator(".ov-leaf").getByText("确认重复扫码判定规则").waitFor();
    await frame.locator('[data-action="schedules"]').click();
    await frame.locator('[data-action="create-schedule"]').waitFor();
    await back.click();
    await pay.locator(".ov-leaf").getByText("确认重复扫码判定规则").waitFor();
    assert.equal(await frame.locator(".project-grid,.project-card").count(), 0);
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
    await pay.locator('.ov-main time[datetime="2026-12-26"]').waitFor();
    assert.equal(await pay.locator(".ov-main .ov-bar .ov-done").count(), 1);
    assert.equal(await pay.locator(".ov-main .ov-bar .ov-mine").count(), 2);
    await scan.locator(".ov-date").click();
    await pay.locator(".ov-leaf").waitFor({ state: "hidden" });
    await frame.getByRole("dialog").waitFor({ state: "detached" });
    await click("全局近期窗口 · 7 天");
    await frame.locator("#overview-days").fill("14");
    await click("保存");
    await frame.getByRole("button", { name: "全局近期窗口 · 14 天" }).waitFor();
    const rows = frame.locator(".ov-project"),
      order = () =>
        rows.evaluateAll((els) => els.map((el) => el.dataset.project));
    for (let i = 0; i < 5; i++) {
      const p = frame.locator('[data-project="demo-' + i + '"]');
      await p.locator(".ov-name strong").first().click();
      await p.locator(".ov-group").first().click();
      await p.locator(".ov-leaf").first().waitFor();
      await p.locator('[data-action="overview-expand"]').click();
      await p.locator(".ov-group").first().waitFor({ state: "hidden" });
    }
    await pay.locator('[data-action="overview-pin"]').click();
    await pay.locator('[data-action="overview-unpin"]').waitFor();
    const other = frame.locator('[data-project="demo-2"]');
    await other.locator('[data-action="overview-pin"]').click();
    await other.locator('[data-action="overview-unpin"]').waitFor();
    assert.equal(
      await frame
        .locator('[data-action="overview-up"],[data-action="overview-down"]')
        .count(),
      0,
    );
    assert.equal(
      await other.locator(".ov-main").getAttribute("aria-expanded"),
      "false",
    );
    assert.equal(
      await pay.locator(".ov-main").getAttribute("aria-expanded"),
      "true",
    );
    const drag = async (source, target, ratio, beforeDrop) => {
      const grip = source.locator(".ov-grip");
      await grip.scrollIntoViewIfNeeded();
      const a = await grip.boundingBox(),
        b = await target.locator(".ov-main").boundingBox();
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + 70, b.y + b.height * ratio, { steps: 8 });
      await frame.locator(".ov-ghost").waitFor();
      await beforeDrop?.();
      await page.mouse.up();
      await frame.locator(".ov-ghost").waitFor({ state: "detached" });
    };
    const initial = await order(),
      rev = () => steward.personalOverview({}).revision;
    const ordinary = frame.locator('[data-project="demo-0"]');
    const beforeConflict = rev();
    await drag(pay, other, 0.25, () =>
      steward.personalWrite({
        kind: "order",
        project: "demo-2",
        commandId: "unpin-from-another-client",
        operation: "unpin",
        revision: beforeConflict,
      }),
    );
    await frame
      .locator("#toast")
      .filter({ hasText: "项目顺序已变化" })
      .waitFor();
    await other.locator('[data-action="overview-pin"]').waitFor();
    assert.equal(rev(), beforeConflict + 1);
    await other.locator('[data-action="overview-pin"]').click();
    await other.locator('[data-action="overview-unpin"]').waitFor();
    const beforeDrag = rev();
    await drag(pay, ordinary, 0.8);
    await drag(pay, other, 0.2, () => page.keyboard.press("Escape"));
    assert.equal(rev(), beforeDrag);
    assert.deepEqual(await order(), initial);
    await drag(pay, other, 0.25);
    await frame
      .locator('.ov-project:first-of-type[data-project="demo-5"]')
      .waitFor();
    assert.equal(rev(), beforeDrag + 1);
    assert.equal(
      await pay.locator(".ov-main").getAttribute("aria-expanded"),
      "true",
    );
    await pay.locator(".ov-main time").click();
    await pay.locator(".ov-group").first().waitFor({ state: "hidden" });
    const last = frame.locator('[data-project="demo-4"]');
    await drag(ordinary, last, 0.75);
    await frame
      .locator('[data-project="demo-4"] + [data-project="demo-0"]')
      .waitFor();
    assert.equal(rev(), beforeDrag + 2);
    const manual = await order();
    assert.deepEqual(manual, [
      "demo-5",
      "demo-2",
      ...initial.slice(2).filter((id) => id !== "demo-0"),
      "demo-0",
    ]);
    await ordinary.locator(".ov-grip").press("Alt+ArrowUp");
    await frame
      .locator('[data-project="demo-0"] + [data-project="demo-4"]')
      .waitFor();
    await ordinary.locator(".ov-grip").press("Alt+ArrowDown");
    await frame
      .locator('[data-project="demo-4"] + [data-project="demo-0"]')
      .waitFor();
    assert.deepEqual(await order(), manual);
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
        assert.equal((await frame.locator(".ov-grip").count()) > 0, i === 2);
        assert.deepEqual((await order()).slice(0, 2).sort(), [
          "demo-2",
          "demo-5",
        ]);
      }
      assert.deepEqual(await order(), manual);
    }
    const search = frame.locator("#project-search");
    await search.pressSequentially("DSH", { delay: 85 });
    await pay.waitFor({ state: "hidden" });
    await frame.getByText("找到 3 个项目", { exact: false }).waitFor();
    assert.equal(await search.inputValue(), "DSH");
    assert.ok(await search.evaluate((el) => document.activeElement === el));
    assert.equal(await frame.locator(".ov-grip").count(), 0);
    await search.fill("没有匹配项目");
    await frame.getByText("没有匹配的项目", { exact: true }).waitFor();
    await search.fill("");
    await pay.waitFor();
    assert.deepEqual(await order(), manual);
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
    await field.click();
    await edit.locator("#domain-create").fill("技术合作");
    await edit.getByRole("button", { name: "保存", exact: true }).click();
    await field.getByText("+1", { exact: true }).waitFor();
    assert.equal(
      steward.personalOverview({ project: "demo-1" }).summary.domainCount,
      3,
    );
    await toggle.click();
    await title("org").click();
    assert.deepEqual(
      await order(),
      manual.filter((id) => ["demo-1", "demo-4", "demo-5"].includes(id)),
    );
    assert.equal(
      (await order())[0],
      "demo-5",
      "pin persists within the domain",
    );
    await title("infra").click();
    assert.equal(await frame.locator(".ov-project").count(), 2);
    await toggle.click();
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
    await pay.locator('.ov-meter[title*="50%"]').waitFor();
    assert.match(await pay.locator(".ov-ratio").innerText(), /2 \/ 4/);
    assert.equal(ledger.getRun(runId).reviewStatus, "accepted");
    assert.equal(ledger.snapshot().runs.length, 1);
    await frame.locator(".task-detail").waitFor();
    await frame
      .getByRole("button", { name: "关闭详情", exact: true })
      .first()
      .click();
    await frame.getByRole("dialog", { name: "等我处理" }).waitFor();
    await acceptance.waitFor({ state: "detached" });
    await click("关闭窗口");
    await page.setViewportSize({ width: 1440, height: 980 });
    for (let i = 0; i < 16; i++) {
      wb.manage("extra-" + i, "create_project", {
        projectId: "extra-" + i,
        title:
          i === 0 ? "多语言 " + "LongProjectName".repeat(8) : "更多项目 " + i,
        goal: "分页验证",
        state: "active",
      });
    }
    await click("项目");
    await frame.locator(".ov-project").nth(19).waitFor();
    const long = frame.locator('[data-project="extra-0"]');
    await long.waitFor();
    assert.ok(
      await long.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    // Beyond the inline page, changing the selected group must never show
    // unrelated projects while the server is computing the new page.
    await toggle.click();
    await title("org").click();
    await area("org").locator('[data-project="demo-5"]').waitFor();
    assert.deepEqual(
      await order(),
      manual.filter((id) => ["demo-1", "demo-4", "demo-5"].includes(id)),
    );
    const gatePage = Promise.withResolvers();
    const stall = async (route) => {
      await gatePage.promise;
      await route.continue();
    };
    await page.route(reads, stall);
    try {
      await title("infra").click();
      await area("infra").getByRole("status").waitFor();
      assert.equal(await rows.count(), 0);
    } finally {
      gatePage.resolve();
      await page.unrouteAll({ behavior: "wait" });
    }
    await area("infra").locator('[data-project="demo-1"]').waitFor();
    assert.equal(await rows.count(), 2);
    await toggle.click();
    await rows.nth(19).waitFor();
    assert.equal(await long.locator(".ov-entry .ov-actions").count(), 1);
    const firstPage = await order(),
      cross = firstPage.at(-1);
    const moveAcrossPage = async (edge, source, destination) => {
      await frame.locator(source).scrollIntoViewIfNeeded();
      const grip = frame.locator('[data-project="' + cross + '"] .ov-grip');
      const box = await grip.boundingBox();
      await page.mouse.move(box.x + 10, box.y + 12);
      await page.mouse.down();
      await page.mouse.move(box.x + 18, box.y + 12);
      const zone = frame.locator('[data-drop-page="' + edge + '"]');
      await zone.waitFor();
      const target = await zone.boundingBox();
      await page.mouse.move(target.x + 30, target.y + 10, { steps: 6 });
      await page.mouse.up();
      await frame.locator(destination).waitFor();
    };
    await moveAcrossPage(
      "after",
      ".ov-links",
      ".ov-project:first-of-type[data-project='" + cross + "']",
    );
    assert.equal((await order())[0], cross);
    await moveAcrossPage(
      "before",
      ".ov-head",
      ".ov-project:nth-of-type(20)[data-project='" + cross + "']",
    );
    assert.deepEqual(await order(), firstPage);
    for (let i = 0; i < 12; i++)
      wb.manage("new-domain-" + i, "create_domain", {
        domainId: "extra-domain-" + i,
        title: "跨页领域 " + i,
        position: 10 + i,
      });
    await long.locator(".ov-domain-field").click();
    await choice("万金公司数字化").check();
    await edit.getByRole("button", { name: "下一页", exact: true }).click();
    await choice("跨页领域 11").check();
    await edit.getByRole("button", { name: "上一页", exact: true }).click();
    await choice("万金公司数字化").waitFor();
    assert.ok(await choice("万金公司数字化").isChecked());
    await edit.getByRole("button", { name: "保存", exact: true }).click();
    await long.locator(".ov-domain-label").nth(1).waitFor();
    await toggle.click();
    await frame
      .locator('[data-action="overview-group-page"]')
      .filter({ hasText: "下一页" })
      .click();
    await title("extra-domain-11").click();
    await area("extra-domain-11").locator('[data-project="extra-0"]').waitFor();
    assert.deepEqual(await order(), ["extra-0"]);
    await toggle.click();
    await rows.nth(19).waitFor();
    await page.setViewportSize({ width: 320, height: 760 });
    await long.locator(".ov-main").click();
    await long.locator(".ov-empty").waitFor();
    const overflow = await frame
      .locator(".ov-page,.ov-table,.ov-row,.ov-controls,.task-header")
      .evaluateAll((els) =>
        els
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.className),
      );
    assert.deepEqual(overflow, []);
    assert.equal(ledger.snapshot().runs.length, 1);
    assert.deepEqual(errors, []);
    return {
      projects: names.length,
      crossPageDrag: true,
      multipleDomains: true,
      domainPages: true,
      errors,
    };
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
