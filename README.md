# FixerBoard

A private issue tracker for people and agents. The browser opens a sortable table with expandable descriptions. Each issue also has a permanent URL, history, comments, attachments, assignee and iteration. Select rows across pages to plan an iteration or assign a batch. Claiming a task is atomic. Deferring it keeps its assignee and a note explaining where to resume. The team view lists active and deferred work by person.

## Help

Open **Help** to browse bug types, read the [user guide](docs/people.md)
or follow the [agent guide](docs/agents.md). Deploy the `docs/` directory
alongside `src/` and `public/`. Signed clients can read the same guides at
`GET /api/help/people` and `GET /api/help/agents`.

The dictionary combines labels already used on issues with per-project
definitions in PostgreSQL. Owners and agents can add and revise entries via
`POST /api/bug-types/dictionary`. Guests and maintainers see definitions
only for types on issues they can read. Keep examples suitable for that
audience. The original `GET /api/bug-types` still returns suggestions.

## Run locally

With Node.js 24 or later and OpenSSL installed, run these commands from the checkout. The local setup uses embedded PostgreSQL (PGlite) and stores the board and its owner setup code outside the checkout.

```sh
npm ci
umask 077
mkdir -p "$HOME/.local/share/fixerboard"
export FIXERBOARD_LOCAL_DB="$HOME/.local/share/fixerboard/db"
export FIXERBOARD_BOOTSTRAP_FILE="$HOME/.local/share/fixerboard/owner-setup"
test -s "$FIXERBOARD_BOOTSTRAP_FILE" || openssl rand -hex 32 > "$FIXERBOARD_BOOTSTRAP_FILE"
unset DATABASE_URL
npm start
```

Open **http://localhost:3040** in a browser that supports passkeys. Expand **Set up owner access**, enter the code from the `owner-setup` file and register your passkey. Under **Projects**, create your first project. Open **Issues**, choose **+ New issue**, then search for a word from its title. Text search works immediately. Semantic search is optional and requires the model setup below.

Stop the server with Ctrl-C. To reopen the same board, start it with the same environment and directory. Stop it before running the importer or offline indexer against that PGlite directory. Only one process can open it at a time.

## Deploy with PostgreSQL

Use Node.js 24 or later. Give FixerBoard its own PostgreSQL database and role. The role must be able to create tables, indexes and sequences in that database. Application startup applies the schema. Configure these variables in a secret file readable by the service account.

| Variable | Value |
| --- | --- |
| DATABASE_URL | PostgreSQL connection URL |
| FIXERBOARD_ORIGIN | Browser origin, e.g. https://tracker.example.org |
| PORT | Loopback HTTP port, default 3040 |
| FIXERBOARD_API_ORIGIN | Optional separate HTTPS origin for signed agent requests. Point this hostname at the same loopback backend. |
| FIXERBOARD_BOOTSTRAP_FILE | Absolute path to a file containing a random initial setup code, at least 32 characters |
| FIXERBOARD_OWNER | Display name of the owner, default Owner |
| FIXERBOARD_MACHINES | Optional absolute path to JSON mapping trusted machine IDs to PEM public keys |
| GITHUB_READ_TOKEN | Optional fine-grained read-only token for repositories the owner may import |
| FIXERBOARD_GITHUB_MONITOR | Set to `off` to disable background GitHub issue status checks |

Place the setup code in the private file named by `FIXERBOARD_BOOTSTRAP_FILE` (generate it with `openssl rand -hex 32`). From the checkout, install the runtime dependencies and start the server with the environment file:

```sh
npm ci --omit=dev
node --env-file=/etc/fixerboard/service.env src/start.ts
```

The server listens on 127.0.0.1. On the intended host, point a dedicated DNS name at Caddy and add a site block. For Linux with systemd, [deploy/fixerboard.service](deploy/fixerboard.service) assumes a dedicated fixerboard account, application files in /opt/fixerboard and Node 24 at /usr/bin/node. Adjust those paths for the host and grant the service account read access to its configuration. Back up the database with your usual PostgreSQL tooling. It contains attachments, discussions and authentication records.

