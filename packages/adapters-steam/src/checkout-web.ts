import type { StoreApprovalOutcome } from '@cslytics/ports';
import type { CheckoutHost, CheckoutRequest } from './in-game-store.js';

/**
 * Approves a Steam checkout over the account's web session, with no window.
 *
 * The approval page is a plain form: `transaction_id`, `returnurl`, `sessionid` and `approved`,
 * posted to `approvetxnsubmit`. Steam took that POST from a cookie-authenticated request and
 * answered 302 (measured 2026-10-16; corpus `cs2-gc.store.purchase`). This host does exactly that:
 * it reads the page it was given, fills in nothing the page did not name, and posts `approved=1`.
 *
 * It is for a process with no person at a screen, where the instruction to buy is the consent. A
 * desktop composes its own host, which shows the person Valve's page instead. Nothing here keeps
 * the address, the cookies or the page (STORE-13), and it follows redirects to Steam hosts only.
 *
 * An answer other than the redirect is `closed`, never `approved`: the caller cancels the
 * transaction, and a cancel after an approval that did land is settled by the wallet and the
 * inventory, not by this return.
 */
export class WebSessionCheckoutHost implements CheckoutHost {
  constructor(
    private readonly request: typeof fetch = fetch,
    private readonly requestTimeoutMs = 30_000
  ) {}

  async approve(request: CheckoutRequest): Promise<StoreApprovalOutcome> {
    const cookieHeader = request.cookies.map((cookie) => cookie.split(';', 1)[0]).join('; ');
    const page = await this.follow(request.url, cookieHeader);
    if (!page.response.ok) return { kind: 'closed' };
    const form = readCheckoutForms(await page.response.text()).find((candidate) => candidate.inputs.some((input) => input.name === 'transaction_id'));
    if (!form) return { kind: 'closed' };
    const fields = new URLSearchParams();
    for (const input of form.inputs) if (input.name) fields.set(input.name, input.value ?? '');
    fields.set('approved', '1');
    const action = new URL(form.action || page.finalUrl, page.finalUrl);
    if (!isSteamUrl(action)) return { kind: 'closed' };
    const answer = await this.request(action.toString(), {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: page.finalUrl,
        Origin: new URL(page.finalUrl).origin,
        'User-Agent': USER_AGENT
      },
      body: fields.toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(this.requestTimeoutMs)
    });
    return answer.status === 302 ? { kind: 'approved', transactionId: fields.get('transaction_id') } : { kind: 'closed' };
  }

  /** GET with manual redirects, onto Steam hosts only, carrying the same cookies each hop. */
  private async follow(url: string, cookieHeader: string): Promise<{ response: Response; finalUrl: string }> {
    let current = new URL(url);
    for (let hop = 0; hop < 8; hop += 1) {
      if (!isSteamUrl(current)) throw new Error('The checkout address is not a Steam page');
      const response = await this.request(current.toString(), {
        method: 'GET',
        headers: { Cookie: cookieHeader, 'User-Agent': USER_AGENT },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.requestTimeoutMs)
      });
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (!location) return { response, finalUrl: current.toString() };
      current = new URL(location, current);
    }
    throw new Error('Steam redirected the checkout too many times');
  }
}

const USER_AGENT = 'Mozilla/5.0 CSlyticsTradingDesktop/0.1';

const STEAM_HOST = /(^|\.)steampowered\.com$|(^|\.)steamcommunity\.com$/;

function isSteamUrl(url: URL): boolean {
  return url.protocol === 'https:' && STEAM_HOST.test(url.hostname);
}

export type CheckoutForm = { action: string; method: string; inputs: Array<{ name: string; value: string | null; type: string | null }> };

/** Every form of a checkout page with its inputs, read without running the page. */
export function readCheckoutForms(html: string): CheckoutForm[] {
  const forms: CheckoutForm[] = [];
  for (const match of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const attributes = match[1] ?? '';
    const inputs: CheckoutForm['inputs'] = [];
    for (const input of (match[2] ?? '').matchAll(/<input\b([^>]*)>/gi)) {
      const raw = input[1] ?? '';
      inputs.push({ name: attribute(raw, 'name') ?? '', value: attribute(raw, 'value'), type: attribute(raw, 'type') });
    }
    forms.push({ action: attribute(attributes, 'action') ?? '', method: attribute(attributes, 'method') ?? 'get', inputs });
  }
  return forms;
}

function attribute(raw: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(raw);
  return match ? (match[2] ?? match[3] ?? match[4] ?? '') : null;
}
