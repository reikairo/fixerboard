## Using FixerBoard

Start in [Issues](/). Open a title to see the full report, discussion and history. Copy the page URL to share a specific issue with someone who already has access.

### Find a report or create one

1. Choose a project, enter a symptom or an issue ID and run the search. Open **More filters and sorting** to narrow the list by status, component or bug type. Clear filters if a report appears to be missing.
2. Check related reports before creating another. If the same problem is already tracked, add new evidence in **Comment**. Check the audience before sharing details.
3. If you have team access, choose **+ New issue**. Give it a short title and describe the version, steps to reproduce, expected result and actual result. New issues are normally visible to guests of the project. Keep private details out of the report.
4. Click an editable value to change it. For several reports, select rows and choose **Set field…**. Selection persists across pages. Check **Show selected** before saving. If a row has changed, review it and select it again.

### Choose a bug type

Describe the observable effect. For example, a stalled export that never advances is a hang. An export that completes much more slowly than usual is a slowdown. Put the affected area in **Component** and the impact in **Severity**.

Open [Bug types](/help) or the **Bug type reference** on a report. Filter by group, search definitions and examples, then follow an issue count to compare real cases. A code helps you find an entry. Use the name in the issue field. Choose the most specific supported consequence and describe secondary effects in the report. Leave the type blank if the evidence is inconclusive.

Owners can use **Needs definition** to find labels already in use. Choose **Define**, **Edit definition** or **Add bug type**. Explain when to use the label, give a short example and contrast it with the closest alternative. Use examples safe for everyone with access to a matching issue. Changing a definition leaves the reports unchanged.

### Coordinate work

Every role sees the same columns. Use **Stage** to find issues awaiting verification or sort by **Project priority** or **Assignee**.

Missing values (—) come first in ascending order (↑) and last in descending order (↓). Click the column heading again to reverse the order.

Choose **—** in **Stage** or **Component** to show only reports with a missing value. Choose **All** to remove that filter. A visible **Closed on GitHub** marker counts as a stage.

Under **More filters and sorting**, choose **—** for **Iteration** where available, or select **No bug type**, **No version** or **No project priority**. A priority of zero counts as filled. Under **Assignment**, **No assignee** includes all statuses, while **Open and unassigned** shows only available work.

- **Guests** can read shared issues in one project. The **Verification queue** follows the same access rules. If you received a maintainer invitation, open it and register your passkey to use the project controls.
- **Project maintainers** can set the bug type and project priority, comment, link a GitHub issue or pull request, choose **Take up** or **Request information**, and submit a fix. Taking up a report signals project work and leaves the assignee unchanged.
- **Team members** can use **Claim issue** on available work. Check **My issues** to resume it. **Defer** keeps the assignment and records where to continue. **Release** makes the issue available again.
- **Owners** manage projects and import prefixes in **Projects**, and invitations, guest links and passkeys in **Access**.

Owners and project maintainers can edit **Assignee** in the list or on a card. Use **Set field…** for several issues. Type a name, team or any other text up to 100 characters. No account is required. Everyone who can read the issue can see the assignee. Assigning someone marks the issue in progress. Clear the field to return it to open. Completed and withdrawn issues keep their assignment.

### Verify a fix

Sort by **Stage**, select a stage in the filters, or search for its displayed text. **Verification queue** includes submitted fixes and reports marked **Closed on GitHub**. A report can show both. The GitHub marker applies even if the upstream issue closed without a fix. Check the linked issue, its closing reason and the original scenario.

If the problem persists, the owner or assigned reviewer can choose **Keep open** and explain why. This clears only that closure on this card. A later closure after reopening can bring it back. If you find a fix, submit its revision for verification.

Use **Submit fix for verification** with the exact revision and a note explaining how to test it. If the fix changes, use **Replace submission**. In [Verification queue](/?project_state=review), the owner or assigned reviewer checks that submission. Choose **Verify and close** with the result, or **Return for work** with the remaining steps. Use **Close as duplicate** only when you can identify the original issue and explain the match.
