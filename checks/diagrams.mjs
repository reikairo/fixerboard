import { expect } from "@playwright/test";

export const sample = [
  "**Ready** [docs](https://example.org/guide) <b>literal</b>",
  "",
  "> quote",
  "",
  "- one",
  "- two",
  "",
  "```mermaid",
  "flowchart LR",
  "A[Запрос принят] --> B[Проверка данных] --> C[Запись в очередь] --> D[Ответ отправлен]",
  "```",
  "```mermaid",
  "invalid diagram",
  "```",
  "```mermaid",
  "sequenceDiagram",
  "Alice->>Bob: Hello",
  "```",
].join("\n");

export async function checkDiagrams(page, scope) {
  const size = page.viewportSize();
  await expect(scope.locator("strong")).toHaveText("Ready");
  await expect(scope.locator("a")).toHaveAttribute(
    "href",
    "https://example.org/guide",
  );
  await expect(scope.locator("b")).toHaveCount(0);
  await expect(scope.locator("li")).toHaveCount(2);
  await expect(scope.locator("blockquote")).toHaveText("quote");
  await scope
    .locator("pre")
    .first()
    .evaluate((el) => (el.closest(".diagram") || el).scrollIntoView());
  const first = scope.locator(".diagram").first();
  await expect(first.locator("img")).toBeVisible();
  await scope
    .locator("pre")
    .last()
    .evaluate((el) => (el.closest(".diagram") || el).scrollIntoView());
  await expect(scope.locator(".diagram img")).toHaveCount(2);
  await expect(scope.locator(".diagram-error")).toBeVisible();
  await expect(scope.locator("pre:visible")).toHaveText("invalid diagram");
  await expect(page.locator('iframe[src="/diagram.html"]')).toHaveAttribute(
    "sandbox",
    "allow-scripts",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await first.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      first
        .locator(".diagram-view")
        .evaluate((el) => el.scrollWidth > el.clientWidth),
    )
    .toBe(true);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await first.locator("button").click();
  await expect(first.locator("pre")).toBeVisible();
  await expect(first.locator("pre")).toContainText("flowchart LR");
  await first.locator("button").click();
  await expect(first.locator("img")).toBeVisible();
  await page.setViewportSize(size);
}