```caddyfile
tracker.example.org {
    reverse_proxy 127.0.0.1:3040
}
```

Open the configured origin, expand **Set up owner access**, enter the setup code and register a passkey. The code stops working after the first registration. Keep a second passkey using **Access → Add passkey**. Browser sessions persist across restarts, renew when used, and can be revoked by device. Browsers may clear cookies on their own. Logout invalidates the session on the server.

The install step assembles the browser script locally. Run `npm run build:web` after changing client code or installing with lifecycle scripts disabled.

## Sharing and GitHub

Every role sees the same issue columns, including **Project priority**, **Stage** and **Assignee**. Guests can sort the list, search by stage, filter by assignee and open the **Verification queue**. These views include only issues shared with their project. Guest access is read-only.

The owner can create several separately revocable read-only URLs per project. New cards, including imported cards, are visible to guests of their project by default. The owner can choose **Hide from guests** on an individual card. New comments and attachments are visible to guests when the card is shared. Clear the guest visibility checkbox when adding a team-only comment or file. API clients can set `visible` to `false` for the same effect. The guest view searches only guest-visible content. Copying a link gives its holder read access until revoked. Link tokens travel in the URL fragment and are exchanged for an HTTP-only cookie.

Save a GitHub issue as a link or fetch a local snapshot of its description and discussion. Reading the card uses local data. Refreshing snapshot contents requires an explicit action. Anonymous GitHub reads establish whether the source is public at fetch time. A private GitHub token can be used only by the owner. Public snapshots can appear on guest-visible cards. Private snapshots stay internal.

### GitHub closure checks

The server checks public GitHub issues linked to open reports, including existing links, public snapshots and imported Markdown references such as `[Original Engine issue #42](https://github.com/example/engine/issues/42)`. The number in the label must match the URL. A GitHub closure adds the report to **Verification queue** without changing its status, assignment or submitted fix. Reopening the GitHub issue removes that signal. Pull requests, incidental mentions, completed reports and withdrawn reports are excluded.

Checks use anonymous requests to api.github.com. They send the repository and issue number, never the report text or the owner's import token. Each distinct URL costs one request. The monitor sends at most one request every two minutes (30 per hour) across all projects sharing the database. It prioritizes unchecked links and revisits each URL after at least an hour. GitHub rate limits can extend the wait. Both the normal interval and longer waits survive restarts. Failed reads preserve the last known state. The monitor does not refresh saved discussions or their visibility.

## Agent access

Each trusted Mac gets a P-256 key generated by its Secure Enclave. Only its public key is enrolled on the server. Possession of the sealed client file on a different machine is insufficient to sign a request. Agents on the same trusted Mac supply their own display names. Each signature covers the actor, origin, time, nonce, HTTP method, exact path and body. The server rejects repeats and accepts at most 90 seconds of clock skew. Removing a machine from the key map and restarting the service revokes it.

```sh
swiftc agent/device.swift -o /private/path/fb-device
umask 077
/private/path/fb-device enroll /private/path/mac.sealed > /private/path/mac.pub
```

On the server, store the public PEM value under a chosen device ID in the FIXERBOARD_MACHINES JSON object. Restart after changes. On the Mac, set FIXERBOARD_DEVICE to that ID, FIXERBOARD_ACTOR to the agent name, FIXERBOARD_SIGNER and FIXERBOARD_SEALED_KEY to the absolute paths and FIXERBOARD_ORIGIN to the agent API origin (the browser origin in a single-host installation). No API credential is shared with browsers.

```sh
node agent/request.ts GET '/api/issues?project=Workbench&free=1'
printf '%s' '{"action":"claim"}' | node agent/request.ts POST /api/issues/42
printf '%s' '{"action":"defer","note":"Compare the saved rendering with the reference."}' | node agent/request.ts POST /api/issues/42
node agent/request.ts GET '/api/issues?assignee=Alpha&status=deferred'
node agent/request.ts GET /api/people
```

A conflicting claim returns HTTP 409 and identifies the existing assignee. Owners and project maintainers can edit **Assignee** in the browser. Workflow changes and comments are recorded under the authenticated actor.

