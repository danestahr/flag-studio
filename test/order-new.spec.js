import { test, expect } from '@playwright/test';

// "Start New Order" must never change the order being left behind.
// Runs against the LOCAL Supabase (see .env.local). Emails use dane@danestahr.com.

const SB = 'http://127.0.0.1:54321';
const ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
const DRAFT_KEY = 'flagstudio.orderDraft.v1';
const readDraft = page => page.evaluate(k => JSON.parse(localStorage.getItem(k) || 'null'), DRAFT_KEY);

async function serverIntake(request, projectId) {
  const res = await request.post(`${SB}/rest/v1/rpc/get_order_intake_for_resume`, {
    headers: { apikey: ANON, Authorization: `Bearer ${ANON}`, 'Content-Type': 'application/json' },
    data: { p_project_id: projectId },
  });
  expect(res.ok()).toBeTruthy();
  return res.json();
}

function futureWeekday() {
  const d = new Date(Date.now() + 100 * 864e5);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
}

// Fills steps 1 and 2 from a blank form and returns the new project's id.
async function createOrder(page, eventName) {
  await page.fill('#f-eventName', eventName);
  await page.fill('#f-courseName', 'Stress Test GC');
  await page.getByRole('button', { name: /Continue/ }).click();
  await page.fill('#f-contactName', 'Stress Tester');
  await page.fill('#f-contactEmail', 'dane@danestahr.com');
  await page.fill('#f-addr1', '1 Fairway Dr');
  await page.fill('#f-city', 'Augusta');
  await page.selectOption('#f-state', 'GA');
  await page.fill('#f-postal', '30901');
  await page.fill('#f-deliveryDate', futureWeekday());
  await page.locator('#f-deliveryDate').dispatchEvent('change');
  await page.getByRole('button', { name: /Continue/ }).click();
  await expect.poll(async () => (await readDraft(page))?.projectId).toBeTruthy();
  return (await readDraft(page)).projectId;
}

async function skipPreSteps(page) {
  await page.locator('#f-ackBeta').click();
  await page.getByRole('button', { name: /Continue/ }).click();
  await page.locator('#skipSyncLink').click();
}

test('starting a new order keeps the old one intact and creates a separate project', async ({ page, request }) => {
  await page.goto('/order.html');
  await skipPreSteps(page);
  await expect(page.locator('.order-project')).toHaveCount(0);   // nothing to restore on a first visit
  const first = await createOrder(page, 'First Open');

  await page.goto('/order.html');
  await expect(page.locator('.order-project')).toContainText('First Open');

  // Cancelling the confirm changes nothing.
  page.once('dialog', d => d.dismiss());
  await page.getByRole('button', { name: 'Start New Order' }).click();
  expect((await readDraft(page)).projectId).toBe(first);

  // An edit made just before starting over is saved to the old order.
  await page.fill('#f-notes', 'Last-second note');
  page.once('dialog', d => d.accept());
  await page.getByRole('button', { name: 'Start New Order' }).click();
  await expect(page.locator('#f-ackBeta').first()).toBeVisible();
  await expect(page.locator('.order-project')).toHaveCount(0);
  expect((await readDraft(page))?.projectId ?? null).toBeNull();

  await skipPreSteps(page);
  const second = await createOrder(page, 'Second Open');
  expect(second).not.toBe(first);
  const old = await serverIntake(request, first);
  expect(old.event_name).toBe('First Open');
  expect(old.design_notes).toBe('Last-second note');
});

test('starting new from a resume link drops the link and does not reload the old order', async ({ page, browser, request }) => {
  await page.goto('/order.html');
  await skipPreSteps(page);
  const id = await createOrder(page, 'Resumed Open');

  const ctx = await browser.newContext();
  const p2 = await ctx.newPage();
  await p2.goto(`/order.html?resume=${id}`);
  p2.once('dialog', d => d.accept());
  await p2.getByRole('button', { name: 'Start New Order' }).click();
  await p2.waitForURL(url => !url.search);
  await expect(p2.locator('.order-project')).toHaveCount(0);
  expect((await readDraft(p2))?.projectId ?? null).toBeNull();
  expect((await serverIntake(request, id)).event_name).toBe('Resumed Open');
  await ctx.close();
});

test('logos added for one order do not follow a resume link to another', async ({ page, browser }) => {
  await page.goto('/order.html');
  await skipPreSteps(page);
  const other = await createOrder(page, 'Other Order');

  const ctx = await browser.newContext();
  const p2 = await ctx.newPage();
  await p2.goto('/order.html');
  await skipPreSteps(p2);
  await createOrder(p2, 'Has A Logo');
  await p2.evaluate(() => window.selectDesignSource('repeat'));
  await p2.fill('#f-repeatEvent', 'Last Year');
  await p2.evaluate(() => window.selectQty(18));
  await p2.fill('#f-notes', 'No changes');
  await p2.getByRole('button', { name: /Continue/ }).click();
  await p2.locator('input[type=file]').setInputFiles({ name: 'crest.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  await expect(p2.locator('.logo-preview-item')).toHaveCount(1);
  await p2.reload();
  await expect(p2.locator('.logo-preview-item')).toHaveCount(1);   // still there on the same order

  await p2.goto(`/order.html?resume=${other}&step=2`);
  await expect(p2.locator('#f-contactName')).toBeVisible();
  await p2.getByRole('button', { name: /Continue/ }).click();
  await p2.evaluate(() => { window.selectDesignSource('new'); window.selectFlagStyle('plain'); window.selectQty(18); });
  await p2.fill('#f-notes', 'Plain');
  await p2.getByRole('button', { name: /Continue/ }).click();
  await expect(p2.locator('.logo-dropzone')).toBeVisible();
  await expect(p2.locator('.logo-preview-item')).toHaveCount(0);
  await ctx.close();
});
