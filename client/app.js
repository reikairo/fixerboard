const markdown = new globalThis.markdownit({ html: false });
const renderMarkdown = (value) => markdown.render(value ?? "");

const app = document.querySelector("#app"),
  dialog = document.querySelector("#dialog");
// Let the indicator paint before counting its minimum time on screen.
function minimumLoadingTime() {
  return new Promise((resolve) => {
    const start = () => setTimeout(resolve, Math.ceil(1000 / 3));
    if (document.hidden) start();
    else requestAnimationFrame(() => requestAnimationFrame(start));
  });
}
function loadingIndicator(element) {
  let minimum, latest;
  return () => {
    if (element.hidden || !minimum) minimum = minimumLoadingTime();
    element.hidden = false;
    const hide = async () => {
      await minimum;
      if (latest === hide) element.hidden = true;
    };
    latest = hide;
    return hide;
  };
}
const pageStatus = document.querySelector(".page-loading");
const showPageLoading = loadingIndicator(pageStatus);
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        ch
      ],
  );
const statusName = {
  open: "Open",
  active: "In progress",
  deferred: "Deferred",
  done: "Done",
};
function issueStatus(issue) {
  if (issue.withdrawn) return "Withdrawn";
  return issue.resolution === "duplicate" ? "Duplicate" : statusName[issue.status];
}
const levels = ["Unrated", "Low", "Medium", "High"];
let me,
  projects = [],
  iterations = [],
  current,
  filter,
  selection = new Map();
