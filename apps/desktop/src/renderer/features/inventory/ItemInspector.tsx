import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { StoragePageRow } from '@cslytics/engine';
import { Badge, Button, Caption, Empty, Field, IconButton, Select, Thumbnail } from '../../components/ui.js';
import { Tip } from '../../components/Tip.js';
import { Icon, type IconName } from '../../components/Icon.js';
import { useWorkRefresh } from '../work/WorkIndicator.js';
import { formatFloat, wearTier } from '../../lib/format.js';
import { buyerPaysFor, steamFeeMinimumCents } from '@cslytics/ports';
import { feeTermsNow, walletMinimumOf } from '../../lib/wallet-minimums.js';
import { COMMAND_KIND, formatDate, locationLabel, lockLabel, parseMoney, plural } from '../../lib/labels.js';
import { itemIsBusy } from '../work/work-busy.js';
import { submitCommand, type CommandKind } from './commands.js';
import type { StagedItem } from './list-intent.js';
import { InspectorBusy, InspectorHero, InspectorKind, InspectorWear } from '../../components/InspectorParts.js';
import { InspectorAccessories } from '../../components/AccessoryStrip.js';
import { OrderBookLine } from '../../components/OrderBookLine.js';
import { InspectorMarket } from '../../components/InspectorMarket.js';
import { ListingMark, ListingMarks } from '../../components/ListingMark.js';
import { bookKey, useOrderBooks } from '../../lib/order-books.js';
import { useCslytics } from '../../lib/cslytics.js';
import { FEATURE_STEAM_MARKET, lockReason } from '../../../shared/command-access.js';
import { VENUE_ID, VENUE_LABEL } from '../../lib/marketplaces.js';
import { repriceBlocked, stageListing, type StagedListing } from '../listings/listing-actions.js';
import { Money, type NamedListing } from '../listings/listing-parts.js';
import { listingsOf, useHoldingListings } from './holding-listings.js';
import { ROSTER_PAGE, RosterMore } from '../../components/RosterMore.js';
import { UnitFill, UnitName } from './UnitParts.js';
import { ItemMoreDetails } from './ItemMoreDetails.js';
import { isStorageUnit, itemName, unitOfItem } from './storage-unit.js';
import { DISPLAY_ONLY_CAPTION, isDisplayOnly } from './display-only.js';
import { TransferDetail, askSteamForTransfer, type TransferAsked, type TransferMemberInput } from './TransferDetail.js';
import { StoreDetail } from './StoreDetail.js';
import {
  ACTION_ORDER,
  GROUP_KINDS,
  actionContext,
  GROUP_ORDER,
  allowedActions,
  groupsFor,
  intersect,
  listedVenues,
  lockOf,
  type ActionGroup,
  type ActionKind,
  type CsfloatState
} from './item-actions.js';
import { selectedRows, selectionKey, selectionQuantity, type InventorySelection } from './selection.js';
import type { NamedItem } from './InventoryTiles.js';
import type { Message } from '../../components/ui.js';
import { extensions } from '../../lib/extensions.js';


/**
 * What each group is called, and what the button that finally does it says.
 *
 * The two names never contain one another, so "Store" and "Store 3 items" are separate controls
 * to a screen reader and to a test driving by role and name.
 */
const GROUP_META: Readonly<Record<ActionGroup, { label: string; icon: IconName; submit: (count: number) => string; tab?: (count: number) => string }>> = {
  // The verb's tab names what choosing it does: the selection joins the listing workspace, which
  // is where the sale is priced and sent. `label` is the verb wherever a count is not to hand.
  LIST: { label: 'Stage listing', icon: 'tag', submit: (count) => `List ${plural(count, 'item')}`, tab: (count) => (count === 1 ? 'Stage listing' : 'Stage listings') },
  STORE: { label: 'Store', icon: 'archive', submit: (count) => `Store ${plural(count, 'item')}` },
  TRANSFER: { label: 'Transfer', icon: 'send', submit: (count) => `Transfer ${plural(count, 'item')}` },
  RETRIEVE: { label: 'Retrieve', icon: 'download', submit: (count) => `Retrieve ${plural(count, 'item')}` },
  REPRICE: { label: 'Reprice', icon: 'pencil', submit: (count) => `Reprice ${plural(count, 'item')}` },
  DELIST_TO_STORE: { label: 'Delist to storage', icon: 'undo', submit: (count) => `Delist ${plural(count, 'item')} to storage` }
};

