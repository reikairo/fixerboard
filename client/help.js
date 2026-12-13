// Keep the popover in the same DOM subtree as its trigger. The browser's
// top layer lets it escape the scrollable table and removes it with the row.
let typeHoverTimer;
function closeTypeHint() {
  clearTimeout(typeHoverTimer);
  const tip = document.getElementById("type-hint");
  if (tip) removeTypeHint(tip);
}
function removeTypeHint(tip) {
  const field = tip.parentElement;
  const info = field.querySelector(".type-info");
  info.setAttribute("aria-expanded", "false");
  info.removeAttribute("aria-describedby");
  field.querySelector(".inline-value")?.removeAttribute("aria-describedby");
  tip.remove();
}
document.addEventListener("keydown", event => {
  if (event.key === "Escape") closeTypeHint();
});
document.addEventListener("pointerdown", event => {
  if (!event.target.closest(".type-info, .type-hint")) closeTypeHint();
});
document.addEventListener("scroll", event => {
  if (event.target.id !== "type-hint") closeTypeHint();
}, true);
window.addEventListener("resize", closeTypeHint);

function positionTypeHint(tip, field) {
  // Leave the next row's type reachable when moving down the column.
  const box = field.getBoundingClientRect();
  const column = field.closest("td")?.getBoundingClientRect() ?? box;
  const width = tip.offsetWidth;
  const right = innerWidth - column.right;
  const beside = Math.max(column.left, right) >= width + 14;
  const above = box.top > innerHeight - box.bottom;
  const left = beside ? (right >= width + 14 ? column.right + 6 : column.left - width - 6) : box.left;
  const offset = beside
    ? Math.max(8, above ? innerHeight - box.bottom : box.top)
    : (above ? innerHeight - box.top : box.bottom) + 6;
  tip.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + "px";
  tip.style[above ? "bottom" : "top"] = offset + "px";
  tip.style.maxHeight = Math.max(64, innerHeight - offset - 8) + "px";
}

function bindTypeHints(root, issues) {
  // Share one lazy request per project across the currently rendered rows.
  const catalogs = new Map();
  function definitions(project) {
    let entry = catalogs.get(project);
    if (!entry || Date.now() - entry.at > 30000) {
      const rows = api("bug-types/dictionary?project=" + encodeURIComponent(project));
      entry = { at: Date.now(), rows };
      catalogs.set(project, entry);
      rows.catch(() => catalogs.delete(project));
    }
    return entry.rows;
  }
  for (const field of root.querySelectorAll("[data-type-id]")) {
    const issue = issues.get(field.dataset.typeId);
    const label = field.firstElementChild;
    const info = field.querySelector(".type-info");
    info.setAttribute("aria-label", "Bug type definition for " + issue.source_id);
    let leaveTimer;
    async function show(pinned) {
      if (!field.isConnected || !issue.bug_type || field.querySelector(".inline-editor")) return;
      closeTypeHint();
      const tip = document.createElement("span");
      tip.id = tip.className = "type-hint";
      tip.popover = "manual";
      tip.setAttribute("role", "tooltip");
      tip.textContent = "Loading definition…";
      if (pinned) tip.dataset.pinned = "";
      field.append(tip);
      info.setAttribute("aria-expanded", "true");
      info.setAttribute("aria-describedby", tip.id);
      label.querySelector(".inline-value")?.setAttribute("aria-describedby", tip.id);
      tip.showPopover();
      positionTypeHint(tip, field);
      try {
        const rows = await definitions(issue.project);
        if (!tip.isConnected) return;
        const entry = rows.find(row => row.project === issue.project && row.bug_type === issue.bug_type);
        tip.textContent = entry?.description || "No definition yet.";
        if (entry?.distinction) {
          const heading = document.createElement("strong");
          heading.textContent = "How to distinguish";
          tip.append(heading, entry.distinction);
        }
      } catch {
        tip.textContent = "Could not load the definition. Try again.";
      }
    }
    field.onpointerenter = event => {
      clearTimeout(leaveTimer);
      clearTimeout(typeHoverTimer);
      if (event.pointerType !== "touch" && !field.querySelector(".type-hint"))
        typeHoverTimer = setTimeout(() => show(false), 180);
    };
    field.onpointerleave = () => {
      clearTimeout(typeHoverTimer);
      const tip = field.querySelector(".type-hint:not([data-pinned])");
      if (tip) leaveTimer = setTimeout(() => {
        if (tip.isConnected && !field.matches(":focus-within")) removeTypeHint(tip);
      }, 150);
    };
    field.addEventListener("focusin", event => {
      if (event.target.matches(".inline-value:focus-visible")) show(false);
    });
    field.addEventListener("focusout", event => {
      if (!field.contains(event.relatedTarget) && field.querySelector(".type-hint")) closeTypeHint();
    });
    info.onclick = () => {
      if (field.querySelector("[data-pinned]")) closeTypeHint();
      else show(true);
    };
  }
}

