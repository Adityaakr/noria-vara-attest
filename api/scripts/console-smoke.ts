/**
 * Browser smoke test of the web console against a running bridge (see scripts/e2e-local.sh, CONSOLE_SMOKE=1).
 * Opens every screen in headless Chromium, records a punch and follows it to finalized, lists it, verifies it,
 * and fails on any page error or console error (a Content-Security-Policy violation is one).
 *
 * Environment:
 *   API_URL (default http://127.0.0.1:8080), API_TOKEN (required),
 *   CHROME_PATH (optional Chromium/Chrome binary; default: Playwright's, see `npx playwright-core install chromium`),
 *   SMOKE_SCREENSHOTS (optional folder for a PNG of each screen),
 *   SMOKE_ALLOW_MAINNET=1 to record a punch even when the bridge is on Vara mainnet (refused by default).
 *
 * Browser-side checks are passed as strings (this package compiles without the DOM types); they run through
 * DevTools, which the console's Content-Security-Policy (no 'unsafe-eval') does not block, unlike waitForFunction.
 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';

const API_URL = (process.env['API_URL'] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const TOKEN = process.env['API_TOKEN'] ?? '';
const SHOTS = process.env['SMOKE_SCREENSHOTS'];
const FINALITY_TIMEOUT_MS = 120_000;

if (!TOKEN) throw new Error('API_TOKEN is required');
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const problems: string[] = [];
function ok(name: string) {
  console.log(`ok - console: ${name}`);
}

async function shot(page: Page, name: string, fullPage = false) {
  if (!SHOTS) return;
  if (fullPage) await page.evaluate('window.scrollTo(0, 0)');
  await page.waitForTimeout(250); // let transitions settle
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage });
}

async function main() {
  const spec = (await (await fetch(`${API_URL}/openapi.json`)).json()) as {
    paths: Record<string, Record<string, unknown>>;
    'x-bridge': { vara_network: string; program_id: string };
  };
  const network = spec['x-bridge'].vara_network;
  const operationCount = Object.values(spec.paths).reduce((n, item) => n + Object.keys(item).length, 0);

  const browser = await chromium.launch({ executablePath: process.env['CHROME_PATH'] || undefined });
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, colorScheme: 'light' });
  const page = await context.newPage();
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`console error: ${msg.text()}`);
  });

  try {
    // Overview without a token: public facts, health, and a prompt for the token.
    await page.goto(`${API_URL}/`);
    await page.locator('#fact-program code').waitFor();
    assert.equal(await page.locator('#fact-program code').getAttribute('title'), spec['x-bridge'].program_id);
    await page.locator('#m-health .metric-value', { hasText: 'Online' }).waitFor();
    assert.ok(await page.locator('#token-add').isVisible());
    ok('overview works without a token');
    await shot(page, '01-overview-public');

    // Add the token through the dialog.
    await page.click('#token-add');
    await page.fill('#token-input', TOKEN);
    await page.click('#token-form button[value="save"]');
    await page.locator('#m-finalized .metric-value', { hasText: /^#\d/ }).waitFor();
    await page.locator('#m-chain .metric-value', { hasText: 'Connected' }).waitFor();
    assert.match((await page.locator('#m-records .metric-value').textContent()) ?? '', /^\d/);
    ok('token saved; live status shows the chain head, records and funding');
    await page.locator('#toast.show').waitFor({ state: 'hidden' });
    await shot(page, '02-overview');

    // API reference: every operation from /openapi.json, and a live call.
    await page.goto(`${API_URL}/#/reference`);
    await page.locator('.op').first().waitFor();
    assert.equal(await page.locator('.op').count(), operationCount);
    await shot(page, '03-reference');
    const status = page.locator('#op-getStatus');
    await status.locator('button[type="submit"]').click();
    await status.locator('.exchange .http.s2').waitFor();
    assert.equal(await status.locator('.exchange .http').first().textContent(), '200');
    const curl = (await status.locator('.exchange pre').last().textContent()) ?? '';
    assert.match(curl, /\$NORIA_TOKEN/);
    assert.ok(!curl.includes(TOKEN), 'the copyable curl must not contain the token');
    ok(`reference lists ${operationCount} operations; "Send request" on GET /v1/status answered 200`);
    await status.scrollIntoViewIfNeeded();
    await status.screenshot(SHOTS ? { path: join(SHOTS, '04-reference-try-it.png') } : {});

    // Record a punch and follow it to finalized.
    let eventId: string;
    let key = '';
    if (network === 'mainnet' && process.env['SMOKE_ALLOW_MAINNET'] !== '1') {
      console.log('# skipping the punch: the bridge is on mainnet (set SMOKE_ALLOW_MAINNET=1 to send one)');
      const res = await fetch(`${API_URL}/v1/events?limit=1&status=finalized`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      const list = (await res.json()) as { results: { event_id: string }[] };
      assert.ok(list.results[0], 'no finalized event to verify');
      eventId = list.results[0].event_id;
    } else {
      await page.goto(`${API_URL}/#/punch`);
      await page.locator('#punch-form').waitFor();
      await page.selectOption('#punch-event_type', 'clock_in');
      await shot(page, '05-punch-form');
      if (network === 'mainnet') await page.locator('#punch-form input[type="checkbox"]').check();
      await page.click('#punch-submit');
      await page.locator('#punch-status').waitFor();
      await page.locator('#punch-status', { hasText: 'finalized' }).waitFor({ timeout: FINALITY_TIMEOUT_MS });
      assert.ok(await page.locator('#punch-block').isVisible());
      assert.match((await page.locator('#punch-explorer a').getAttribute('href')) ?? '', /^https:\/\//);
      const href = (await page.locator('#punch-verify').getAttribute('href')) ?? '';
      eventId = href.split('/').pop()!;
      key = (await page.locator('#punch-key').textContent()) ?? '';
      assert.match(key, /^console:hr:time_entry:\d+:v1$/);
      ok(`punch ${eventId} went from pending to finalized with block, extrinsic and explorer link`);
      await shot(page, '06-punch-finalized', true);
    }

    // Events list with a filter, and the detail page.
    await page.goto(`${API_URL}/#/events`);
    await page.locator('.events-table tbody tr').first().waitFor();
    await page.selectOption('#f-status', 'finalized');
    if (key) await page.fill('#f-idempotency_key', key);
    await page.click('#events-filters button[type="submit"]');
    await page.locator('.events-table tbody tr .badge.finalized').first().waitFor();
    if (key) assert.equal(await page.locator('.events-table tbody tr').count(), 1);
    ok('events list filters by status and idempotency key');
    await page.fill('#f-idempotency_key', '');
    await page.click('#events-filters button[type="submit"]');
    await page.locator('.events-table tbody tr').first().waitFor();
    await shot(page, '07-events');
    await page.goto(`${API_URL}/#/events/${eventId}`);
    await page.getByRole('heading', { name: 'Original payload' }).waitFor();
    ok('event detail shows the stored payload and chain fields');
    await shot(page, '08-event-detail', true);

    // Verify.
    await page.goto(`${API_URL}/#/verify/${eventId}`);
    await page.locator('#verify-verdict').waitFor({ timeout: 30_000 });
    assert.match((await page.locator('#verify-verdict h2').textContent()) ?? '', /^Valid$/);
    assert.equal(await page.locator('.hash-row .match.yes').count(), 2);
    assert.equal(await page.locator('.checks .no').count(), 0);
    ok('verify shows Valid with matching on-chain and recomputed hashes');
    await shot(page, '09-verify', true);

    // Dark theme and a phone-sized screen.
    await page.click('#theme-btn');
    assert.equal(await page.evaluate('document.documentElement.dataset.theme'), 'dark');
    await shot(page, '10-verify-dark');
    await page.goto(`${API_URL}/#/`);
    await page.locator('#m-finalized .metric-value', { hasText: /^#\d/ }).waitFor();
    await shot(page, '11-overview-dark');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('#theme-btn');
    await page.waitForTimeout(200);
    const overflow = await page.evaluate('document.documentElement.scrollWidth > window.innerWidth + 1');
    assert.ok(!overflow, 'the overview scrolls sideways on a phone-sized screen');
    await shot(page, '12-overview-mobile');
    ok('dark theme and phone layout render without horizontal overflow');

    // Clearing the token removes it from storage.
    await page.click('#token-clear');
    await page.locator('#token-add').waitFor();
    assert.equal(await page.evaluate("localStorage.getItem('noria-console-token')"), null);
    ok('clear removes the token from browser storage');
  } finally {
    await browser.close();
  }

  if (problems.length) throw new Error(`browser reported problems:\n${problems.join('\n')}`);
  ok('no page or console errors');
}

main().catch((err) => {
  console.error(`not ok - console smoke: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