/**
 * The item beside the list or the grid, and only the actions that can actually be taken on it.
 *
 * An aside rather than a modal: the user keeps clicking items while it is open, and a modal would
 * fight the selection model it is meant to explain. The selected item's image is a preview the
 * user can expand to fill the aside or collapse beside the name; the choice is remembered.
 *
 * **A multi-selection lists every item it holds.** It used to show whichever one was clicked last,
 * which quietly answered a different question — "what is this item" instead of "what did I just
 * select" — and gave no way to check the other nine before acting on all ten. Each row opens for
 * inspection in place, the one last clicked opens first, and an X on the card drops that handle
 * from the selection without clearing the rest.
 *
 * **The verb comes before its details.** The panel asks *List, Store, Transfer* first and only
 * then asks for a price, a unit or an account. Rendering every allowed action with its own inputs
 * at once put three or four half-filled forms on a 320px column and made the venue — the rarest
 * decision of the lot — look like a second verb. Choosing a group opens exactly one detail panel;
 * choosing **Stage listing** stages the selection in the [listing workspace](../../components/ListingWorkspace.tsx),
 * because listing is the one action whose details differ per item. That dock belongs to the shell
 * rather than to this panel: it has to outlive the selection it was staged from, since submitting
 * a row is what takes that row out of the selection, and staging adds to what is already there.
 *
 * Two rules run through the whole thing. **The engine is the gate** — hiding a button never
 * replaces a refusal, so whatever the engine says comes back verbatim in the notice. And **a
 * multi-selection offers only the intersection**, because the engine rejects a batch atomically:
 * a button that would fail the whole batch over one item is a trap, so the action is withheld,
 * each roster card says what its own item could do on its own, and can drop it from the selection.
 * Store is the one exception (`PARTIAL_GROUPS`): it is offered when some of the selection can be
 * stored, and its panel ([StoreDetail](./StoreDetail.tsx)) sends only those and says what it leaves out.
 *
 * **A listed item is also a listing.** Its tile and its row carry a tag with the venue's mark in
 * it (`ListingMark`), and the panel reads the listing itself from the Listings read
 * (`useHoldingListings`): where it is, at what, and a way to it on the Listings page. *Reprice*
 * stages that listing in the shell's reprice workspace, the dock the Listings page's pencil stages
 * into (`stageListing`), so a new price is read through the venue's fees and sent the same way
 * from either page.
 */