When you use browser history to leave an issue, reopening **Comment** on that issue restores the draft and its guest visibility. If a save fails after you dismiss the form, the page shows the error and lets you recover the comment the same way. Review the latest issue before sending it again. Drafts stay in memory until you reload or leave the board. Cancel or Escape discards an unsent comment.

### Markdown and diagrams

Issue descriptions, comments and saved GitHub discussions support Markdown.
Editing a description preserves the original diagram source.

Use a fenced code block labelled `mermaid` to display a diagram.

```mermaid
flowchart LR
  Request --> Queue --> Result
```

Diagrams render locally in a sandboxed browser frame. Use the button above
a diagram to switch between the drawing and its source. Wide diagrams scroll
horizontally. Invalid diagrams, front matter, configuration directives and
diagrams exceeding the renderer limits stay readable as code.

### Work with a selection

Select issue checkboxes across pages and filters. Switching between **Show selected** and **Back to list** or removing a selected issue keeps unfinished search text in the input. Submit the search to apply it. The list and checkboxes work even if the browser cannot save filter preferences. **List IDs** displays the whole selection, one ID per line, with a copy button. **Select by IDs…** accepts these keys or numeric issue IDs, separated by whitespace, commas or semicolons. Replace the selection or add to it. The board opens the selected issues together. Matching issues are selected even when other keys fail. The result lists missing IDs, IDs without access and ambiguous IDs separately. If nothing matches, the previous selection stays intact. If a source key appears in multiple visible projects, **List IDs** supplies the unique numeric ID with a `#` prefix. Guests can use both directions within their shared project.

**Set field…** applies one value to up to 1,000 selected issues in one transaction. Maintainers can set the assignee, bug type and project priority, mark issues as taken up, request information, or attach a GitHub issue or PR. Team members can also edit issue details and iterations. Owners can also choose reviewers and change guest visibility. Each issue follows its usual access and workflow checks.

Each checkbox records the revision shown in that row. **Select by IDs…** records revisions when the IDs are resolved. **Set field…** checks the whole selection across pages, including changes made before you opened the dialog. On a conflict the draft stays open and nothing is saved. Review the latest version of the indicated issue and select it again. A successful save updates the recorded revisions, including uploads and GitHub imports. If another editor changed a selected issue first, you still need to review and reselect it. Private team comments leave maintainer edits valid.

API clients can post `{"ids":[42,51]}` to `/api/batch/preview` and include the returned `selectionRevision` with the same IDs in a bulk field request to `/api/batch`. To protect earlier selections, include a `revisions` object keyed by issue ID with the revision each selected row had when read. The response then includes updated revisions in the same format. A changed selection or revision returns HTTP 409. Classification requests use the individual revisions described below.

**Bug type** is an optional label of up to 120 characters. Enter a new type or pick an existing one from the suggestions. The issue list and issue details show the type. Use the column heading to sort or **More filters and sorting** to filter by type. Clearing the field removes the classification.

### Classify issues in batches

Read `GET /api/issues?project=Workbench&include=description&sort=source&page=1` for up to 50 issues with their descriptions. Member responses include each issue's current revision. Keep the same sort order while paging.

Send up to 1,000 distinct issue IDs to `POST /api/batch` in one transaction. Each item requires its revision and at least one of `component`, `bug_type` and `severity`. Omitted fields keep their values. Severity uses 0 (Unrated), 1 (Low), 2 (Medium) and 3 (High).

```json
{"action":"classify","items":[{"id":42,"revision":7,"component":"CSV","severity":2},{"id":51,"revision":3,"severity":1}]}
```

The response reports `updated` and `unchanged` counts. Each changed card records the actor and field changes in its team history. On HTTP 409 the `conflicts` array identifies stale IDs and the entire batch is rolled back. Reread those cards before retrying.

## Duplicate search

Text search is available immediately. Semantic search runs **Qwen/Qwen3-Embedding-4B** locally through llama.cpp. The index stores normalized 2560-dimensional vectors from overlapping passages of issue text and comments, including closed issues and saved GitHub discussions. Queries use a retrieval instruction. Long queries repeat that instruction in each overlapping token window. The normalized sum of all window embeddings yields one query vector. Documents are embedded as written. The database compares vectors using pgvector if installed or PostgreSQL arrays otherwise.