async function helpPage() {
  nav("help");
  const tabs = [["/help", "Bug types"], ["/help/people", "User guide"], ["/help/agents", "Agent guide"]];
  const path = location.pathname;
  document.title = tabs.find(([href]) => path === href)[1] + " · FixerBoard";
  app.innerHTML = '<div class="help"><nav aria-label="Help topics">' +
    tabs.map(([href, label]) => '<a href="' + href + '"' +
      (path === href ? ' aria-current="page"' : "") + '>' + label + "</a>").join("") +
    '</nav><section id="topic"></section></div>';
  const topic = app.querySelector("#topic");
  if (path !== "/help") {
    const guide = await api(path.slice(1));
    topic.className = "prose help-guide";
    topic.innerHTML = renderMarkdown(guide.markdown);
    return;
  }

  const [catalog, entries] = await Promise.all([api("projects"), api("bug-types/dictionary")]);
  const options = catalog.map(p => [p.name, p.name]);
  const initial = new URLSearchParams(location.search);
  const project = me.project || initial.get("project");
  topic.innerHTML = `<div class="titlebar"><h2>Bug types</h2>
    ${authorized() && options.length ? '<button class="primary" id="define">Add bug type</button>' : ""}</div>
    <p>Classify what goes wrong. Use Component for where it happens and Severity for its impact.</p>
    <div class="toolbar">
      ${authorized() ? select("project", "Project", options, project, true) : ""}
      ${select("category", "Group", [], "", true)}
      ${field("query", "Search bug types", initial.get("q"), 'type="search" placeholder="Code, name or description"')}
      ${checkbox("missing", "Needs definition", false)}
    </div>
    <p class="help-total" role="status"></p><div class="type-list"></div>`;
  const picker = topic.querySelector("[name=project]");
  const group = topic.querySelector("[name=category]");
  const search = topic.querySelector("[name=query]");
  const missing = topic.querySelector("[name=missing]");
  const list = topic.querySelector(".type-list");
  const scope = () => picker ? picker.value : me.project;
  function groups() {
    const previous = group.value;
    const categories = new Set(entries.filter(r => !scope() || r.project === scope()).map(r => r.category).filter(Boolean));
    group.replaceChildren(new Option("All", ""), ...Array.from(categories).sort().map(c => new Option(c, c)));
    if (categories.has(previous)) group.value = previous;
    group.disabled = !categories.size;
  }
  const describe = (label, text) => text ? `<div><dt>${label}</dt><dd>${esc(text)}</dd></div>` : "";
  function render() {
    const term = search.value.trim().toLowerCase();
    const matches = entries.filter(r => (!scope() || scope() === r.project) &&
      (!group.value || group.value === r.category) &&
      (!missing.checked || !r.description) && [r.code, r.category, r.bug_type, r.description, r.example, r.distinction]
        .some(value => value.toLowerCase().includes(term)));
    // A definition can mention several neighboring codes. Show the target first.
    const exact = r => r.code.toLowerCase() === term || r.bug_type.toLowerCase() === term;
    if (term) matches.sort((a, b) => Number(exact(b)) - Number(exact(a)));
    topic.querySelector(".help-total").textContent = matches.length + (matches.length === 1 ? " type" : " types") +
      " · " + matches.filter(r => !r.description).length + " without a definition";
    list.innerHTML = matches.map((r, index) => {
      const query = new URLSearchParams({project: r.project, bug_type: r.bug_type});
      const count = r.issues + (r.issues === 1 ? " issue" : " issues");
      return `<article class="card">
        <div class="row"><span>${esc([r.project, r.category].filter(Boolean).join(" · "))}</span>
        ${r.issues ? '<a href="/?' + esc(query) + '">' + count + '</a>' : count}
        ${authorized() ? '<button data-edit="' + index + '">' + (r.description ? "Edit definition" : "Define") + '</button>' : ""}</div>
        <h3>${r.code ? '<span class="key">' + esc(r.code) + '</span> ' : ""}${esc(r.bug_type)}</h3>
        <p>${esc(r.description || "No definition yet.")}</p>
        <dl>${describe("Example", r.example)}${describe("How to distinguish", r.distinction)}</dl>
        ${r.updated_by ? '<small>Updated by ' + esc(r.updated_by) + ' · Revision ' + r.revision + '</small>' : ""}
      </article>`;
    }).join("") || '<p>' + (entries.length ? 'No matching types. Try clearing the filters.' : 'No bug types yet.') + '</p>';
    list.onclick = e => {
      const button = e.target.closest("button[data-edit]");
      if (button) edit(matches[button.dataset.edit]);
    };
  }
  function edit(entry) {
    const form = modal(entry ? "Define bug type" : "Add bug type",
      (entry ? '<strong>' + esc(entry.project) + ' · ' + esc(entry.bug_type) + '</strong>' :
        select("project", "Project", options, scope()) + field("bug_type", "Bug type", "", 'required maxlength="120"')) +
      '<p>Use generic examples. Anyone who can see a matching issue in this project can read this entry.</p>' +
      field("code", "Reference code", entry?.code, 'maxlength="32"') +
      field("category", "Group", entry?.category, 'maxlength="120"') +
      area("description", "Definition", entry?.description) + area("example", "Example", entry?.example) +
      area("distinction", "How to distinguish", entry?.distinction), "Save", async data => {
        const saved = await api("bug-types/dictionary", {
          ...data, project: entry?.project ?? data.project, bug_type: entry?.bug_type ?? data.bug_type,
          revision: entry?.revision ?? 0,
        });
        const previous = entries.find(r => r.project === saved.project && r.bug_type === saved.bug_type);
        if (previous) Object.assign(previous, saved);
        else entries.push({ ...saved, issues: 0 });
        if (!entry) {
          picker.value = saved.project;
        }
        entries.sort((a,b) => a.project.localeCompare(b.project) || a.category.localeCompare(b.category) ||
          a.code.localeCompare(b.code) || a.bug_type.localeCompare(b.bug_type));
        groups();
        search.value = saved.bug_type;
        if (group.value && group.value !== saved.category) group.value = "";
        missing.checked = false;
        render();
      });
    form.elements.description.required = true;
    for (const input of form.querySelectorAll("textarea")) input.maxLength = input.name === "description" ? 4000 : 2000;
  }
  const add = topic.querySelector("#define");
  if (add) add.onclick = () => edit();
  if (picker) picker.onchange = () => { groups(); render(); };
  groups();
  group.onchange = render;
  search.oninput = render;
  missing.onchange = render;
  render();
}