export function ItemInspector({ accountIds, accounts, units, selection, subject, busyKeys, onMessage, destinations, onDestinations, price, onPrice, onSubmitted, onStage, onReprice, onOpenListing, onDeselect, onUnitRenamed, onOpenItem, onShowUnit }: {
  accountIds: readonly string[];
  accounts: ReadonlyArray<{ id: string; name: string; steamId64?: string | null | undefined; currency?: number | null | undefined }>;
  units: readonly StoragePageRow[];
  selection: InventorySelection;
  subject: NamedItem | null;
  busyKeys: ReadonlySet<string>;
  onMessage: (message: Message | null) => void;
  destinations: Record<string, string>;
  onDestinations: (next: Record<string, string>) => void;
  price: string;
  onPrice: (next: string) => void;
  onSubmitted?: (() => void) | undefined;
  /** Stage this selection for listing. The workspace itself belongs to the view, not to this panel. */
  onStage: (staged: readonly StagedItem[]) => void;
  /** Stage these listings for a new price, in the workspace the Listings page reprices from. */
  onReprice?: ((staged: readonly StagedListing[]) => void) | undefined;
  /** Opens the Listings page on this listing. */
  onOpenListing?: ((listing: NamedListing) => void) | undefined;
  /** Drop one handle from a multi-selection without clearing the rest. */
  onDeselect?: ((key: string) => void) | undefined;
  /** Opens the item page for the selected item's market name. */
  onOpenItem?: ((name: string) => void) | undefined;
  /** A rename of the selected storage unit has settled, so `units` should be read again. */
  onUnitRenamed?: (() => void) | undefined;
  /** Narrows the view to what the selected storage unit holds, as picking it in the filter bar does. */
  onShowUnit?: ((unit: StoragePageRow) => void) | undefined;
}): React.JSX.Element {
  const [submitting, setSubmitting] = useState<ActionKind | null>(null);
  const [eligibility, setEligibility] = useState<Record<string, CsfloatState>>({});
  const [csfloatConnected, setCsfloatConnected] = useState(false);
  /** The venue's own reason a new listing would be refused, when there is one (a suspension). */
  const [csfloatRestricted, setCsfloatRestricted] = useState<string | null>(null);
  const [destinationAccount, setDestinationAccount] = useState('');
  const [group, setGroup] = useState<ActionGroup | null>(null);
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [rosterShown, setRosterShown] = useState(ROSTER_PAGE);
  const lastSubject = useRef<string | null>(null);
  const transferAsked = useRef<TransferAsked>(null);
  const refreshWork = useWorkRefresh();
  const panelId = useId();

  const rows = useMemo(() => {
    const chosen = selectedRows(selection) as NamedItem[];
    if (chosen.length > 0) return chosen;
    return subject ? [subject] : [];
  }, [selection, subject]);
  // One item fills the panel. Several are listed, and `subject` decides only which row opens
  // first — actions run on the whole selection either way, so opening a copy to read its float
  // never drops a batch that is already ticked.
  const single = rows.length === 1 ? rows[0]! : null;
  const subjectKey = subject ? selectionKey(subject) : null;
  if (lastSubject.current !== subjectKey) {
    // The tile just clicked opens in the roster. After that the roster owns which row is open, so
    // a row clicked shut stays shut until another tile is clicked.
    lastSubject.current = subjectKey;
    setOpenRow(subjectKey);
  }
  // A roster that has emptied or come down to one item starts again from its first page, so the
  // next Select all draws one page however far down the last roster was read.
  if (rows.length <= 1 && rosterShown !== ROSTER_PAGE) setRosterShown(ROSTER_PAGE);
  const count = selectionQuantity(selection) || rows.length;
  const frozen = Boolean(selection.manifest);
  // The Steam order book for the roster row open, read live while it is on screen and for no other
  // row: a selection of hundreds costs the market nothing until a row opens. One item alone reads
  // its own in `InspectorMarket`. Asked with the account, so a wallet the anonymous book is not
  // priced for sees its own.
  const shownRow = single ? null : rows.find((row) => selectionKey(row) === openRow) ?? null;
  const bookAccount = shownRow?.accountId ?? null;
  const bookName = shownRow?.marketHashName ?? null;
  // Behind the CSlytics sign-in (pricing behind sign-in plan §7.6): while it is locked, or not yet
  // known, no book is asked for, so main is never sent the read it would refuse.
  const cslytics = useCslytics();
  const bookLocked = cslytics === null || lockReason(cslytics, FEATURE_STEAM_MARKET) !== null;
  const bookKeys = useMemo(() => (!bookLocked && bookAccount !== null && bookName !== null ? [{ accountId: bookAccount, name: bookName }] : []), [bookLocked, bookAccount, bookName]);
  const books = useOrderBooks(bookKeys, true);

  // The listings of whatever in the selection says it is listed, read as the Listings page reads
  // them, so Reprice stages the very rows that page's pencil would.
  const holdingListings = useHoldingListings(rows);
  /** Every listing of the selection a reprice can change, staged as the Listings page stages one. */
  const repriceable = useMemo(
    () => rows.flatMap((row) => listingsOf(holdingListings, row)).filter((listing) => repriceBlocked(listing) === null),
    [rows, holdingListings]
  );
  // Reprice pressed before the listings had been read stages them the moment they are, unless the
  // selection changed first: a press is about what was selected when it was made.
  const repriceWaiting = useRef(false);
  useEffect(() => { repriceWaiting.current = false; }, [rows]);
  useEffect(() => {
    if (!repriceWaiting.current || holdingListings.byHolding === null) return;
    repriceWaiting.current = false;
    if (repriceable.length > 0) onReprice?.(repriceable.map(stageListing));
  }, [holdingListings.byHolding, repriceable, onReprice]);

  // Whether the venue is connected at all, which is a different question from whether this item is
  // eligible on it. A disconnected venue hides the action; an unchecked item explains itself.
  const scope = accountIds.join('\0');
  useEffect(() => {
    const ids = scope.split('\0').filter(Boolean);
    if (ids.length === 0) return undefined;
    let live = true;
    void Promise.all(ids.map((accountId) => window.trading
      .invoke({ type: 'marketplace.status', accountId, venue: 'csfloat' })
      .catch(() => null)))
      .then((answers) => {
        // Connected on *every* account in scope, because the action is offered for all of them at
        // once: one connected account in a two-account window is not a venue this batch can use.
        if (!live) return;
        setCsfloatConnected(answers.length > 0 && answers.every((answer) => (answer as { status?: string } | null)?.status === 'CONNECTED'));
        // One suspended account in scope refuses the batch, the way one disconnected one does.
        const restriction = answers
          .map((answer) => (answer as { restriction?: { until: string; state: string } | null } | null)?.restriction ?? null)
          .find((row) => row !== null && row.state !== 'ended');
        setCsfloatRestricted(restriction ? `suspended on CSFloat until ${formatDate(restriction.until)}` : null);
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, [scope]);

  /**
   * A select with a single option is a question with one answer, so a lone unit is preselected.
   *
   * This is an effect and not a write during render. The destination lives in the view above, and
   * updating a parent while rendering a child is an error React answers by tearing the window
   * down — which is exactly what it did once the pickers were built on every render rather than
   * only inside the action that needed them.
   */
  const soleUnits = useMemo(() => {
    const picked: Record<string, string> = {};
    for (const accountId of new Set(rows.map((row) => row.accountId))) {
      const available = units.filter((unit) => unit.accountId === accountId);
      if (available.length === 1) picked[accountId] = available[0]!.casketId;
    }
    return picked;
  }, [rows, units]);
  const soleKey = JSON.stringify(soleUnits);
  useEffect(() => {
    const picked = JSON.parse(soleKey) as Record<string, string>;
    const missing = Object.entries(picked).filter(([accountId, casketId]) => destinations[accountId] !== casketId);
    if (missing.length > 0) onDestinations({ ...destinations, ...Object.fromEntries(missing) });
  }, [soleKey, destinations, onDestinations]);

  // Eligibility for the items actually on screen, asked of each one's own account by local id.
  // Capped at the read's own ceiling. A display item is never asked about: no venue will take one,
  // so the answer could only cost a read.
  const asked = useMemo(() => {
    const byAccount: Record<string, string[]> = {};
    for (const row of rows) {
      if (isDisplayOnly(row)) continue;
      const wanted = (byAccount[row.accountId] ??= []);
      if (wanted.length < 100) wanted.push(row.localId);
    }
    return JSON.stringify(byAccount);
  }, [rows]);
  useEffect(() => {
    const byAccount = JSON.parse(asked) as Record<string, string[]>;
    let live = true;
    for (const [accountId, localIds] of Object.entries(byAccount)) {
      if (localIds.length === 0) continue;
      void window.trading.invoke({ type: 'csfloat.eligibility', accountId, localIds })
        .then((answer) => {
          if (!live || !Array.isArray(answer)) return;
          const next: Record<string, CsfloatState> = {};
          for (const entry of answer as Array<{ localId: string; state: CsfloatState }>) next[entry.localId] = entry.state;
          setEligibility((current) => ({ ...current, ...next }));
        })
        .catch(() => undefined);
    }
    return () => { live = false; };
  }, [asked]);

  if (rows.length === 0) {
    // A frozen selection has no rows in the window: the engine holds its members. It is still a
    // selection, and this panel is where its count is read.
    return <aside className="inspector" aria-label="Item inspector">
      {frozen ? (
        <>
          <div className="inspector-hero">
            <span className="panel-icon"><Icon name="list-checks" size={18} /></span>
            <div className="inspector-hero-text">
              <div className="inspector-name">{plural(count, 'item')} selected</div>
            </div>
          </div>
          <div className="inspector-where">
            <Caption icon="lock">This selection is frozen: a later inventory change will not add to it.</Caption>
          </div>
        </>
      ) : <Empty icon="package" title="No item selected" />}
    </aside>;
  }

  const context = actionContext({ scope: accountIds, window: accounts, csfloatConnected, csfloatRestricted, csfloatEligibility: eligibility });
  const now = new Date();
  // A storage unit goes by its own name in the roster and in what blocks an action, the way it
  // does in the list and the grid.
  const verdicts = rows.map((row) => ({
    row: { ...row, name: itemName(row, units) },
    verdict: allowedActions(row, context, now)
  }));
  const combined = intersect(verdicts);
  const groups = groupsFor(verdicts);
  // The roster draws a page at a time (`ROSTER_PAGE`), and always reaches the card that is open.
  const openIndex = openRow === null ? -1 : verdicts.findIndex(({ row }) => selectionKey(row) === openRow);
  const rosterDrawn = Math.min(verdicts.length, Math.max(rosterShown, openIndex + 1));
  // A group the selection no longer offers falls away rather than lingering as a chosen tab over
  // an empty panel: clicking another tile is how a person changes their mind about the verb too.
  const chosen = group && groups.allowed.includes(group) ? group : null;
  const busy = rows.some((row) => itemIsBusy(busyKeys, row));
  const priceCents = parseMoney(price);
  // The wallet the selection lists from, when its accounts share one; `null` until a read names it.
  const wallets = new Set(rows.map((row) => accounts.find((account) => account.id === row.accountId)?.currency ?? null));
  const wallet = wallets.size === 1 ? [...wallets][0]! : null;
  const accountsWithUnits = [...new Set(rows.map((row) => row.accountId))];
  const unitsFor = (accountId: string): StoragePageRow[] => units.filter((unit) => unit.accountId === accountId);
  const otherAccounts = accounts.filter((account) => !rows.some((row) => row.accountId === account.id));
  const transferMembers: TransferMemberInput[] = rows.map((row) => ({ accountId: row.accountId, localId: row.localId, casketId: row.casketId }));
  // Listing prices item by item, so it needs the rows themselves. A frozen selection has none to
  // give: the engine holds those members and takes one price for the whole manifest.
  const workspaceAvailable = !frozen;

  function choose(next: ActionGroup): void {
    setGroup(next);
    onMessage(null);
    if (next === 'LIST' && workspaceAvailable && !busy) onStage(verdicts);
    if (next === 'REPRICE' && workspaceAvailable && !busy) stageReprice();
  }

  /** The selection's listings into the reprice workspace, or as soon as they have been read. */
  function stageReprice(): void {
    if (holdingListings.byHolding === null) { repriceWaiting.current = true; return; }
    if (repriceable.length > 0) onReprice?.(repriceable.map(stageListing));
  }

  async function run(kind: ActionKind): Promise<void> {
    setSubmitting(kind);
    onMessage(null);
    try {
      // A CSFloat listing is never sent from here: it is staged in the listing workspace, which
      // prices it per row and shows the refusal against that row (see `detailFor('LIST')`).
      if (kind === 'CSFLOAT_LIST') throw new Error('List on CSFloat from the listing workspace');
      if (kind === 'TRANSFER') {
        // An ask older than its reuse window is renewed first, so admission judges reads as recent
        // as the ones the panel showed as ready.
        await askSteamForTransfer(destinationAccount, [...new Set(transferMembers.map((member) => member.accountId))], transferAsked);
        await window.trading.invoke({
          type: 'transfer.submit',
          commandId: crypto.randomUUID(),
          destinationAccountId: destinationAccount,
          members: transferMembers
        });
      } else {
        const chosenSelection: InventorySelection = selection.manifest || Object.keys(selection.rows).length > 0
          ? selection
          : { rows: Object.fromEntries(rows.map((row) => [`${row.accountId}:${row.rowKey}`, { row, quantity: 1 }])) };
        await submitCommand(kind as CommandKind, chosenSelection, { destinations, priceCents });
      }
      // Work appears out of nothing here, and a command raises no observation notice. Without
      // this nudge the indicator would not read again until something unrelated woke it.
      refreshWork();
      const verb = COMMAND_KIND[kind]?.progressive ?? GROUP_META[groupOf(kind)].label;
      onMessage({
        tone: 'success',
        title: `${verb} ${plural(count, 'item')}`,
        detail: 'Submitted. Each step is confirmed by a later observation, and progress is shown in the work panel.'
      });
      setGroup(null);
      onSubmitted?.();
    } catch (error) {
      // The engine's own words, verbatim. A paraphrase here is a second, wrong explanation of a
      // refusal the engine already stated exactly.
      onMessage({ tone: 'error', title: 'The command was not accepted', detail: error instanceof Error ? error.message : String(error) });
    } finally { setSubmitting(null); }
  }

  const lock = single ? lockOf(single, now) : null;
  // A storage unit selected as an item: its own name, which can be changed here, and how full it is.
  const selectedUnit = single ? unitOfItem(single, units) : null;
  // The item page is the item's market. A storage unit, a display item and a holding Steam reads as
  // unmarketable are sold on none, so they have no page to open.
  const hasItemPage = single !== null && !isStorageUnit(single) && !isDisplayOnly(single) && single.marketable !== 0;

  const unitFor = (row: NamedItem): string => (
    units.find((unit) => unit.accountId === row.accountId && unit.casketId === row.casketId)?.label
    ?? `unit ${row.casketId ?? ''}`
  );
  const placeOf = (row: NamedItem): string => (
    row.location === 'CASKET' ? `In ${unitFor(row)}` : locationLabel(row.location).label
  );
  const accountName = (accountId: string): string => accounts.find((account) => account.id === accountId)?.name ?? accountId;

  /** Which storage units are still unchosen, which is what withholds a Store or a Delist. */
  const unitMissing = accountsWithUnits.some((accountId) => unitsFor(accountId).length > 0 && !destinations[accountId]);

  /** The unit pickers, shared by Store and Delist to storage: both end in a casket. */
  function unitPickers(): React.JSX.Element[] {
    return accountsWithUnits.flatMap((accountId) => {
      const available = unitsFor(accountId);
      if (available.length === 0) return [];
      // The lone unit was already chosen by the effect above; here it is only stated.
      if (available.length === 1) {
        const only = available[0]!;
        return [<Caption key={accountId} icon="archive">into {only.label ?? `unit ${only.casketId}`}</Caption>];
      }
      return [(
        <Field key={accountId} label={accountsWithUnits.length > 1 ? `${accountName(accountId)} unit` : 'Storage unit'}>
          <Select label={`Destination ${accountId}`} className="input-sm" value={destinations[accountId] ?? ''} onChange={(next) => onDestinations({ ...destinations, [accountId]: next })}>
            <option value="">Choose a unit…</option>
            {available.map((unit) => <option key={unit.casketId} value={unit.casketId}>{unit.label ?? `Unit ${unit.casketId}`} · {unit.reportedCount}/1000</option>)}
          </Select>
        </Field>
      )];
    });
  }

  /**
   * The price field, shared by the frozen-selection List and by Reprice. The buyer's figure is the
   * listing's now, on the selection's wallet: Steam's minimum fee is the wallet's at the time.
   */
  const leastFee = steamFeeMinimumCents(wallet, now, walletMinimumOf(wallet));
  const priceField = (label: string): React.JSX.Element => (
    <>
      <Field label={label}>
        <input
          className="input input-sm input-money"
          aria-label={label}
          inputMode="decimal"
          value={price}
          onChange={(event) => onPrice(event.target.value)}
        />
      </Field>
      {priceCents !== null ? (
        <Caption icon="dollar-sign">
          <span title={`Steam adds its fee and the game's fee, each at least ${leastFee === 1 ? 'one cent' : `${leastFee} cents`}.`}>buyer pays about {(buyerPaysFor('steam', priceCents, feeTermsNow(wallet, now)) / 100).toFixed(2)}</span>
        </Caption>
      ) : null}
    </>
  );

  function submitButton(kind: ActionKind, blockedByInput = false): React.JSX.Element {
    return (
      <Button
        size="sm"
        variant="primary"
        icon={GROUP_META[groupOf(kind)].icon}
        disabled={busy || blockedByInput || submitting !== null}
        loading={submitting === kind}
        onClick={() => void run(kind)}
      >
        {GROUP_META[groupOf(kind)].submit(count)}
      </Button>
    );
  }

  /** How many of the selection have to be taken out of a unit first, and what that costs. */
  function chainCaption(kind: ActionKind): React.JSX.Element | null {
    const chain = combined.chains[kind];
    if (!chain) return null;
    return (
      <Caption icon="download">
        {single && single.location === 'CASKET'
          ? `Retrieve from ${units.find((unit) => unit.accountId === single.accountId && unit.casketId === single.casketId)?.label ?? 'its unit'}, then list`
          : `${chain.hops} of ${rows.length} will be retrieved first`}
        {' · '}needs {plural(chain.slotsNeeded, 'free inventory slot')}
      </Caption>
    );
  }

  function detailFor(active: ActionGroup): React.JSX.Element {
    if (active === 'LIST') {
      if (!workspaceAvailable) {
        // Per-row pricing over members only the engine holds is not possible, and pretending
        // otherwise would price a manifest by a set of rows that is not the manifest.
        return (
          <>
            <Caption icon="lock">A frozen selection lists at one price: the engine holds its members, so there is no row here to price on its own.</Caption>
            {priceField('Seller receives')}
            {chainCaption('LIST')}
            {submitButton('LIST', priceCents === null)}
          </>
        );
      }
      // The workspace is already open and says the rest on its rows: the price, the marketplaces
      // each item can reach. What stays here is what the press costs before any listing is made.
      return (
        <>
          {chainCaption('LIST')}
          <Button size="sm" variant="primary" icon="tag" disabled={busy} onClick={() => onStage(verdicts)}>
            Open the listing workspace
          </Button>
        </>
      );
    }

    if (active === 'STORE') {
      return (
        <StoreDetail
          selection={selection}
          verdicts={verdicts}
          destinations={destinations}
          unitPickers={unitPickers()}
          unitMissing={unitMissing}
          accountName={accountName}
          busy={busy}
          onSent={(stored) => {
            // Work appears out of nothing here, and a command raises no observation notice.
            refreshWork();
            onMessage({
              tone: 'success',
              title: `Storing ${plural(stored, 'item')}`,
              detail: 'Submitted. Each item is confirmed by a later observation, and progress is shown in the work panel.'
            });
            setGroup(null);
            onSubmitted?.();
          }}
          onFailed={(reason) => onMessage({ tone: 'error', title: 'The command was not accepted', detail: reason })}
        />
      );
    }

    if (active === 'DELIST_TO_STORE') {
      return <>
        {unitPickers()}
        {chainCaption(active)}
        {submitButton(active, unitMissing)}
      </>;
    }

    if (active === 'TRANSFER') {
      return (
        <TransferDetail
          accounts={otherAccounts}
          destination={destinationAccount}
          onDestination={setDestinationAccount}
          members={transferMembers}
          asked={transferAsked}
          accountName={accountName}
          submit={(blocked) => submitButton('TRANSFER', blocked)}
        />
      );
    }

    if (active === 'REPRICE') {
      if (!workspaceAvailable) {
        // A frozen selection has no listings here to stage: the engine holds its members.
        return <>
          {priceField('New price, seller receives')}
          <Caption icon="info">The listing is removed and a new one created at the new price. Both steps are observed.</Caption>
          {submitButton('REPRICE', priceCents === null)}
        </>;
      }
      if (holdingListings.byHolding === null) {
        return <Caption icon={holdingListings.failed ? 'info' : 'loader'}>{holdingListings.failed ? `The listing could not be read: ${holdingListings.reason ?? 'no answer'}. Reprice it from the Listings page.` : 'Reading the listing…'}</Caption>;
      }
      const found = rows.flatMap((row) => listingsOf(holdingListings, row));
      const held = found.filter((listing) => repriceBlocked(listing) !== null);
      const unread = rows.filter((row) => listedVenues(row).length > 0 && listingsOf(holdingListings, row).length === 0).length;
      // The listings are in the workspace, which is open; only what could not be staged is said here.
      return <>
        {repriceable.length === 0 ? <Caption icon="info">Nothing here can be repriced from this app.</Caption> : null}
        {held.length > 0 ? <Caption icon="info">{plural(held.length, 'listing')} cannot be repriced: {repriceBlocked(held[0]!)}.</Caption> : null}
        {unread > 0 ? <Caption icon="info">{plural(unread, 'item')} {unread === 1 ? 'is' : 'are'} not on the Listings page yet. The next market walk finds {unread === 1 ? 'it' : 'them'}.</Caption> : null}
        <div className="inspector-action">
          <Button size="sm" variant="primary" icon="pencil" disabled={busy || repriceable.length === 0} onClick={stageReprice}>
            Open the listing workspace
          </Button>
          {single ? <GoToListing listings={listingsOf(holdingListings, single)} onOpen={onOpenListing} /> : null}
        </div>
      </>;
    }

    return <>
      <Caption icon="download">Needs {plural(rows.length, 'free inventory slot')}.</Caption>
      {submitButton('RETRIEVE')}
    </>;
  }

  return <aside className="inspector" aria-label="Item inspector">
    {single ? (
      <InspectorHero
        name={single.name}
        imageUrl={single.imageUrl}
        rarity={single.rarity}
        collection={single.collection}
        account={accountIds.length > 1 ? accountName(single.accountId) : undefined}
        heading={selectedUnit ? <UnitName key={`${selectedUnit.accountId}:${selectedUnit.casketId}`} unit={selectedUnit} onSettled={() => onUnitRenamed?.()} /> : undefined}
        // What is applied comes on the row, as main attached it to the page.
        beneath={<InspectorAccessories accessories={single.accessories} value={single.appliedValue} onOpen={onOpenItem} />}
      />
    ) : (
      <div className="inspector-hero">
        <span className="panel-icon"><Icon name="list-checks" size={18} /></span>
        <div className="inspector-hero-text">
          <div className="inspector-name">{plural(count, 'item')} selected</div>
          <div className="inspector-meta quiet">{breakdown(rows, now)}</div>
        </div>
      </div>
    )}

    {/* Actions first, and the verb before its details.
        "What can I do with this" is the question the panel exists to answer, and with a long
        selection listed underneath, an answer you have to scroll to find is not an answer. The
        intersection rule is unchanged: the engine accepts or refuses a batch atomically, so an
        action one item blocks is withheld for all of them. */}
    {/* The market the item is priced against, read live while it is shown: bid, mid and ask in
        the book's currency, the account's own read when its wallet is in another (plan D17), and,
        for an item with a float, its float price on CSFloat's curve. The listing inspector draws
        the same block for the item behind a listing. */}
    {single && single.marketHashName ? (
      <InspectorMarket
        accountId={single.accountId}
        marketHashName={single.marketHashName}
        paintWear={single.paintWear}
        onOpenItem={hasItemPage ? onOpenItem : undefined}
      />
    ) : null}
    <div className="inspector-actions">
      {selectedUnit && onShowUnit ? (
        <Button size="sm" icon="search" data-testid="show-unit-items" onClick={() => onShowUnit(selectedUnit)}>
          Show items in storage unit
        </Button>
      ) : null}
      {groups.allowed.length === 0 ? (
        <Caption icon="info">
          {single && isStorageUnit(single)
            ? 'A storage unit cannot be listed, stored or transferred.'
            : rows.every((row) => isDisplayOnly(row))
              ? DISPLAY_ONLY_CAPTION
              : 'Nothing can be done to this selection as a whole.'}
        </Caption>
      ) : (
        <>
          <div className="action-choices" role="tablist" aria-label="What to do with this selection">
            {GROUP_ORDER.filter((option) => groups.allowed.includes(option)).map((option) => (
              <button
                key={option}
                type="button"
                role="tab"
                id={`${panelId}-${option}`}
                className="action-choice"
                aria-selected={chosen === option}
                data-selected={chosen === option}
                aria-controls={chosen === option ? `${panelId}-detail` : undefined}
                onClick={() => choose(option)}
              >
                <Icon name={GROUP_META[option].icon} size={15} />
                <span>{GROUP_META[option].tab?.(count) ?? GROUP_META[option].label}</span>
              </button>
            ))}
          </div>
          {chosen ? (
            <div className="action-detail" role="tabpanel" id={`${panelId}-detail`} aria-labelledby={`${panelId}-${chosen}`}>
              {detailFor(chosen)}
            </div>
          ) : null}
        </>
      )}

      {/* For one item, one quiet caption per withheld action says why. A selection of many does
          not list them: every action one item withholds from the rest, named item by item, buried
          the answer that matters, which is what can be done to the selection as a whole. */}
      {single ? GROUP_ORDER.filter((option) => groups.blockers[option]).map((option) => {
        const blocker = groups.blockers[option]!;
        return (
          <Caption key={option} icon="info">
            {GROUP_META[option].label} unavailable: {plural(blocker.count, 'item')} {blocker.count === 1 ? 'is' : 'are'} {blocker.reason}
            {' ('}<em>{blocker.first}</em>{blocker.count > 1 ? ` and ${blocker.count - 1} more` : ''}{')'}
          </Caption>
        );
      }) : null}

      {single && !combined.allowed.includes('CSFLOAT_LIST') && csfloatConnected && eligibility[single.localId] === 'unknown' ? (
        <Caption icon="info">Refresh eligibility on the CSFloat tab to see whether this item can be listed there.</Caption>
      ) : null}
      {extensions.selectionActions?.({ rows, accountIds })}
    </div>

    {/* True of the selection as a whole rather than of any one item in it: a chip each, the
        sentence in its tip. */}
    {frozen || busy ? (
      <div className="toolbar inspector-state">
        {frozen ? (
          <Tip content="This selection is frozen: a later inventory change will not add to it.">
            <Badge tone="quiet" icon="lock">Frozen</Badge>
          </Tip>
        ) : null}
        {busy ? <InspectorBusy several={!single} /> : null}
      </div>
    ) : null}

    {single ? (
      <>
        <InspectorWear paintWear={single.paintWear} paintSeed={single.paintSeed} range={single} />
        <div className="inspector-where">
          <span className="inline">
            <Icon name={locationLabel(single.location).icon ?? 'package'} size={13} />
            {placeOf(single)}
          </span>
          {/* Listed is said beside the place, never as one: the item is still in the inventory.
              The venue's tag and the price are the whole line; the words are in its tip. */}
          {listingsOf(holdingListings, single).map((listing) => (
            <span className="inline inspector-listed" key={`${listing.venue}:${listing.listingId}`} data-testid="inspector-listed">
              <Tip content={`Listed on ${VENUE_LABEL[listing.venue]}: what the buyer pays.`}>
                <ListingMark venue={VENUE_ID[listing.venue]} size={14} />
                <Money cents={listing.buyerPriceCents} currency={listing.currency} />
              </Tip>
              {listing.awaitingConfirmation === 1 ? (
                <Tip content="Waiting for you to confirm in the Steam Mobile app. Until then it is not on the market.">
                  <Icon name="smartphone" size={12} />
                </Tip>
              ) : null}
              {onOpenListing ? (
                <IconButton icon="arrow-up-right" size="sm" label={`Go to the ${VENUE_LABEL[listing.venue]} listing`} onClick={() => onOpenListing(listing)} />
              ) : null}
            </span>
          ))}
          {holdingListings.byHolding === null && listedVenues(single).length > 0 ? (
            <span className="inline inspector-listed"><ListingMarks venues={listedVenues(single)} size={14} /></span>
          ) : null}
          {lock ? <Caption icon="lock" tone="warn">{lockLabel(lock.kind, lock.until)}</Caption> : null}
          {selectedUnit ? <UnitFill unit={selectedUnit} /> : null}
        </div>
        {extensions.inspectorPanels?.({ kind: 'item', row: single })}
        <ItemMoreDetails row={single} accounts={accounts} units={units} />
      </>
    ) : (
      /* Every selected item, not a sample of one. A row carries what tells copies apart at a
         glance — where it is, its wear, whether it is locked — and opens for the rest. The X
         drops that one handle; it is a sibling of the expand button so the markup stays valid. */
      <ul className="inspector-roster" aria-label="Selected items">
        {verdicts.slice(0, rosterDrawn).map(({ row, verdict }) => {
          const key = selectionKey(row);
          const open = openRow === key;
          const rowLock = lockOf(row, now);
          const wear = row.paintWear ?? null;
          const rowTier = wear === null ? null : wearTier(wear);
          const rowBusy = itemIsBusy(busyKeys, row);
          return (
            <li className="roster-item" key={key} data-open={open}>
              <div className="roster-head">
                <button
                  type="button"
                  className="roster-row"
                  aria-expanded={open}
                  onClick={() => setOpenRow(open ? null : key)}
                >
                  <Thumbnail url={row.imageUrl} name={row.name} size={34} />
                  <span className="roster-text">
                    <span className="roster-name">{row.name}</span>
                    <span className="roster-meta quiet">
                      <Icon name={locationLabel(row.location).icon ?? 'package'} size={11} />
                      {placeOf(row)}
                      {rowTier ? ` · ${rowTier.label}` : ''}
                      {wear !== null ? <> · <span className="num">{formatFloat(wear)}</span></> : null}
                      <ListingMarks venues={listedVenues(row)} size={12} />
                    </span>
                  </span>
                  {rowBusy ? <Icon name="hourglass" size={12} className="roster-mark" /> : null}
                  {rowLock ? <Icon name="lock" size={12} className="roster-mark" /> : null}
                  <Icon name={open ? 'chevron-up' : 'chevron-down'} size={13} className="roster-chevron" />
                </button>
                {frozen || !onDeselect ? null : (
                  <button
                    type="button"
                    className="roster-remove"
                    aria-label={`Remove ${row.name} from selection`}
                    title={`Remove ${row.name} from selection`}
                    onClick={() => {
                      if (openRow === key) setOpenRow(null);
                      onDeselect(key);
                    }}
                  >
                    <Icon name="x" size={12} />
                  </button>
                )}
              </div>
              {open ? (
                <div className="roster-detail">
                  <Thumbnail url={row.imageUrl} name={row.name} size={84} />
                  <div className="roster-detail-text">
                    <InspectorKind rarity={row.rarity} collection={row.collection} />
                    {accountIds.length > 1 ? <div className="inspector-meta quiet">{accountName(row.accountId)}</div> : null}
                    <InspectorWear paintWear={wear} paintSeed={row.paintSeed} range={row} />
                    <InspectorAccessories accessories={row.accessories} value={row.appliedValue} onOpen={onOpenItem} />
                    {row.marketHashName && !bookLocked ? <OrderBookLine quote={books.get(bookKey(row.accountId, row.marketHashName))} /> : null}
                    {rowLock ? <Caption icon="lock" tone="warn">{lockLabel(rowLock.kind, rowLock.until)}</Caption> : null}
                    {/* What this one allows, which is not always what the batch allows: it is how
                        a person finds the item that is holding an action back. */}
                    <Caption icon="info">
                      {verdict.allowed.length > 0
                        ? `On its own: ${ACTION_ORDER.filter((kind) => verdict.allowed.includes(kind)).map((kind) => GROUP_META[groupOf(kind)].label).filter((label, index, all) => all.indexOf(label) === index).join(', ')}`
                        : 'Nothing can be done to this item on its own.'}
                    </Caption>
                  </div>
                  <ItemMoreDetails row={row} accounts={accounts} units={units} />
                </div>
              ) : null}
            </li>
          );
        })}
        {rosterDrawn < verdicts.length ? (
          <RosterMore key={rosterDrawn} shown={rosterDrawn} total={verdicts.length} onMore={() => setRosterShown(rosterDrawn + ROSTER_PAGE)} />
        ) : null}
      </ul>
    )}
  </aside>;
}

/**
 * The way from an item to its listing on the Listings page: one button for one listing, one per
 * marketplace, named by it, for an item listed on both.
 */
function GoToListing({ listings, onOpen }: {
  listings: readonly NamedListing[];
  onOpen?: ((listing: NamedListing) => void) | undefined;
}): React.JSX.Element | null {
  if (!onOpen || listings.length === 0) return null;
  return <>
    {listings.map((listing) => (
      <Button key={`${listing.venue}:${listing.listingId}`} size="sm" icon="layers" data-testid="go-to-listing" onClick={() => onOpen(listing)}>
        {listings.length === 1 ? 'Go to listing' : `Go to ${VENUE_LABEL[listing.venue]} listing`}
      </Button>
    ))}
  </>;
}

/** The verb a kind belongs to. Only listing has more than one kind under it. */
function groupOf(kind: ActionKind): ActionGroup {
  return GROUP_ORDER.find((group) => GROUP_KINDS[group].includes(kind)) ?? 'LIST';
}

/**
 * "3 in inventory, 2 in storage, 1 listed, 1 locked", so a multi-selection says what it is made of.
 * Listed is said of items already counted in inventory: a listed item never leaves it.
 */
function breakdown(rows: readonly NamedItem[], now: Date): string {
  const parts: string[] = [];
  const at = (location: string): number => rows.filter((row) => row.location === location).length;
  const main = at('MAIN');
  const stored = at('CASKET');
  const listed = rows.filter((row) => listedVenues(row).length > 0).length;
  const locked = rows.filter((row) => lockOf(row, now) !== null).length;
  if (main) parts.push(`${main} in inventory`);
  if (stored) parts.push(`${stored} in storage`);
  if (listed) parts.push(`${listed} listed`);
  if (locked) parts.push(`${locked} locked`);
  return parts.join(', ');
}

export type { Message };