let activeList, viewRequest;
const inlineWrites = new Set();
const issueWrites = new WeakMap();
let listVersion = 0;
let displayedUrl = location.href, displayedState = history.state;
const authorized = () => me && (me.role === "owner" || me.role === "agent");
const collaborator = () => me && me.role !== "guest";
const canAssign = () => me.role === "owner" || me.role === "maintainer";
const projectStates = {
  none: "—",
  active: "In progress", question: "Information requested",
  review: "Verification queue", submitted: "Awaiting verification",
  github: "Closed on GitHub", returned: "Returned for work",
  verified: "Verified",
};
let inviteToken;
function recordLocation() {
  displayedUrl = location.href;
  displayedState = history.state;
}
function notice(e) {
  const msg = document.querySelector("#error");
  msg.textContent = e.message || String(e);
  clearTimeout(notice.timeout);
  notice.timeout = setTimeout(() => (msg.textContent = ""), 8000);
}
async function api(path, data, signal) {
  const r = await fetch(
    "/api/" + path,
    data === undefined
      ? { signal }
      : {
          method: "POST",
          signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        },
  );
  const result = await r.json();
  if (!r.ok) throw Object.assign(new Error(result.error), { status: r.status });
  return result;
}
function btn(text, action, primary = false) {
  return (
    '<button type="button" data-action="' +
    esc(action) +
    '" class="' +
    (primary ? "primary" : "") +
    '">' +
    esc(text) +
    "</button>"
  );
}
function select(name, label, options, value, empty = false) {
  return (
    "<label>" +
    esc(label) +
    '<select aria-label="' + esc(label) + '" name="' +
    esc(name) +
    '">' +
    (empty ? '<option value="">All</option>' : "") +
    options
      .map(
        ([k, t]) =>
          '<option value="' +
          esc(k) +
          '" ' +
          (String(k) === String(value) ? "selected" : "") +
          ">" +
          esc(t) +
          "</option>",
      )
      .join("") +
    "</select></label>"
  );
}
function field(name, label, value = "", extra = "") {
  return (
    "<label>" +
    esc(label) +
    '<input name="' +
    name +
    '" value="' +
    esc(value) +
    '" ' +
    extra +
    "></label>"
  );
}
function area(name, label, value = "") {
  return (
    "<label>" +
    esc(label) +
    '<textarea aria-label="' + esc(label) + '" name="' +
    name +
    '">\n' +
    esc(value) +
    "</textarea></label>"
  );
}
function checkbox(name, label, on = false) {
  return (
    '<label class="check"><input type="checkbox" name="' +
    name +
    '" ' +
    (on ? "checked" : "") +
    ">" +
    esc(label) +
    "</label>"
  );
}
let dialogRevision = 0;
// Keep interrupted comments in this document only, including their original audience.
const commentDrafts = new Map();
const postingComments = new Set();
function rememberComment(form) {
  const id = form?.dataset.commentIssue;
  if (!id || !form.elements.body.value) return;
  commentDrafts.set(id, { body: form.elements.body.value, visible: form.elements.visible?.checked });
}
function reportFormError(form, error) {
  if (dialog.open && form.isConnected) {
    form.querySelector('[role="alert"]').textContent = error.message;
    return;
  }
  rememberComment(form);
  let message = form.dataset.title + ". " + error.message;
  if (form.dataset.commentIssue) {
    const reason = error.status === 409 ? "The issue changed. Review the latest version before retrying." : error.message;
    message = "Comment on " + form.dataset.sourceId + ". " + reason + " Open Comment to recover your draft.";
  }
  notice(message);
  // A newer modal obscures the page banner. Give it a full reading interval after dismissal.
  if (dialog.open) dialog.addEventListener("close", () => notice(message), { once: true });
}
function modal(title, fields, submit, fn) {
  dialogRevision++;
  dialog.innerHTML =
    "<h2>" +
    esc(title) +
    '</h2><form class="form">' +
    fields +
    '<div class="row">' +
    btn("Cancel", "dismiss") +
    '<button class="primary">' +
    esc(submit) +
    '</button></div><p role="alert"></p></form>';
  const form = dialog.querySelector("form");
  form.dataset.title = title;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (form.hasAttribute("aria-busy")) return;
    // Read the values before disabling fields. Preserve read-only copy boxes
    // and restore exactly the controls that were enabled if the save fails.
    const data = Object.fromEntries(new FormData(form));
    const controls = form.querySelectorAll("input:enabled:not([readonly]), textarea:enabled:not([readonly]), select:enabled, button.primary");
    form.setAttribute("aria-busy", "true");
    for (const control of controls) control.disabled = true;
    try {
      await fn(data, form);
      if (dialog.open && form.isConnected) dialog.close();
    } catch (err) {
      reportFormError(form, err);
    } finally {
      for (const control of controls) control.disabled = false;
      form.removeAttribute("aria-busy");
    }
  };
  dialog.showModal();
  return form;
}
function projectOptions() {
  return projects.map((x) => [x.name, x.name]);
}
function bugTypeInput(name, value, listId) {
  return field(name, "Bug type", value, 'maxlength="120" list="' + listId + '"') +
    '<datalist id="' + listId + '"></datalist>';
}
function suggestBugTypes(input, project) {
  if (!input.list) return;
  async function refresh() {
    const scope = project();
    input.list.replaceChildren();
    try {
      const rows = await api("bug-types?group=project");
      if (!input.isConnected || scope !== project()) return;
      const values = new Set(rows.filter(row => !scope || row.project === scope).map(row => row.bug_type));
      input.list.replaceChildren(...Array.from(values, value => new Option(value, value)));
    } catch (err) { notice(err); }
  }
  input.addEventListener("focus", refresh);
  if (document.activeElement === input) void refresh();
}
async function issueEditor(issue = {}) {
  const request = ++dialogRevision;
  const list = activeList, page = current;
  const components = await api("components");
  const creating = issue.id === undefined;
  if (!creating) await finishInlineWrites();
  if (request !== dialogRevision || dialog.open || viewRequest || activeList !== list || (creating && current !== page) ||
      (!creating && (current?.issue.id !== issue.id || app.querySelector(".inline-control")))) return;
  // An inline save can refresh this same card while components are loading.
  // Use the values and revision together from the latest render.
  const initial = creating ? {} : { ...current.issue };
  const newChoice = "\nnew";
  const fields =
    (creating ? select("project", "Project", projectOptions(), filter?.get("project")) : "") +
    (initial.title && (/[\r\n]/.test(initial.title) || initial.title.length > 500)
      ? area("title", "Title", initial.title)
      : field("title", "Title", initial.title, "required maxlength=500")) +
    area("description", "Description and evidence", initial.description) +
    select("component", "Component", [
      ["", "None"], ...componentOptions(components, initial.component), [newChoice, "New component…"],
    ], initial.component || "") +
    '<div hidden data-new-component>' + field("newComponent", "New component name", "", "maxlength=120") + "</div>" +
    select(
      "severity",
      "Severity",
      levels.map((v, i) => [i, v]),
      initial.severity || 0,
    ) +
    (/\r|\n/.test(initial.bug_type) ? area("bug_type", "Bug type", initial.bug_type)
      : bugTypeInput("bug_type", initial.bug_type, "edit-bug-types")) +
    (/\r|\n/.test(initial.version) ? area : field)("version", "Version", initial.version);
  const form = modal(creating ? "New issue" : "Edit", fields, creating ? "Create" : "Save",
    async ({ newComponent, ...data }, form) => {
      if (data.component === newChoice) data.component = newComponent;
      if (creating) {
        const created = await api("issues", data);
        await visit(new URL("/issues/" + created.id, location.origin), false, form);
      } else await mutateIssue(initial, "edit", data);
    });
  suggestBugTypes(form.elements.bug_type, () => initial.project || form.elements.project.value);
  const picker = form.elements.namedItem("component");
  const custom = form.elements.namedItem("newComponent");
  picker.onchange = () => {
    const add = picker.value === newChoice;
    form.querySelector("[data-new-component]").hidden = !add;
    custom.required = add;
    if (add) custom.focus();
  };
}
function remember(key, data) {
  try {
    sessionStorage.setItem(key, JSON.stringify(data));
  } catch {}
}
function saved(key, fallback) {
  try {
    return JSON.parse(sessionStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
function readFilters(key) {
  try { return localStorage.getItem(key); }
  catch { return null; }
}
function storeFilters(key, params) {
  try {
    if (!params) localStorage.removeItem(key);
    else {
      const settings = new URLSearchParams(params);
      settings.delete("page");
      localStorage.setItem(key, settings.toString());
    }
  } catch {
    // The live list works without persistent browser storage.
  }
}
function stamp(value) {
  return new Date(value).toLocaleString("en", {
    dateStyle: "short",
    timeStyle: "short",
  });
}
let headerSection;
function nav(active = "", listTitle = "", total) {
  const navBar = document.querySelector("#nav");
  const identity = document.querySelector("#identity");
  const actions = document.querySelector("#header-actions");
  if (!me) {
    headerSection = undefined;
    navBar.replaceChildren();
    identity.replaceChildren();
    actions.replaceChildren();
    return;
  }

  const section = JSON.stringify([active, listTitle, me.role, me.name]);
  if (section === headerSection) {
    const count = navBar.querySelector(".nav-count");
    if (count) count.textContent = total;
    return;
  }
  headerSection = section;

  const sections = [
    ["all", "/", "Issues"],
    ["review", "/?project_state=review", "Verification queue"],
  ];
  if (authorized()) {
    sections.push(
      ["mine", "/?view=mine", "My issues"],
      ["team", "/?view=team", "Team"],
    );
  }
  if (me.role === "owner") sections.push(["projects", "/?view=projects", "Projects"], ["statistics", "/statistics", "Statistics"], ["access", "/access", "Access"]);
  sections.push(["help", "/help", "Help"]);

  navBar.innerHTML = sections
    .map(([key, href, label]) => {
      if (key !== active) return '<a href="' + href + '">' + label + "</a>";
      const title = listTitle || label;
      const count =
        total === undefined
          ? ""
          : '<span class="nav-count">' + total + "</span>";
      return (
        '<div class="current-section"><h1><a aria-current="page" href="' +
        href +
        '">' +
        esc(title) +
        "</a></h1>" +
        count +
        "</div>"
      );
    })
    .join("");
  if (active === "iteration") {
    navBar.insertAdjacentHTML(
      "beforeend",
      '<div class="current-section"><h1>' +
        esc(listTitle) +
        '</h1><span class="nav-count">' +
        total +
        "</span></div>",
    );
  }

  actions.innerHTML =
    authorized() && total !== undefined
      ? btn("Import GitHub issue", "importGithub") + btn("+ New issue", "new", true)
      : "";
  identity.innerHTML =
    "<span>" + esc(me.name || "Guest") + "</span>" + btn("Sign out", "logout");
}
async function passkey(kind, bootstrap = "") {
  const options = await api("auth/" + kind + "/begin", inviteToken ? { invite: inviteToken } : { bootstrap });
  const create = kind === "register";
  const parse = create
    ? PublicKeyCredential.parseCreationOptionsFromJSON
    : PublicKeyCredential.parseRequestOptionsFromJSON;
  if (!parse) throw new Error("Update your browser to use passkeys.");
  const args = { publicKey: parse.call(PublicKeyCredential, options) };
  const cred = create
    ? await navigator.credentials.create(args)
    : await navigator.credentials.get(args);
  await api("auth/" + kind + "/finish", cred.toJSON());
  location.replace("/");
}
function login() {
  me = null;
  nav();
  app.innerHTML =
    '<section class="card login"><h1>Sign in to FixerBoard</h1><p>Use your passkey to open the tracker.</p>' +
    btn("Sign in with a passkey", "login", true) +
    '<details class="sorts"><summary>Set up owner access</summary><form class="form" id="setup">' +
    field(
      "bootstrap",
      "Setup code",
      "",
      "required type=password autocomplete=off",
    ) +
    "<button>Create passkey</button></form></details></section>";
  document.querySelector("#setup").onsubmit = (e) => {
    e.preventDefault();
    passkey("register", new FormData(e.target).get("bootstrap")).catch(notice);
  };
}
async function load() {
  if (location.pathname === "/invite") {
    inviteToken = location.hash.slice(1);
    history.replaceState(null,"","/invite");
    app.innerHTML = '<section class="card login"><h1>Join a project</h1>' +
      (inviteToken ? btn("Register project passkey","registerInvite",true) : '<p>Open the full invitation link to register a passkey.</p>') + '</section>';
    return;
  }
  if (location.pathname === "/share") {
    const token = location.hash.slice(1);
    history.replaceState(null, "", "/");
    if (token) await api("redeem", { token });
  }
  try {
    me = await api("me");
  } catch (e) {
    if (e.status === 401) {
      login();
      return;
    }
    throw e;
  }
  // Older tabs stored only IDs. Require review before writing unseen rows.
  selection = new Map(saved(selections(), []).map(entry => Array.isArray(entry) ? entry : [entry, null]));
  if (location.pathname === "/statistics") return me.role === "owner" ? statisticsPage() : location.replace("/");
  if (location.pathname === "/help" || location.pathname.startsWith("/help/")) return helpPage();
  nav();
  const view = new URLSearchParams(location.search).get("view");
  if (location.pathname === "/" && view === "projects")
    return me.role === "owner" ? refreshProjects() : location.replace("/");
  projects = await api("projects");
  if (authorized()) iterations = await api("iterations");
  const path = location.pathname;

  if (path === "/access") return me.role === "owner" ? access() : location.replace("/");
  if (view === "team") return authorized() ? team() : location.replace("/");
  return visit(new URL(location.href), true);
}
const sortFields = {
  priority: "Project priority",
  project_state: "Stage",
  source: "ID",
  title: "Title",
  severity: "Severity",
  component: "Component",
  bug_type: "Bug type",
  version: "Version",
  status: "Status",
  project: "Project",
  updated: "Last updated",
  assignee: "Assignee",
};
function componentOptions(components, current) {
  const names = current && !components.includes(current) ? [...components, current] : components;
  return names.map((name) => [name, name]);
}
function selections() {
  if (authorized()) return "fb-select-" + me.name;
  return "fb-selection:" + JSON.stringify([me.role, me.project, me.id ?? null]);
}
function selectionReturnList(state = history.state) {
  return state?.selectionReturn ?? saved(selections() + "-return", { path: "/", query: "" });
}
function shouldLeaveSelection(query) {
  return query.get("view") === "selected" && selection.size === 0;
}
function updateListSelection() {
  const bar = document.querySelector("#bulk");
  if (!bar) return;
  const selectedView = filter.get("view") === "selected";
  bar.disabled = selection.size === 0 && !selectedView;
  bar.querySelector("#show-selected").textContent = selectedView ? "Back to list" : "Show selected";
  for (const action of bar.querySelectorAll("[data-action]")) action.disabled = selection.size === 0;
  bar.querySelector("output").textContent = selection.size;
  const rows = app.querySelectorAll("input[data-id]");
  const checked = app.querySelectorAll("input[data-id]:checked").length;
  const all = app.querySelector("#all");
  all.checked = rows.length > 0 && checked === rows.length;
  all.indeterminate = checked > 0 && checked < rows.length;
}
function pinColumnHeadings(table, signal) {
  const head = table.tHead;
  function positionHead() {
    const bounds = table.getBoundingClientRect();
    const height = head.offsetHeight;
    const offset = Math.max(0, Math.min(-bounds.top, bounds.height - height));
    head.style.transform = offset ? "translateY(" + offset + "px)" : "";
    table.style.setProperty("--heading-height", height + "px");
  }
  window.addEventListener("scroll", positionHead, { passive: true, signal });
  window.addEventListener("resize", positionHead, { signal });
  const observer = new ResizeObserver(positionHead);
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
  observer.observe(app);
  observer.observe(table);
  positionHead();
}
function watchIndexCoverage(element, signal) {
  let timer;
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  async function refresh() {
    let delay = 5000;
    if (!document.hidden) {
      try {
        const { indexed, total } = await api("search/coverage", undefined, signal);
        if (signal.aborted) return;
        element.hidden = indexed >= total;
        if (element.hidden) delay = 30000;
        else element.textContent = `Semantic index: ${indexed} of ${total} fragments ready. Semantic results may be incomplete.`;
      } catch {
        if (signal.aborted) return;
        element.hidden = false;
        element.textContent = "Semantic index status is unavailable.";
        delay = 15000;
      }
    }
    if (!signal.aborted) timer = setTimeout(refresh, delay);
  }
  void refresh();
}
async function finishInlineWrites() {
  while (inlineWrites.size) await Promise.allSettled(inlineWrites);
  const invalid = app.querySelector('.inline-control[aria-invalid="true"]');
  if (invalid) {
    invalid.focus();
    throw new Error("Correct the unsaved field or press Escape to cancel it.");
  }
}
async function fetchList(query, signal) {
  while (true) {
    await finishInlineWrites();
    const version = listVersion;
    const page = query.get("view") === "selected"
      ? await api("issues/selected?" + query, { ids: [...selection.keys()] }, signal)
      : await api("issues?" + query, undefined, signal);
    if (version !== listVersion || inlineWrites.size) continue;
    const last = Math.max(1, Math.ceil(page.total / 50));
    if (page.page <= last) return page;
    query.set("page", String(last));
  }
}
function componentsFor(catalog, project) {
  return [...new Set(catalog.filter(row => !project || row.project === project).map(row => row.component))];
}
async function prepareList(target, state, signal) {
  let params = new URLSearchParams(state?.issueQuery ?? target.search);
  const leavingSelection = shouldLeaveSelection(params);
  if (leavingSelection) {
    const previous = selectionReturnList(state);
    target.pathname = previous.path;
    target.search = previous.query;
    params = new URLSearchParams(previous.query);
  }
  const iteration = /^\/iterations\/(\d+)$/.exec(target.pathname)?.[1];
  const key = me.role === "maintainer" ? "fb-list-maintainer-" + me.id : "fb-list-" + (me.name || me.project);
  const settings = readFilters(key);
  if (!leavingSelection && state?.issueQuery == null && !params.size && !iteration && settings)
    for (const [k, v] of new URLSearchParams(settings)) params.set(k, v);
  if (!authorized() && params.get("view") === "mine") params.delete("view");
  if (params.get("view") === "mine") {
    params.set("assignee", me.name);
    if (params.has("free")) {
      params.delete("free");
      target.search = params.toString();
    }
  }
  if (iteration) params.set("iteration", iteration);
  const catalog = await api("components?group=project", undefined, signal);
  const components = componentsFor(catalog, params.get("project"));
  if (!me.semanticSearch) params.delete("mode");
  const initialQuery = params.toString();
  const result = await fetchList(params, signal);
  if (params.toString() !== initialQuery) target.search = params.toString();
  return { params, key, result, catalog, components };
}
function list({ params, key, result, catalog, components }) {
  filter = params;
  let lastPage = Math.max(1, Math.ceil(result.total / 50));
  function pageButton(label, iconPath) {
    return `<button type="button" data-page="${label}" aria-label="${label}" title="${label} page">
      <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="${iconPath}"/></svg>
    </button>`;
  }
  function pagination(position) {
    return `<div class="pager" role="navigation" aria-label="Issue pages (${position} list)">
      ${pageButton("First", "M2 2h2v12H2z M14 2L5 8l9 6z")}
      ${pageButton("Previous", "M12 2L3 8l9 6z")}
      <form class="page-jump" aria-label="Go to page">
        <label for="page-number-${position}">Page</label>
        <input id="page-number-${position}" name="page" type="text" inputmode="numeric" pattern="[0-9]+"
          required aria-describedby="page-total-${position}">
        <span id="page-total-${position}"></span><button type="submit">Go</button>
      </form>
      ${pageButton("Next", "M4 2l9 6-9 6z")}
      ${pageButton("Last", "M2 2l9 6-9 6z M12 2h2v12h-2z")}
    </div>`;
  }
  function updateListNav() {
    if (params.get("view") === "selected") return nav("all", "Selected issues", result.total);
    const selectedIteration = iterations.find(
      (i) => String(i.id) === params.get("iteration"),
    );
    const title = selectedIteration
      ? selectedIteration.name
      : params.get("view") === "mine"
        ? "My issues"
        : !authorized()
          ? me.project
          : "Issues";
    if (params.get("project_state") === "review") return nav("review","Verification queue",result.total);
    nav(selectedIteration ? "iteration" : params.get("view") === "mine" ? "mine" : "all", title, result.total);
  }
  // Component names are trimmed. Keep the picker choice separate from literal names like "—".
  const emptyComponent = "\nempty";
  const componentValue = () => params.get("empty_component") === "1" ? emptyComponent : params.get("component");
  const emptyChecks = ["empty_bug_type", "empty_version", "empty_priority"];
  const form =
    select("project", "Project", projectOptions(), params.get("project"), true) +
    select("project_state","Stage",Object.entries(projectStates),params.get("project_state"),true) +
    select("component", "Component", [[emptyComponent, "—"], ...componentOptions(components, params.get("component"))], componentValue(), true) +
    '<label class="search">Search<input name="q" type="search" placeholder="ID, description, or component…" value="' +
    esc(params.get("q")) +
    '"></label>' +
    (me.semanticSearch ? select("mode", "Search mode", [["", "Text"], ["semantic", "Semantic"], ["combined", "Combined"]], params.get("mode")) : "") +
    select(
      "status",
      "Status",
      Object.entries({ ...statusName, withdrawn: "Withdrawn" }),
      params.get("status"),
      true,
    ) +
    select(
      "severity",
      "Severity",
      levels.map((v, i) => [i, v]),
      params.get("severity"),
      true,
    );
  const extra =
    bugTypeInput("bug_type", params.get("bug_type") || "", "filter-bug-types") +
    checkbox("empty_bug_type", "No bug type", params.get("empty_bug_type") === "1") +
    field("version", "Version", params.get("version")) +
    checkbox("empty_version", "No version", params.get("empty_version") === "1") +
    field("assignee", "Assignee", params.get("assignee")) +
    select("free", "Assignment", [["unassigned", "No assignee"], ["1", "Open and unassigned"]], params.get("free"), true) +
    (authorized()
      ? select(
          "iteration",
          "Iteration",
          [["none", "—"], ...iterations.map((i) => [i.id, i.project + " · " + i.name])],
          params.get("iteration"),
          true,
        )
      : "") +
    checkbox("empty_priority", "No project priority", params.get("empty_priority") === "1");
  const sortOrder = query => (query.get("sort") || "").split(",").filter(Boolean);
  const sortOpt = Object.entries(sortFields)
    .filter(([k]) => authorized() || k !== "updated")
    .flatMap(([k, v]) => [
      [k, v + " ↑"],
      ["-" + k, v + " ↓"],
    ]);
  function sortHeading(...fields) {
    const buttons = fields.map(([key, label]) =>
      '<button type="button" class="column-sort" data-sort="' + key +
      '" aria-label="Sort by ' + sortFields[key] + '">' + label + '<span aria-hidden="true"></span></button>');
    return '<th scope="col">' + buttons.join(" · ") + "</th>";
  }
  const head =
    "<tr>" +
    '<th><input aria-label="Select this page" id="all" type="checkbox"></th>' +
    sortHeading(["source", "ID"], ["project", "Project"], ["title", "Issue"]) +
    sortHeading(["component", "Component"]) +
    sortHeading(["bug_type", "Bug type"]) +
    sortHeading(["severity", "Severity"]) +
    sortHeading(["priority", "Project<br>priority"]) +
    sortHeading(["status", "Status"]) +
    sortHeading(["project_state", "Stage"]) +
    sortHeading(["assignee", "Assignee"]) +
    sortHeading(["version", "Version"]) + "</tr>";
  updateListNav();
  app.innerHTML =
    '<form id="filters" class="panel"><div class="toolbar">' +
    form +
    "<button>Search</button>" + btn("Select by IDs…", "selectIds") +
    '<button type="button" name="resetFilters">Reset</button>' +
    '</div><details class="sorts"><summary>More filters and sorting</summary><div class="toolbar">' +
    extra +
    "<button>Apply</button></div></details></form>" +
    (me.semanticSearch ? '<div id="index-coverage" role="status" hidden></div>' : "") +
    '<div class="list-controls">' +
    '<fieldset id="bulk" class="actions" aria-label="Selection actions" disabled>' +
        '<b>Selected: <output>0</output></b>' +
        '<button type="button" id="show-selected">Show selected</button>' +
        btn("List IDs", "listIds") +
        (collaborator() ? btn("Set field…", "bulkField") : "") +
        btn("Clear selection", "clear") + "</fieldset>" +
    pagination("above") +
    '</div><div id="selection-report" role="status" hidden></div><div class="table-wrap"><table class="issue-table"><thead>' +
    head +
    "</thead><tbody>" +
    issueRows(result.rows) +
    "</tbody></table>" +
    '<div class="blank" hidden>No issues match these filters.</div>' +
    "</div>" +
    pagination("below");
  const pageForm = document.querySelector("#filters");
  function syncFilterControls() {
    const mine = params.get("view") === "mine";
    pageForm.elements.bug_type.disabled = pageForm.elements.empty_bug_type.checked;
    pageForm.elements.version.disabled = pageForm.elements.empty_version.checked;
    pageForm.elements.assignee.disabled = mine || !!pageForm.elements.free.value;
    pageForm.elements.free.disabled = mine;
    if (mine) {
      pageForm.elements.assignee.value = me.name;
      pageForm.elements.free.value = "";
    }
  }
  syncFilterControls();
  const projectPicker = pageForm.elements.project;
  const componentPicker = pageForm.elements.component;
  suggestBugTypes(pageForm.elements.bug_type, () => projectPicker.value);
  projectPicker.onchange = () => {
    const previous = componentPicker.value;
    const names = componentsFor(catalog, projectPicker.value);
    // Keep the applied filter visible even if its last matching issue was moved.
    if (projectPicker.value === (params.get("project") || "") && params.get("component") &&
        !names.includes(params.get("component"))) names.push(params.get("component"));
    componentPicker.replaceChildren(new Option("All", ""), new Option("—", emptyComponent),
      ...names.map((name) => new Option(name, name)));
    if (previous === emptyComponent || names.includes(previous)) componentPicker.value = previous;
  };
  function updateHeadings() {
    const order = sortOrder(params);
    for (const th of table.tHead.querySelectorAll("th")) {
      th.removeAttribute("aria-sort");
      for (const button of th.querySelectorAll("[data-sort]")) {
        const field = button.dataset.sort;
        const term = order.find(term => term.replace(/^-/, "") === field);
        const descending = term?.startsWith("-");
        button.querySelector("span").textContent = term ? (descending ? " ↓" : " ↑") : "";
        if (term && term === order[0]) th.setAttribute("aria-sort", descending ? "descending" : "ascending");
      }
    }
  }
  function syncFilters(edited) {
    if (!edited.has("project")) {
      projectPicker.value = params.get("project") || "";
      projectPicker.onchange();
    }
    if (!edited.has("component") && !edited.has("project")) componentPicker.value = componentValue() || "";
    for (const name of ["bug_type", "q", "mode", "version", "status", "project_state", "severity", "assignee", "iteration", "free"]) {
      if (edited.has(name)) continue;
      if (pageForm.elements[name]) pageForm.elements[name].value = params.get(name) || "";
    }
    for (const name of emptyChecks)
      if (!edited.has(name)) pageForm.elements[name].checked = params.get(name) === "1";
    syncFilterControls();
  }
  function updateSortInputs() {
    const order = sortOrder(params);
    const count = Math.min(5, Math.max(3, order.length));
    const apply = pageForm.querySelector(".sorts button");
    for (let i = 0; i < 5; i++) {
      const name = "sort" + i;
      const input = pageForm.elements[name];
      if (i >= count) input?.closest("label").remove();
      else if (input) input.value = order[i] || "";
      else apply.insertAdjacentHTML("beforebegin", select(name, "Sort by " + (i + 1), [["", "—"], ...sortOpt], order[i]));
    }
  }
  updateSortInputs();
  let searchEdited = false;
  pageForm.oninput = ({ target }) => {
    if (target.name === "q") searchEdited = true;
    if (target.name === "free" || emptyChecks.includes(target.name)) syncFilterControls();
    pending?.edited.add(target.name);
  };
  const selectionButton = app.querySelector("#show-selected");
  if (selectionButton) selectionButton.onclick = () => {
    if (params.get("view") === "selected") {
      const previous = selectionReturnList();
      navigateList(new URLSearchParams(previous.query), { path: previous.path });
    } else {
      const query = new URLSearchParams({ view: "selected" });
      if (params.has("sort")) query.set("sort", params.get("sort"));
      navigateList(query, { path: "/" });
    }
  };
  pageForm.elements.resetFilters.onclick = () => {
    const selected = params.get("view") === "selected";
    navigateList(new URLSearchParams(selected ? "view=selected" : ""), { path: "/", reset: !selected });
  };
  for (const button of app.querySelectorAll("th button[data-sort]")) {
    button.onclick = () => {
      const query = new URLSearchParams(pending?.query ?? params);
      const order = sortOrder(query);
      const field = button.dataset.sort;
      const next = order.filter((term) => term.replace(/^-/, "") !== field);
      if (field === "priority") {
        if (order.includes("-priority")) next.unshift("priority");
        else if (!order.includes("priority")) next.unshift("-priority");
      } else if (order.includes(field)) next.unshift("-" + field);
      else if (!order.includes("-" + field)) next.unshift(field);
      if (next.length) query.set("sort", next.slice(0, 5).join(","));
      else query.delete("sort");
      query.delete("page");
      navigateList(query, { path: pending?.path ?? location.pathname, sorting: true });
    };
  }
  pageForm.onsubmit = (e) => {
    e.preventDefault();
    const d = new FormData(pageForm),
      p = new URLSearchParams();
    for (const k of [
      "project",
      "q",
      "mode",
      "component",
      "bug_type",
      "version",
      "status",
      "severity",
      "project_state",
      "assignee",
      "free",
      "iteration",
    ]) {
      const value = k === "q" ? d.get(k).trim() : d.get(k);
      if (k === "component" && value === emptyComponent) p.set("empty_component", "1");
      else if (value) p.set(k, value);
    }
    for (const name of emptyChecks) if (d.has(name)) p.set(name, "1");
    const sort = [
      ...new Set(
        [...d].filter(([name, value]) => /^sort\d+$/.test(name) && value).map(([, value]) => value),
      ),
    ];
    if (sort.length) p.set("sort", sort.join(","));
    if (params.get("view") === "selected") p.set("view", "selected");
    if (params.get("view") === "mine") {
      p.set("view", "mine");
      p.set("assignee", me.name);
    }
    const scopedIteration = /^\/iterations\/(\d+)$/.exec(location.pathname)?.[1];
    let path = location.pathname;
    if (scopedIteration && pageForm.elements.iteration) {
      path = p.has("iteration") && p.get("iteration") !== "none" ? "/iterations/" + p.get("iteration") : "/";
    } else if (scopedIteration) p.set("iteration", scopedIteration);
    navigateList(p, { path });
  };
  const table = app.querySelector(".table-wrap table");
  updateHeadings();
  let pending;
  let rowEvents = new AbortController();
  history.replaceState({ ...history.state, issueQuery: params.toString() }, "", location.href);
  recordLocation();
  function updatePagers() {
    const targets = {
      First: 1, Previous: Math.max(1, result.page - 1),
      Next: Math.min(lastPage, result.page + 1), Last: lastPage,
    };
    for (const button of app.querySelectorAll(".pager [data-page]")) {
      const target = targets[button.dataset.page];
      button.disabled = target === result.page;
      button.onclick = () => goToPage(target, button);
    }
    for (const form of app.querySelectorAll(".page-jump")) {
      const input = form.elements.page;
      input.style.setProperty("--page-number-width", Math.max(3, String(lastPage).length) + "ch");
      input.value = result.page;
      input.setCustomValidity("");
      input.oninput = () => input.setCustomValidity("");
      form.querySelector("span").textContent = "of " + lastPage;
      form.onsubmit = (event) => {
        event.preventDefault();
        const page = Number(input.value);
        if (page < 1 || page > lastPage) {
          input.setCustomValidity("Enter a page from 1 to " + lastPage + ".");
          input.reportValidity();
          return;
        }
        goToPage(page, form);
      };
    }
    app.querySelector(".table-wrap .blank").hidden = result.rows.length > 0;
  }
  function goToPage(number, control) {
    if (pending?.changingList) return;
    if (number === result.page) {
      pending?.controller.abort();
      return;
    }
    const query = new URLSearchParams(params);
    query.set("page", String(number));
    navigateList(query, { control });
  }
  let listDirty = false;
  function refreshWhenIdle() {
    if (!listDirty || pending || viewRequest || lifetime.signal.aborted ||
        app.querySelector("[data-inline] .inline-control")) return;
    return navigateList(new URLSearchParams(params), { fromHistory: true, editRefresh: true });
  }
  async function navigateList(query, { path = location.pathname, control, fromHistory = false, reset = false, editRefresh = false, sorting = false } = {}) {
    const leavingSelection = shouldLeaveSelection(query);
    // Keep unapplied text separate from the filters that produced the rows.
    const switchingSelection = (query.get("view") === "selected") !== (params.get("view") === "selected");
    const draftSearch = (leavingSelection || switchingSelection) && searchEdited
      ? pageForm.elements.q.value : null;
    if (leavingSelection) {
      const previous = selectionReturnList();
      query = new URLSearchParams(previous.query);
      path = previous.path;
      control = null;
    }
    viewRequest?.abort();
    pending?.controller.abort();
    const controller = new AbortController();
    // Sorting inherits the pending query, including any reset or view change.
    // Only edits made since that request started should survive its filter sync.
    const edited = sorting && pending ? pending.edited : new Set();
    const syncForm = !control && !editRefresh && (!sorting || pending?.syncForm || switchingSelection || leavingSelection);
    pending = { controller, query, path, changingList: !control, edited, syncForm };
    // A page number belongs to the displayed result set. Wait for new filters
    // before allowing page changes, but keep fast page-to-page navigation.
    if (!control)
      for (const el of app.querySelectorAll(".pager button, .pager input")) el.disabled = true;
    if (pageStatus.hidden) pageStatus.textContent = "Loading issues…";
    const hideLoading = showPageLoading();
    table.setAttribute("aria-busy", "true");
    try {
      const requested = query.toString();
      const next = await fetchList(query, controller.signal);
      if (controller.signal.aborted) return;
      if (app.querySelector("[data-inline] .inline-control")) {
        if (fromHistory && location.href !== displayedUrl) history.replaceState(displayedState, "", displayedUrl);
        return;
      }
      const applied = query.toString();
      const href = path + (applied ? "?" + applied : "");
      const state = { issueQuery: applied };
      if (query.get("view") === "selected") {
        state.selectionReturn = fromHistory || params.get("view") === "selected"
          ? selectionReturnList()
          : { path: location.pathname, query: params.toString() };
        remember(selections() + "-return", state.selectionReturn);
      }
      if (leavingSelection) {
        history.replaceState(state, "", href);
      } else if (fromHistory) {
        if (applied !== requested) history.replaceState(state, "", href);
      } else if (href !== location.pathname + location.search || applied !== params.toString()) {
        history.pushState(state, "", href);
      } else {
        history.replaceState(state, "", href);
      }
      recordLocation();
      app.querySelector("#selection-report").hidden = true;
      params = query;
      filter = params;
      result = next;
      listDirty = false;
      lastPage = Math.max(1, Math.ceil(next.total / 50));
      if (!control) {
        // Refreshing the rows must not overwrite unapplied filter edits.
        if (syncForm) {
          syncFilters(edited);
          if (!edited.has("q")) {
            searchEdited = draftSearch !== null;
            if (searchEdited) pageForm.elements.q.value = draftSearch;
          }
        }
        if (!editRefresh && ![...edited].some(name => name.startsWith("sort"))) updateSortInputs();
        updateHeadings();
        updateListNav();
      }
      const restoreFocus = editRefresh ? inlineFocus() : null;
      rowEvents.abort();
      rowEvents = new AbortController();
      table.tBodies[0].innerHTML = issueRows(result.rows);
      document.querySelector("#nav .nav-count").textContent = result.total;
      document.body.style.minHeight = "";
      window.removeEventListener("scroll", releaseScrollRoom);
      bindIssueRows(result.rows, rowEvents.signal);
      restoreFocus?.();
      updatePagers();
      updateListSelection();
      if (!control && (reset || (path === "/" && !params.has("view"))))
        storeFilters(key, reset ? null : params);
      if (control && !control.closest(".list-controls")) {
        const upperPager = app.querySelector(".list-controls .pager");
        const actionsBottom = app.querySelector("#bulk")?.getBoundingClientRect().bottom;
        // When the controls wrap, the gap above the pager starts below the selection actions.
        const gapStart = actionsBottom !== undefined && actionsBottom <= upperPager.getBoundingClientRect().top
          ? actionsBottom : pageForm.getBoundingClientRect().bottom;
        scrollListTo(scrollY + gapStart);
      } else if (control && table.getBoundingClientRect().top < 0) {
        table.scrollIntoView({ block: "start" });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (location.href !== displayedUrl) history.replaceState(displayedState, "", displayedUrl);
        updatePagers();
        notice(error);
      }
    } finally {
      if (pending?.controller === controller) {
        pending = null;
        if (!control && table.isConnected) {
          for (const el of app.querySelectorAll(".page-jump button, .page-jump input")) el.disabled = false;
          updatePagers();
        }
        hideLoading();
        table.removeAttribute("aria-busy");
        if (!editRefresh) void refreshWhenIdle();
      }
    }
  }
  const lifetime = new AbortController();
  const coverage = app.querySelector("#index-coverage");
  if (coverage) watchIndexCoverage(coverage, lifetime.signal);
  let catalogRequest = 0;
  activeList = {
    refreshIterations() {
      const picker = pageForm.elements.iteration;
      const value = picker.value;
      picker.replaceChildren(new Option("All", ""), new Option("—", "none"),
        ...iterations.map(i => new Option(i.project + " · " + i.name, i.id)));
      picker.value = value;
    },
    async refreshComponents() {
      const request = ++catalogRequest;
      try {
        const next = await api("components?group=project", undefined, lifetime.signal);
        if (request !== catalogRequest || lifetime.signal.aborted) return;
        catalog = next;
        projectPicker.onchange();
      } catch (error) {
        if (!lifetime.signal.aborted) notice(error);
      }
    },
    fieldEdited(field) {
      if (field === "component") void this.refreshComponents();
      const sortKey = field === "project_priority" ? "priority" : field;
      const affectsRows = field === "assignee" || params.has(field) || params.has("empty_" + sortKey) || params.has("q") ||
        (field === "severity" && !params.get("sort")) ||
        sortOrder(params).some(key => [sortKey, "updated"].includes(key.replace(/^-/, "")));
      if (field && affectsRows) listDirty = true;
      void refreshWhenIdle();
    },
    selectionChanged() {
      const query = pending?.query ?? params;
      if (query.get("view") === "selected")
        navigateList(new URLSearchParams(query), {
          path: pending?.path ?? location.pathname,
          editRefresh: selection.size > 0 && params.get("view") === "selected",
        });
    },
    showImported() {
      return navigateList(new URLSearchParams({ view: "selected" }), { path: "/" });
    },
    cancel: () => pending?.controller.abort(),
    batchSaved() {
      listDirty = true;
      return refreshWhenIdle();
    },
    refreshWhenIdle,
    restore: () => navigateList(new URLSearchParams(history.state?.issueQuery ?? location.search), { fromHistory: true }),
    dispose() {
      lifetime.abort();
      rowEvents.abort();
      document.body.style.minHeight = "";
      window.removeEventListener("scroll", releaseScrollRoom);
    },
  };
  updatePagers();
  bindIssueRows(result.rows, rowEvents.signal);
  updateListSelection();
  pinColumnHeadings(table, lifetime.signal);
  if (!restoreListPosition()) window.scrollTo(0, 0);
}
function issueRows(rows) {
  return rows
    .map(
      (r) =>
        "<tr>" +
        '<td><input type="checkbox" data-id="' +
            r.id +
            '" aria-label="Select ' +
            esc(r.source_id) +
            '" ' +
            (selection.has(String(r.id)) ? "checked" : "") +
            "></td>" +
        '<td class="finding"><div class="key">' +
        esc(r.source_id) +
        " · " +
        esc(r.project) +
        '</div><a href="/issues/' +
        r.id +
        '">' +
        esc(r.title) +
        '</a><details data-issue="' +
        r.id +
        '"><summary>Description and evidence</summary><div class="issue-description">' +
        '<div class="description-status loading-indicator" role="status" hidden>Loading description…</div><div class="prose"></div>' +
        '<button type="button" class="close-description">Close description</button></div></details></td><td>' +
        issueValue(r, "component") +
        "</td><td>" + issueValue(r, "bug_type") +
        '</td><td class="severity-cell">' +
        issueValue(r, "severity") +
        '</td><td class="priority-cell" data-issue="' + r.id + '">' + issueValue(r, "project_priority") +
        '</td><td><span class="badge ' +
        esc(r.status) +
        '">' +
        esc(issueStatus(r)) +
        "</span></td>" +
        '<td class="project-work">' + workLabels(r) + "</td>" +
        "<td>" + issueValue(r, "assignee") +
        (authorized() && r.next_step ? '<div class="list-note">' + esc(r.next_step) + "</div>" : "") +
        "</td><td>" +
        issueValue(r, "version") +
        "</td></tr>",
    )
    .join("");
}
function saveListSelection() {
  app.querySelector("#selection-report").hidden = true;
  remember(selections(), [...selection]);
  updateListSelection();
  activeList?.selectionChanged();
}
const fieldLabels = {
  title: "Title", description: "Description", component: "Component", severity: "Severity",
  bug_type: "Bug type", version: "Version", project_priority: "Project priority",
  iteration_id: "Iteration", assignee: "Assignee", verifier: "Reviewer", guest_visible: "Guest visibility",
};
function canEditField(r, key) {
  if (key === "project_priority" || key === "bug_type") return collaborator();
  if (key === "guest_visible") return me.role === "owner";
  if (key === "assignee") return canAssign() && !r.withdrawn && r.status !== "done";
  if (key === "verifier") return me.role === "owner" && !r.withdrawn && r.status !== "done";
  return authorized();
}
function fieldDisplay(r, key) {
  if (key === "severity") return levels[r.severity];
  if (key === "guest_visible") return r.guest_visible ? "Visible to guests" : "Team only";
  if (key === "iteration_id") return iterations.find(i => String(i.id) === String(r.iteration_id))?.name || "—";
  return r[key] === "" || r[key] == null ? "—" : String(r[key]);
}
function issueValue(r, key) {
  const value = issueField(r, key);
  if (key !== "bug_type") return value;
  return '<span class="type-value" data-type-id="' + esc(r.id) + '">' +
    (canEditField(r, key) ? value : '<span>' + value + '</span>') +
    ' <button type="button" class="type-info" aria-expanded="false"' +
    (r.bug_type ? "" : " hidden") + '>(?)</button></span>';
}
function issueField(r, key) {
  const description = key === "description";
  const display = description ? (renderMarkdown(r.description) || "—") : esc(fieldDisplay(r, key));
  if (!canEditField(r, key)) return display;
  const attrs = ' data-inline="' + key + '" data-issue="' + esc(r.id) + '"';
  const label = ' aria-label="' + esc("Edit " + fieldLabels[key].toLowerCase() + " for " + r.source_id) + '"';
  if (description) return '<div' + attrs + '><div class="editable-description" role="button" tabindex="0"' + label + '>' + display + '</div></div>';
  // An inline label lets the help button follow the last line of a wrapped name.
  if (key === "bug_type") return '<span' + attrs + '><span class="inline-value" role="button" tabindex="0"' + label + '>' + display + '</span></span>';
  const cls = key === "project_priority" ? "inline-value priority-value" : "inline-value";
  return '<span' + attrs + '><button type="button" class="' + cls + '"' + label + '>' + display + '</button></span>';
}
function fieldRequest(key, value) {
  switch (key) {
    case "project_priority": return { action: "priority", priority: value || null };
    case "assignee": return { action: "assign", assignee: value };
    case "verifier": return { action: "reviewer", name: value };
    case "guest_visible": return { action: "visibility", visible: value === "true" };
    case "iteration_id": return { action: "iteration", iteration: value || null };
    default: return { action: "setField", field: key, value };
  }
}
function bindFields(root, rows) {
  const issues = new Map(rows.map(r => [String(r.id), r]));
  bindTypeHints(root, issues);
  for (const cell of root.querySelectorAll("[data-inline]")) {
    const r = issues.get(cell.dataset.issue);
    const key = cell.dataset.inline;
    const button = cell.firstElementChild;
    button.onclick = event => {
      if (event.target.closest("a, .diagram") || (key === "description" && !window.getSelection().isCollapsed)) return;
      editField(cell, button, r, key);
    };
    if (button.matches('[role="button"]')) button.onkeydown = event => {
      if (event.target === button && ["Enter", " "].includes(event.key)) {
        event.preventDefault();
        editField(cell, button, r, key);
      }
    };
  }
  return issues;
}
function advanceSelection(id, previous, revision) {
  const key = String(id);
  if (previous != null && revision != null && selection.get(key) === previous) {
    selection.set(key, revision);
    remember(selections(), [...selection]);
  }
}
function saveIssueChange(r, data, path = "issues/" + r.id) {
  if (r.revision == null) return api(path, data);
  // Preserve optimistic locking when the next field blurs before the previous write returns.
  const prior = issueWrites.get(r) || Promise.resolve();
  const request = prior.catch(() => {}).then(async () => {
    const saved = await api(path, { ...data, revision: r.revision, returnRevision: true });
    if (saved.revision != null) {
      advanceSelection(r.id, r.revision, saved.revision);
      r.revision = saved.revision;
    }
    return saved;
  });
  issueWrites.set(r, request);
  return request;
}
function editField(cell, button, r, key) {
  closeTypeHint();
  const previous = String(r[key] ?? "");
  let choices;
  if (key === "severity") choices = levels.map((name, i) => [String(i), name]);
  if (key === "guest_visible") choices = [["false", "Team only"], ["true", "Visible to guests"]];
  if (key === "iteration_id") choices = [["", "—"], ...iterations.filter(i => i.project === r.project).map(i => [i.id, i.name])];
  const multiline = key === "description" || /[\r\n]/.test(previous);
  const input = document.createElement(choices ? "select" : multiline ? "textarea" : "input");
  if (choices) for (const [value, label] of choices) input.add(new Option(label, value));
  input.className = "inline-control";
  input.value = previous;
  const initialValue = input.value;
  if (key === "project_priority") input.inputMode = "decimal";
  if (key === "assignee") input.maxLength = 100;
  input.setAttribute("aria-label", fieldLabels[key] + " for " + r.source_id);
  const editor = document.createElement("span");
  editor.className = "inline-editor";
  editor.append(input);
  cell.replaceChildren(editor);
  if (!multiline && (key === "bug_type" || key === "component")) {
    const list = document.createElement("datalist");
    list.id = "options-" + key + "-" + r.id;
    input.setAttribute("list", list.id);
    cell.append(list);
    if (key === "bug_type") suggestBugTypes(input, () => r.project);
    else api("components?group=project").then(rows => {
      list.replaceChildren(...rows.filter(item => item.project === r.project).map(item => new Option(item.component)));
    }).catch(notice);
  }
  input.focus();
  if (input.select && key !== "description") input.select();
  let saving = false;
  function finish() {
    if (key === "description") button.innerHTML = renderMarkdown(r.description) || "—";
    else button.textContent = fieldDisplay(r, key);
    cell.replaceChildren(button);
    if (key === "bug_type") cell.nextElementSibling.hidden = !r.bug_type;
  }
  input.onkeydown = event => {
    if (event.isComposing || saving) return;
    if (event.key === "Enter" && !multiline) {
      event.preventDefault();
      input.blur();
    } else if (event.key === "Escape") {
      event.preventDefault();
      input.onblur = null;
      finish();
      fieldEditFinished(cell, false);
      button.focus();
    }
  };
  input.onblur = async () => {
    if (saving) return;
    const value = key === "description" ? input.value : input.value.trim();
    if (input.value === initialValue || value === previous) {
      finish();
      fieldEditFinished(cell, false);
      return;
    }
    saving = true;
    if (choices) input.disabled = true;
    else input.readOnly = true;
    input.setAttribute("aria-busy", "true");
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
    cell.querySelector("[role=alert]")?.remove();
    const indicator = document.createElement("span");
    indicator.className = "inline-saving loading-indicator";
    indicator.setAttribute("role", "status");
    indicator.setAttribute("aria-label", "Saving " + fieldLabels[key].toLowerCase());
    editor.append(indicator);
    const minimum = minimumLoadingTime();
    const request = saveIssueChange(r, fieldRequest(key, value)).finally(() => minimum);
    inlineWrites.add(request);
    try {
      const saved = await request;
      listVersion++;
      if (key === "project_priority") r[key] = saved.project_priority;
      else if (key === "guest_visible") r[key] = value === "true";
      else r[key] = value;
      finish();
      fieldEditFinished(cell, true);
    } catch (err) {
      if (!cell.isConnected) return notice(err);
      let message = cell.querySelector("[role=alert]");
      if (!message) {
        message = document.createElement("small");
        message.id = "edit-error-" + key + "-" + r.id;
        message.setAttribute("role", "alert");
        cell.append(message);
      }
      message.textContent = err.message;
      input.setAttribute("aria-describedby", message.id);
      input.setAttribute("aria-invalid", "true");
    } finally {
      indicator.remove();
      inlineWrites.delete(request);
      saving = false;
      if (choices) input.disabled = false;
      else input.readOnly = false;
      input.removeAttribute("aria-busy");
    }
  };
}
function inlineFocus() {
  const cell = document.activeElement?.closest("[data-inline]");
  if (!cell) return;
  const { issue, inline } = cell.dataset;
  return () => app.querySelector('[data-issue="' + CSS.escape(issue) + '"][data-inline="' + inline + '"]')
    ?.firstElementChild?.focus({ preventScroll: true });
}
function fieldEditFinished(cell, changed) {
  if (!cell.isConnected) return;
  if (activeList) return activeList.fieldEdited(changed ? cell.dataset.inline : null);
  const page = current;
  if (changed) page.inlineDirty = true;
  if (!page.inlineDirty || app.querySelector(".inline-control")) return;
  refreshIssue(page.issue.id).catch(notice);
}
function bindIssueRows(rows, signal) {
  const issues = bindFields(app, rows);
  // Both selection paths must use the same rendered rows and revisions.
  const boxes = app.querySelectorAll("input[data-id]");
  const mark = box => {
    if (box.checked) selection.set(box.dataset.id, issues.get(box.dataset.id).revision);
    else selection.delete(box.dataset.id);
  };
  for (const box of boxes) box.onchange = () => {
    mark(box);
    saveListSelection();
  };
  const all = app.querySelector("#all");
  if (all) all.onchange = () => {
    for (const box of boxes) {
      box.checked = all.checked;
      mark(box);
    }
    saveListSelection();
  };
  for (const el of app.querySelectorAll("details[data-issue]")) {
    const description = el.querySelector(".issue-description");
    const summary = el.querySelector("summary");
    const prose = el.querySelector(".prose");
    const status = el.querySelector(".loading-indicator");
    const showLoading = loadingIndicator(status);
    const issueRow = el.closest("tr");
    let previewRow;
    let descriptionRequest, hideDescriptionLoading;
    description.id = "description-" + el.dataset.issue;
    summary.setAttribute("aria-controls", description.id);
    function placeDescription() {
      if (el.open) {
        if (previewRow) return;
        previewRow = document.createElement("tr");
        previewRow.className = "issue-preview";
        const cell = previewRow.insertCell();
        cell.colSpan = issueRow.cells.length;
        cell.append(description);
        issueRow.after(previewRow);
      } else if (previewRow) {
        el.append(description);
        previewRow.remove();
        previewRow = null;
      }
    }
    function focusAfterActivation(event) {
      const target = event.pointerType || event.detail > 0 ? issueRow.querySelector(".finding > a") : summary;
      target.focus({ preventScroll: true });
    }
    function collapse() {
      status.hidden = true;
      el.open = false;
      placeDescription();
    }
    async function closeDescription(event) {
      if (description.querySelector(".inline-control")) {
        try {
          await finishInlineWrites();
        } catch (error) {
          notice(error);
          return;
        }
        if (signal.aborted || !el.open || description.querySelector(".inline-control")) return;
      }
      const start = issueRow.getBoundingClientRect().top;
      const headerHeight = issueRow.closest("table").tHead.offsetHeight;
      const issueBottom = issueRow.getBoundingClientRect().bottom;
      const above = issueBottom <= headerHeight;
      const nextRow = (previewRow || issueRow).nextElementSibling;
      markLastViewed(issueRow);
      focusAfterActivation(event);
      if (above && nextRow) {
        collapseAboveNextRow(description, nextRow, collapse, signal);
        return;
      }
      const keepAt = above ? headerHeight : start;
      collapse();
      scrollListTo(Math.max(0, scrollY + issueRow.getBoundingClientRect().top - keepAt));
    }
    description.querySelector(".close-description").onclick = closeDescription;
    summary.onclick = (event) => {
      if (el.open) {
        event.preventDefault();
        closeDescription(event);
      } else {
        focusAfterActivation(event);
      }
    };
    el.ontoggle = async () => {
      placeDescription();
      if (!el.open) {
        status.hidden = true;
        return;
      }
      markLastViewed(issueRow);
      if (!el.dataset.loaded) {
        hideDescriptionLoading = showLoading();
        if (descriptionRequest) return;
        try {
          descriptionRequest = api("issues/" + el.dataset.issue, undefined, signal);
          const { issue } = await descriptionRequest;
          if (signal.aborted) return;
          // Both editors must share the row's write queue and observed revision.
          const row = issues.get(el.dataset.issue);
          row.description = issue.description;
          prose.innerHTML = issueValue(row, "description");
          bindFields(prose, [row]);
          el.dataset.loaded = "1";
        } catch (e) {
          if (!signal.aborted) notice(e);
        } finally {
          descriptionRequest = null;
          hideDescriptionLoading();
        }
      }
    };
  }
}
function collapseAboveNextRow(description, nextRow, collapse, signal) {
  const nextTop = nextRow.getBoundingClientRect().top;
  function anchorNextRow() {
    // The browser clamps at the start of the document when there are too few preceding rows.
    window.scrollBy({ top: nextRow.getBoundingClientRect().top - nextTop, behavior: "instant" });
  }
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    collapse();
    anchorNextRow();
    return;
  }
  const bounds = description.getBoundingClientRect();
  // Only animate the portion below the top edge. Keep the visible end of long evidence in place.
  const height = Math.max(0, Math.min(bounds.height, bounds.bottom));
  const style = getComputedStyle(description);
  const paddingStart = parseFloat(style.paddingBlockStart);
  const paddingEnd = parseFloat(style.paddingBlockEnd);
  function setHeight(pixels) {
    description.style.height = pixels + "px";
    description.style.paddingBlockStart = Math.min(paddingStart, pixels / 2) + "px";
    description.style.paddingBlockEnd = Math.min(paddingEnd, pixels / 2) + "px";
  }
  description.style.overflow = "clip";
  description.style.alignContent = "unsafe end";
  setHeight(height);
  anchorNextRow();
  const started = performance.now();
  const inputs = new AbortController();
  let frame;
  function finish() {
    cancelAnimationFrame(frame);
    inputs.abort();
    signal.removeEventListener("abort", finish);
    collapse();
    description.style.removeProperty("height");
    description.style.removeProperty("padding-block-start");
    description.style.removeProperty("padding-block-end");
    description.style.removeProperty("overflow");
    description.style.removeProperty("align-content");
    if (nextRow.isConnected && !signal.aborted) anchorNextRow();
  }
  function step(now) {
    const remaining = Math.max(0, 1 - (now - started) / 330);
    if (!remaining) return finish();
    setHeight(height * remaining * remaining);
    anchorNextRow();
    frame = requestAnimationFrame(step);
  }
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown", "resize"]) {
    window.addEventListener(type, finish, { capture: true, passive: true, signal: inputs.signal });
  }
  signal.addEventListener("abort", finish, { once: true });
  frame = requestAnimationFrame(step);
}
function scrollListTo(target) {
  // Short result pages and collapsed descriptions may leave too little content below the target.
  if (target + innerHeight > document.documentElement.scrollHeight) {
    document.body.style.minHeight = Math.ceil(target + innerHeight) + "px";
    window.addEventListener("scroll", releaseScrollRoom, { passive: true });
  }
  window.scrollTo({ top: target, behavior: "instant" });
}
function releaseScrollRoom() {
  if (app.getBoundingClientRect().bottom >= innerHeight) {
    document.body.style.minHeight = "";
    window.removeEventListener("scroll", releaseScrollRoom);
  }
}
function markLastViewed(row) {
  const previous = app.querySelector(".last-viewed");
  if (previous === row) return;
  if (previous) {
    previous.classList.remove("last-viewed");
    previous.removeAttribute("aria-current");
  }
  if (row) {
    row.classList.add("last-viewed");
    row.setAttribute("aria-current", "true");
  }
}
function restoreListPosition() {
  const entry = history.state?.issuePosition ?? saved("fb-scroll", null);
  if (entry?.url !== location.href) return;
  remember("fb-scroll", null);
  const links = app.querySelectorAll(".finding > a");
  const link = Array.from(links).find((item) => item.pathname === entry.issuePath);
  markLastViewed(link?.closest("tr"));
  requestAnimationFrame(() => {
    if (!app.querySelector("#filters") || entry.url !== location.href) return;
    if (link && Number.isFinite(entry.linkTop)) {
      link.closest(".table-wrap").scrollLeft = entry.tableLeft;
      scrollListTo(scrollY + link.getBoundingClientRect().top - entry.linkTop);
    } else window.scrollTo(0, entry.y);
    if (link) {
      link.focus({ preventScroll: true });
      link.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  });
  return true;
}
window.addEventListener("pageshow", (event) => {
  if (event.persisted && app.querySelector("#filters")) restoreListPosition();
});
function isListUrl(target) {
  return target.origin === location.origin && (target.pathname === "/" || /^\/iterations\/\d+$/.test(target.pathname))
    && !["team", "projects"].includes(target.searchParams.get("view"));
}
async function visit(target, fromHistory = false, sourceForm = null) {
  // A completed creation still belongs to its original dialog. Dismissing
  // that dialog must not redirect a later navigation or another draft.
  const dismissed = () => sourceForm && (!dialog.open || !sourceForm.isConnected);
  if (dismissed()) return;
  dialogRevision++;
  viewRequest?.abort();
  activeList?.cancel();
  const request = new AbortController();
  viewRequest = request;
  const issue = /^\/issues\/(\d+)$/.exec(target.pathname);
  const origin = displayedState?.issueOrigin;
  const returning = !issue && origin?.url === target.href;
  const state = fromHistory ? history.state : returning ?
    { issuePosition: origin, issueQuery: origin.query, selectionReturn: origin.selectionReturn } : null;
  if (pageStatus.hidden) pageStatus.textContent = issue ? "Loading issue…" : "Loading issues…";
  const hideLoading = showPageLoading();
  try {
    await finishInlineWrites();
    if (request.signal.aborted || dismissed()) return;
    const data = issue ? await api("issues/" + issue[1], undefined, request.signal)
      : await prepareList(target, state, request.signal);
    if (request.signal.aborted || dismissed()) return;
    if (app.querySelector(".inline-control")) {
      if (fromHistory) history.replaceState(displayedState, "", displayedUrl);
      return;
    }
    let nextState = state;
    if (!fromHistory && activeList && issue) {
      const link = app.querySelector('.finding > a[href="' + target.pathname + '"]');
      const position = {
        url: displayedUrl, issuePath: target.pathname, query: displayedState.issueQuery, y: scrollY,
        selectionReturn: displayedState.selectionReturn,
        linkTop: link?.getBoundingClientRect().top, tableLeft: link?.closest(".table-wrap").scrollLeft,
      };
      history.replaceState({ ...displayedState, issuePosition: position }, "", displayedUrl);
      remember("fb-scroll", position);
      nextState = { issueOrigin: position };
    }
    if (!fromHistory) history.pushState(nextState, "", target);
    else if (target.href !== location.href) history.replaceState(nextState, "", target);
    recordLocation();
    activeList?.dispose();
    activeList = null;
    if (issue) {
      renderIssue(data);
      window.scrollTo(0, 0);
      app.querySelector(".titlebar h1").focus({ preventScroll: true });
    } else {
      current = null;
      list(data);
    }
  } catch (error) {
    if (request.signal.aborted) return;
    if (fromHistory && displayedUrl !== location.href) history.replaceState(displayedState, "", displayedUrl);
    if (!current && !activeList) throw error;
    notice(sourceForm && issue
      ? new Error("Saved. Could not load issue #" + issue[1] + ". " + error.message)
      : error);
  } finally {
    if (viewRequest === request) {
      viewRequest = null;
      void activeList?.refreshWhenIdle();
    }
    hideLoading();
  }
}
window.addEventListener("beforeunload", event => {
  // Leaving the document (unlike popstate) would also discard the in-memory draft.
  if (dialog.open && dialog.querySelector("form[data-comment-issue] textarea")?.value) {
    event.preventDefault();
    event.returnValue = true;
  }
});
window.addEventListener("pagehide", () => {
  viewRequest?.abort();
  activeList?.cancel();
});
window.addEventListener("popstate", () => {
  if (!me) return;
  if (dialog.open) {
    rememberComment(dialog.querySelector("form:not([aria-busy])"));
    dialog.close();
  }
  if (document.activeElement?.matches(".inline-control")) document.activeElement.blur();
  const target = new URL(location.href);
  if (activeList && isListUrl(target)) activeList.restore();
  else if (isListUrl(target) || /^\/issues\/\d+$/.test(target.pathname)) visit(target, true).catch(notice);
});
document.addEventListener("click", event => {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const link = event.target.closest(".finding > a, #app > .subnav > a, #nav a, a.brand, #app aside a[href^='/iterations/']");
  if (!link || link.target || link.hasAttribute("download")) return;
  const target = new URL(link.href);
  const openIssue = activeList && link.matches(".finding > a") && /^\/issues\/\d+$/.test(target.pathname);
  if (target.origin !== location.origin || !(current || activeList)) return;
  if (!openIssue && !isListUrl(target)) {
    if (inlineWrites.size || app.querySelector(".inline-control")) {
      event.preventDefault();
      finishInlineWrites().then(() => {
        if (!app.querySelector(".inline-control")) location.assign(target.href);
      }).catch(notice);
    }
    return;
  }
  event.preventDefault();
  visit(target).catch(notice);
});
function backList() {
  const entry = history.state?.issueOrigin ?? saved("fb-scroll", null);
  const href = entry?.url?.startsWith(location.origin + "/") &&
    (!entry.issuePath || entry.issuePath === location.pathname) ? entry.url : "/";
  return '<div class="subnav"><a href="' + esc(href) + '">← Back to issues</a></div>';
}
async function refreshIssue(id) {
  const page = current;
  if (page?.issue.id !== id) return;
  page.inlineDirty = true;
  const request = page.refresh = Symbol();
  const data = await api("issues/" + id);
  if (current !== page || page.refresh !== request || viewRequest || app.querySelector(".inline-control")) return;
  const restoreFocus = inlineFocus();
  renderIssue(data);
  restoreFocus?.();
}
function editHistory(body) {
  const { previous, changedOnly } = JSON.parse(body);
  const keys = Object.keys(previous);
  // Older full-form edits stored all fields, including unchanged ones.
  const legacy = !changedOnly && keys.length > 1;
  return keys.map(key => {
    const label = fieldLabels[key] || "Issue";
    const summary = legacy ? "Previous " + label.toLowerCase() : label + " edited · previous version";
    const value = key === "description" ? renderMarkdown(previous[key]) : esc(fieldDisplay(previous, key));
    return '<details><summary>' + esc(summary) + '</summary><div class="prose">' + value + '</div></details>';
  }).join("");
}
function renderIssue(data) {
  current = data;
  const { issue: r, history: events, snapshots } = current;
  const internal = authorized();
  const buttons = internal
    ? '<div class="actions">' +
      (!r.withdrawn &&
      r.status !== "done" &&
      (!r.assignee || (r.assignee === me.name && r.status === "deferred"))
        ? btn("Claim issue", "claim", true)
        : "") +
      (r.status === "active" && r.assignee ? btn("Defer", "defer") : "") +
      (r.assignee && r.status !== "done" ? btn("Release", "release") : "") +
      (!r.withdrawn && r.status === "done" ? btn("Reopen","reopen") : "") +
      btn("Edit", "edit") +
      "</div>"
    : "";
  const kv = (k, v) => "<dt>" + k + "</dt><dd>" + esc(v || "—") + "</dd>";
  const editable = key => "<dt>" + fieldLabels[key] + "</dt><dd>" + issueValue(r, key) + "</dd>";
  app.innerHTML =
    backList() +
    '<div class="titlebar"><div><p class="key">' +
    esc(r.project) +
    " / " +
    esc(r.source_id) +
    '</p><h1 tabindex="-1">' +
    esc(r.title) +
    '</h1></div></div><div class="detail"><div><section class="card"><h3>Description</h3><div class="prose">' +
    issueValue(r, "description") +
    "</div>" +
    buttons +
    "</section>" +
    projectWork(r)  +
    '<h2>History and discussion</h2><section class="card">' +
    (collaborator() ? btn("Comment","comment",true) : "") +
    (internal ? btn("Attach file","file") : "") +
    (events.length
      ? events
          .map(
            (e) =>
              '<article class="history"><b>' +
              esc(e.actor) +
              "</b> <time>" +
              esc(stamp(e.created_at)) +
              "</time> " +
              (internal
                ? '<span class="badge">' +
                  (e.guest_visible ? "Visible to guests" : "Team") +
                  "</span>"
                : "") +
              (e.kind === "edited" ? editHistory(e.body)
                : e.kind === "file"
                  ? '<p><a href="/api/files/' +
                    e.id +
                    '">' +
                    esc(e.filename) +
                    "</a></p>"
                  : e.kind === "comment"
                    ? '<div class="prose">' + renderMarkdown(e.body) + "</div>"
                    : '<div class="event-text">' + esc(e.body) + "</div>") +
              "</article>",
          )
          .join("")
      : '<p class="meta">No activity yet.</p>') +
    "</section>" +
    '<h2>GitHub</h2><section class="card">' +
    (collaborator() ? btn("Link GitHub issue or PR","projectLink") : "") +
    (current.links || []).map((link,i) => '<article class="link-row"><a rel="noreferrer" href="'+esc(link.url)+'">'+esc(link.url.slice("https://github.com/".length))+'</a> '+esc(link.note)+' '+btn("Remove","unlink:"+i)+'</article>').join("") +
    (internal ? btn("Save GitHub issue snapshot", "github") : "") +
    snapshots
      .map(
        (s) =>
          '<article class="history"><a href="' +
          esc(s.url) +
          '" rel="noreferrer">' +
          esc(s.payload.title) +
          '</a> <span class="badge">' +
          esc(s.payload.state) +
          '</span><p class="meta">' +
          (s.publicly_readable
            ? "Public when saved"
            : s.payload.state === "link"
              ? "Saved link"
              : "Internal copy") +
          " · " +
          esc(stamp(s.fetched_at)) +
          "</p><details><summary>Description and discussion (" +
          s.payload.comments.length +
          ')</summary><div class="prose">' +
          renderMarkdown(s.payload.body) +
          "</div>" +
          s.payload.comments
            .map(
              (c) =>
                '<div class="history"><b>' +
                esc(c.actor) +
                '</b><div class="prose">' +
                renderMarkdown(c.body) +
                "</div></div>",
            )
            .join("") +
          "</details>" +
          (internal ? btn("Refresh copy", "refresh:" + s.id) : "") +
          (me.role === "owner" && s.publicly_readable
            ? btn(
                s.guest_visible
                  ? "Hide copy from guests"
                  : "Share copy with guests",
                "snap:" + s.id,
              )
            : "") +
          "</article>",
      )
      .join("") +
    "</section></div>" +
    '<aside class="card"><dl class="kv">' +
    kv("Status", issueStatus(r)) +
    editable("severity") + editable("component") + editable("bug_type") + editable("version") +
    editable("assignee") +
    (me.role === "guest" ? editable("project_priority") + kv("Stage", r.project_work) : "") +
    (internal ? kv("Next step", r.next_step) + editable("iteration_id") : "") +
    (me.role === "owner" ? editable("guest_visible") : "") +
    "</dl>" +
    '<p><a href="/help?' + esc(new URLSearchParams({ project: r.project, q: r.bug_type || "" })) +
    '" target="_blank" rel="noopener">Bug type reference ↗</a></p>' +
    (internal && r.iteration_id ? '<a href="/iterations/' + esc(r.iteration_id) + '">Open iteration</a>' : "") +
    "</aside></div>";
  bindFields(app, [r]);
}
function workLabels(r) {
  if (!r.project_work) return "—";
  return r.project_work.split(" · ").map(label =>
    '<span class="badge' + (label === "Closed on GitHub" || label === "Awaiting verification" ? " pending" : "") +
    '">' + esc(label) + "</span>").join(" ");
}
function projectWork(r) {
  if (!collaborator()) return "";
  const open = !r.withdrawn && r.status !== "done";
  const reviewer =
    me.role === "owner" || (authorized() && me.name === r.verifier);
  const info = [
    r.project_contact,
    r.fix_revision,
  ].filter(Boolean);
  const closures = (r.github_closures || []).map((c, index) =>
    '<article class="history"><a rel="noreferrer" href="' + esc(c.url) + '">' +
    esc(c.url.slice("https://github.com/".length)) + '</a> · Closed ' + esc(stamp(c.closed_at)) +
    (c.reason ? " · " + esc(c.reason.replaceAll("_", " ")) : "") +
    (reviewer ? '<p>' + btn("Keep open", "keepOpen:" + index) + '</p>' : "") +
    "</article>").join("");
  const actions = [];
  if (open) {
    if (r.project_state !== "review")
      actions.push(
        btn("Take up", "take"),
        btn("Request information", "question"),
      );
    actions.push(
      btn("Suggest correction", "suggest"),
      btn(
        r.project_state === "review"
          ? "Replace submission"
          : "Submit fix for verification",
        "submit",
      ),
    );
    if (r.project_state === "review" && reviewer)
      actions.push(
        btn("Verify and close", "done", true),
        btn("Return for work", "return"),
      );
    if (reviewer) actions.push(btn("Close as duplicate", "duplicate"));
  }
  return (
    '<h2>Project work</h2><section class="card"><p>' +
    workLabels(r) + "</p>" + closures +
    (closures ? '<p class="meta">Check the original report before closing. A GitHub closure alone does not verify a fix.</p>' : "") +
    "<p>" +
    esc(info.join(" · ")) +
    "</p><p>Project priority: " +
    issueValue(r, "project_priority") + "</p>" +
    (authorized() ? "<p>Reviewer: " + issueValue(r, "verifier") + "</p>" : "") +
    '<div class="actions">' +
    actions.join(" ") +
    "</div></section>"
  );
}
async function team() {
  const people = await api("people");
  nav("team");
  app.innerHTML =
    '<div class="card">' +
    (people.length
      ? people
          .map(
            (p) =>
              '<div class="link-row"><a href="/?assignee=' +
              encodeURIComponent(p.assignee) +
              "&status=" +
              p.status +
              '">' +
              esc(p.assignee) +
              "</a><span>" +
              esc(statusName[p.status]) +
              " · " +
              p.count +
              "</span></div>",
          )
          .join("")
      : "No one has claimed an issue yet.") +
    '</div><h2>Iterations</h2><div class="card">' +
    btn("Create iteration", "iteration") +
    iterations
      .map(
        (i) =>
          '<div class="link-row"><a href="/iterations/' +
          i.id +
          '">' +
          esc(i.name) +
          "</a>" +
          esc(i.project) +
          "</div>",
      )
      .join("") +
    "</div>";
}
// Keep returned links only in this page's memory. A dismissed request can
// finish while another form is open. Let the new form finish first.
const pendingLinks = [];
function showAccessLink() {
  if (dialog.open || !pendingLinks.length) return;
  const { title, recipient, url } = pendingLinks.shift();
  dialog.innerHTML = "<h2>" + esc(title) + "</h2><p>" + esc(recipient) +
    "</p><p>Copy this link now.</p>" + field("url", "URL", url, "readonly") +
    "<p>" + btn("Done", "dismiss") + "</p>";
  dialog.showModal();
  dialog.querySelector("input").select();
}
dialog.addEventListener("close", () => {
  if (!dialog.open && dialog.querySelector('[name="url"][readonly]')) dialog.replaceChildren();
  showAccessLink();
});
let accessRequest = 0, currentDevice;
async function access() {
  if (!me) return;
  const request = ++accessRequest;
  const [shares, devices, maintainers] = await Promise.all([api("shares"), api("devices"), api("maintainers")]);
  if (request !== accessRequest) return;
  currentDevice = devices.find(d => d.current)?.id;
  nav("access");
  app.innerHTML =
    '<h2>Project maintainers</h2><section class="card">'+btn("Invite maintainer","invite",true)+
    maintainers.map(m => '<div class="link-row"><span>'+esc(m.name)+' · '+esc(m.project)+' · '+esc(m.registered ? "Registered" : "Invite expires "+stamp(m.expires_at))+'</span>'+btn("Revoke access","revokeMaintainer:"+m.id)+'</div>').join("")+'</section>'+
    '<h2>Project share links</h2><section class="card">' +
    btn("Create link", "share", true) +
    shares
      .map(
        (s) =>
          '<div class="link-row"><span>' +
          esc(s.project) +
          " · " +
          esc(s.label) +
          "</span>" +
          btn("Revoke", "revokeShare:" + s.id) +
          "</div>",
      )
      .join("") +
    '</section><h2>My devices</h2><section class="card">' +
    btn("Add passkey", "addKey") +
    devices
      .map(
        (d) =>
          '<div class="link-row"><span>' +
          esc(d.label) +
          (d.current ? " · this device" : "") +
          "<br><time>" +
          esc(stamp(d.created_at)) +
          "</time></span>" +
          btn("End session", "revokeDevice:" + d.id) +
          "</div>",
      )
      .join("") +
    "</section>";
}
let projectRequest = 0;
async function refreshProjects() {
  const request = ++projectRequest;
  const updated = await api("projects?issuePrefixes=1");
  if (request !== projectRequest) return;
  projects = updated;
  projectList();
}
function projectList() {
  nav("projects");
  const rows = projects.map(p => {
    const counts = p.issuePrefixes.map(({ prefix, count }) => prefix + " (" + count + ")");
    return "<tr><td>" + esc(p.name) + "</td><td>" + esc(p.prefixes.join(", ") || "—") +
      "</td><td>" + esc(counts.join(", ") || "—") + "</td></tr>";
  }).join("");
  app.innerHTML =
    '<div class="actions">' +
    btn("Add project", "project") +
    (projects.length ? btn("Add import prefix", "projectPrefix") : "") +
    '</div><div class="table-wrap"><table class="projects" aria-label="Projects"><thead><tr>' +
    '<th scope="col">Project</th><th scope="col">Import prefixes</th><th scope="col">Issue ID prefixes</th></tr></thead><tbody>' +
    (rows || '<tr><td colspan="3">No projects yet.</td></tr>') +
    "</tbody></table></div>" +
    "<p>Import prefixes route reports to projects. Issues created on the board use FB across all projects. Counts include withdrawn issues.</p>";
}
async function mutateIssue(issue, action, params = {}) {
  const id = issue.id;
  if (current?.issue.id !== id) throw new Error("The issue is no longer open.");
  await saveIssueChange(issue, { action, ...params });
  await refreshSavedIssue(id);
}
async function refreshSavedIssue(id) {
  // The write has committed. A failed readback must not offer to send it again.
  try {
    await refreshIssue(id);
  } catch (error) {
    notice(new Error("Saved. Reload the issue to see the changes. " + error.message));
  }
}
function captureSelection() {
  const ids = [...selection.keys()];
  const list = activeList;
  const stillSelected = () => activeList === list && ids.length === selection.size && ids.every(id => selection.has(id));
  return { ids, stillSelected };
}
async function bulkFieldDialog() {
  const { ids, stillSelected } = captureSelection();
  const revisions = Object.fromEntries(selection);
  const { selectionRevision } = await api("batch/preview", { ids });
  if (dialog.open || !stillSelected() || viewRequest) return;
  const fields = [["priority", "Project priority"], ["bug_type", "Bug type"], ["take", "Taken up by project"],
    ["question", "Information requested"], ["link", "GitHub issue or PR"]];
  if (authorized()) fields.push(["title","Title"], ["description","Description"], ["component","Component"],
    ["version","Version"], ["severity","Severity"], ["iteration","Iteration"]);
  if (canAssign()) fields.push(["assign","Assignee"]);
  if (me.role === "owner") fields.push(["reviewer","Reviewer"], ["visibility","Guest visibility"]);
  const form = modal("Set a field on " + ids.length + " selected issues",
    select("field", "Field", fields) + '<div class="form" data-value></div>', "Apply",
    async ({field: key, value, newName, project}) => {
      let data;
      switch (key) {
        case "priority": data = {action: key, priority: value.trim()}; break;
        case "take": data = {action: key}; break;
        case "question": data = {action: key, note: value}; break;
        case "link": data = {action: key, url: value}; break;
        case "iteration": data = {action: key, iteration: value || null, newName, project}; break;
        case "assign": data = {action: key, assignee: value}; break;
        case "reviewer": data = {action: key, name: value}; break;
        case "visibility": data = {action: key, visible: value === "shared"}; break;
        default: data = {action: "setField", field: key, value};
      }
      if (!stillSelected()) throw new Error("The selection changed. Review it and reopen Set field.");
      const saved = await api("batch", { ids, revisions, selectionRevision, ...data });
      // Never turn an unsuccessful readback into a retry of a committed batch.
      listVersion++;
      for (const id of ids) {
        if (selection.has(id) && selection.get(id) === revisions[id])
          selection.set(id, saved.revisions?.[id] ?? null);
      }
      remember(selections(), [...selection]);
      const refresh = activeList?.batchSaved();
      if (newName) {
        try {
          iterations = await api("iterations");
          activeList?.refreshIterations();
        } catch (error) {
          notice(new Error("Saved. Reload to refresh the iteration list. " + error.message));
        }
      }
      if (key === "component") await activeList?.refreshComponents();
      await refresh;
    });
  const render = () => {
    const key = form.elements.field.value;
    let input;
    switch (key) {
      case "bug_type": input = bugTypeInput("value", "", "bulk-bug-types"); break;
      case "priority": input = field("value", "Project priority (blank to clear)", "", 'inputmode="decimal" maxlength="80"'); break;
      case "assign": input = field("value", "Assignee (blank to clear)", "", 'maxlength="100"'); break;
      case "severity": input = select("value","Severity", levels.map((label, i) => [i, label])); break;
      case "visibility": input = select("value","Guest visibility", [["shared","Visible"], ["hidden","Hidden"]]); break;
      case "iteration":
        input = select("value","Iteration", [["","Remove from iteration"], ...iterations.map(i => [i.id,i.project + " · " + i.name])]) +
          field("newName","Or create an iteration") + select("project","Project for new iteration", projectOptions(),filter.get("project"));
        break;
      case "take": input = ""; break;
      case "question": input = area("value","Question for the reporter"); break;
      case "description": input = area("value","Description"); break;
      default: input = field("value", fields.find(([id]) => id === key)[1], "",
        ["link", "title"].includes(key) ? "required" : "");
    }
    form.querySelector("[data-value]").innerHTML = input;
    if (key === "bug_type") suggestBugTypes(form.elements.value, () => filter.get("project") || me.project);
  };
  form.elements.field.onchange = render;
  render();
}
async function route(action) {
  const [key, arg] = action.split(":");
  if (key === "dismiss") {
    dialog.close();
    return;
  }
  // Bind callbacks to the issue that opened the dialog, including asynchronous uploads.
  const issue = current?.issue;
  if (key === "edit") return issueEditor(issue);
  if (issue || activeList) {
    await finishInlineWrites();
    if (issue && (current?.issue.id !== issue.id || viewRequest)) return;
  }
  const mutate = (action, params) => mutateIssue(issue, action, params);
  if (key === "registerInvite") return passkey("register");
  if (key === "login" || key === "addKey")
    return passkey(key === "login" ? "login" : "register");
  if (key === "logout") {
    await api("auth/logout", {});
    sessionStorage.clear();
    location.assign("/");
    return;
  }
  if (key === "clear") {
    app.querySelector("#selection-report").hidden = true;
    selection.clear();
    for (const row of app.querySelectorAll("input[data-id]:checked")) row.checked = false;
    saveListSelection();
    return;
  }
  if (key === "new") return issueEditor();
  if (key === "comment") {
    const id = String(issue.id);
    if (postingComments.has(id)) return notice("Your comment is still being saved.");
    const draft = commentDrafts.get(id);
    const form = modal(
      "Comment",
      area("body", "Text", draft?.body) +
        (authorized() ? checkbox("visible", "Visible to guests when the issue is shared", draft?.visible ?? true) : ""),
      "Add",
      async (d) => {
        postingComments.add(id);
        try {
          await mutate("comment", { body: d.body, visible: !authorized() || !!d.visible });
        } catch (error) {
          if (error.status === 409 && (!dialog.open || !form.isConnected)) {
            // The next Comment dialog should use the revision the reader can now review.
            await refreshIssue(issue.id).catch(notice);
          }
          throw error;
        } finally {
          postingComments.delete(id);
        }
      },
    );
    form.dataset.commentIssue = id;
    form.dataset.sourceId = issue.source_id;
    commentDrafts.delete(id);
    return form;
  }
  if (key === "file")
    return modal(
      "Attach file",
      field("file", "File (up to 5 MiB)", "", "type=file required") +
        checkbox("visible", "Visible to guests when the issue is shared", true),
      "Save",
      async (d) => {
        if (d.file.size > 5 * 1024 * 1024 || !d.file.size)
          throw new Error("Choose a nonempty file up to 5 MiB");
        const encoded = await new Promise((resolve, reject) => {
          const f = new FileReader();
          f.onload = () => resolve(f.result.split(",")[1]);
          f.onerror = reject;
          f.readAsDataURL(d.file);
        });
        await mutate("attachment", {
          filename: d.file.name,
          content: encoded,
          visible: !!d.visible,
        });
      },
    );
  if (key === "github" || key === "importGithub") {
    const issue = key === "github" ? current.issue : null;
    return modal(
      "Import GitHub issue",
      (issue
        ? ""
        : select(
            "project",
            "Project",
            projectOptions(),
            filter?.get("project"),
          )) +
        field("url", "Issue URL", "", "type=url required") +
        select(
          "mode",
          "Import as",
          [
            ["copy", "Copy with discussion"],
            ["link", "Link only"],
          ],
          "copy",
        ),
      "Save",
      async (d, form) => {
        const data = {
          project: issue?.project || d.project,
          issue: issue?.id,
          url: d.url,
          mode: d.mode,
        };
        if (issue) {
          await saveIssueChange(issue, data, "github");
          await refreshSavedIssue(issue.id);
        } else {
          const r = await api("github", { ...data, returnRevision: true });
          advanceSelection(r.id, r.previousRevision, r.revision);
          await visit(new URL("/issues/" + r.id, location.origin), false, form);
        }
      },
    );
  }
  if (key === "refresh") {
    const s = current.snapshots.find((s) => s.id == arg);
    try {
      await saveIssueChange(issue, {
        project: issue.project,
        issue: issue.id,
        url: s.url,
        refresh: true,
      }, "github");
    } catch (error) {
      // A missing GitHub issue hides the saved copy. A conflict means another
      // refresh already updated it. Show the current state alongside the error.
      if (error.status === 404 || error.status === 409) await refreshIssue(issue.id);
      throw error;
    }
    await refreshSavedIssue(issue.id);
    return;
  }
  if (key === "snap") {
    const s = current.snapshots.find((s) => s.id == arg);
    return mutate("snapshotVisibility", {
      snapshot: s.id,
      visible: !s.guest_visible,
    });
  }
  if (["claim", "reopen", "take"].includes(key)) return mutate(key);
  if (key === "unlink") {
    const link = current.links[Number(arg)];
    return modal(
      "Remove GitHub link",
      "<p>" + esc(link.url) + "</p>",
      "Remove",
      () => mutate(key, { url: link.url }),
    );
  }
  if (key === "projectLink")
    return modal(
      "Link GitHub issue or PR",
      field("url", "GitHub URL", "", "type=url required") +
        field("note", "Note (optional, replaces an existing note if filled)"),
      "Link",
      (d) => mutate("link", d),
    );
  if (key === "question" || key === "suggest")
    return modal(
      key === "question" ? "Request information" : "Suggest correction",
      area("note", "Details"),
      "Send",
      (d) => mutate(key, d),
    );
  if (key === "keepOpen") {
    const { url, closed_at } = issue.github_closures[Number(arg)];
    return modal(
      "Keep this issue open",
      "<p>Dismiss this closure of " + esc(url) + " for this card only. Submitted fixes stay in review.</p>" +
        area("note", "Why does this report still need work?"),
      "Keep open",
      (d) => mutate("keepOpen", { ...d, url, closed_at }),
    );
  }
  if (key === "submit")
    return modal(
      "Submit fix for verification",
      field("fix_revision", "Commit or version", "", "required") +
        field("url", "GitHub issue or PR (optional)", "", "type=url") +
        area("note", "What does this fix cover?"),
      "Submit",
      (d) => mutate(key, d),
    );
  if (key === "done" || key === "return") {
    const { submission, fix_revision } = current.issue;
    return modal(
      key === "done" ? "Verify and close" : "Return for work",
      "<p>Submitted revision: " +
        esc(fix_revision) +
        "</p>" +
        area(
          "note",
          key === "done"
            ? "What did you verify on this revision?"
            : "What still needs work?",
        ),
      key === "done" ? "Confirm verification" : "Return",
      (d) => mutate(key, { ...d, submission, fix_revision }),
    );
  }
  if (key === "duplicate")
    return modal(
      "Close as duplicate",
      field("target", "Canonical issue ID", "", "required") +
        area("note", "Why is this the same issue?"),
      "Confirm duplicate",
      (d) => mutate(key, d),
    );
  if (["defer", "release"].includes(key))
    return modal(
      key === "defer" ? "Defer issue" : "Release issue",
      area("note", "Progress and next step", current.issue.next_step),
      "Save",
      (d) => mutate(key, d),
    );
  if (key === "selectIds")
    return modal("Select issues by ID",
      area("references", "Issue IDs (separate with spaces, commas or new lines)") +
      select("mode", "Selection", [["replace", "Replace selection"], ["add", "Add to selection"]]),
      "Select issues", async ({references, mode}, form) => {
        const list = activeList;
        const keys = references.trim().split(/[\s,;]+/).filter(Boolean);
        if (!keys.length) throw new Error("Enter at least one issue ID.");
        const {issues, missing, denied, ambiguous} = await api("issues/resolve", { references: keys });
        if (!dialog.open || !form.isConnected || list !== activeList) return;
        const problems = [];
        if (missing.length) problems.push("Not found: " + missing.join(", "));
        if (denied.length) problems.push("No access: " + denied.join(", "));
        if (ambiguous.length) problems.push("Ambiguous IDs (use numeric IDs): " + ambiguous.join(", "));
        if (!issues.length) throw new Error([...problems, "Your selection was preserved."].join(". "));
        if (mode === "replace") selection.clear();
        for (const issue of issues) {
          const id = String(issue.id);
          if (!selection.has(id)) selection.set(id, issue.revision);
        }
        remember(selections(), [...selection]);
        for (const row of app.querySelectorAll("input[data-id]")) row.checked = selection.has(row.dataset.id);
        updateListSelection();
        await list.showImported();
        if (!dialog.open || !form.isConnected || list !== activeList) return;
        const report = app.querySelector("#selection-report");
        if (report) {
          report.textContent = [issues.length + " matched. " + selection.size + " selected.", ...problems].join(" ");
          report.hidden = false;
        }
      });
  if (key === "listIds") {
    const { ids, stillSelected } = captureSelection();
    const {issues, missing, denied} = await api("issues/resolve", { references: ids });
    if (dialog.open || !stillSelected() || viewRequest) return;
    const unavailable = missing.length + denied.length;
    const form = modal("Selected issue IDs",
      area("identifiers", "Issue IDs", issues.map(i => i.identifier).join("\n")) +
      (unavailable ? "<p>" + unavailable + " selected issues are no longer available.</p>" : ""),
      "Copy IDs", async (_, form) => {
        const box = form.elements.identifiers;
        box.select();
        try { await navigator.clipboard.writeText(box.value); }
        catch { throw new Error("Use the copy command to copy the selected text."); }
      });
    form.elements.identifiers.readOnly = true;
    form.elements.identifiers.select();
    return;
  }
  if (key === "bulkField") return bulkFieldDialog();
  if (key === "iteration")
    return modal(
      "Create iteration",
      select("project", "Project", projectOptions()) +
        field("name", "Name", "", "required"),
      "Create",
      async (d, form) => {
        const i = await api("iterations", d);
        if (dialog.open && form.isConnected) location.assign("/iterations/" + i.id);
        else if (!iterations.some(item => item.id === i.id)) {
          iterations.push(i);
          void team().catch(notice);
        }
      },
    );
  if (key === "share" || key === "invite")
    return modal(
      key === "invite" ? "Invite project maintainer" : "New read-only link",
      select("project", "Project", projectOptions()) +
        field(key === "invite" ? "name" : "label", "Recipient", "", "required"),
      "Create",
      async (d, form) => {
        const s = await api(key === "invite" ? "maintainers" : "shares", d);
        pendingLinks.push({
          title: key === "invite" ? "One-time invitation" : "Guest link",
          recipient: d.project + " · " + (d.name || d.label), url: s.url,
        });
        if (dialog.open && form.isConnected) dialog.close();
        showAccessLink();
        void access().catch(error => notice(new Error("Link created. Reload to refresh access. " + error.message)));
      },
    );
  if (key === "project" || key === "projectPrefix") {
    const existing = key === "projectPrefix";
    return modal(
      existing ? "Add import prefix" : "New project",
      (existing ? select("name", "Project", projectOptions()) : field("name", "Name", "", "required")) +
        field("prefix", existing ? "Import prefix" : "Import prefix (optional)", "", existing ? "required" : ""),
      existing ? "Add" : "Create",
      async (d) => {
        await api("projects", d);
        void refreshProjects().catch(error => notice(new Error("Project saved. Reload to refresh projects. " + error.message)));
      },
    );
  }
  if (key === "revokeMaintainer") return modal("Revoke project access","<p>This ends the maintainer’s sessions and invalidates their invitation and passkey for this project.</p>","Revoke access",async () => {
    await api("maintainers", { revoke: arg });
    void access().catch(error => notice(new Error("Access revoked. Reload to refresh access. " + error.message)));
  });
  if (key === "revokeShare" || key === "revokeDevice") {
    const signingOut = key === "revokeDevice" && String(currentDevice) === arg;
    await api(key === "revokeShare" ? "shares" : "devices", { revoke: arg });
    if (signingOut) {
      accessRequest++;
      login();
      return;
    }
    await access().catch(error => notice(new Error("Access revoked. Reload to refresh access. " + error.message)));
  }
}
document.addEventListener("click", async (e) => {
  const target = e.target.closest("button[data-action]");
  if (!target) return;
  target.disabled = true;
  try {
    await route(target.dataset.action);
  } catch (err) {
    notice(err);
  } finally {
    target.disabled = false;
  }
});
const hideInitialLoading = showPageLoading();
load().catch((e) => {
  app.textContent = e.message;
  notice(e);
}).finally(hideInitialLoading);
