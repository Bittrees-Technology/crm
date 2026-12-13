// Render the real workspace against an in-memory transport. No credentials or database.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { build } from "esbuild";

const bundle = await build({
  write: false,
  outfile: "inmemory.js",
  stdin: {
    contents:
      'import React from "react";import {createRoot} from "react-dom/client";import App from "./app/(workspace)/page.tsx";createRoot(document.querySelector("#root")).render(<App/>);',
    loader: "tsx",
    resolveDir: process.cwd(),
  },
  define: { "process.env.NODE_ENV": '"production"' },
  jsx: "automatic",
  bundle: true,
});
const b = await chromium.launch();
const errors = [];
async function run(width, role = "owner", mixed = false, large = false) {
  const ctx = await b.newContext({
    viewport: { width, height: 844 },
    timezoneId: "UTC",
    serviceWorkers: "block",
    isMobile: width < 500,
    hasTouch: width < 500,
  });
  try {
    const p = await ctx.newPage();
    p.setDefaultTimeout(6000);
    p.on("pageerror", (e) => errors.push(e.message));
    const id = (i) => "00000000-0000-4000-8000-" + ("" + i).padStart(12, "0"),
      w = id(1),
      user = id(2),
      stamp = new Date().toISOString(),
      day = (n) =>
        new Date(Date.now() + n * 86400000).toISOString().slice(0, 10),
      me = {
        features: { ai: true, leads: true },
        user: { id: user, name: "Jo Parker" },
        workspaces: [{ id: w, name: "Willow Studio", role }],
        identities: [
          { kind: "email", value: "jo@example.org" },
          { kind: "ethereum", value: "0x" + "5".repeat(40) },
        ],
      },
      options = {
        timeZone: "UTC",
        assignment: "mine",
        daysAhead: 7,
        workspaceIds: null,
        kinds: ["tasks", "opportunities"],
        includeOverdue: true,
      },
      records = [],
      rec = (i, kind, name, extra = {}) =>
        records.push({
          id: id(i),
          kind,
          version: 1,
          created_at: stamp,
          updated_at: stamp,
          stage_changed_at: stamp,
          data: {
            name,
            email: "",
            organizationId: "",
            personId: "",
            projectId: "",
            opportunityId: "",
            ownerId: user,
            title: "",
            website: "",
            category: "",
            source: "",
            description: "",
            nextAction: "",
            dueDate: "",
            stage: "Introduction",
            value: 0,
            currency: "EUR",
            status: "Open",
            wallet: "",
            communication: "Unknown",
            ...extra,
          },
        });
    rec(3, "organizations", "Riverbend Press", {
      website: "https://example.org",
    });
    rec(4, "people", "Lou Griffin", {
      organizationId: id(3),
      title: "Operations director",
      email: "lou@example.org",
      communication: "Do not contact",
    });
    rec(5, "projects", "Lisbon Exhibition", { organizationId: id(3) });
    rec(6, "notes", "Book show planning", {
      personId: id(4),
      projectId: id(5),
      description: "Discussed print quantities",
    });
    for (let n = 0; n < 9; n++)
      rec(n + 10, "tasks", "Review chapter " + (n + 1), {
        dueDate: day(n - 4),
        projectId: id(5),
        personId: id(4),
      });
    rec(30, "opportunities", "Autumn catalogue", {
      nextAction: "Confirm terms",
      dueDate: day(6),
      value: 12400,
      stage: "Proposal",
      personId: id(4),
      organizationId: id(3),
    });
    rec(31, "opportunities", "Design service", {
      value: 3100,
      currency: "USD",
      stage: "Discovery",
      nextAction: "Review sample",
      dueDate: day(14),
    });
    const snap = {
      role,
      members: [{ id: user, name: "Jo Parker", role }],
      records,
      revision: "1",
      audit: [],
    };

    const views = [],
      created = [];
    if (large)
      for (let i = 1; i <= 500; i++)
        rec(100 + i, "people", "Colleague " + i, { organizationId: id(3) });

    if (mixed) {
      records.splice(4);
      [
        "done",
        "cancelled",
        "needs_review",
        "blocked",
        "assigned",
        "in_progress",
        "open",
        "Done",
        "Open",
      ].forEach((status, i) =>
        rec(45 + i, "tasks", "Item " + status, {
          projectId: id(5),
          dueDate: day(-1),
          status,
          ...(i < 7
            ? { workId: id(245 + i), reviewMode: "human", workRevision: 1 }
            : {}),
        }),
      );
      records[4].data.reviewState = "accepted";
      records[6].data.priority = "high";
      records[6].data.category = "AI review";
      records[6].data.reviewState = "pending";
      records[6].data.dueAt = day(-1) + "T14:00:00Z";
      records[1].data.projectId = id(5);
      records[1].data.investorVerification = "Incomplete";
      rec(61, "notes", "Review draft", {
        projectId: id(5),
        source: "Local AI task " + id(47),
      });
      options.includeOverdue = false;
      snap.limited = role === "viewer";
      if (snap.limited) records.splice(4, 1);
    }
    await ctx.route("**/*", (r) => {
      let u = new URL(r.request().url()),
        k = u.pathname.slice(5);
      if (u.hostname !== "fixture.test") return r.abort();
      if (u.pathname === "/")
        return r.fulfill({
          contentType: "text/html",
          body: '<!doctype html><html lang="en"><head><title>CRM</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>',
        });
      const method = r.request().method();
      if (method !== "GET") {
        const body = r.request().postDataJSON();
        if (k === "me/views" && role === "owner") {
          const i = views.findIndex(
            (v) => v.name === (body.renameFrom || body.name),
          );
          if (i >= 0) views.splice(i, 1);
          if (method === "POST") views.push(body.view);
          return r.fulfill({ json: views });
        }
        if (
          k === "workspaces/" + w + "/records" &&
          method === "POST" &&
          role === "owner" &&
          !body.id
        ) {
          rec(71, body.kind, body.data.name, body.data);
          created.push(body);
          return r.fulfill({ json: records.at(-1) });
        }
        errors.push(method + " " + k);
        return r.abort();
      }
      let json =
        k === "me"
          ? me
          : k === "me/views"
            ? views
            : k === "me/digest"
              ? { options, enabled: false }
              : k === "workspaces/" + w
                ? snap
                : k.endsWith("investor-research")
                  ? { assessments: [] }
                  : k.endsWith("private-note")
                    ? { content: "", version: 0 }
                    : k.endsWith("timeline")
                      ? { events: [] }
                      : k.endsWith("invites")
                        ? { invites: [] }
                        : {};
      return r.fulfill({ json });
    });
    const btn = (name) =>
      p.getByRole("button", { name, exact: typeof name === "string" });
    const dlg = p.locator("dialog[open]").last();
    const row = p.locator("button.record-link");
    const escape = async () => {
      await p.keyboard.press("Escape");
      await dlg.waitFor({ state: "hidden" });
    };
    const nav = async (s) => {
      if (await p.locator(".mobile-menu").isVisible())
        await p.locator(".mobile-menu").click();
      await p.locator("aside button").filter({ hasText: s }).first().click();
      await p.locator("main h1").filter({ hasText: s }).waitFor();
    };
    const check = async (name, audit = false) => {
      const overflow = await p.evaluate(() =>
        [
          document.documentElement,
          ...document.querySelectorAll(
            "dialog[open],.toolbar,.task-row,.project-overview,.result-list,.settings-grid .panel,.button-stack",
          ),
        ]
          .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
          .map((el) => [el.className, el.scrollWidth - el.clientWidth]),
      );
      assert.deepEqual(
        overflow,
        [],
        name + " " + width + " " + JSON.stringify(overflow),
      );
      if (audit) {
        const issues = (
          await new AxeBuilder({ page: p })
            .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
            .analyze()
        ).violations.map((v) => [v.id, v.nodes[0]?.target]);
        if (issues.length) errors.push([width, name, issues]);
      }
    };
    const render = async (view) => {
      await p.goto("https://fixture.test/?view=" + view);
      await p.addStyleTag({
        content:
          readFileSync("app/globals.css", "utf8") + bundle.outputFiles[1].text,
      });
      await p.addScriptTag({ content: bundle.outputFiles[0].text });
      await p.locator("main h1").waitFor();
    };
    const full = width === 1366 || width === 390;
    if (large) {
      await render("people");
      await btn(/Show more/).waitFor();
      assert.equal(await row.count(), 75);
      await btn(/Show more/).click();
      assert.equal(await row.count(), 150);
      await p.getByLabel("Search records").fill("Colleague 500");
      await row.press("Enter");
      await btn("Schedule follow-up").click();
      const contact = dlg.getByLabel("Contact", { exact: true });
      assert.equal(await contact.inputValue(), id(600));
      assert.equal(await contact.locator("option").count(), 102);
      await dlg.getByLabel("Find contact").fill("Colleague 499");
      await contact.selectOption(id(599));
      assert.equal(await contact.inputValue(), id(599));
      await dlg.getByLabel("Find contact").fill("Colleague 500");
      await contact.selectOption(id(600));
      await dlg.getByLabel("Task", { exact: true }).fill("Proofread artwork");
      await dlg.getByLabel("Due date", { exact: true }).fill(day(1));
      await btn("Save record").click();
      await dlg.waitFor({ state: "hidden" });
      assert.equal(created.length, 1);
      assert.equal(created[0].data.personId, id(600));
      assert.equal(created[0].data.name, "Proofread artwork");
      assert.equal(
        await p.getByLabel("Search records").inputValue(),
        "Colleague 500",
      );
      await p.waitForFunction(() =>
        document.activeElement?.classList.contains("record-link"),
      );
      await nav("Tasks");
      await row.filter({ hasText: "Proofread artwork" }).waitFor();
      await check("Linked task");
      console.log("Passed", width, "501 contacts and linked save");
      return;
    }
    await render("today");
    if (!mixed) {
      await btn("View all 10 follow-ups").click();
      assert.deepEqual(await p.locator(".task-open strong").allTextContents(), [
        ...records.slice(4, 13).map((r) => r.data.name),
        "Confirm terms",
      ]);
      await check("Today", full);
      await p
        .locator(".metric")
        .filter({ hasText: "Follow-ups" })
        .first()
        .click();
      assert.deepEqual(
        await dlg.locator(".result-list strong").allTextContents(),
        records.slice(4, 14).map((r) => r.data.name),
      );
      await escape();
      await nav("People");
      const search = p.getByLabel("Search records");
      await search.fill("organizationId");
      assert.equal(await row.count(), 0);
      await btn("Clear filters").click();
      await search.fill("Riverbend Press");
      await row.first().waitFor();
      assert.equal(await row.count(), 1);
      assert.match(await row.innerText(), /Do not contact/);
      const shortcuts = p.locator('a[href^="mailto:"], a[href^="tel:"]');
      assert.equal(await shortcuts.count(), 0);
      await check("People", full);
      await p.locator(".file-actions summary").click();
      await btn("Export filtered CSV").waitFor();
      await check("More");
      await p.keyboard.press("Escape");
      await row.press("Enter");
      await dlg.waitFor();
      assert.equal(await shortcuts.count(), 0);
      await check("Profile", full);
      await p.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: { writeText: async (url) => (window.copied = url) },
        });
      });
      await btn("Copy link").click();
      assert.equal(
        await p.evaluate(() => window.copied),
        "https://fixture.test/?workspace=" + w + "&view=people&record=" + id(4),
      );
      await btn("Schedule follow-up").click();
      assert.equal(
        await dlg
          .getByRole("combobox", { name: "Contact", exact: true })
          .inputValue(),
        id(4),
      );
      await check("Create task");
      await escape();
      await p.waitForFunction(() =>
        document.activeElement?.classList.contains("record-link"),
      );
      assert.equal(await search.inputValue(), "Riverbend Press");
      await btn("Filters & sort (1)").click();
      await p.getByLabel("Contact availability").selectOption({ index: 1 });
      await nav("Organizations");
      assert.equal(await search.inputValue(), "");
      assert.equal(
        await p.getByLabel("Contact availability").inputValue(),
        "all",
      );
      await nav("Opportunities");
      await check("Opportunities", full);
      if (width < 721) {
        assert.equal(
          await p.getByTitle("Table view").getAttribute("aria-pressed"),
          "true",
        );
        assert.match(await row.first().innerText(), /12,400.*Confirm terms/);
        await p.getByTitle("Board view").click();
        await nav("People");
        await nav("Opportunities");
        assert.equal(
          await p.getByTitle("Board view").getAttribute("aria-pressed"),
          "true",
        );
      }
      await nav("Settings");
      await check("Settings", width === 320);
      assert.equal(
        await p
          .locator(".settings-jump a")
          .evaluateAll((links) =>
            links.every((a) => document.querySelector(a.hash)),
          ),
        true,
      );
      await nav("Reports");
      await p
        .locator(".metric")
        .filter({ hasText: "Overdue follow-ups" })
        .click();
      assert.equal(await dlg.locator(".result-list button").count(), 4);
      await escape();
      await p.getByLabel("Due from").fill(day(-2));
      await p.getByLabel("Report project").selectOption(id(5));
      assert.match(await p.locator(".metric").first().innerText(), /\b2\b/);
      await check("Reports", full);
      await nav("Projects");
      await row.first().click();
      await dlg.getByLabel("Browse project").selectOption("People");
      assert.match(
        await dlg.locator(".result-list").innerText(),
        /Lou Griffin/,
      );
      await dlg.getByLabel("Browse project").selectOption("Unfinished");
      await btn("Show all 9").click();
      assert.equal(await dlg.locator(".result-list button").count(), 9);
      await check("Project", full);
      await dlg.locator(".result-list button").first().click();
      await dlg.filter({ hasText: "Review chapter 1" }).waitFor();
      await escape();
      await p.waitForFunction(() =>
        document.activeElement?.classList.contains("record-link"),
      );
      await row.first().click();
      await btn("Add note").click();
      assert.equal(
        await dlg
          .getByRole("combobox", { name: "Project", exact: true })
          .inputValue(),
        id(5),
      );
      await escape();
    } else {
      await nav("Reports");
      assert.match(await p.locator(".metric").first().innerText(), /\b6\b/);
      if (await p.locator(".mobile-menu").isVisible())
        await p.locator(".mobile-menu").click();
      await btn("Show 6 unfinished tasks").click();
      await btn("Clear all").waitFor();
      assert.equal(await row.count(), 6);
      await btn("Clear all").click();
      assert.equal(await row.count(), role === "viewer" ? 8 : 9);
      assert.equal(
        await p.getByLabel(/^Due date for Item /).count(),
        role === "viewer" ? 0 : 2,
      );
      await btn("Filters & sort").click();
      await p.getByLabel("Task status").selectOption("needs_review");
      await p.getByLabel("Task priority").selectOption("high");
      await p.getByLabel("Open work due").selectOption("overdue");
      await p
        .getByRole("combobox", { name: "Owner", exact: true })
        .selectOption(user);
      await p
        .getByRole("combobox", { name: "Project", exact: true })
        .selectOption(id(5));
      assert.equal(await row.count(), 1);
      await check("Filters", full && role === "owner");
      await row.click();
      assert.match(await dlg.innerText(), /Awaiting independent review/);
      assert.equal(await btn("Edit record").count(), 0);
      await escape();
      if (role === "owner") {
        await btn("Save view").click();
        await p.getByLabel("View name").fill("Review");
        await dlg.getByText("Save view", { exact: true }).click();
        await btn("Clear all").click();
        assert.equal(await row.count(), 9);
        await p
          .getByLabel("Saved views", { exact: true })
          .selectOption("Review");
        assert.equal(await row.count(), 1);
        await btn("Manage views").click();
        await btn("Rename").click();
        await p.getByLabel("View name").fill("New review");
        await btn("Save new name").click();
        await btn("Manage views").click();
        assert.equal(views.length, 1);
        assert.equal(views[0].name, "New review");
        p.once("dialog", (d) => d.accept());
        await btn("Delete").click();
        await btn("Delete").waitFor({ state: "hidden" });
        await escape();
        assert.equal(views.length, 0);
      }
      await nav("Projects");
      await row.first().click();
      const overview = dlg.locator(".project-overview");
      await overview.waitFor();
      assert.match(
        await overview.innerText(),
        role === "viewer" ? /1 of 7 tasks done/ : /2 of 8 tasks done/,
      );
      assert.equal(await btn("Add note").count(), role === "viewer" ? 0 : 1);
      assert.equal(
        (await overview.innerText()).includes("Limited access"),
        role === "viewer",
      );
      await check("Mixed project", full && role === "viewer");
      await overview.getByLabel("Browse project").selectOption("AI drafts");
      assert.equal(
        await overview.locator(".result-list strong").innerText(),
        "Review draft",
      );
      await overview.locator(".result-list button").click();
      await dlg.getByText(/Independent approval unconfirmed/).waitFor();
      await escape();
      await row.first().click();
      await overview
        .getByLabel("Browse project")
        .selectOption("Validation accepted");
      assert.equal(
        await overview.locator(".result-list button").count(),
        role === "viewer" ? 0 : 1,
      );
      await escape();
    }
    assert.deepEqual(created, []);
    console.log("Passed", width, role, mixed ? "mixed" : "ordinary");
  } finally {
    await ctx.close();
  }
}
try {
  for (const width of [390, 1366]) await run(width, "owner", false, true);
  for (const width of [390, 1366, 320, 768]) await run(width);
  for (const width of [390, 1366])
    for (const role of ["owner", "editor", "viewer"])
      await run(width, role, true);
  assert.deepEqual(errors, []);
} finally {
  await b.close();
}