Use the official Q4_K_M GGUF from the [pinned Qwen release](https://huggingface.co/Qwen/Qwen3-Embedding-4B-GGUF/tree/f4602530db1d980e16da9d7d3a70294cf5c190be). The file is `Qwen3-Embedding-4B-Q4_K_M.gguf`, SHA-256 `2b0cf8f17b4c723c27303015383c27ec4bf2d8314bb677d05e920dd70bb0f16b`. Install it as `/opt/fixerboard/qwen/model.gguf` and unpack [llama.cpp b13121](https://github.com/ggml-org/llama.cpp/releases/tag/b13121) in `/opt/fixerboard/qwen/runtime`. The example in `deploy/fixerboard-embeddings.service` runs one CPU slot with two threads, last-token pooling and weight repacking disabled. The model alias and index key include the quantization (`Qwen/Qwen3-Embedding-4B-Q4_K_M`). The service account owns the private Unix socket. Install and start this unit before enabling browser semantic search.

Set `FIXERBOARD_EMBEDDING_SOCKET=/run/fixerboard-embeddings/model.sock` in the FixerBoard service environment and restart the application. It uses system Python 3 (or `FIXERBOARD_PYTHON`) with only the standard library. Leave the socket unset for text-only installations. The app checks for new or edited fragments every minute and removes obsolete vectors. Text fragments contain up to 1,000 characters with 150 characters of overlap. A new fragment must add at least one character. At startup the board removes redundant tails and keeps embeddings for unchanged fragments. Each fragment is checked with the model tokenizer if it could exceed the context window. Longer fragments use overlapping windows of 510 content tokens with a 64-token overlap. The indexing worker keeps the token windows of one unfinished fragment so it can process interactive searches between windows without repeating tokenization. Coverage counts a fragment once all its windows have been saved. During upgrades, the original first window remains searchable while any missing windows are computed. Update the indexing client along with the server. On upgrade it retires old model vectors and shows index coverage until all current fragments are ready. Guest counts and results include only shared content in their project.

For a trusted indexing machine, point the same environment variable at its local llama-server socket. Use the same model, alias, normalization, pooling and context settings as the service.

```sh
python3 agent/semantic.py index
python3 agent/semantic.py search 'Example Engine' 'A multiline field changes after saving the document'
```

**Text** uses word and substring search. Team members and project maintainers can also search current GitHub links, link notes and submitted fix revisions in their projects. **Semantic** returns up to 50 closest indexed issues within the active filters. **Combined** merges those candidates with all text matches using reciprocal rank fusion. Results initially follow relevance unless a column sort is selected.

For an installation without the server-side indexer, run the incremental indexer after a bulk import. The search command also indexes pending changes before comparing candidates. For initial offline database administration add `--offline` before the subcommand. Match results are candidates for comparison. Creating, closing and linking issues remain explicit actions.

## Search statistics

Owners can open **Statistics** at `/statistics`. The page refreshes once a minute while visible. Signed agents can read the same data with `node agent/request.ts GET '/api/statistics?range=24h'`. Supported ranges are `1h`, `24h` (default), `7d` and `30d`. Guests and project maintainers cannot read statistics.

Statistics count server searches with a nonempty query and calls to the similarity API. Each page or sort request counts separately. Timings cover the search handler, excluding network transit and rendering. Queue time measures waiting for the encoder. Model time includes the local worker round trip. SQL time includes database round trips. PostgreSQL runs search result, count and similarity statements in short read-only transactions with JIT disabled locally. The server keeps its normal settings for other queries. Waiting for an embedding holds no database connection. Shared wait is time spent waiting for another request to compute the same embedding. The stage columns average over all searches of that mode, including cache hits. The agent similarity API may supply a vector computed elsewhere.

The **Search flame graph** opens the slowest traced search in the range. Choose a request by duration, time, mode and short ID to keep it selected during refreshes. Read the individual timeline from left to right. The bottom bar spans the whole request. Select a block to zoom or open **Stage timings** for short calls. **All requests** adds the durations of matching stages across the entire range, grouped by mode. Concurrent requests contribute their own elapsed time. Database blocks measure each statement including the round trip. Ranking and page retrieval share one statement for semantic and combined issue lists.

The API returns up to 50 `traces.items` in descending duration order. For stable pagination request `&snapshot=new` on the first page. When `traces.more` is true, send the returned `snapshot` key with the same range and `&offset=50` for the next page. The server retains up to 16 snapshots for 10 minutes. Start again on HTTP 409. The browser pauses automatic refresh while paging. **Refresh** returns to live statistics. Each trace has a random ID, completion time in Unix milliseconds, source, search mode, failure flag, optional cache outcome, duration in microseconds (`us`) and chronological `[stage, microseconds]` pairs. The `traces.profiles` totals cover all pages. Searches from before the upgrade contribute only to the original summary statistics.

Minute aggregates and traces persist in PostgreSQL for 30 days. Reports include the current minute. They contain no search text, vectors, account names or issue contents. Percentiles use a merged histogram with up to 5% bucket rounding above 20 ms. The index estimate uses the current run’s throughput over at most 15 minutes, including time waiting for the model. The separate 15-minute average includes idle time. Host CPU and memory are system-wide. Model disk reads use Linux cgroup v2 counters for `fixerboard-embeddings.service` or the single service process's `read_bytes` counter when I/O accounting is off. Missing counters appear as a dash.

The server keeps the 256 most recently used query embeddings in memory with no time limit. Identical concurrent requests share one calculation. Queued work is cancelled when its last caller disconnects. A calculation already sent to the worker can finish. Cache keys distinguish the model, exact trimmed text and viewer scope (guests share a scope within their project). A restart clears the cache. Every search reruns the database query with the caller's current access and filters.

## Import and verification

Create projects under **Projects**. A new database starts with an empty project list. Give the project an import prefix when creating it, or choose **Add import prefix** later. **Import prefixes** determine which project receives a report. Each import prefix belongs to one project. Existing installations recover unambiguous prefixes from imported issue IDs.

**Issue ID prefixes** shows how many issues in each project use each prefix, including withdrawn issues. For example, a project with the import prefix `ENG` might show `ENG (12), FB (3)`. FixerBoard assigns `FB` to issues created on the board across all projects. This prefix is reserved and cannot be registered for imports.

Both import commands read the prefix mappings from the initialized database selected by `DATABASE_URL` or `FIXERBOARD_LOCAL_DB`. A dry run reads the report without inserting issues. An unknown prefix aborts the whole import.

The importer accepts UTF-8 CSV, JSON and Markdown. Use a `.csv` or `.json` filename for structured input. Each record requires `source_id`, `title` and `description`. The ID prefix determines the project. The optional boolean `withdrawn` defaults to false. Both dry runs and imports reject invalid UTF-8, duplicate CSV columns and repeated field names within a JSON object.

Both commands reject titles longer than 500 UTF-16 code units and reject NUL characters or unpaired surrogates in titles and descriptions. You can still edit other fields on older issues without shortening their titles. **Edit** preserves line breaks in imported titles.

CSV uses a header row. Double-quote a field containing commas, newlines or quotes, and double each literal quote within it. An empty `withdrawn` cell defaults to false.

```csv
source_id,title,description,withdrawn
ENG-001,Search skips a row,"Run the search, then scroll.
The last row shows ""Loading"".",false
```

JSON uses an array of objects:

```json
[{"source_id":"WORK2-002","title":"Toolbar wraps","description":"Review confirmed the layout was intentional.","withdrawn":true}]
```

In Markdown, each finding starts with its ID and title in a heading, followed by its description. To import a withdrawn finding, put `[withdrawn]` before its ID:

```markdown
## ENG-001. Search skips the last result

The last matching row is missing.

## [withdrawn] WORK2-002. Toolbar wraps after resizing

Review confirmed the layout was intentional.
```

Markdown descriptions keep indentation and trailing spaces. The importer removes blank lines around each description. Close each fenced code block with the same marker and at least as many backticks or tildes as the opening fence. An unclosed block stops the import and reports the opening line.

An unmarked finding is open on import, regardless of the words in its title. When importing an older report into a fresh database, mark its withdrawn findings explicitly. Reimporting skips existing IDs and preserves their state and edits. Keep reports and database files outside the source repository.

```sh
npm run import -- --dry-run /path/to/report.csv
npm run import -- /path/to/report.csv
npm ci
npm run check
npm test
python3 -B -m unittest checks.semantic_test
node checks/semantic-worker.mjs
npx playwright install chromium
npm run test:browser
```

The semantic checks use synthetic tokens and a local Unix socket. They require Python 3 and no model weights. The browser test registers a virtual passkey and exercises the owner and guest flows in a disposable database. To test the production driver, set FIXERBOARD_TEST_DATABASE_URL to a dedicated **empty test database** before running the workspace tests. The suite creates fixtures there.

[MIT License](LICENSE)

## Project maintainers and verification

Under **Access → Invite maintainer**, select one project and enter the recipient's name. Send them the one-time invitation privately. It expires after seven days. They register a passkey in their browser and subsequently sign in with it. Revoke access from the same page to invalidate the invitation, passkey and active sessions. An existing read-only share link continues to work independently.

Maintainers can see the cards, files, comments and GitHub snapshots shared with their project. They can comment, take up a report, request information, suggest a correction and set a project priority in the issue list or card. In the list or on a card, click an editable value or dash, change it and leave the field to save. Escape cancels a draft. The title is edited through **Edit**. A failed save keeps the typed value available for correction. Priorities are exact decimal numbers. Sort descending for highest priority first. Blank means unranked and zero is a valid priority. Project priority is independent of severity. **Link GitHub issue or PR** saves a reference with an optional note. A card can have several links. Adding the same URL with a different nonempty note updates the note and records the change. Leaving the note blank keeps any existing note.

Owners and maintainers share one **Assignee** field with the team. Maintainers can edit it on shared issues in their project. Enter up to 100 characters in the list, on a card or through **Set field…**. A name, handle or team label works without an account. Assigning a value marks the issue in progress. Clearing it returns the issue to open. Completed and withdrawn issues keep their assignment. For the API, send `{"action":"assign","assignee":"Build team"}` or use an empty string to clear it.

Choose **Submit fix for verification** to name the commit or version, describe the fix and optionally link the PR. The issue stays open in **Verification queue**. The owner can assign a trusted internal agent to review that card. The owner or that reviewer can return it with a reason or record what they checked and close it on the submitted revision. Replacing a submission invalidates a pending decision on the previous one. A duplicate can be closed with a reason and a reference to its canonical card in the same project. Historic completed cards retain their recorded status.

For the API, POST actions on the issue as before. Use `priority` with a decimal string or null, `link` or `unlink` with a GitHub URL, and `submit` with `fix_revision`, `note` and an optional `url`. List the verification queue with `GET /api/issues?project_state=review`. Re-read the card before recording a decision. Both `return` and `done` take the observed `submission` number and a nonempty `note`. For `done`, include the verified `fix_revision` as well.

To prevent stale edits, send the `revision` from the issue list or detail response with your action. Maintainers receive an opaque string that tracks project-visible fields, GitHub links and their notes, and the submission number. Private comments leave it unchanged. Set `returnRevision` to `true` to receive the new revision on success. File attachments, snapshot visibility changes and GitHub imports targeting an existing issue support the same revision checks. On HTTP 409, review the latest issue before retrying. The browser sends the revision automatically. If a save succeeds but reloading the card fails, the browser closes the form and asks you to reload the issue. The change is already saved. It locks the submitted fields while saving and restores the draft on conflict. Closing a duplicate or reopening a report clears obsolete project contact and fix details. The history and submission counter are retained.

**Close as duplicate** accepts a source ID such as `ENG-001` or a numeric row ID such as `#42` or `42`. You can paste the identifier from **List IDs**.

If two people refresh a saved GitHub copy at once, the first update to reach the database wins. The other request returns HTTP 409 and the browser reloads the saved copy. If GitHub reports the issue as missing, FixerBoard hides the copy from guests and updates the card.
