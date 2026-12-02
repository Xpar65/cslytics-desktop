import { Buffer } from 'node:buffer';
import type { SteamClient } from './client-session.js';
import { parseBinaryKeyValues, type KeyValuesLeaf, type KeyValuesNode } from './in-game-store-sheet.js';

/**
 * Steam's side of an in-game purchase: the request to authorise a microtransaction, and the
 * client's answer.
 *
 * After `StorePurchaseInit` the Game Coordinator's reply carries no checkout address. Steam itself
 * sends the client `ClientMicroTxnAuthRequest` (5504), which names its own transaction id
 * (`transid`), the Game Coordinator's (`OrderID`) and the total it will charge. The approval page
 * is built from `transid`, and `ClientMicroTxnAuthorize` (5505) is sent once the page has been
 * approved (measured 2026-10-16; corpus `cs2-gc.store.purchase`).
 *
 * `steam-user` knows both message numbers and ships neither a protobuf nor an event for them, so
 * this file is the one place that touches its private handler table and its private send. Every
 * other file sees the event and the two functions below.
 */
export const EMSG_CLIENT_MICROTXN_AUTH_REQUEST = 5504;
export const EMSG_CLIENT_MICROTXN_AUTHORIZE = 5505;

/** The event a client emits for each 5504, carrying a `MicroTxnAuthRequest`. */
export const MICROTXN_AUTH_REQUEST_EVENT = 'microTxnAuthRequest';

export type MicroTxnAuthRequest = {
  /** Steam's transaction id: the approval page's address and the 5505 body. */
  transId: string;
  /** The Game Coordinator's transaction id, `txn_id` in the init reply. */
  orderId: string | null;
  /** What Steam will charge, in the wallet currency's minor units. */
  totalCents: number | null;
  /** How the body was read: `keyvalues` for a clean parse, `scan` when only the tagged leaves were found. */
  decodedBy: 'keyvalues' | 'scan';
};

type PrivateClient = SteamClient & {
  _handlerManager?: { add(msg: number, handler: (this: any, body: unknown) => void): void };
  _send?(emsg: number, body: Buffer): void;
  emit?(event: string, ...args: unknown[]): boolean;
};

/**
 * Makes this client emit `microTxnAuthRequest` for every 5504. Safe to call for every client:
 * the handler table is shared by all `steam-user` clients and drops a handler it already holds.
 * Returns false for a client without the table (a structural fake), which then never emits.
 */
export function installMicroTxnHandler(client: SteamClient): boolean {
  const manager = (client as PrivateClient)._handlerManager;
  if (!manager || typeof manager.add !== 'function') return false;
  manager.add(EMSG_CLIENT_MICROTXN_AUTH_REQUEST, microTxnAuthRequestHandler);
  return true;
}

/** Runs with the receiving client as `this`; the body is the message after its header. */
function microTxnAuthRequestHandler(this: any, body: unknown): void {
  const bytes = toBuffer(body);
  let request: MicroTxnAuthRequest | null = null;
  try {
    request = bytes ? parseMicroTxnAuthRequest(bytes) : null;
  } catch {
    request = null;
  }
  if (request && typeof this?.emit === 'function') this.emit(MICROTXN_AUTH_REQUEST_EVENT, request);
}

function toBuffer(body: unknown): Buffer | null {
  if (Buffer.isBuffer(body)) return body;
  const candidate = body as { toBuffer?: () => Buffer } | null;
  if (candidate && typeof candidate.toBuffer === 'function') return Buffer.from(candidate.toBuffer());
  if (body instanceof Uint8Array) return Buffer.from(body);
  return null;
}

/**
 * Reads a 5504 body: one byte, then binary KeyValues whose leaves include `transid`, `OrderID`
 * and `total` as 64-bit integers.
 *
 * The parse is tried after the leading byte and then from the start. When neither walks cleanly
 * the three leaves are found by their tags, because a transaction that cannot be named cannot be
 * approved or cancelled by its page, and the leaves are what the purchase needs.
 */
export function parseMicroTxnAuthRequest(body: Buffer): MicroTxnAuthRequest {
  for (const offset of [1, 0]) {
    if (body.length <= offset) continue;
    let tree: KeyValuesNode;
    try {
      tree = parseBinaryKeyValues(body.subarray(offset));
    } catch {
      continue;
    }
    const node = findNode(tree, 'transid');
    const transId = node ? leafId(node.transid) : null;
    if (node && transId) {
      return { transId, orderId: leafId(node.OrderID), totalCents: leafNumber(node.total), decodedBy: 'keyvalues' };
    }
  }
  const transId = scanUint64(body, 'transid');
  if (!transId) throw new Error('ClientMicroTxnAuthRequest named no transid');
  const total = scanUint64(body, 'total');
  return { transId, orderId: scanUint64(body, 'OrderID'), totalCents: total === null ? null : Number(total), decodedBy: 'scan' };
}

/** The first object, depth first, that holds `key` as a leaf. */
function findNode(node: KeyValuesNode, key: string): KeyValuesNode | null {
  const own = node[key];
  if (own !== undefined && typeof own !== 'object') return node;
  for (const child of Object.values(node)) {
    if (typeof child === 'object') {
      const found = findNode(child, key);
      if (found) return found;
    }
  }
  return null;
}

function leafId(leaf: KeyValuesNode | KeyValuesLeaf | undefined): string | null {
  if (typeof leaf === 'bigint' || typeof leaf === 'number') return leaf.toString();
  if (typeof leaf === 'string' && /^\d+$/.test(leaf)) return leaf;
  return null;
}

function leafNumber(leaf: KeyValuesNode | KeyValuesLeaf | undefined): number | null {
  const id = leafId(leaf);
  return id === null ? null : Number(id);
}

/** A uint64 leaf found by its tag (7), its name and the terminating NUL. */
function scanUint64(body: Buffer, key: string): string | null {
  const needle = Buffer.concat([Buffer.from([7]), Buffer.from(key, 'utf8'), Buffer.from([0])]);
  const at = body.indexOf(needle);
  if (at === -1 || at + needle.length + 8 > body.length) return null;
  return body.readBigUInt64LE(at + needle.length).toString();
}

/** The 5505 body: the transaction id as a little-endian uint64, then int32 1 (authorised). */
export function encodeMicroTxnAuthorize(transId: string): Buffer {
  const body = Buffer.alloc(12);
  body.writeBigUInt64LE(BigInt(transId), 0);
  body.writeInt32LE(1, 8);
  return body;
}

/**
 * Tells Steam the transaction was authorised. Returns false when the client cannot send it, in
 * which case the finalize that follows is what says whether the approval alone was enough.
 */
export function sendMicroTxnAuthorize(client: SteamClient, transId: string): boolean {
  const send = (client as PrivateClient)._send;
  if (typeof send !== 'function') return false;
  send.call(client, EMSG_CLIENT_MICROTXN_AUTHORIZE, encodeMicroTxnAuthorize(transId));
  return true;
}

/** Where the account holder approves one transaction. */
export function approvalUrl(transId: string): string {
  if (!/^\d+$/.test(transId)) throw new Error('A Steam transaction id is a decimal number');
  return `https://checkout.steampowered.com/checkout/approvetxn/${transId}/?returnurl=steam`;
}
