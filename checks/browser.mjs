import { sample, checkDiagrams } from "./diagrams.mjs";
import { backlog, saveVectors } from "../src/search.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { parseReport } from "../src/catalog.ts";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { signedMessage } from "../src/machine.ts";
import { chromium, expect } from "@playwright/test";
import { openDatabase, migrate } from "../src/db.ts";
import { server } from "../src/http.ts";

async function checkHelp(owner, origin, apiOrigin, pair) {
  const page = await owner.newPage();
  await page.goto(origin + "/");
  await page.getByRole("link", {name:"Help",exact:true}).click();
  const topics = page.getByRole("navigation", { name: "Help topics" });
  await page.getByLabel("Needs definition").check();
  const card = page.locator(".type-list article").filter({ hasText: "Incorrect result" });
  await card.getByRole("button", { name: "Define" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Reference code").fill("R1");
  await dialog.getByLabel("Group").fill("Results");
  await dialog.getByLabel("Definition").fill("The result differs from the expected output.");
  await dialog.getByLabel("How to distinguish").fill("Check <b>output</b> before timing.");
  await dialog.getByLabel("Example").fill("<b>wrong count</b>");
  await dialog.getByRole("button", {name:"Save"}).click();
  await expect(card).toContainText("<b>wrong count</b>");
  await expect(card.locator("b")).toHaveCount(0);
  await page.getByLabel("Search bug types").fill("R1");
  await page.getByRole("combobox", {name:"Group",exact:true}).selectOption("Results");
  const project = await card.locator(".row span").innerText();
  const name = project.split(" · ")[0];
  async function signedRequest(path, value) {
    const body = value ? JSON.stringify(value) : "";
    const method = value ? "POST" : "GET";
    const time = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(24).toString("base64url");
    const signed = signedMessage(apiOrigin, method, path, "test", "Analyst", time, nonce, Buffer.from(body));
    return owner.request.fetch(apiOrigin + path, {method, data:value ? body : undefined, headers:{
      "content-type":"application/json", "x-fb-device":"test", "x-fb-actor":Buffer.from("Analyst").toString("base64url"),
      "x-fb-time":time, "x-fb-nonce":nonce, "x-fb-signature":sign("sha256",signed,pair.privateKey).toString("base64url"),
    }});
  }
  const endpoint = "/agent/api/bug-types/dictionary";
  const rows = await (await signedRequest(endpoint + "?project=" + encodeURIComponent(name))).json();
  const entry = rows.find(r => r.bug_type === "Incorrect result");
  assert.equal(entry.code,"R1");
  await card.getByRole("button",{name:"Edit definition"}).click();
  const edit = {project:name,bug_type:entry.bug_type,revision:entry.revision,description:"New definition"};
  assert.equal((await signedRequest(endpoint, edit)).status(),200);
  await dialog.getByLabel("Definition").fill("New local draft");
  await dialog.getByRole("button",{name:"Save"}).click();
  await expect(dialog.getByRole("alert")).toContainText("changed");
  await expect(dialog.getByLabel("Definition")).toHaveValue("New local draft");
  await dialog.getByRole("button",{name:"Cancel"}).click();
  await page.reload();
  await expect(card).toContainText("New definition");
  await card.getByRole("link").click();
  await expect(page.locator(".finding")).toHaveCount(1);
  const label = page.locator('[data-inline="bug_type"]').getByRole("button");
  const info = page.getByRole("button", {name:/Bug type definition for/});
  const hint = page.getByRole("tooltip");
  // Leave room for "result (?)" on line two, but not for the full name.
  const inline = await page.locator(".type-value").evaluate(field => {
    const sample = document.createElement("div");
    sample.style.width = "11ch";
    sample.append(field.cloneNode(true));
    document.body.append(sample);
    const range = document.createRange();
    range.selectNodeContents(sample.querySelector(".inline-value"));
    const lines = [...range.getClientRects()];
    const help = sample.querySelector(".type-info");
    const box = help.getBoundingClientRect();
    const last = lines.at(-1);
    const result = {
      text: sample.textContent,
      lines: lines.length,
      sameLine: box.top < last.bottom && box.bottom > last.top,
      gap: box.left - last.right,
    };
    sample.remove();
    return result;
  });
  assert.equal(inline.text, "Incorrect result (?)");
  assert.equal(inline.lines, 2);
  assert(inline.sameLine && inline.gap > 0 && inline.gap < 8, JSON.stringify(inline));
  let lookups = 0;
  page.on("request", req => {
    if (req.url().includes("/api/bug-types/dictionary?project=")) lookups++;
  });
  await label.hover();
  await expect(hint).toContainText("New definition");
  await expect(hint).toContainText("How to distinguish");
  await expect(hint).toContainText("Check <b>output</b> before timing.");
  await expect(hint.locator("b")).toHaveCount(0);
  const column = await label.locator("xpath=ancestor::td").boundingBox();
  const popup = await hint.boundingBox();
  assert(popup.x >= column.x + column.width || popup.x + popup.width <= column.x);
  await hint.hover();
  await expect(hint).toBeVisible();
  await page.mouse.move(1, 1);
  await expect(hint).toHaveCount(0);
  await info.click();
  await expect(hint).toContainText("New definition");
  await info.click();
  await expect(hint).toHaveCount(0);
  await info.press("Shift+Tab");
  await expect(label).toBeFocused();
  await expect(hint).toContainText("New definition");
  await page.keyboard.press("Escape");
  await expect(hint).toHaveCount(0);
  await label.press("Enter");
  await expect(page.locator('[data-inline="bug_type"] input')).toBeFocused();
  await page.keyboard.press("Escape");
  assert.equal(lookups, 1);
  await page.locator(".finding > a").click();
  await expect(page.locator("aside")).toBeVisible();
  await label.hover();
  await expect(hint).toContainText("New definition");
  await label.click();
  await expect(hint).toHaveCount(0);
  await expect(page.locator('[data-inline="bug_type"] input')).toBeFocused();
  await page.keyboard.press("Escape");
  await page.goBack();
  await expect(page.locator(".finding")).toHaveCount(1);
  await page.goBack();
  await topics.getByRole("link",{name:"User guide"}).click();
  await expect(page.locator("#topic")).toContainText("Claim issue");
  await topics.getByRole("link",{name:"Agent guide"}).click();
  await expect(page.locator("#topic")).toContainText("agent/request.ts");
  await page.setViewportSize({width:390,height:790});
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await topics.getByRole("link",{name:"Bug types"}).click();
  await page.getByRole("button",{name:"Add bug type"}).click();
  await dialog.getByLabel("Bug type").fill("Slowdown");
  await dialog.getByLabel("Definition").fill("Work completes slowly.");
  await dialog.getByLabel("How to distinguish").fill("See R1 if results differ.");
  await dialog.getByRole("button",{name:"Save"}).click();
  await expect(page.locator(".type-list")).toContainText("Slowdown");
  await page.getByLabel("Search bug types").fill("R1");
  await expect(page.locator(".type-list article").first()).toContainText("Incorrect result");
  await expect(page.locator(".type-list article")).toHaveCount(2);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.close();
}

async function checkIssueEdits(owner, origin) {
  const page = await owner.newPage();
  await page.goto(origin + "/?project=Workbench");
  const dialog = page.getByRole("dialog");
  const edit = page.getByRole("button", { name: "Edit", exact: true });
  const titles = page.locator(".finding > a");
  await expect(titles).toHaveText(["Index", "Combat"]);
  await titles.first().click();
  await page.getByRole("link", { name: /Back to issues/ }).click();
  await titles.last().click();
  await edit.click();
  await dialog.getByLabel("Title", { exact: true }).fill("Draft for Combat");
  await page.goBack();
  await expect(titles).toHaveText(["Index", "Combat"]);
  await expect(dialog).toHaveCount(0);
  await page.goBack();
  await expect(page.locator(".titlebar h1")).toHaveText("Index");
  await expect(dialog).toHaveCount(0);

  // Opening Edit triggers blur. Its full form must include the newly saved value.
  const version = page.locator('[data-inline="version"]');
  await version.getByRole("button").click();
  await version.locator("input").fill("v3");
  await edit.click();
  await expect(dialog.getByLabel("Version")).toHaveValue("v3");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(version.getByRole("button")).toHaveText("v3");
  await page.getByRole("link", { name: /Back to issues/ }).click();

  const row = page.locator("tbody tr").filter({ has: page.getByRole("link", {name:"Combat", exact:true}) });
  const component = row.locator('[data-inline="component"]');
  const options = page.locator('#filters [name="component"] option');
  await row.locator("summary").click();
  const description = page.locator('.issue-preview [data-inline="description"]');
  await expect(description).toBeVisible();
  async function saveText(cell, value) {
    await cell.getByRole("button").click();
    await cell.locator(".inline-control").fill(value);
    await cell.locator(".inline-control").press("Tab");
    await expect(cell.getByRole("button")).toHaveText(value);
  }
  await saveText(component, "Rendering");
  await expect(options).toHaveText(["All", "—", "Index", "Rendering"]);
  await saveText(description, "Edited preview");
  await saveText(component, "Combat");
  await expect(options).toHaveText(["All", "—", "Combat", "Index"]);

  const priority = row.locator(".priority-cell");
  await priority.getByRole("button").click();
  await priority.locator("input").fill("invalid");
  await page.locator('[data-sort="title"]').click();
  await expect(priority.getByRole("alert")).toHaveText("Enter a decimal priority");
  await expect(priority.locator("input")).toHaveValue("invalid");
  await expect(priority.locator("input")).toBeFocused();
  await page.getByRole("link", { name: "My issues", exact: true }).click();
  await expect(priority.locator("input")).toBeFocused();
  await expect(priority.locator("input")).toHaveValue("invalid");
  assert.equal(new URL(page.url()).searchParams.has("view"), false);
  await priority.locator("input").press("Escape");
  assert.equal(new URL(page.url()).searchParams.has("sort"), false);
  await description.getByRole("button").click();
  await description.locator("textarea").fill("");
  await page.locator(".issue-preview .close-description").click();
  await expect(description.getByRole("alert")).toBeVisible();
  await expect(description.locator("textarea")).toBeFocused();
  await description.locator("textarea").press("Escape");
  await page.locator(".issue-preview .close-description").click();
  await expect(description).toHaveCount(0);
  const severity = row.locator(".severity-cell");
  await severity.getByRole("button").click();
  await severity.locator("select").selectOption("3");
  await severity.locator("select").press("Tab");
  await expect(titles).toHaveText(["Combat", "Index"]);
  await page.close();
}

async function checkSelectionEdits(owner, origin) {
  const page = await owner.newPage();
  const list = origin + "/?project=Workbench&q=Pager+fixture&sort=source";
  const pick = n => page.getByRole("checkbox", { name: "Select PAGE-" + n, exact: true });
  const dialog = page.getByRole("dialog");
  const apply = dialog.getByRole("button", { name: "Apply", exact: true });
  const bulk = async field => {
    await page.locator('[data-action="bulkField"]').click();
    await dialog.locator("select[name=field]").selectOption(field);
  };
  const issue = async id => (await (await owner.request.get(origin + "/api/issues/" + id)).json()).issue;
  const change = async (id, data) => {
    const response = await owner.request.post(origin + "/api/issues/" + id, { headers: { Origin: origin }, data });
    assert.equal(response.status(), 200);
  };
  await page.goto(list);
  const a = await pick(1).getAttribute("data-id"), b = await pick(2).getAttribute("data-id");
  await pick(1).check();
  const components = origin + "/api/components";
  const componentsGate = Promise.withResolvers();
  await page.route(components, async route => {
    await componentsGate.promise;
    await route.continue();
  }, { times: 1 });
  const loading = page.waitForRequest(components);
  try {
    await page.locator('[data-action="new"]').click();
    await loading;
    await page.locator('[data-action="selectIds"]').click();
    await dialog.locator("[name=references]").fill("draft IDs");
  } finally {
    componentsGate.resolve();
  }
  await expect(page.locator('[data-action="new"]')).toBeEnabled();
  await expect(dialog.locator("[name=references]")).toHaveValue("draft IDs");
  await page.keyboard.press("Escape");
  const resolve = origin + "/api/issues/resolve";
  const delayedList = Promise.withResolvers();
  await page.route(resolve, async route => {
    await delayedList.promise;
    await route.continue();
  }, { times: 1 });
  const listing = page.waitForRequest(resolve);
  try {
    await page.locator('[data-action="listIds"]').click();
    await listing;
    await page.locator('[data-action="selectIds"]').click();
    await dialog.locator("[name=references]").fill("PAGE-2, PAGE-3");
  } finally {
    delayedList.resolve();
  }
  await expect(page.locator('[data-action="listIds"]')).toBeEnabled();
  await expect(dialog.locator("[name=references]")).toHaveValue("PAGE-2, PAGE-3");
  await page.keyboard.press("Escape");
  const pendingQuery = page.locator("#filters [name=q]");
  await pendingQuery.fill("unsubmitted text");
  const release = Promise.withResolvers();
  await page.route(resolve, async route => {
    const response = await route.fetch();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  const started = page.waitForRequest(resolve), finished = page.waitForResponse(resolve);
  try {
    await page.locator('[data-action="selectIds"]').click();
    await dialog.locator("textarea").fill("PAGE-2");
    await dialog.locator("button.primary").click();
    await started;
    await page.keyboard.press("Escape");
    await bulk("version");
    await dialog.locator("[name=value]").fill("v70");
  } finally {
    release.resolve();
  }
  await (await finished).finished();
  await page.waitForLoadState("networkidle");
  await expect(pick(1)).toBeChecked();
  await expect(pick(2)).not.toBeChecked();
  const saving = Promise.withResolvers();
  const batchURL = origin + "/api/batch";
  await page.route(batchURL, async route => {
    await saving.promise;
    await route.continue();
  }, { times: 1 });
  const sent = page.waitForRequest(batchURL);
  try {
    await apply.click();
    await sent;
    await expect(dialog.locator("[name=value]")).toBeDisabled();
    await expect(dialog.locator("[name=field]")).toBeDisabled();
  } finally {
    saving.resolve();
  }
  await expect(dialog).toHaveCount(0);
  await expect(pendingQuery).toHaveValue("unsubmitted text");
  await pendingQuery.fill("Pager fixture");
  assert.equal((await issue(a)).version, "v70");
  assert.equal((await issue(b)).version, "v1");

  await page.locator('[data-page="Next"]').first().click();
  await pick(51).check();
  const offPage = await pick(51).getAttribute("data-id");
  await page.locator('[data-page="First"]').first().click();
  await expect(pick(1)).toBeChecked();
  await bulk("description");
  const before = (await issue(a)).description;
  await dialog.locator("textarea").fill("Draft");
  await change(offPage, { action: "setField", field: "description", value: "Concurrent edit" });
  await apply.click();
  await expect(dialog.getByRole("alert")).toContainText("Nothing was saved");
  await expect(dialog.locator("textarea")).toBeEditable();
  await expect(dialog.locator("textarea")).toHaveValue("Draft");
  assert.equal((await issue(a)).description, before);
  assert.equal((await issue(offPage)).description, "Concurrent edit");
  await page.keyboard.press("Escape");

  // Reopening the dialog must not silently accept an edit we never saw.
  await page.reload();
  await bulk("description");
  await dialog.locator("textarea").fill("Try again");
  await apply.click();
  await expect(dialog.getByRole("alert")).toContainText("#" + offPage);
  assert.equal((await issue(offPage)).description, "Concurrent edit");
  await page.keyboard.press("Escape");
  await page.locator('[data-page="Next"]').first().click();
  await pick(51).uncheck();
  await pick(51).check();
  await page.locator('[data-page="First"]').first().click();
  await expect(pick(1)).toBeChecked();
  await bulk("iteration");
  await dialog.locator("[name=newName]").fill("Sprint 7");
  await page.route(origin + "/api/iterations", route =>
    route.fulfill({ status: 503, json: { error: "Unavailable" } }), { times: 1 });
  await apply.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("#error")).toContainText("Saved.");
  assert.ok((await issue(a)).iteration_id);
  await page.reload();
  await expect(page.locator("#filters [name=iteration] option")).toContainText(["Workbench · Sprint 7"]);
  await page.locator('a[href="/issues/' + a + '"]').click();
  const priority = page.locator('.detail [data-inline="project_priority"]');
  await priority.getByRole("button").click();
  await priority.locator("input").fill("1.2.3");
  await page.getByRole("link", { name: "Open iteration" }).click();
  await expect(priority.locator("input")).toBeFocused();
  await expect(priority.getByRole("alert")).toBeVisible();
  await priority.locator("input").press("Escape");
  await page.getByRole("link", { name: "Open iteration" }).click();
  await expect(page.getByRole("heading", { name: "Sprint 7" })).toBeVisible();
  await expect(page.locator(".finding")).toHaveCount(2);
  const draft = page.locator("#filters [name=q]");
  await draft.fill("unsent draft");
  await page.locator("button[data-sort=title]").click();
  await page.waitForURL(url => url.searchParams.get("sort") === "title");
  await expect(draft).toHaveValue("unsent draft");
  await draft.fill("    ");
  await page.locator(".sorts summary").click();
  await page.locator("#filters [name=iteration]").selectOption("");
  await page.locator(".sorts button").click();
  await page.waitForURL(url => url.pathname === "/" && !url.searchParams.has("iteration") && !url.searchParams.has("q"));
  await expect(draft).toHaveValue("");
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Sprint 7" })).toBeVisible();
  await expect(page.locator(".finding")).toHaveCount(2);
  await page.locator("#filters [name=iteration]").selectOption({ label:"—" });
  await page.locator(".sorts button").click();
  await page.waitForURL(url => url.pathname === "/" && url.searchParams.get("iteration") === "none");
  await expect(page.locator("#filters [name=iteration]")).toHaveValue("none");

  await page.goto(list);
  await page.locator("#show-selected").click();
  await expect(page.locator(".finding")).toHaveCount(2);
  await page.getByRole("link", { name: "My issues", exact: true }).click();
  await page.waitForURL(/view=mine/);
  await expect(page.locator("#filters [name=assignee]")).toBeDisabled();
  await expect(page.locator("#filters [name=free]")).toBeDisabled();
  await page.locator("#show-selected").click();
  await page.waitForURL(/view=selected/);
  await expect(page.locator("#filters [name=assignee]")).toBeEnabled();
  await expect(page.locator("#filters [name=free]")).toBeEnabled();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "My issues" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Selected issues" })).toBeVisible();
  await page.locator("#show-selected").click();
  await page.waitForURL(list);
  await expect(page.locator(".finding")).toHaveCount(50);

  const resume = Promise.withResolvers();
  const search = url => url.pathname === "/api/issues" && url.searchParams.get("q") === "PAGE-17";
  await page.route(search, async route => {
    await resume.promise;
    await route.continue();
  }, { times: 1 });
  const searching = page.waitForRequest(request => search(new URL(request.url())));
  const query = page.locator("#filters [name=q]");
  try {
    await query.fill("PAGE-17");
    await query.press("Enter");
    await searching;
    for (const next of await page.locator('[data-page="Next"]').all()) await expect(next).toBeDisabled();
    await expect(page.locator(".page-jump input").first()).toBeDisabled();
  } finally {
    resume.resolve();
  }
  await expect(page.locator(".finding")).toHaveCount(1);
  await expect(pick(17)).toBeVisible();
  await expect(query).toHaveValue("PAGE-17");
  await expect(page.locator(".page-jump input").first()).toBeEnabled();

  await change(a, { action: "duplicate", target: b, note: "Same report" });
  await page.goto(list);
  await expect(page.locator("tr").filter({ has: pick(1) }).locator(".badge")).toHaveText("Duplicate");
  await page.locator('a[href="/issues/' + a + '"]').click();
  await expect(page.locator("aside dd").first()).toHaveText("Duplicate");
  await page.close();
}

async function checkMaintainerTabs(context, origin, id) {
  const first = await context.newPage(), second = await context.newPage();
  const url = origin + "/issues/" + id;
  const read = async () => (await (await context.request.get(origin + "/api/issues/" + id)).json()).issue;
  const cell = tab => tab.locator('[data-inline="project_priority"]');
  for (const tab of [first, second]) {
    await tab.goto(url);
    await cell(tab).getByRole("button").click();
    await cell(tab).locator("input").fill(tab === first ? "17" : "23");
  }
  await cell(second).locator("input").press("Tab");
  await expect(cell(second).getByRole("button")).toHaveText("23");
  await cell(first).locator("input").press("Tab");
  await expect(cell(first).getByRole("alert")).toContainText("issue has changed");
  await expect(cell(first).locator("input")).toHaveValue("17");
  assert.equal((await read()).project_priority, "23");
  for (const tab of [first, second]) {
    await tab.reload();
    await tab.locator('[data-action="submit"]').click();
    await tab.getByLabel("Commit or version").fill(tab === first ? "v1" : "v2");
    await tab.getByLabel("What does this fix cover?").fill("Both paths");
  }
  await second.locator("dialog button.primary").click();
  await expect(second.getByRole("button", { name: "Replace submission" })).toBeVisible();
  await first.locator("dialog button.primary").click();
  await expect(first.locator("dialog [role=alert]")).toContainText("issue has changed");
  await expect(first.getByLabel("Commit or version")).toHaveValue("v1");
  const saved = await read();
  assert.equal(saved.fix_revision, "v2");
  assert.equal(saved.submission, 1);
  await first.close();
  await second.close();
}

async function checkDelayedSaves(owner, origin, db) {
  const page = await owner.newPage();
  const action = key => page.locator('[data-action="' + key + '"]').first().click();
  const dialog = page.getByRole("dialog");
  const submit = () => dialog.locator("button.primary").click();
  const escape = () => page.keyboard.press("Escape");
  // Hold the response after the write commits, then open another editor.
  async function delayed(path, next, start = submit) {
    const url = origin + "/api/" + path;
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    await page.route(url, async route => {
      const response = await route.fetch();
      ready.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    let finished;
    try {
      await start();
      await ready.promise;
      if (start === submit) await escape();
      await next();
      finished = page.waitForResponse(url);
    } finally {
      release.resolve();
    }
    await (await finished).finished();
  }
  await page.goto(origin + "/access");
  await action("invite");
  await dialog.locator("[name=name]").fill("Sample reviewer");
  await page.route(origin + "/api/devices", route =>
    route.fulfill({ status: 503, json: { error: "Unavailable" } }), { times: 1 });
  await submit();
  await expect(page.locator("#error")).toContainText("Link created");
  await expect(dialog.locator("[name=url]")).toHaveValue(/\/invite#.+/);
  await escape();
  await action("share");
  await dialog.locator("[name=label]").fill("Reader");
  await delayed("shares", async () => {
    await action("invite");
    await dialog.locator("[name=name]").fill("Unfinished invitation");
  });
  await expect(page.locator(".link-row").filter({ hasText: "Reader" })).toBeVisible();
  await expect(dialog.locator("[name=name]")).toHaveValue("Unfinished invitation");
  await escape();
  await expect(dialog.locator("[name=url]")).toHaveValue(/\/share#.+/);
  await escape();

  const reader = page.locator(".link-row").filter({ hasText: "Reader" });
  const revoke = () => reader.getByRole("button", { name: "Revoke", exact: true }).click();
  await delayed("shares", async () => {
    await action("invite");
    await dialog.locator("[name=name]").fill("Second reviewer");
    await submit();
    await expect(dialog.locator("[name=url]")).toHaveValue(/\/invite#.+/);
  }, revoke);
  await expect(reader).toHaveCount(0);
  await expect(dialog.locator("[name=url]")).toHaveValue(/\/invite#.+/);
  await escape();

  await page.goto(origin + "/?view=projects");
  await action("project");
  await dialog.locator("[name=name]").fill("Delayed project");
  await delayed("projects?issuePrefixes=1", async () => {
    await action("project");
    await dialog.locator("[name=name]").fill("Keep this project");
  });
  await expect(page.getByRole("cell", { name: "Delayed project" })).toBeVisible();
  await expect(dialog.locator("[name=name]")).toHaveValue("Keep this project");
  await escape();

  await page.goto(origin + "/?view=team");
  await action("iteration");
  await dialog.locator("[name=name]").fill("Delayed iteration");
  await delayed("iterations", async () => {
    await action("iteration");
    await dialog.locator("[name=name]").fill("Next draft");
  });
  await expect(page.getByRole("link", { name: "Delayed iteration" })).toBeVisible();
  await expect(dialog.locator("[name=name]")).toHaveValue("Next draft");
  await escape();

  await db.rows("INSERT INTO tracker_issues(project,source_id,title,description) VALUES " +
    "('Workbench','DELAY-1','Delay test one','One'),('Workbench','DELAY-2','Delay test two','Two')");
  await page.goto(origin + "/?project=Workbench&q=Delay+test&sort=source");
  await page.locator("#all").check();
  async function version(value) {
    await action("bulkField");
    await dialog.locator("[name=field]").selectOption("version");
    await dialog.locator("[name=value]").fill(value);
  }
  const cell = page.locator('[data-inline=version] button').first();
  await version("v17");
  await delayed("batch", () => cell.click());
  await expect(page.locator(".inline-control")).toBeFocused();
  await escape();
  await expect(cell).toHaveText("v17");
  await version("v18");
  const search = page.locator("#filters [name=q]");
  // Hold only the first read. A fresh read of the same query is expected
  // when the batch commits while the first response is in flight.
  await page.evaluate(() => {
    const original = window.fetch;
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    window.searchReady = ready.promise;
    window.releaseSearch = release.resolve;
    window.fetch = async (url, options) => {
      if (!url.startsWith("/api/issues?")) return original(url, options);
      window.fetch = original;
      const response = await original(url, options);
      ready.resolve();
      await release.promise;
      return response;
    };
  });
  try {
    await delayed("batch", async () => {
      await search.fill("Delay test two");
      await search.press("Enter");
      await page.evaluate(() => window.searchReady);
    });
  } finally {
    await page.evaluate(() => window.releaseSearch());
  }
  await expect(page.locator(".finding > a")).toHaveText(["Delay test two"]);
  await expect(cell).toHaveText("v18");
  await page.close();
}

async function checkListPersistence(owner, origin, db) {
  const page = await owner.newPage();
  const dialog = page.getByRole("dialog");
  const action = key => page.locator('[data-action="' + key + '"]').first().click();
  const save = () => dialog.locator("button.primary").click();
  const [first, second] = await db.rows(`INSERT INTO tracker_issues
    (project,source_id,title,description,bug_type,version) VALUES
    ('Workbench','STORE-1','First sample','One','',''),
    ('Workbench','STORE-2','Second sample','Two',E'Logic\\r\\nTiming',E'v1\\nv2')
    RETURNING id,bug_type,version`);
  const list = origin + "/?project=Workbench&q=STORE-2";
  const endpoint = origin + "/api/issues/" + second.id;
  const read = async id => (await (await owner.request.get(origin + "/api/issues/" + id)).json()).issue;
  // Deny both reading and writing preferences, leaving session storage usable.
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() { throw new DOMException("Storage unavailable", "SecurityError"); },
    });
  });
  await page.goto(origin + "/?project=Workbench&q=STORE-1");
  const titles = page.locator(".finding > a");
  const query = page.locator("#filters [name=q]");
  await expect(titles).toHaveText(["First sample"]);
  await query.fill("STORE-2");
  await query.press("Enter");
  await expect(titles).toHaveText(["Second sample"]);
  await page.locator("#all").check();
  await action("listIds");
  await expect(dialog.locator("[name=identifiers]")).toHaveValue("STORE-2");
  await page.keyboard.press("Escape");
  await query.fill("unsent search");
  await page.locator("#show-selected").click();
  await page.waitForURL(/view=selected/);
  await expect(query).toHaveValue("unsent search");
  await query.fill("changed search");
  await page.locator("#show-selected").click();
  await page.waitForURL(url => url.searchParams.get("q") === "STORE-2");
  await expect(query).toHaveValue("changed search");
  await query.fill("");
  await page.locator("#show-selected").click();
  await page.waitForURL(/view=selected/);
  await page.locator("#show-selected").click();
  await page.waitForURL(url => url.searchParams.get("q") === "STORE-2");
  await expect(query).toHaveValue("");
  await expect(titles).toHaveText(["Second sample"]);
  await titles.click();
  await action("edit");
  await dialog.locator("[name=title]").fill("Second sample edited");
  await save();
  await expect(page.getByRole("heading", { name: "Second sample edited", exact: true })).toBeVisible();
  const edited = await read(second.id);
  assert.equal(edited.bug_type, second.bug_type);
  assert.equal(edited.version, second.version);

  await action("file");
  await dialog.locator("input[type=file]").setInputFiles({
    name: "record.txt", mimeType: "text/plain", buffer: Buffer.from("one"),
  });
  await save();
  await expect(page.getByRole("link", { name: "record.txt" })).toBeVisible();
  await action("github");
  await dialog.locator("[name=url]").fill("https://github.com/example/sample/issues/8");
  await dialog.locator("[name=mode]").selectOption("link");
  await page.route(endpoint, route =>
    route.fulfill({ status: 503, json: { error: "Read unavailable" } }), { times: 1 });
  await save();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("#error")).toContainText("Saved.");
  assert.equal((await (await owner.request.get(endpoint)).json()).snapshots.length, 1);
  await page.goto(list);
  await action("bulkField");
  await dialog.locator("[name=field]").selectOption("version");
  await dialog.locator("[name=value]").fill("v3");
  await save();
  await expect(dialog).toHaveCount(0);
  assert.equal((await read(first.id)).version, "");
  assert.equal((await read(second.id)).version, "v3");
  await page.close();
}

async function checkInterruptedComment(owner, origin, db) {
  const page = await owner.newPage();
  const [issue] = await db.rows(`INSERT INTO tracker_issues(project,source_id,title,description,component)
    VALUES ('Workbench','NOTE-1','Comment example','Details','Notes') RETURNING id,revision`);
  const url = origin + "/?project=Workbench&component=Notes";
  const endpoint = origin + "/api/issues/" + issue.id;
  const dialog = page.getByRole("dialog");
  const text = dialog.locator("[name=body]");
  const visible = dialog.locator("[name=visible]");
  const comment = () => page.locator('[data-action="comment"]').click();
  const close = () => page.keyboard.press("Escape");
  const note = "Private draft";
  await page.goto(url);
  await page.locator(".finding > a").click();
  await comment();
  await text.fill(note);
  await visible.uncheck();
  await page.goBack();
  await expect(page.locator(".finding > a")).toHaveText("Comment example");
  await page.goForward();
  await comment();
  await expect(text).toHaveValue(note);
  await expect(visible).not.toBeChecked();

  const release = Promise.withResolvers();
  const started = page.waitForRequest(r => r.url() === endpoint && r.method() === "POST");
  await page.route(endpoint, async route => {
    await release.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await dialog.locator("button.primary").click();
    await started;
    await close();
    await page.locator('[data-action="edit"]').click();
    await dialog.locator("[name=version]").fill("New draft");
    const concurrent = await owner.request.post(endpoint, {
      headers: { Origin: origin }, data: { revision: issue.revision, action: "comment", body: "Other tab" },
    });
    assert.equal(concurrent.status(), 200);
  } finally {
    release.resolve();
  }
  await expect(page.locator("#error")).toContainText("Comment on NOTE-1");
  await expect(dialog.locator("[name=version]")).toHaveValue("New draft");
  await expect(dialog.locator('[role="alert"]')).toBeEmpty();
  await close();
  await expect(page.locator("#error")).toContainText("recover your draft");
  await expect(page.getByText("Other tab", { exact: true })).toBeVisible();
  await comment();
  await expect(text).toHaveValue(note);
  await expect(visible).not.toBeChecked();
  await dialog.locator("button.primary").click();
  await expect(dialog).toHaveCount(0);
  const { history } = await (await owner.request.get(endpoint)).json();
  assert.deepEqual(history.filter(e => e.body === note).map(e => e.guest_visible), [false]);
  await comment();
  await expect(text).toHaveValue("");
  await close();

  await page.goto(url);
  const component = page.locator("#filters [name=component]");
  await page.locator("[data-inline=component] button").click();
  await page.locator(".inline-control").fill("Other");
  await page.locator(".inline-control").press("Enter");
  await expect(page.locator(".finding")).toHaveCount(0);
  await page.reload();
  await expect(component).toHaveValue("Notes");
  await expect(page).toHaveURL(url);
  await expect(page.locator(".finding")).toHaveCount(0);
  await page.close();
}

async function checkDraftAndImport(owner, origin, db) {
  const page = await owner.newPage();
  const project = "Workbench";
  const raw = "    first = 10\r\n    second = 20  ";
  const entries = parseReport(JSON.stringify([
    { source_id: "WORK2-47", title: "Code formatting", description: raw },
  ]), () => project, "json");
  await db.rows(await readFile(new URL("../src/import-findings.sql", import.meta.url), "utf8"), [JSON.stringify(entries)]);
  const [original] = await db.rows("SELECT id,revision FROM tracker_issues WHERE source_id='WORK2-47'");
  await page.goto(origin + "/?view=projects");
  const cells = page.getByRole("row").filter({ hasText: project }).getByRole("cell");
  // The pager fixtures also have IDs, even though PAGE is not an import mapping.
  await expect(cells).toHaveText([project, "WORK2", "FB (3), PAGE (101), WORK2 (1)"]);
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(cells.last()).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1440, height: 940 });
  const endpoint = origin + "/api/issues/" + original.id;
  const detail = async () => (await owner.request.get(endpoint)).json();
  await page.goto(origin + "/issues/" + original.id);
  const cell = page.locator('[data-inline="description"]');
  const input = cell.locator("textarea");
  for (const key of ["Escape", "Tab"]) {
    await cell.getByRole("button").click();
    if (key === "Escape") await input.fill("Discard this");
    await input.press(key);
    await expect(cell.getByRole("button")).toBeVisible();
    const { issue } = await detail();
    assert.equal(issue.revision, original.revision);
    assert.equal(issue.description, raw);
  }
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Title", { exact: true }).fill("Renamed report");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".history summary")).toHaveText(["Title edited · previous version"]);
  assert.equal((await detail()).issue.description, raw);

  // The inline save refreshes the issue while Edit is waiting for components.
  const componentGate = Promise.withResolvers();
  await page.route(origin + "/api/components", async route => {
    await componentGate.promise;
    await route.continue();
  }, { times: 1 });
  const version = page.locator('[data-inline="version"]');
  await version.locator("button").click();
  await version.locator("input").fill("v8");
  const loadingComponents = page.waitForRequest(origin + "/api/components");
  try {
    await page.locator('[data-action="edit"]').click();
    await loadingComponents;
    await expect(page.locator(".history summary").filter({ hasText: "Version edited" })).toBeVisible();
  } finally {
    componentGate.resolve();
  }
  await expect(dialog.locator("[name=version]")).toHaveValue("v8");
  await dialog.locator("[name=version]").fill("v9");
  await dialog.locator("button.primary").click();
  await expect(version.locator("button")).toHaveText("v9");

  // A failed read after a committed comment must not invite another POST.
  await page.route(endpoint, route => route.request().method() === "GET"
    ? route.fulfill({ status: 503, json: { error: "Read unavailable" } })
    : route.continue());
  await page.locator('[data-action="comment"]').click();
  await dialog.locator("[name=body]").fill("Recorded once");
  await dialog.locator("button.primary").click();
  await expect(page.locator("#error")).toContainText("Saved.");
  await expect(dialog).toHaveCount(0);
  assert.equal((await detail()).history.filter(e => e.body === "Recorded once").length, 1);
  await page.unroute(endpoint);

  const release = Promise.withResolvers();
  const refresh = page.waitForResponse(response => response.url() === endpoint && response.request().method() === "GET");
  const waiting = page.waitForRequest(request => request.url() === endpoint && request.method() === "GET");
  await page.route(endpoint, async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    await release.promise;
    await route.fulfill({ response });
  });
  try {
    await page.getByRole("button", { name: "Claim issue" }).click();
    await waiting;
    await cell.getByRole("button").click();
    await input.fill("Still typing");
  } finally {
    release.resolve();
  }
  await (await refresh).finished();
  await page.waitForLoadState("networkidle");
  await expect(input).toHaveValue("Still typing");
  await expect(input).toBeFocused();
  await input.press("Tab");
  await expect(page.getByRole("button", { name: "Defer" })).toBeVisible();
  assert.equal((await detail()).issue.description, "Still typing");
  const insert = await readFile(new URL("../src/import-findings.sql", import.meta.url), "utf8");
  const code = parseReport("## WORK2-48. Indented code\n\n    example()", () => project);
  const multiline = parseReport(JSON.stringify([
    { source_id: "WORK2-49", title: "First line\r\nSecond line", description: "Example" },
  ]), () => project, "json");
  await db.rows(insert, [JSON.stringify([...code, ...multiline])]);
  // Simulate a title imported before the limit was enforced.
  await db.rows("INSERT INTO tracker_issues(project,source_id,title,description) VALUES($1,'WORK2-50',$2,'Body')",
    [project, "Long ".repeat(102)]);
  const rows = await db.rows("SELECT id,source_id,title FROM tracker_issues WHERE source_id IN ('WORK2-48','WORK2-49','WORK2-50')");
  assert.equal(rows.length, 3);
  for (const row of rows) {
    await page.goto(origin + "/issues/" + row.id);
    if (row.source_id === "WORK2-48") await expect(cell.locator("pre code")).toHaveText("example()");
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await dialog.getByLabel("Version", { exact: true }).fill("v4");
    await dialog.locator("button.primary").click();
    await expect(dialog).toHaveCount(0);
    const { issue } = await (await owner.request.get(origin + "/api/issues/" + row.id)).json();
    assert.equal(issue.version, "v4");
    assert.equal(issue.title, row.title);
  }

  await db.rows("UPDATE tracker_issues SET description=$1 WHERE id=$2", [sample, original.id]);
  await page.goto(origin + "/issues/" + original.id);
  await checkDiagrams(page, cell);
  await cell.locator("strong").click();
  await expect(input).toHaveValue(sample);
  await input.press("Escape");

  // Escape dismisses the creating form while the response is still in flight.
  await page.goto(origin + "/?project=Workbench&q=WORK2-47");
  const createEndpoint = origin + "/api/issues";
  const creation = Promise.withResolvers();
  await page.route(createEndpoint, async route => {
    await creation.promise;
    await route.fulfill({ status: 201, json: { id: rows[0].id } });
  }, { times: 1 });
  await page.locator('[data-action="new"]').click();
  await dialog.locator("[name=title]").fill("Later issue");
  await dialog.locator("[name=description]").fill("Later description");
  const creatingForm = await dialog.locator("form").elementHandle();
  const creating = page.waitForRequest(createEndpoint);
  const response = page.waitForResponse(createEndpoint);
  try {
    await dialog.locator("button.primary").click();
    await creating;
    await page.keyboard.press("Escape");
    await page.locator('.finding > a[href="/issues/' + original.id + '"]').click();
    await page.locator('[data-action="comment"]').click();
    await dialog.locator("[name=body]").fill("Original issue only");
  } finally {
    creation.resolve();
  }
  await (await response).finished();
  await page.waitForFunction(form => !form.hasAttribute("aria-busy"), creatingForm);
  await creatingForm.dispose();
  await dialog.locator("button.primary").click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(origin + "/issues/" + original.id);
  assert.equal((await detail()).history.at(-1).body, "Original issue only");
  await page.close();

  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async url => {
    assert.match(String(url), /^https:\/\/api\.github\.com\//);
    calls++;
    return Response.json(String(url).includes("/comments")
      ? [{ id: 100, body: "Discussion body" }]
      : { title: "Snapshot test", body: "Copied text", state: "open", labels: [] });
  };
  try {
    for (const mode of ["link", "copy", "copy", "link"]) {
      const response = await owner.request.post(origin + "/api/github", {
        headers: { Origin: origin },
        data: { project, issue: original.id, mode, url: "https://github.com/example/repo/issues/16" },
      });
      assert.equal(response.status(), 200);
    }
    assert.equal(calls, 2);
    const { snapshots } = await detail();
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].payload.body, "Copied text");
    assert.equal(snapshots[0].payload.comments[0].body, "Discussion body");
    const share = await owner.request.post(endpoint, {
      headers: { Origin: origin },
      data: { action: "snapshotVisibility", snapshot: snapshots[0].id, visible: true },
    });
    assert.equal(share.status(), 200);
    const first = await owner.newPage(), second = await owner.newPage();
    const refresh = tab => tab.getByRole("button", { name: "Refresh copy" });
    const hide = first.getByRole("button", { name: "Hide copy from guests" });
    for (const tab of [first, second]) await tab.goto(origin + "/issues/" + original.id);
    await expect(hide).toBeVisible();
    const pending = Promise.withResolvers(), release = Promise.withResolvers();
    let version = "Earlier";
    globalThis.fetch = async url => {
      if (version === "Missing") return new Response(null, { status: 404 });
      if (String(url).includes("/comments")) {
        if (version === "Earlier") {
          pending.resolve();
          await release.promise;
        }
        return Response.json([]);
      }
      return Response.json({ title: version, state: "open", labels: [] });
    };
    const earlier = first.waitForResponse(origin + "/api/github");
    try {
      await refresh(first).click();
      await pending.promise;
      version = "Later";
      await refresh(second).click();
      await expect(second.getByRole("link", { name: "Later" })).toBeVisible();
    } finally {
      release.resolve();
    }
    assert.equal((await earlier).status(), 409);
    await expect(first.getByRole("link", { name: "Later" })).toBeVisible();
    assert.equal((await detail()).snapshots[0].payload.title, "Later");
    const stale = await owner.request.post(endpoint, {
      headers: { Origin: origin },
      data: { action: "snapshotVisibility", snapshot: snapshots[0].id, visible: false, revision: original.revision },
    });
    assert.equal(stale.status(), 409);
    assert.equal((await detail()).snapshots[0].guest_visible, true);
    version = "Missing";
    await refresh(first).click();
    await expect(first.locator("article.history .meta")).toContainText("Internal copy");
    await expect(hide).toHaveCount(0);
    assert.equal((await detail()).snapshots[0].guest_visible, false);
    await first.close();
    await second.close();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// Measure the visible interval in the page, independently of Playwright polling.
function trackLoading({ status, content, text }) {
  window.loadingSample = new Promise(resolve => {
    let shown, positionWhileLoading;
    const position = element => {
      const box = element.getBoundingClientRect();
      return [box.left + scrollX, box.top + scrollY];
    };
    const observe = () => {
      const indicator = document.querySelector(status);
      const visible = indicator && !indicator.hidden && !indicator.closest("details:not([open])") && indicator.getClientRects().length;
      const result = document.querySelector(content);
      if (visible) {
        shown ??= performance.now();
        if (result && (!text || result.textContent.includes(text))) positionWhileLoading = position(result);
      } else if (shown !== undefined) {
        observer.disconnect();
        resolve({ duration: performance.now() - shown, positionWhileLoading, finalPosition: result && position(result) });
      }
    };
    const observer = new MutationObserver(observe);
    observer.observe(document, { subtree: true, childList: true, attributes: true });
    observe();
  });
}
async function checkLoading(page, checkPosition = false) {
  const sample = await page.evaluate(() => window.loadingSample);
  assert(sample.duration >= 1000 / 3, "Loading disappeared after " + sample.duration + " ms");
  assert(sample.positionWhileLoading, "Ready content was held back until Loading disappeared");
  if (checkPosition) assert.deepEqual(sample.finalPosition, sample.positionWhileLoading);
}

delete process.env.DATABASE_URL;
process.env.FIXERBOARD_LOCAL_DB = "memory://";
const db = await openDatabase();
const web = createServer();
let browser;
try {
  await migrate(db);
  await new Promise((resolve, reject) =>
    web.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const origin = "http://localhost:" + web.address().port;
  const apiOrigin = "http://127.0.0.1:" + web.address().port;
  const bootstrap = randomBytes(32).toString("hex");
  const embedding = [1, ...Array(2559).fill(0)];
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const machines = { test: pair.publicKey.export({ type: "spki", format: "pem" }) };
  let encodes = 0;
  web.on(
    "request",
    server(db, { origin, apiOrigin, owner: "Operator", bootstrap, machines,
      encodeQuery: async () => { encodes++; return embedding; } }).listeners(
      "request",
    )[0],
  );
  browser = await chromium.launch();
  const owner = await browser.newContext({
    viewport: { width: 1440, height: 940 },
  });
  assert.equal((await owner.request.get(origin + "/agent/api/issues")).status(), 403);
  assert.equal((await owner.request.get(apiOrigin + "/api/issues")).status(), 403);
  assert.equal((await owner.request.get(apiOrigin + "/agent/api/issues")).status(), 401);
  assert.equal((await owner.request.get(origin + "/api/statistics")).status(), 401);
  const page = await owner.newPage();
  page.on("pageerror", (err) => console.error(err));
  const cdp = await owner.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  assert.equal(
    (
      await owner.request.get(origin + "/api/issues", {
        headers: { "x-fixerboard-agent": "example" },
      })
    ).status(),
    401,
  );
  await page.addInitScript(trackLoading, { status: ".page-loading", content: "#app .login" });
  await page.goto(origin);
  await checkLoading(page);
  await page.getByText("Set up owner access").click();
  await page.getByLabel("Setup code").fill(bootstrap);
  await page.locator("#setup button").click();
  await expect(
    page.getByRole("heading", { name: "Issues", exact: true }),
  ).toBeVisible();
  assert.deepEqual(await (await owner.request.get(origin + "/api/projects")).json(), []);
  await page.getByRole("link", { name: "Projects", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  const projectTable = page.getByRole("table", { name: "Projects" });
  await expect(projectTable.getByRole("columnheader")).toHaveText(["Project", "Import prefixes", "Issue ID prefixes"]);
  await expect(projectTable.getByRole("cell")).toHaveText(["No projects yet."]);
  await page.getByRole("button", { name: "Add project" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Example Engine");
  await page.getByLabel("Import prefix (optional)").fill("eng");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(projectTable.getByRole("row").filter({ hasText: "Example Engine" }).getByRole("cell")).toHaveText(["Example Engine", "ENG", "—"]);
  await owner.request.post(origin + "/api/projects", { headers: { Origin: origin }, data: { name: "Workbench" } });
  await owner.request.post(origin + "/api/projects", { headers: { Origin: origin }, data: { name: "Example Engine", prefix: "LIB" } });
  await page.reload();
  const workbenchCells = projectTable.getByRole("row").filter({ hasText: "Workbench" }).getByRole("cell");
  await expect(workbenchCells).toHaveText(["Workbench", "—", "—"]);
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(projectTable.getByRole("cell", { name: "ENG, LIB" })).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.getByRole("button", { name: "Add import prefix" }).click();
  await page.locator("dialog").getByLabel("Project", { exact: true }).selectOption("Workbench");
  await page.getByLabel("Import prefix", { exact: true }).fill("ENG");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator('dialog [role="alert"]')).toContainText("belongs to another project");
  await page.getByLabel("Import prefix", { exact: true }).fill("WORK2");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await expect(workbenchCells).toHaveText(["Workbench", "WORK2", "—"]);
  await page.getByRole("link", { name: "Issues", exact: true }).click();
  const seed = await owner.request.post(origin + "/api/issues", {
    headers: { Origin: origin },
    data: { project: "Example Engine", title: "Index sorting", description: "Sorting fixture", component: "Index", version: "v2", severity: 2 },
  });
  assert.equal(seed.status(), 201);
  for (const component of ["Index", "Combat"]) {
    const response = await owner.request.post(origin + "/api/issues", {
      headers: { Origin: origin },
      data: { project: "Workbench", title: component, description: "Component fixture", component },
    });
    assert.equal(response.status(), 201);
  }
  await checkIssueEdits(owner, origin);
  await page.getByRole("button", { name: "+ New issue" }).click();
  await page
    .getByLabel("Title", { exact: true })
    .fill("Search skips the last result");
  const referenceLine = "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt";
  const description = [
    referenceLine,
    "",
    "After calling `LoadFile`, the list stays empty.",
    "",
    "- **Observed**",
    "- <i>literal HTML</i>",
    "",
    "```text",
    "first\nsecond",
    "```",
  ].join("\n");
  await page.getByLabel("Description and evidence").fill(description);
  const picker = page.getByRole("dialog").getByLabel("Component", { exact: true });
  await picker.selectOption({ label: "Index" });
  await picker.selectOption({ label: "New component…" });
  await page.getByLabel("New component name").fill("Search");
  await page.getByRole("dialog").getByLabel("Bug type").fill("Incorrect result");
  await page.getByLabel("Version", { exact: true }).last().fill("v1");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.locator("aside").getByText("Incorrect result", {exact: true})).toBeVisible();
  await checkHelp(owner, origin, apiOrigin, pair);
  const prose = page.locator(".card .prose").first();
  await expect(prose.locator("p code")).toHaveText("LoadFile");
  await expect(prose.locator("li strong")).toHaveText("Observed");
  await expect(prose.locator("li").last()).toHaveText("<i>literal HTML</i>");
  await expect(prose.locator("pre code")).toHaveText("first\nsecond\n");
  await expect(page.locator("h1 [data-inline]")).toHaveCount(0);
  const inlineDescription = page.locator('[data-inline="description"]');
  await inlineDescription.getByRole("button").press("Enter");
  const draft = inlineDescription.getByRole("textbox");
  await draft.fill(description + "\n");
  await draft.press("Enter");
  await expect(draft).toBeFocused();
  await draft.fill(description + "\n\n**Second observation**");
  await draft.press("Tab");
  await expect(inlineDescription.locator("strong").last()).toHaveText("Second observation");
  await inlineDescription.getByRole("button").click();
  await draft.fill(description);
  await draft.press("Tab");
  await expect(inlineDescription.getByRole("button")).toBeVisible();
  const severityCell = page.locator('[data-inline="severity"]');
  await severityCell.getByRole("button").click();
  await severityCell.getByRole("combobox").selectOption("3");
  await severityCell.getByRole("combobox").press("Tab");
  await expect(severityCell.getByRole("button")).toHaveText("High");
  await expect(page.locator(".history").getByText("Severity edited")).toBeVisible();
  const issueResponse = await owner.request.get(page.url().replace("/issues/", "/api/issues/"));
  assert.equal((await issueResponse.json()).issue.description, description);
  await page.getByRole("button", { name: "Claim issue" }).click();
  await expect(page.getByRole("button", { name: "Defer" })).toBeVisible();
  await page.getByRole("button", { name: "Comment" }).click();
  const shareNote = page.getByRole("checkbox", { name: "Visible to guests when the issue is shared" });
  await expect(shareNote).toBeChecked();
  await shareNote.uncheck();
  await page.getByLabel("Text", { exact: true }).fill("**Internal observation**");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.locator(".history > .prose strong").filter({hasText: "Internal observation"})).toBeVisible();
  const visibility = page.locator('[data-inline="guest_visible"]');
  for (const [value, label] of [["false", "Team only"], ["true", "Visible to guests"]]) {
    await visibility.getByRole("button").click();
    await visibility.getByRole("combobox").selectOption(value);
    await visibility.getByRole("combobox").press("Tab");
    await expect(visibility.getByRole("button")).toHaveText(label);
  }
  const issueURL = page.url();
  await page.getByRole("button", { name: "Attach file" }).click();
  await expect(shareNote).toBeChecked();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  const uploadFixture = async (filename, visibility) => {
    const response = await owner.request.post(issueURL.replace("/issues/", "/api/issues/"), {
      headers: { Origin: origin },
      data: { action: "attachment", filename, content: "dGVzdA==", ...visibility },
    });
    assert.equal(response.status(), 200);
    return (await response.json()).id;
  };
  const publicFile = await uploadFixture("public.txt", {});
  const privateFile = await uploadFixture("team.txt", { visible: false });
  const detailVersion = page.locator('[data-inline="version"]');
  await detailVersion.getByRole("button").click();
  await detailVersion.getByRole("textbox").fill("stale draft");
  await page.evaluate(trackLoading, {
    status: '[data-inline="version"] .inline-saving', content: '[data-inline="version"] input',
  });
  await detailVersion.getByRole("textbox").press("Tab");
  await expect(detailVersion.getByRole("alert")).toContainText("This issue has changed");
  await checkLoading(page);
  await expect(detailVersion.getByRole("textbox")).toHaveValue("stale draft");
  await detailVersion.getByRole("textbox").press("Escape");
  await expect(detailVersion.getByRole("button")).toHaveText("v1");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(picker).toHaveValue("Search");
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.goto(origin + "/?project=Example+Engine");
  const bulk = page.getByRole("group", { name: "Selection actions" });
  const rowCheck = page.locator("tbody input[data-id]").first();
  const selectPage = page.getByLabel("Select this page");
  const searchInput = page.locator('#filters input[name="q"]');
  const coverage = page.locator("#index-coverage");
  const mode = page.getByLabel("Search mode");
  await expect(coverage).toContainText("Semantic results may be incomplete");
  await expect(mode).toHaveValue("");
  for (let docs = await backlog(db); docs.length; docs = await backlog(db))
    await saveVectors(db, docs.map(doc => ({ ...doc, windows: [embedding] })));
  await expect(coverage).toBeHidden({ timeout: 12000 });
  const initialEncodes = encodes;
  for (const value of ["semantic", "combined"]) {
    await mode.selectOption(value);
    await searchInput.fill("Different wording");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("mode")).toBe(value);
    await expect(page.locator("tbody tr").first()).toBeVisible();
  }
  assert.equal(encodes, initialEncodes + 1);
  const statsPage = await owner.newPage();
  await statsPage.goto(origin + "/statistics");
  await expect(statsPage.locator("#nav [aria-current]")).toHaveText("Statistics");
  for (const range of ["1h", "7d", "30d", "24h"]) {
    await statsPage.locator('[data-range="' + range + '"]').click();
    await expect(statsPage.locator("#stats-body table tbody tr")).toHaveCount(3);
    await expect(statsPage.locator("#stats-body svg")).toHaveCount(2);
  }
  const graph = statsPage.locator(".trace-panel");
  await expect(graph.getByRole("button", { name: "Slowest" })).toHaveAttribute("aria-pressed", "true");
  const choice = graph.getByLabel("Choose a request");
  const traceData = await (await owner.request.get(origin + "/api/statistics")).json();
  await expect(graph.locator(".trace-summary")).toContainText(traceData.traces.items[0].id.slice(0, 8));
  await expect(graph.locator(".flame [data-kind=PostgreSQL]").first()).toBeVisible();
  await graph.getByRole("button", { name: "All requests" }).click();
  await expect(graph.locator(".trace-summary")).toContainText("Cumulative");
  await expect(graph.locator(".flame [data-kind=Mode]").first()).toBeVisible();
  await graph.getByText("Stage timings").click();
  await graph.locator(".trace-rows button").filter({ hasText: "Model call" }).first().click();
  await expect(graph.locator(".trace-foot")).toContainText("Zoomed to Model call");
  await graph.getByRole("button", { name: "Reset zoom" }).click();
  const cached = traceData.traces.items.find(t => t.cache === "hit");
  await choice.selectOption(cached.id);
  await expect(graph.locator(".trace-summary")).toContainText("Cache hit");
  await expect(graph.locator(".trace-rows")).not.toContainText("Model call");
  await statsPage.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(statsPage.locator("#stats-refresh")).toBeEnabled();
  await expect(choice).toHaveValue(cached.id);
  await statsPage.setViewportSize({ width: 375, height: 800 });
  assert(await statsPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  for (let i = 0; i < 51; i++)
    assert.equal((await owner.request.get(origin + "/api/issues?q=fixture")).status(), 200);
  await statsPage.locator("#stats-refresh").click();
  await expect(graph.getByRole("button", { name: "More requests" })).toBeVisible();
  const firstPage = await choice.locator("option[value]:not([disabled])").evaluateAll(options => options.map(o => o.value));
  const caption = await graph.locator(".stats-caption .meta").textContent();
  assert.equal((await owner.request.get(origin + "/api/issues?q=fixture")).status(), 200);
  await graph.getByRole("button", { name: "More requests" }).click();
  await expect(graph.locator(".trace-tools")).toContainText("51–");
  await expect(graph.locator(".stats-caption .meta")).toHaveText(caption);
  const nextPage = await choice.locator("option[value]:not([disabled])").evaluateAll(options => options.map(o => o.value));
  assert.equal(firstPage.length, 50);
  assert(nextPage.length && nextPage.every(id => !firstPage.includes(id)));
  await expect(graph.locator("[data-view=slowest]")).toHaveAttribute("aria-pressed", "false");
  await graph.locator("[data-view=slowest]").click();
  await expect(graph.locator("[data-view=slowest]")).toHaveAttribute("aria-pressed", "true");
  await expect(graph.locator(".trace-tools")).toContainText("1–50");
  await statsPage.close();
  const path = "/agent/api/statistics?range=1h";
  const seconds = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(24).toString("base64url");
  const signed = signedMessage(apiOrigin, "GET", path, "test", "Analyst", seconds, nonce, Buffer.alloc(0));
  const agentStats = await owner.request.get(apiOrigin + path, { headers: {
    "x-fb-device": "test", "x-fb-actor": Buffer.from("Analyst").toString("base64url"),
    "x-fb-time": seconds, "x-fb-nonce": nonce,
    "x-fb-signature": sign("sha256", signed, pair.privateKey).toString("base64url"),
  } });
  assert.equal(agentStats.status(), 200);
  const stats = await agentStats.json();
  assert.equal(stats.range, "1h");
  assert.equal(stats.cache.capacity, 256);
  assert(stats.modes.combined.hit >= 1);
  assert.equal(stats.traces.count, stats.searches.count);
  assert(stats.traces.items.some(t => t.spans.some(([stage]) => stage === "vectorSupport")));
  assert.equal((await owner.request.get(origin + "/api/statistics?offset=-1")).status(), 400);
  assert(!JSON.stringify(stats).includes("Different wording"));
  await page.goto(origin + "/?project=Example+Engine");
  await page.getByLabel("Component", { exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(searchInput).toBeFocused();
  await expect(searchInput).toHaveValue("");
  await expect(searchInput).not.toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Tab");
  await expect(searchInput).toHaveCSS("box-shadow", "none");
  await expect(page.getByLabel("Search mode")).toBeFocused();
  await rowCheck.focus();
  await expect(rowCheck).not.toBeChecked();
  await expect(rowCheck).not.toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Space");
  await expect(rowCheck).toBeChecked();
  await expect(rowCheck).not.toHaveCSS("box-shadow", "none");
  await page.emulateMedia({ forcedColors: "active" });
  await expect(rowCheck).toHaveCSS("outline-style", "solid");
  await page.emulateMedia({ forcedColors: "none" });
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await expect(rowCheck).toHaveCSS("box-shadow", "none");
  const clearSelection = bulk.getByRole("button", { name: "Clear selection" });
  const topPager = page.getByRole("navigation", { name: "Issue pages (above list)" });
  const firstRowTop = () => page.locator("tbody tr").first().evaluate(
    (row) => row.getBoundingClientRect().top + window.scrollY,
  );
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 940 });
    const clearBox = await clearSelection.boundingBox();
    const firstBox = await topPager.getByRole("button", { name: "First", exact: true }).boundingBox();
    if (width === 390) {
      assert(firstBox.y >= clearBox.y + clearBox.height);
      const table = page.locator(".table-wrap");
      const bounds = await table.boundingBox();
      assert(bounds.x <= 5 && width - bounds.x - bounds.width <= 5);
      assert((await rowCheck.boundingBox()).width >= 24);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await table.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
      await expect(table.getByRole("button", { name: "Sort by Version" })).toBeInViewport();
      await table.evaluate((el) => { el.scrollLeft = 0; });
    } else {
      assert(Math.abs(clearBox.y + clearBox.height / 2 - firstBox.y - firstBox.height / 2) < 1);
      assert(firstBox.x >= clearBox.x + clearBox.width);
    }
    await expect(bulk.getByRole("button")).toHaveCount(4);
    await expect(bulk.locator("button:disabled")).toHaveCount(4);
    const top = await firstRowTop();
    await rowCheck.check();
    await expect(bulk.locator("output")).toHaveText("1");
    await expect(bulk.locator("button:enabled")).toHaveCount(4);
    assert.equal(await firstRowTop(), top);
    await rowCheck.uncheck();
    await expect(clearSelection).toBeDisabled();
    assert.equal(await firstRowTop(), top);
    await selectPage.check();
    await expect(bulk.locator("output")).toHaveText("2");
    await clearSelection.click();
    await expect(selectPage).not.toBeChecked();
    await expect(bulk.locator("button:disabled")).toHaveCount(4);
    assert.equal(await firstRowTop(), top);
  }
  await page.getByText("More filters and sorting").click();
  const filterPicker = page.locator("#filters").getByLabel("Component", { exact: true });
  const headings = page.locator(".table-wrap thead");
  const columns = view => view.locator(".table-wrap thead [data-sort]")
    .evaluateAll(buttons => buttons.map(button => button.dataset.sort));
  const ownerColumns = await columns(page);
  for (const key of ["priority", "project_state", "assignee"]) assert(ownerColumns.includes(key));
  const priorityHeading = headings.getByRole("button", { name: "Sort by Project priority" });
  const gutters = new Map();
  const titleShares = new Map();
  function fitsOnOneLine(element) {
    const text = document.createRange();
    text.selectNodeContents(element);
    const [line, ...others] = text.getClientRects();
    const cell = element.closest("td").getBoundingClientRect();
    return line && !others.length && line.left >= cell.left && line.right <= cell.right;
  }
  for (const width of [1440, 1220, 1210, 1140, 1000, 900, 899, 800, 768, 750, 700, 641, 640, 550, 500, 390, 320]) {
    await page.setViewportSize({ width, height: 940 });
    const layout = await priorityHeading.evaluate(button => {
      const wordBounds = Array.from(button.childNodes)
        .filter(node => node.nodeType === Node.TEXT_NODE)
        .map(node => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return range.getBoundingClientRect();
        });
      const wrap = button.closest(".table-wrap");
      const open = wrap.querySelector("td .badge.open");
      const statusText = document.createRange();
      statusText.selectNodeContents(open);
      const statusCell = open.parentElement.getBoundingClientRect();
      const badge = open.getBoundingClientRect();
      const finding = wrap.querySelector("td.finding");
      const cell = getComputedStyle(finding);
      const title = getComputedStyle(finding.querySelector("a"));
      const ctx = document.createElement("canvas").getContext("2d");
      const bugType = wrap.querySelector("td .type-value .inline-value");
      const typeCell = bugType.closest("td");
      const typeStyle = getComputedStyle(bugType);
      const typePadding = getComputedStyle(typeCell);
      ctx.font = typeStyle.fontWeight + " " + typeStyle.fontSize + " " + typeStyle.fontFamily;
      const typeMinimum = 5 * ctx.measureText("0").width;
      ctx.font = title.fontWeight + " " + title.fontSize + " " + title.fontFamily;
      return {
        typeMinimum,
        typeSpace: typeCell.getBoundingClientRect().width - parseFloat(typePadding.paddingLeft) - parseFloat(typePadding.paddingRight),
        openFits: statusText.getClientRects().length === 1 && badge.left >= statusCell.left && badge.right <= statusCell.right,
        titleMinimum: 25 * ctx.measureText("0").width,
        titleSpace: finding.getBoundingClientRect().width - parseFloat(cell.paddingLeft) - parseFloat(cell.paddingRight),
        titleShare: finding.getBoundingClientRect().width / finding.closest("table").getBoundingClientRect().width,
        twoLines: wordBounds.length === 2 && wordBounds[1].top >= wordBounds[0].bottom,
        gutter: wrap.getBoundingClientRect().left,
        tableWidth: wrap.scrollWidth,
        overflow: wrap.scrollWidth - wrap.clientWidth,
        clippedHeadings: Array.from(button.closest("tr").cells)
          .filter(cell => cell.scrollWidth > cell.clientWidth + 1)
          .map(cell => cell.textContent),
      };
    });
    assert(layout.twoLines, "Project priority should occupy two lines at " + width);
    assert(layout.openFits, "Open must fit on one line inside its cell at " + width);
    assert(await page.locator(".issue-table").getByText("Medium", {exact: true}).evaluate(fitsOnOneLine),
      "Medium must fit on one line inside the editable cell at " + width);
    assert(layout.titleSpace + 0.5 >= layout.titleMinimum, "Title column narrower than 25 characters at " + width);
    assert(layout.typeSpace + 0.5 >= layout.typeMinimum,
      "Bug type has " + layout.typeSpace + "px for the value, expected at least " + layout.typeMinimum + "px at " + width);
    if (width >= 700) {
      assert(layout.overflow <= 1, "Issue columns overflow at " + width);
      assert.deepEqual(layout.clippedHeadings, [], "Clipped issue headings at " + width);
    }
    if (width === 390) assert(layout.tableWidth - layout.titleMinimum <= 410,
      "Other compact columns widened to " + (layout.tableWidth - layout.titleMinimum));
    gutters.set(width, layout.gutter);
    titleShares.set(width, layout.titleShare);
  }
  assert(titleShares.get(1210) >= titleShares.get(1440) && titleShares.get(1000) >= titleShares.get(1210),
    "The title should retain its share of the table as the available width decreases");
  assert(gutters.get(1440) > gutters.get(1140) && gutters.get(1140) > gutters.get(1000), "List gutters shrink before the table overflows");
  assert(gutters.get(1000) <= 5 && gutters.get(390) <= 5);
  // Measure adjacent widths so a layout jump between two fitting tables is caught.
  for (const [start, end] of [[636, 645], [896, 905], [1180, 1240]]) {
    let previous;
    for (let width = start; width <= end; width++) {
      await page.setViewportSize({ width, height: 940 });
      const widths = await headings.locator("th").evaluateAll(cells =>
        cells.map(cell => cell.getBoundingClientRect().width));
      if (previous) {
        widths.forEach((value, index) => assert(Math.abs(value - previous[index]) <= 1.5,
          "Column " + index + " jumped from " + previous[index] + " to " + value + " at viewport " + width));
      }
      previous = widths;
    }
  }
  const headingOffsets = () => headings.evaluate(head => {
    const left = head.getBoundingClientRect().left;
    return [...head.querySelectorAll("th, [data-sort]")].map(el => el.getBoundingClientRect().left - left);
  });
  for (const width of [390, 800, 1440]) {
    await page.setViewportSize({ width, height: 940 });
    const before = await headingOffsets();
    for (const field of ["source", "severity"]) {
      const button = headings.locator('[data-sort="' + field + '"]');
      for (const arrow of ["↑", "↓", ""]) {
        await button.click();
        await expect(button.locator("span")).toHaveText(arrow);
        assert.deepEqual(await headingOffsets(), before);
      }
    }
  }
  await expect(filterPicker.locator("option")).toHaveText(["All", "—", "Index", "Search"]);
  const projectPicker = page.locator("#filters").getByLabel("Project", { exact: true });
  await filterPicker.selectOption("Search");
  await projectPicker.selectOption("Workbench");
  await expect(filterPicker.locator("option")).toHaveText(["All", "—", "Combat", "Index"]);
  await expect(filterPicker).toHaveValue("");
  await filterPicker.selectOption("Index");
  await projectPicker.selectOption("");
  await expect(filterPicker.locator("option")).toHaveText(["All", "—", "Combat", "Index", "Search"]);
  await projectPicker.selectOption("Example Engine");
  await expect(filterPicker).toHaveValue("Index");
  await filterPicker.selectOption("Search");
  const beforeApply = await page.evaluate(() => performance.timeOrigin);
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  assert.equal(await page.evaluate(() => performance.timeOrigin), beforeApply);
  await page.goto(origin + "/?project=Example+Engine&page=2");
  const filtersDocument = await page.evaluate(() => performance.timeOrigin);
  const byVersion = page.getByRole("button", { name: "Sort by Version", exact: true });
  const versionCells = page.locator("tbody tr td:last-child");
  await byVersion.click();
  await expect(versionCells).toHaveText(["v1", "v2"]);
  await expect.poll(() => new URL(page.url()).searchParams.get("page")).toBeNull();
  await byVersion.click();
  await expect(versionCells).toHaveText(["v2", "v1"]);
  await byVersion.click();
  await expect.poll(() => new URL(page.url()).searchParams.get("sort")).toBeNull();
  assert.equal(new URL(page.url()).searchParams.get("project"), "Example Engine");
  const search = page.getByRole("button", { name: "Search", exact: true });
  const reset = page.getByRole("button", { name: "Reset", exact: true });
  const searchQuery = url => url.pathname === "/api/issues" && url.searchParams.get("q") === "Index sorting";
  const releaseSearch = Promise.withResolvers();
  await page.route(searchQuery, async route => {
    await releaseSearch.promise;
    await route.continue();
  }, { times: 1 });
  await searchInput.fill("Index sorting");
  try {
    await search.click();
    await expect(page.locator(".page-loading")).toBeVisible();
    await expect(versionCells).toHaveCount(2);
  } finally {
    releaseSearch.resolve();
  }
  await expect(versionCells).toHaveText(["v2"]);
  await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe("Index sorting");
  const requestedSearch = page.url();
  const resetQuery = url => url.pathname === "/api/issues" && !url.searchParams.size;
  await page.route(resetQuery, route => route.fulfill({ status: 503, json: { error: "Reset failed" } }), { times: 1 });
  await reset.click();
  await expect(page.locator("#error")).toHaveText("Reset failed");
  await expect(versionCells).toHaveText(["v2"]);
  assert.equal(page.url(), requestedSearch);
  // A sort can replace the pending Reset request before the form synchronizes.
  for (const draft of ["", "typed while loading"]) {
    const releaseReset = Promise.withResolvers();
    const started = page.waitForRequest(request => resetQuery(new URL(request.url())));
    await page.route(resetQuery, async route => {
      await releaseReset.promise;
      await route.continue();
    }, { times: 1 });
    try {
      await reset.click();
      await started;
      if (draft) await searchInput.fill(draft);
      await page.locator("button[data-sort=title]").click();
      await expect(page).toHaveURL(origin + "/?sort=title");
      await expect(projectPicker).toHaveValue("");
      await expect(searchInput).toHaveValue(draft);
      await expect(versionCells).toHaveCount(4);
    } finally {
      releaseReset.resolve();
    }
    await page.goBack();
    await expect(searchInput).toHaveValue("Index sorting");
    await expect(projectPicker).toHaveValue("Example Engine");
  }
  await reset.click();
  await expect(projectPicker).toHaveValue("");
  await expect(searchInput).toHaveValue("");
  await expect(versionCells).toHaveCount(4);
  assert.equal(page.url(), origin + "/");
  await page.goBack();
  await expect(searchInput).toHaveValue("Index sorting");
  await expect(projectPicker).toHaveValue("Example Engine");
  await expect(versionCells).toHaveText(["v2"]);
  await page.goForward();
  await expect(versionCells).toHaveCount(4);

  const firstSortStarted = Promise.withResolvers();
  const releaseFirstSort = Promise.withResolvers();
  await page.route(url => url.pathname === "/api/issues" && url.searchParams.get("sort") === "version", async route => {
    firstSortStarted.resolve();
    await releaseFirstSort.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await byVersion.click();
    await firstSortStarted.promise;
    await byVersion.click();
    await expect(byVersion.locator("..")).toHaveAttribute("aria-sort", "descending");
  } finally {
    releaseFirstSort.resolve();
  }
  assert.equal(new URL(page.url()).searchParams.get("sort"), "-version");
  assert.equal(await page.evaluate(() => performance.timeOrigin), filtersDocument);
  await page.goto(origin + "/?view=mine");
  const mineDocument = await page.evaluate(() => performance.timeOrigin);
  await expect(page.getByRole("heading", { name: "My issues" })).toBeVisible();
  await reset.click();
  await expect(page.getByRole("heading", { name: "Issues", exact: true })).toBeVisible();
  await expect(versionCells).toHaveCount(4);
  await page.goBack();
  await expect(page.getByRole("heading", { name: "My issues" })).toBeVisible();
  await expect(page.locator('#filters input[name="assignee"]')).toHaveValue("Operator");
  await expect(versionCells).toHaveCount(1);
  assert.equal(await page.evaluate(() => performance.timeOrigin), mineDocument);
  await db.rows(`
    INSERT INTO tracker_issues(project,source_id,title,description,version)
    SELECT 'Workbench', 'PAGE-' || n, 'Pager fixture ' || n,
           CASE WHEN n IN (2, 101) THEN repeat('A paragraph of evidence.' || chr(10) || chr(10), 75) ELSE '' END,
           CASE WHEN n = 101 THEN repeat('0123456789abcdef', 4) ELSE 'v1' END
    FROM generate_series(1, 101) AS n
  `);
  await page.goto(origin + "/?project=Workbench&q=Pager+fixture&sort=source");
  const pager = page.locator(".table-wrap + .pager");
  const pageButton = (name) => pager.getByRole("button", { name, exact: true });
  const number = pager.getByRole("textbox", { name: "Page", exact: true });
  async function verifyPage(n) {
    await expect(topPager.getByRole("textbox", { name: "Page" })).toHaveValue(String(n));
    await expect(number).toHaveValue(String(n));
    await expect(page.locator("tbody tr").first()).toContainText("PAGE-" + ((n - 1) * 50 + 1) + " ·");
    const query = new URL(page.url()).searchParams;
    assert.equal(query.get("project"), "Workbench");
    assert.equal(query.get("q"), "Pager fixture");
    assert.equal(query.get("sort"), "source");
  }
  await verifyPage(1);
  // Exercise the digit boundaries without inserting thousands of fixture pages.
  for (const [pages, digits] of [[999, 3], [1000, 4], [10000, 5], [3, 3]]) {
    await page.route(url => url.pathname === "/api/issues", async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), total: pages * 50 } });
    }, { times: 1 });
    await page.locator("#filters").evaluate(form => form.requestSubmit());
    await expect(page.locator(".page-jump span")).toHaveText(["of " + pages, "of " + pages]);
    const widths = await page.locator(".page-jump input").evaluateAll(inputs => inputs.map(input => {
      const style = getComputedStyle(input);
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.font = style.fontSize + " " + style.fontFamily;
      return parseFloat(style.width) / ctx.measureText("0").width;
    }));
    for (const width of widths) assert(width >= digits && width < digits + 0.5);
  }
  const picked = [1, 2, 3, 4, 5, 51, 52, 53, 54, 55];
  const issueCheckbox = n => page.getByRole("checkbox", { name: "Select PAGE-" + n, exact: true });
  for (const n of picked.slice(0, 5)) await issueCheckbox(n).check();
  await topPager.getByRole("button", { name: "Next" }).click();
  await verifyPage(2);
  for (const n of picked.slice(5)) await issueCheckbox(n).check();
  const beforeSelection = page.url();
  await bulk.getByRole("button",{name:"List IDs"}).click();
  await expect(page.locator("dialog[open]")).toBeVisible();
  await owner.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.getByRole("button", { name: "Copy IDs", exact: true }).click();
  await expect(page.locator("dialog")).not.toBeVisible();
  const exported = await page.evaluate(() => navigator.clipboard.readText());
  assert.deepEqual(exported.split("\n"), picked.map(n => "PAGE-" + n));
  await clearSelection.click();
  await page.getByRole("button", { name: "Select by IDs…" }).click();
  const entries = exported.toLowerCase().split("\n");
  await page.locator("textarea[name=references]").fill(entries.slice(0, 5).join(", "));
  await page.getByRole("button", { name: "Select issues", exact: true }).click();
  await expect(page.locator("tbody tr")).toHaveCount(5);
  await page.getByRole("button", { name: "Select by IDs…" }).click();
  await page.locator("dialog select[name=mode]").selectOption("add");
  await page.locator("textarea[name=references]").fill(entries.slice(5).join("\n") + " PAGE-1");
  await page.getByRole("button", { name: "Select issues", exact: true }).click();
  await expect(page.locator("tbody tr")).toHaveCount(10);
  await bulk.getByRole("button",{name:"Back to list"}).click();
  await verifyPage(2);
  await page.reload();
  await bulk.getByRole("button", { name: "Show selected" }).click();
  await expect(page.getByRole("heading", { name: "Selected issues" })).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(10);
  for (const n of picked) await expect(issueCheckbox(n)).toBeChecked();
  await page.getByRole("link", { name: "Pager fixture 3", exact: true }).click();
  await page.getByRole("link", { name: "Back to issues" }).click();
  await expect(page.locator("tbody tr")).toHaveCount(10);
  await page.locator("#filters [name=q]").fill("unapplied selection filter");
  await issueCheckbox(51).uncheck();
  await expect(page.locator("tbody tr")).toHaveCount(9);
  await expect(page.locator("#filters [name=q]")).toHaveValue("unapplied selection filter");
  await bulk.getByRole("button", { name: "Back to list" }).click();
  await verifyPage(2);
  assert.equal(page.url(), beforeSelection);
  await expect(issueCheckbox(51)).not.toBeChecked();
  await expect(issueCheckbox(52)).toBeChecked();
  await bulk.getByRole("button", { name: "Show selected" }).click();
  await expect(page.locator("tbody tr")).toHaveCount(9);
  const selectionUrl = page.url();
  const selectionDocument = await page.evaluate(() => performance.timeOrigin);
  await clearSelection.click();
  await verifyPage(2);
  assert.equal(page.url(), beforeSelection);
  await expect(bulk.locator("output")).toHaveText("0");
  await issueCheckbox(51).check();
  await bulk.getByRole("button", { name: "Show selected" }).click();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await page.locator("#filters [name=q]").fill("draft before final removal");
  await issueCheckbox(51).uncheck();
  await verifyPage(2);
  await expect(page.locator("#filters [name=q]")).toHaveValue("draft before final removal");
  assert.equal(page.url(), beforeSelection);
  assert.equal(await page.evaluate(() => performance.timeOrigin), selectionDocument);
  await page.goto(selectionUrl);
  await verifyPage(2);
  assert.equal(page.url(), beforeSelection);
  await expect(bulk.getByRole("button", { name: "Show selected" })).toBeDisabled();
  await topPager.getByRole("button", { name: "First" }).click();
  await verifyPage(1);
  const listTable = page.locator(".table-wrap table");
  const heading = listTable.locator("thead");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    for (const name of ["First", "Previous", "Next", "Last"]) {
      const button = pageButton(name);
      await expect(button.locator("svg")).toBeVisible();
      await expect(button).toHaveAttribute("title", name + " page");
    }
    await listTable.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top + 600));
    await expect.poll(async () => Math.abs((await heading.boundingBox()).y)).toBeLessThan(2);
    await listTable.evaluate(el => { el.parentElement.scrollLeft = el.scrollWidth; });
    const lastHeader = heading.locator("th").last();
    const lastCell = listTable.locator("tbody tr").first().locator("td").last();
    assert(Math.abs((await lastHeader.boundingBox()).x - (await lastCell.boundingBox()).x) < 1);
    await expect(lastHeader.getByRole("button")).toBeInViewport();
    await lastHeader.getByRole("button").click({ trial: true });
    await listTable.evaluate(el => { el.parentElement.scrollLeft = 0; });
    await selectPage.check();
    await expect(rowCheck).toBeChecked();
    await selectPage.uncheck();
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(async () => (await heading.boundingBox()).y).toBeGreaterThan(10);
  }
  const descriptions = page.locator("details[data-issue]");
  const firstSummary = descriptions.nth(0).locator("summary");
  const secondSummary = descriptions.nth(1).locator("summary");
  const markedRow = listTable.locator("tr.last-viewed");
  function summaryLayout() {
    return secondSummary.evaluate(summary => {
      const row = summary.closest("tr");
      const cell = summary.closest("td");
      const origin = row.getBoundingClientRect();
      const range = document.createRange();
      const lines = [cell.querySelector(".key"), cell.querySelector("a"), summary].flatMap(el => {
        range.selectNodeContents(el);
        return Array.from(range.getClientRects(), rect => [rect.x - origin.x, rect.y - origin.y, rect.width]);
      });
      return { columns: Array.from(row.cells, td => td.getBoundingClientRect().width), lines };
    });
  }
  await firstSummary.click();
  await expect(markedRow.getByRole("link")).toHaveText("Pager fixture 1");
  await expect(markedRow.getByRole("link")).toBeFocused();
  await expect(markedRow.getByRole("link")).not.toHaveCSS("text-shadow", "none");
  await page.keyboard.press("Tab");
  await expect(firstSummary).toBeFocused();
  for (const key of ["Enter", "Space"]) {
    await firstSummary.press(key);
    await expect(descriptions.first()).toHaveJSProperty("open", false);
    await firstSummary.press(key);
    await expect(descriptions.first()).toHaveJSProperty("open", true);
    await expect(firstSummary).toBeFocused();
    await page.locator("#" + await firstSummary.getAttribute("aria-controls")).getByRole("button", { name: "Close description" }).press(key);
    await expect(descriptions.first()).toHaveJSProperty("open", false);
    await expect(firstSummary).toBeFocused();
    await expect(firstSummary).not.toHaveCSS("text-shadow", "none");
    await firstSummary.press(key);
    await expect(descriptions.first()).toHaveJSProperty("open", true);
  }
  const pendingDescription = Promise.withResolvers();
  const detailUrl = origin + "/api/issues/" + await descriptions.nth(1).getAttribute("data-issue");
  await page.route(detailUrl, async route => {
    await pendingDescription.promise;
    await route.continue();
  }, { times: 1 });
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.locator(".issue-preview")).toHaveCount(1);
    const closedLayout = await summaryLayout();
    await secondSummary.click();
    await expect(markedRow.getByRole("link")).toHaveText("Pager fixture 2");
    const id = await secondSummary.getAttribute("aria-controls");
    const panel = page.locator("#" + id);
    const loading = panel.getByRole("status");
    if (width === 390) {
      try {
        await expect(loading).toBeVisible();
        await expect(loading).toHaveText("Loading description…");
        assert.equal(await loading.evaluate(el => getComputedStyle(el, "::before").animationName), "description-spin");
        await secondSummary.click();
        await expect(loading).toBeHidden();
        await page.evaluate(trackLoading, { status: "#" + id + " .loading-indicator", content: "#" + id + " .prose p" });
        await secondSummary.click();
        await expect(loading).toBeVisible();
      } finally {
        pendingDescription.resolve();
      }
    }
    await expect(panel.locator("p")).toHaveCount(75);
    await expect(loading).toHaveCount(0);
    if (width === 390) await checkLoading(page, true);
    assert.deepEqual(await summaryLayout(), closedLayout, "Opening evidence changed the row layout at " + width);
    await expect(listTable.getByText("Last viewed", { exact: true })).toHaveCount(0);
    const close = panel.getByRole("button", { name: "Close description" });
    const nextRow = descriptions.nth(2).locator("xpath=ancestor::tr");
    const wantedTop = width === 390 ? 230 : 750;
    await nextRow.evaluate((row, y) => window.scrollBy(0, row.getBoundingClientRect().top - y), wantedTop);
    const beforeClose = (await nextRow.boundingBox()).y;
    await expect(close).toBeInViewport();
    await expect(secondSummary).not.toBeInViewport();
    await close.evaluate((button) => {
      button.addEventListener("click", () => {
        const row = button.closest("tr").nextElementSibling;
        window.closeRowSamples = [];
        function sample() {
          window.closeRowSamples.push(row.getBoundingClientRect().top);
          if (button.getBoundingClientRect().height) requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
      }, { once: true });
    });
    await close.click();
    await expect(markedRow.getByRole("link")).toBeFocused();
    await expect(markedRow.getByRole("link")).not.toHaveCSS("text-shadow", "none");
    await expect(secondSummary).toBeInViewport();
    await expect(descriptions.nth(1)).toHaveJSProperty("open", false);
    await expect(descriptions.nth(0)).toHaveJSProperty("open", true);
    await expect(markedRow.getByRole("link")).toHaveText("Pager fixture 2");
    const afterClose = (await nextRow.boundingBox()).y;
    if (width === 390) {
      assert(Math.abs(afterClose - beforeClose) < 2);
      const samples = await page.evaluate(() => window.closeRowSamples);
      assert(samples.every(y => Math.abs(y - beforeClose) < 2));
      const naturalTop = await nextRow.evaluate(row => row.getBoundingClientRect().top + scrollY);
      await page.setViewportSize({ width, height: Math.ceil(naturalTop + 240) });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await secondSummary.click();
      await expect(panel.locator("p").first()).toBeVisible();
      await nextRow.evaluate((row, y) => window.scrollBy(0, row.getBoundingClientRect().top - y), naturalTop + 120);
      await expect(close).toBeInViewport();
      await close.evaluate(button => {
        button.addEventListener("click", () => {
          window.closedOnActivation = !document.querySelectorAll("details[data-issue]")[1].open;
        }, { once: true });
      });
      await close.press("Enter");
      assert(await page.evaluate(() => window.closedOnActivation));
      assert.equal(await page.evaluate(() => scrollY), 0);
      assert(Math.abs((await nextRow.boundingBox()).y - naturalTop) < 2);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.setViewportSize({ width, height: 800 });
    } else {
      assert(afterClose < beforeClose - 20);
      assert.equal(await page.evaluate(() => scrollY), 0);
      const samples = await page.evaluate(() => window.closeRowSamples);
      assert(samples.filter(y => y > afterClose + 1 && y < beforeClose - 1).length >= 2);
    }
    const firstRow = listTable.locator("tbody tr").first();
    await firstRow.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top - 180));
    const before = (await firstRow.boundingBox()).y;
    if (width === 390) await firstSummary.click();
    else await page.locator("#" + await firstSummary.getAttribute("aria-controls")).getByRole("button", {name: "Close description"}).click();
    await expect(markedRow.getByRole("link")).toHaveText("Pager fixture 1");
    assert(Math.abs((await firstRow.boundingBox()).y - before) < 2);
    await expect(markedRow).toHaveCount(1);
    await firstSummary.click();
  }
  await firstSummary.click();
  await number.focus();
  await page.keyboard.press("Tab");
  await expect(pageButton("Go")).toBeFocused();
  await expect(pageButton("Go")).not.toHaveCSS("text-shadow", "none");
  await expect(pageButton("First")).toBeDisabled();
  await expect(pageButton("Previous")).toBeDisabled();
  const columnBounds = () => heading.locator("th").evaluateAll(cells =>
    cells.map(cell => {
      const { x, width } = cell.getBoundingClientRect();
      return [x, width];
    }));
  const firstPageColumns = await columnBounds();
  const last = topPager.getByRole("button", { name: "Last", exact: true });
  const pageStatus = page.locator(".page-loading");
  const pageThree = url => url.pathname === "/api/issues" && url.searchParams.get("page") === "3";
  const releasePage = Promise.withResolvers();
  await page.route(pageThree, async route => {
    await releasePage.promise;
    await route.continue();
  }, { times: 1 });
  await last.scrollIntoViewIfNeeded();
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  const oldScroll = await page.evaluate(() => scrollY);
  try {
    await last.click();
    await expect(pageStatus).toBeInViewport();
    await expect(pageStatus).toHaveText("Loading issues…");
    assert.equal(await pageStatus.evaluate(el => getComputedStyle(el, "::before").animationName), "description-spin");
    await verifyPage(1);
    assert.equal(await page.evaluate(() => scrollY), oldScroll);
  } finally {
    releasePage.resolve();
  }
  await verifyPage(3);
  assert.deepEqual(await columnBounds(), firstPageColumns);
  const versionCell = listTable.locator("tbody tr").first().locator("td").last();
  assert(await versionCell.evaluate(cell => cell.scrollWidth <= cell.clientWidth + 1));
  for (const width of [899, 700, 641, 500, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const overflow = await listTable.evaluate(table => table.parentElement.scrollWidth - table.parentElement.clientWidth);
    if (width >= 700) assert(overflow <= 1, "Long version widened the issue table at " + width);
    assert(await versionCell.evaluate(cell => cell.scrollWidth <= cell.clientWidth + 1));
  }
  await page.setViewportSize({ width: 1440, height: 800 });
  await expect(pageStatus).toBeHidden();
  await page.goBack();
  await verifyPage(1);
  await page.goForward();
  await verifyPage(3);
  assert.equal(await page.evaluate(() => performance.timeOrigin), documentStart);
  const lastPanel = "#" + await firstSummary.getAttribute("aria-controls");
  await page.evaluate(trackLoading, { status: lastPanel + " .loading-indicator", content: lastPanel + " .prose p" });
  await firstSummary.click();
  await checkLoading(page, true);
  await listTable.getByRole("button", { name: "Close description" }).click();
  await expect.poll(async () =>
    Math.abs((await listTable.locator("tr.last-viewed").boundingBox()).y -
      await heading.evaluate(el => el.getBoundingClientRect().bottom)),
  ).toBeLessThan(2);
  await expect(pageButton("Last")).toBeDisabled();
  await expect(pageButton("Next")).toBeDisabled();
  await page.route(url => url.pathname === "/api/issues" && url.searchParams.get("page") === "2",
    route => route.fulfill({ status: 503, json: { error: "Page temporarily unavailable" } }), { times: 1 });
  await page.evaluate(trackLoading, { status: ".page-loading", content: "#error", text: "Page temporarily unavailable" });
  await pageButton("Previous").click();
  await expect(page.locator("#error")).toHaveText("Page temporarily unavailable");
  await expect(pageStatus).toBeHidden();
  await checkLoading(page);
  await verifyPage(3);
  await page.evaluate(trackLoading, { status: ".page-loading", content: "tbody .finding > a", text: "Pager fixture 51" });
  await pageButton("Previous").click();
  await verifyPage(2);
  await checkLoading(page);
  async function expectGapAbovePager(previousRow) {
    await expect.poll(async () => {
      const box = await previousRow.boundingBox();
      return Math.abs(box.y + box.height);
    }).toBeLessThan(1);
    assert((await topPager.boundingBox()).y > 1);
  }
  await expectGapAbovePager(page.locator("#filters"));
  const slowStarted = Promise.withResolvers();
  const slowLast = Promise.withResolvers();
  const slowDone = Promise.withResolvers();
  await page.route(pageThree, async route => {
    slowStarted.resolve();
    try {
      const response = await route.fetch();
      await slowLast.promise;
      await route.fulfill({ response });
    } finally {
      slowDone.resolve();
    }
  }, { times: 1 });
  await pageButton("Next").click();
  try {
    await slowStarted.promise;
    await expect(pageStatus).toBeVisible();
    await pageButton("First").click();
    await verifyPage(1);
  } finally {
    slowLast.resolve();
  }
  await slowDone.promise;
  await expect(pageStatus).toBeHidden();
  await verifyPage(1);
  await expect(number).toHaveAttribute("inputmode", "numeric");
  await number.press("ArrowUp");
  await expect(number).toHaveValue("1");
  for (const invalid of ["0", "4", "1.5", "abc", "1e0", ""]) {
    await number.fill(invalid);
    await pageButton("Go").click();
    assert.equal(await number.evaluate((el) => el.validity.valid), false);
    assert.equal(new URL(page.url()).searchParams.get("page"), "1");
  }
  await page.setViewportSize({ width: 390, height: 800 });
  await number.fill("3");
  await pageButton("Go").click();
  await verifyPage(3);
  await expectGapAbovePager(bulk);
  await expect(topPager.getByRole("button", { name: "Last", exact: true })).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 800 });
  const topNumber = topPager.getByRole("textbox", { name: "Page" });
  await topNumber.fill("2");
  await topNumber.press("Enter");
  await verifyPage(2);
  const listUrl = page.url();
  const headerLogo = await page.locator("header .brand").elementHandle();
  const headerSection = await page.locator('#nav [aria-current="page"]').elementHandle();
  const documentRequests = [];
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documentRequests.push(request.url());
  });
  for (const n of [80, 81]) {
    const title = "Pager fixture " + n;
    const issueLink = page.getByRole("link", { name: title, exact: true });
    const cardUrl = new URL(await issueLink.getAttribute("href"), origin).href;
    if (n === 80) {
      const apiUrl = cardUrl.replace("/issues/", "/api/issues/");
      await page.route(apiUrl, route => route.fulfill({ status: 503, json: { error: "Issue unavailable" } }), { times: 1 });
      await issueLink.click();
      await expect(page.locator("#error")).toHaveText("Issue unavailable");
      assert.equal(page.url(), listUrl);
      const release = Promise.withResolvers();
      await page.route(apiUrl, async route => { await release.promise; await route.continue(); }, { times: 1 });
      try {
        await issueLink.click();
        await expect(pageStatus).toBeVisible();
        await expect(issueLink).toBeInViewport();
      } finally { release.resolve(); }
    } else await issueLink.press("Enter");
    await expect(page.getByRole("heading", { name: title })).toBeFocused();
    assert.equal(page.url(), cardUrl);
    assert(await headerSection.evaluate(el => el.isConnected));
    if (n === 80) {
      const back = page.getByRole("link", { name: "Back to issues" });
      const query = url => url.pathname === "/api/issues" && url.searchParams.get("page") === "2";
      await page.route(query, route => route.fulfill({ status: 503, json: { error: "List unavailable" } }), { times: 1 });
      await back.click();
      await expect(page.locator("#error")).toHaveText("List unavailable");
      await expect(page.getByRole("heading", { name: title })).toBeVisible();
      assert.equal(page.url(), cardUrl);
      await back.click();
    } else {
      await page.goBack();
      await expect(issueLink).toBeFocused();
      await page.goForward();
      await expect(page.getByRole("heading", { name: title })).toBeFocused();
      await page.goBack();
    }
    await expect(page).toHaveURL(listUrl);
    const marked = page.locator("tbody tr.last-viewed");
    await expect(marked).toHaveCount(1);
    await expect(marked.getByRole("link")).toHaveText(title);
    await expect(issueLink).toBeFocused();
    await expect(issueLink).toHaveCSS("outline-style", "none");
    await expect(issueLink).toBeInViewport();
    await expect(marked.getByRole("checkbox")).not.toBeChecked();
    await page.keyboard.press("Tab");
    await expect(marked.locator("summary")).toBeFocused();
    await expect(marked.locator("summary")).not.toHaveCSS("text-shadow", "none");
    await expect(issueLink).toHaveCSS("text-shadow", "none");
    await page.keyboard.press("Shift+Tab");
    await expect(issueLink).toBeFocused();
    await expect(issueLink).not.toHaveCSS("text-shadow", "none");
  }
  assert(await headerLogo.evaluate(el => el.isConnected));
  assert(await headerSection.evaluate(el => el.isConnected));
  assert.equal(await page.evaluate(() => performance.timeOrigin), documentStart);
  assert.deepEqual(documentRequests, []);
  await page.getByRole("link", { name: "Access", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Project share links" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add project" })).toHaveCount(0);
  await page.getByRole("button", { name: "Create link" }).click();
  await page.getByLabel("Recipient").fill("Review");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByLabel("URL")).toBeVisible();
  const share = await page.getByLabel("URL").inputValue();
  const guest = await browser.newContext({ hasTouch: true });
  const reader = await guest.newPage();
  await reader.goto(share);
  await expect(reader.locator('#filters [name="component"] option')).toHaveText(["All", "—", "Index", "Search"]);
  assert.deepEqual(await columns(reader), ownerColumns);
  await expect(reader.locator(".table-wrap [data-inline]")).toHaveCount(0);
  await expect(reader.locator('#filters [name="project_state"], #filters [name="assignee"], #filters [name="free"]')).toHaveCount(3);
  await expect(reader.getByRole("link", { name: "Verification queue" })).toBeVisible();
  assert.equal((await guest.request.get(origin + "/api/statistics")).status(), 403);
  assert.equal((await guest.request.post(origin + "/api/bug-types/dictionary", { headers:{Origin:origin}, data:{} })).status(),403);
  const guestHelp = await guest.newPage();
  await guestHelp.goto(origin + "/help");
  await expect(guestHelp.locator(".type-list")).toBeVisible();
  await expect(guestHelp.locator(".type-list")).not.toContainText("Slowdown");
  await expect(guestHelp.locator("#define, [data-edit]")).toHaveCount(0);
  await guestHelp.close();
  const phone = await guest.newPage();
  await phone.setViewportSize({width:390, height:790});
  await phone.goto(issueURL);
  const phoneInfo = phone.getByRole("button", {name:/Bug type definition for/});
  const phoneTip = phone.getByRole("tooltip");
  await phoneInfo.tap();
  await expect(phoneTip).toContainText("New definition");
  await expect(phoneTip).toContainText("How to distinguish");
  const rect = await phoneTip.boundingBox();
  assert(rect.x >= 0 && rect.x + rect.width <= 390 && rect.y >= 0 && rect.y + rect.height <= 790);
  await phoneInfo.tap();
  await expect(phoneTip).toHaveCount(0);
  await phoneInfo.tap();
  await expect(phoneTip).toBeVisible();
  await phone.touchscreen.tap(2, 2);
  await expect(phoneTip).toHaveCount(0);
  await phone.close();
  await expect(reader.locator('a[href="/statistics"]')).toHaveCount(0);
  await reader.getByLabel("Select this page").check();
  await expect(reader.getByRole("button",{name:"Set field…"})).toHaveCount(0);
  await reader.getByRole("button",{name:"List IDs"}).click();
  const guestIds = await reader.getByLabel("Issue IDs",{exact:true}).inputValue();
  assert(guestIds.length > 0);
  await reader.getByRole("button",{name:"Cancel",exact:true}).click();
  await reader.getByRole("button",{name:"Clear selection"}).click();
  await reader.getByRole("button",{name:"Select by IDs…"}).click();
  const inputIds = reader.locator("textarea[name=references]");
  await inputIds.fill("UNKNOWN-999999");
  await reader.getByRole("button",{name:"Select issues",exact:true}).click();
  await expect(reader.locator("dialog [role=alert]")).toContainText("Not found: UNKNOWN-999999");
  const [restricted] = await db.rows("SELECT id FROM tracker_issues WHERE project<>'Example Engine' LIMIT 1");
  await inputIds.fill(guestIds + ",UNKNOWN-999999,#" + restricted.id);
  await reader.getByRole("button",{name:"Select issues",exact:true}).click();
  await expect(reader.getByRole("heading",{name:"Selected issues"})).toBeVisible();
  await expect(reader.locator("#selection-report")).toContainText("Not found: UNKNOWN-999999");
  await expect(reader.locator("#selection-report")).toContainText("No access: #" + restricted.id);
  await expect(reader.locator("#bulk output")).toHaveText(String(guestIds.split("\n").length));
  await reader.getByRole("button",{name:"Back to list"}).click();
  const preview = reader.locator(`details[data-issue="${new URL(issueURL).pathname.split("/").pop()}"]`);
  await preview.locator("summary").tap();
  await expect(reader.locator(".last-viewed > .finding > a")).toBeFocused();
  await expect(reader.locator(".issue-preview p code")).toHaveText("LoadFile");
  const mobileProse = reader.locator(".issue-preview .prose");
  const guestTable = reader.locator(".table-wrap");
  for (const width of [640, 390, 320]) {
    await reader.setViewportSize({ width, height: 850 });
    assert(await guestTable.getByText("Medium", {exact: true}).evaluate(fitsOnOneLine),
      "Medium must fit on one line inside the read-only cell at " + width);
    await expect(mobileProse.locator("pre code")).toHaveText("first\nsecond\n");
    const bounds = await guestTable.boundingBox();
    for (const atEnd of [true, false]) {
      await guestTable.evaluate((el, end) => { el.scrollLeft = end ? el.scrollWidth : 0; }, atEnd);
      const box = await mobileProse.boundingBox();
      assert(Math.abs(box.x - bounds.x) < 3 && box.width >= width - 16);
      assert(box.x + box.width <= width);
    }
  }
  await reader.locator(".issue-preview .close-description").tap();
  await expect(mobileProse).toHaveCount(0);
  await expect(reader.locator(".last-viewed > .finding > a")).toBeFocused();
  await preview.locator("summary").click();
  await expect(mobileProse.locator("p code")).toHaveText("LoadFile");
  const referenceParagraph = mobileProse.getByText(referenceLine, { exact: true });
  for (const width of [390, 641, 800, 1024, 1440]) {
    await reader.setViewportSize({ width, height: 850 });
    const { lines, fits } = await referenceParagraph.evaluate(paragraph => {
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const lines = range.getClientRects().length;
      paragraph.style.whiteSpace = "nowrap";
      const naturalWidth = range.getBoundingClientRect().width;
      paragraph.style.removeProperty("white-space");
      const proseStyle = getComputedStyle(paragraph.parentElement);
      const available = paragraph.closest(".table-wrap").clientWidth
        - parseFloat(proseStyle.paddingLeft) - parseFloat(proseStyle.paddingRight);
      return { lines, fits: naturalWidth <= available };
    });
    assert.equal(lines === 1, fits, "Use the available width for the reference line at " + width + "px");
    if (width >= 800) assert.equal(lines, 1);
    assert(await referenceParagraph.evaluate(p => p.scrollWidth <= p.clientWidth + 1));
  }
  await reader
    .getByRole("link", { name: "Search skips the last result" })
    .click();
  await expect(reader.getByRole("link", { name: "public.txt" })).toBeVisible();
  await expect(reader.getByRole("link", { name: "team.txt" })).toHaveCount(0);
  const guestFile = await guest.request.get(origin + "/api/files/" + publicFile);
  assert.equal(guestFile.status(), 200);
  assert.equal((await guestFile.body()).toString(), "test");
  assert.equal((await guest.request.get(origin + "/api/files/" + privateFile)).status(), 404);
  assert(!(await reader.getByText("Internal observation").count()));
  const guestSearch =
    origin + "/api/issues?" + new URLSearchParams({ q: "Internal" });
  assert.equal((await guest.request.get(guestSearch)).status(), 200);
  assert.equal((await (await guest.request.get(guestSearch)).json()).total, 0);
  assert.equal(
    (
      await guest.request.post(issueURL.replace("/issues/", "/api/issues/"), {
        headers: { Origin: origin },
        data: { action: "claim" },
      })
    ).status(),
    403,
  );
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByRole("button", { name: "Revoke" }).click();
  await expect(page.getByRole("button", { name: "Revoke" })).toHaveCount(0);
  assert.equal((await guest.request.get(origin + "/api/issues")).status(), 401);
  // Exercise the actual invitation and verification flow with a second browser identity.
  const manager = await owner.newPage();
  await manager.goto(origin + "/access");
  await manager.getByRole("button", { name: "Invite maintainer" }).click();
  await manager
    .getByLabel("Project", { exact: true })
    .selectOption("Example Engine");
  await manager.getByLabel("Recipient").fill("External maintainer");
  await manager.getByRole("button", { name: "Create", exact: true }).click();
  const invitation = await manager.getByLabel("URL").inputValue();
  const external = await browser.newContext();
  const memberPage = await external.newPage();
  const memberCdp = await external.newCDPSession(memberPage);
  await memberCdp.send("WebAuthn.enable");
  await memberCdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await memberPage.goto(invitation);
  await memberPage
    .getByRole("button", { name: "Register project passkey" })
    .click();
  await expect(memberPage.locator("#identity")).toContainText(
    "External maintainer",
  );
  assert.equal((await external.request.get(origin + "/api/statistics")).status(), 403);
  assert.equal((await external.request.post(origin + "/api/bug-types/dictionary", { headers:{Origin:origin}, data:{} })).status(),403);
  await expect(memberPage.locator('a[href="/statistics"]')).toHaveCount(0);
  const post = (context, path, data) =>
    context.request.post(origin + "/api/" + path, {
      data,
      headers: { Origin: origin },
    });
  assert.equal(
    (
      await post(external, "auth/register/begin", {
        invite: new URL(invitation).hash.slice(1),
      })
    ).status(),
    403,
  );
  assert.deepEqual(
    await (await external.request.get(origin + "/api/projects?issuePrefixes=1")).json(),
    [{ name: "Example Engine" }],
  );
  assert.equal(
    (await external.request.get(origin + "/api/files/" + privateFile)).status(),
    404,
  );
  assert.equal((await external.request.get(guestSearch)).status(), 200);
  assert.equal((await (await external.request.get(guestSearch)).json()).total, 0);
  assert.equal(
    (
      await post(external, "batch", { action: "reviewer", ids: [1], name: "X" })
    ).status(),
    403,
  );
  await memberPage.getByRole("button", { name: "Sign out" }).click();
  await memberPage
    .getByRole("button", { name: "Sign in with a passkey" })
    .click();
  await expect(memberPage.locator("#identity")).toContainText(
    "External maintainer",
  );
  const createCard = async (project) => {
    const response = await post(owner, "issues", {
      project,
      title: "Maintainer verification flow",
      description: "Two affected cases",
    });
    assert.equal(response.status(), 201);
    return (await response.json()).id;
  };
  const { name: otherProject } = (
    await (await owner.request.get(origin + "/api/projects")).json()
  ).find((p) => p.name !== "Example Engine");
  const otherId = await createCard(otherProject);
  assert.equal(
    (await external.request.get(origin + "/api/issues/" + otherId)).status(),
    404,
  );
  assert.equal(
    (
      await post(external, "issues/" + otherId, {
        action: "priority",
        priority: "42",
      })
    ).status(),
    404,
  );
  assert.equal(
    (await external.request.get(origin + "/api/issues/2147483647")).status(),
    404,
  );
  const ownId = await createCard("Example Engine");
  const ownPath = "/issues/" + ownId;
  const secondId = await createCard("Example Engine");
  await memberPage.getByRole("button",{name:"Select by IDs…"}).click();
  await memberPage.locator("textarea[name=references]").fill(ownId + " " + secondId);
  await memberPage.getByRole("button",{name:"Select issues",exact:true}).click();
  await expect(memberPage.locator("tbody tr")).toHaveCount(2);
  assert.deepEqual(await columns(memberPage), ownerColumns);
  await memberPage.getByRole("button",{name:"Set field…"}).click();
  await expect(memberPage.getByLabel("Field",{exact:true}).locator("option")).toHaveText(
    ["Project priority","Bug type","Taken up by project","Information requested","GitHub issue or PR","Assignee"]);
  await memberPage.getByLabel("Project priority (blank to clear)").fill("2.75");
  await memberPage.locator("dialog").getByRole("button",{name:"Apply"}).click();
  await expect(memberPage.locator("dialog")).not.toBeVisible();
  for (const id of [ownId,secondId]) {
    assert.equal((await (await external.request.get(origin + "/api/issues/" + id)).json()).issue.project_priority,"2.75");
  }
  await memberPage.getByRole("button",{name:"Set field…"}).click();
  const typeDialog = memberPage.getByRole("dialog");
  await typeDialog.getByLabel("Field",{exact:true}).selectOption("bug_type");
  await typeDialog.getByLabel("Bug type").fill("Incorrect result");
  await expect(typeDialog.locator("datalist option[value='Incorrect result']")).toHaveCount(1);
  await typeDialog.getByRole("button",{name:"Apply"}).click();
  await expect(memberPage.locator("tbody tr").getByText("Incorrect result",{exact:true})).toHaveCount(2);
  await memberPage.getByRole("button",{name:"Set field…"}).click();
  const assignment = memberPage.getByRole("dialog");
  await assignment.getByLabel("Field", {exact:true}).selectOption("assign");
  await assignment.getByLabel("Assignee (blank to clear)").fill("QA & support");
  await assignment.getByRole("button", {name:"Apply"}).click();
  await expect(memberPage.locator('tbody [data-inline="assignee"] button')).toHaveText(["QA & support", "QA & support"]);
  const assigneeCell = memberPage.locator('[data-inline="assignee"][data-issue="' + ownId + '"]');
  const editAssignee = async value => {
    await assigneeCell.getByRole("button").click();
    await assigneeCell.getByRole("textbox").fill(value);
    await assigneeCell.getByRole("textbox").press("Enter");
    await expect(assigneeCell.getByRole("button")).toHaveText(value || "—");
    const response = await external.request.get(origin + "/api" + ownPath);
    assert.equal((await response.json()).issue.assignee, value || null);
  };
  await editAssignee("Build <team> / @partner");
  await memberPage.goto(origin + "/?q=Maintainer+verification+flow");
  const cell = id => memberPage.locator('.priority-cell[data-issue="' + id + '"]');
  const firstPriority = cell(ownId), secondPriority = cell(secondId);
  const firstEditor = firstPriority.getByRole("textbox"), secondEditor = secondPriority.getByRole("textbox");
  const readPriority = async id => (await (await external.request.get(origin + "/api/issues/" + id)).json()).issue.project_priority;
  let writes = 0;
  memberPage.on("request", request => {
    if (request.method() === "POST" && /\/api\/issues\/\d+$/.test(request.url()) && request.postDataJSON()?.action === "priority") writes++;
  });
  await expect(firstPriority.getByRole("button")).toHaveText("2.75");
  await expect(firstEditor).toHaveCount(0);
  await firstPriority.getByRole("button").click();
  await expect(firstEditor).toBeFocused();
  await firstEditor.press("Tab");
  await expect(firstPriority.getByRole("button")).toHaveText("2.75");
  const releasePriority = Promise.withResolvers();
  const priorityPosted = Promise.withResolvers();
  await memberPage.route(origin + "/api" + ownPath, async route => {
    priorityPosted.resolve();
    await releasePriority.promise;
    await route.continue();
  }, {times: 1});
  try {
    await firstPriority.getByRole("button").click();
    await firstEditor.fill("10,5");
    await secondPriority.getByRole("button").click();
    await priorityPosted.promise;
    const saving = firstPriority.getByRole("status", { name: "Saving project priority" });
    await expect(saving).toBeVisible();
    assert.equal(await saving.evaluate(el => getComputedStyle(el, "::before").animationName), "description-spin");
    // Keep the response pending past the minimum visible time.
    await memberPage.waitForTimeout(400);
    await expect(saving).toBeVisible();
    await expect(firstEditor).toHaveAttribute("readonly", "");
    await expect(firstPriority.getByRole("button")).toHaveCount(0);
    await expect(secondEditor).toBeFocused();
  } finally { releasePriority.resolve(); }
  await expect(firstPriority.getByRole("button")).toHaveText("10.5");
  await expect(firstPriority.getByRole("status")).toHaveCount(0);
  assert.equal(await readPriority(ownId), "10.5");
  assert.equal(writes, 1);
  await expect(secondEditor).toBeFocused();
  await secondEditor.fill("invalid");
  await secondEditor.press("Tab");
  await expect(secondPriority.getByRole("alert")).toHaveText("Enter a decimal priority");
  await expect(secondEditor).toHaveValue("invalid");
  assert.equal(await readPriority(secondId), "2.75");
  await secondEditor.fill("0");
  await memberPage.evaluate(trackLoading, {
    status: ".inline-saving", content: ".priority-cell input[aria-busy]",
  });
  await secondEditor.press("Tab");
  await expect(secondPriority.getByRole("button")).toHaveText("0");
  await checkLoading(memberPage);
  assert.equal(await readPriority(secondId), "0");
  await secondPriority.getByRole("button").click();
  await secondEditor.fill("");
  await secondEditor.press("Tab");
  await expect(secondPriority.getByRole("button")).toHaveText("—");
  assert.equal(await readPriority(secondId), null);
  await secondPriority.getByRole("button").focus();
  await memberPage.keyboard.press("Enter");
  await expect(secondEditor).toHaveValue("");
  await secondEditor.fill("100");
  await secondEditor.press("Escape");
  await expect(secondPriority.getByRole("button")).toHaveText("—");
  assert.equal(writes, 4);
  await memberPage.getByRole("button", {name: "Sort by Project priority"}).click();
  const priorities = memberPage.locator(".priority-value");
  await expect(priorities).toHaveText(["10.5", "—"]);
  await secondPriority.getByRole("button").click();
  await secondEditor.fill("12");
  await secondEditor.press("Tab");
  await expect(priorities).toHaveText(["12", "10.5"]);
  await memberPage.goto(origin + ownPath);
  await expect(assigneeCell.getByRole("button")).toHaveText("Build <team> / @partner");
  await editAssignee("");
  const typeCell = memberPage.locator('[data-inline="bug_type"]');
  await typeCell.getByRole("button").click();
  await expect(typeCell.locator("datalist option[value='Incorrect result']")).toHaveCount(1);
  await typeCell.getByRole("combobox").fill("Timeout");
  await typeCell.getByRole("combobox").press("Tab");
  await expect(typeCell.getByRole("button")).toHaveText("Timeout");
  await expect(memberPage.locator("[data-inline=description], [data-inline=severity], [data-inline=title]")).toHaveCount(0);
  await expect(memberPage.locator("aside dd").filter({hasText:"Timeout"})).toBeVisible();
  await memberPage.getByRole("button", { name: "Comment", exact: true }).click();
  await memberPage.getByLabel("Text", { exact: true }).fill("Two paths fixed.");
  await memberPage.getByRole("button", { name: "Add", exact: true }).click();
  await expect(
    memberPage.getByText("Two paths fixed.", { exact: true }),
  ).toBeVisible();
  await memberPage
    .getByRole("button", { name: "Link GitHub issue or PR" })
    .click();
  await memberPage
    .getByLabel("GitHub URL")
    .fill("https://github.com/example/engine/issues/77");
  await memberPage.getByRole("button", { name: "Link", exact: true }).click();
  await expect(
    memberPage.getByRole("link", { name: "example/engine/issues/77" }),
  ).toBeVisible();
  await db.rows(`INSERT INTO tracker_github_status(url, closed_at, reason)
    VALUES('https://github.com/example/engine/issues/77','2026-01-01T12:00:00Z','not_planned')`);
  await manager.goto(origin + "/?project=Example+Engine&q=Maintainer+verification+flow");
  const stageHeading = manager.getByRole("button", { name: "Sort by Stage" });
  await stageHeading.click();
  await expect(manager.locator(".project-work")).toHaveText(["—", "Closed on GitHub"]);
  await stageHeading.click();
  await expect(manager.locator(".project-work")).toHaveText(["Closed on GitHub", "—"]);
  const filters = manager.locator("#filters");
  const stage = filters.locator("[name=project_state]");
  await stage.selectOption({label:"—"});
  await filters.getByRole("button", {name:"Search", exact:true}).click();
  await expect(manager.locator(".project-work")).toHaveText(["—"]);
  await manager.reload();
  await expect(stage).toHaveValue("none");
  await expect(manager.locator(".project-work")).toHaveText(["—"]);
  await stage.selectOption({label:"All"});
  await filters.getByRole("button", {name:"Search", exact:true}).click();
  await expect(manager.locator(".project-work")).toHaveCount(2);
  await filters.locator("summary").click();
  await filters.locator("[name=component]").selectOption({label:"—"});
  await filters.locator("[name=project]").selectOption("");
  await filters.locator("[name=free]").selectOption({label:"No assignee"});
  for (const name of ["empty_version","empty_bug_type","empty_priority"])
    await filters.locator("[name=" + name + "]").check();
  await filters.getByRole("button", {name:"Apply"}).click();
  await manager.waitForURL(url => ["component","version","bug_type","priority"].every(
    k => url.searchParams.get("empty_" + k) === "1") && url.searchParams.get("free") === "unassigned");
  await manager.reload();
  await expect(filters.locator("[name=component] option:checked")).toHaveText("—");
  for (const name of ["assignee","version","bug_type"])
    await expect(filters.locator("[name=" + name + "]")).toBeDisabled();
  await filters.getByRole("button", {name:"Reset"}).click();
  await manager.waitForURL(origin + "/");
  await expect(filters.locator("input:checked")).toHaveCount(0);
  await expect(filters.locator("input:disabled")).toHaveCount(0);
  await expect(stage).toHaveValue("");
  await manager.goto(origin + "/?project_state=review");
  await expect(manager.locator(".project-work")).toHaveText("Closed on GitHub");
  await manager.getByRole("button", { name: "Sort by Stage" }).first().click();
  await expect(manager).toHaveURL(/sort=project_state/);
  await manager.getByRole("searchbox").fill("closed on github");
  await manager.getByRole("searchbox").press("Enter");
  await expect(manager).toHaveURL(/q=closed\+on\+github/);
  await manager.getByRole("link", { name: "Maintainer verification flow" }).click();
  await expect(manager.getByText(/Closed .*not planned/).first()).toBeVisible();
  await manager.getByRole("button", { name: "Keep open" }).click();
  await manager.getByLabel("Why does this report still need work?").fill("Still reproducible.");
  await manager.getByRole("dialog").getByRole("button", { name: "Keep open" }).click();
  await expect(manager.getByText(/Kept open after .*Still reproducible/)).toBeVisible();
  await expect(manager.getByRole("button", { name: "Keep open" })).toHaveCount(0);
  await memberPage.reload();
  await memberPage
    .getByRole("button", { name: "Submit fix for verification" })
    .click();
  await memberPage.getByLabel("Commit or version").fill("1.0.2");
  await memberPage
    .getByLabel("GitHub issue or PR (optional)")
    .fill("https://github.com/example/engine/pull/78");
  await memberPage
    .getByLabel("What does this fix cover?")
    .fill("Both affected cases.");
  await memberPage.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(
    memberPage.getByRole("link", { name: "example/engine/pull/78" }),
  ).toBeVisible();
  await expect(
    memberPage.getByRole("button", { name: "Verify and close" }),
  ).toHaveCount(0);
  await manager.goto(origin + "/?project_state=review");
  await manager
    .getByRole("link", { name: "Maintainer verification flow" })
    .click();
  await manager.getByRole("button", { name: "Verify and close" }).click();
  await manager
    .getByLabel("What did you verify on this revision?")
    .fill("Checked both paths on 1.0.2");
  await manager.getByRole("button", { name: "Confirm verification" }).click();
  await expect(
    manager.getByRole("button", { name: "Reopen", exact: true }),
  ).toBeVisible();
  await checkMaintainerTabs(external, origin, secondId);
  await manager.goto(origin + "/access");
  await manager
    .getByRole("button", { name: "Revoke access", exact: true })
    .click();
  await manager
    .locator("dialog")
    .getByRole("button", { name: "Revoke access", exact: true })
    .click();
  await expect
    .poll(async () => (await external.request.get(origin + "/api/me")).status())
    .toBe(401);
  await external.close();
  await manager.close();
  await checkSelectionEdits(owner, origin);
  await checkDraftAndImport(owner, origin, db);
  await checkDelayedSaves(owner, origin, db);
  await checkListPersistence(owner, origin, db);
  await checkInterruptedComment(owner, origin, db);
  await page.getByRole("link", { name: "My issues" }).click();
  await expect(
    page.getByRole("link", { name: "Search skips the last result" }),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "My issues" })).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(
    page.getByRole("button", { name: "Sign in with a passkey" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(
    page.getByRole("heading", { name: "Issues", exact: true }),
  ).toBeVisible();
  if (process.env.FIXERBOARD_SCREENSHOT) {
    if (process.env.FIXERBOARD_SCREENSHOT_REPORT) {
      const report = await readFile(
        process.env.FIXERBOARD_SCREENSHOT_REPORT,
        "utf8",
      );
      const insert = await readFile(
        new URL("../src/import-findings.sql", import.meta.url),
        "utf8",
      );
      // Use prefix labels for arbitrary external reports in this disposable screenshot database.
      const entries = parseReport(report, prefix => prefix);
      await db.rows(insert, [JSON.stringify(entries)]);
      await migrate(db);
      const project = entries[0].project;
      await page.goto(origin + "/?" + new URLSearchParams({ project, sort: "id" }));
      await expect(page.locator("tbody tr")).toHaveCount(Math.min(50, entries.filter(e => e.project === project).length));
    }
    await page.screenshot({ path: process.env.FIXERBOARD_SCREENSHOT });
  }
  console.log(
    "Passed: owner passkey registration, persistent login, claim, history, guest projection, revocation, logout and login",
  );
} finally {
  await browser?.close();
  web.closeAllConnections();
  await new Promise((resolve) => web.close(resolve));
  await db.close();
}
