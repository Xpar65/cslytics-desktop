import React, { useRef, useState } from 'react';
import { Badge, Button, Caption, Empty, KeyValue, StatusBadge, Thumbnail } from '../../components/ui.js';
import { Icon } from '../../components/Icon.js';
import { Tip } from '../../components/Tip.js';
import { VenueMark } from '../../components/VenueMark.js';
import { ROSTER_PAGE, RosterMore } from '../../components/RosterMore.js';
import { formatAmount } from '../../lib/money.js';
import { formatFloat, wearTier } from '../../lib/format.js';
import { UNRESOLVED_REASON, formatDateTime, formatRelative, humanize, plural } from '../../lib/labels.js';
import { InspectorBusy, InspectorHero, InspectorKind, InspectorWear } from '../../components/InspectorParts.js';
import { InspectorAccessories } from '../../components/AccessoryStrip.js';
import { InspectorMarket } from '../../components/InspectorMarket.js';
import { itemIsBusy } from '../work/work-busy.js';
import { delistBlocked, repriceBlocked, stagePlan, stageVerb, type Delisting } from './listing-actions.js';
import { DelistPrompt, Money, listingKey, listingState, listingTitle, type NamedListing } from './listing-parts.js';
import { RepriceNotes } from './RepriceParts.js';
import { VENUE_ID, VENUE_LABEL } from '../../lib/marketplaces.js';
import { extensions } from '../../lib/extensions.js';

/**
 * The listings beside the grid: what is selected, and what can be done to it.
 *
 * The same aside as the item inspector, in the same column, built from the same parts, because it
 * describes the same objects from the market's side. It is an aside and not a drawer for the same
 * reason too: the person keeps clicking tiles while it is open.
 *
 * One listing fills the panel (`OneListing`). Several are listed one card each (`ManyListings`),
 * as the item inspector lists a multi-selection, with one press that stages them all.
 */
export function ListingInspector({ rows, subject, accountName, multiAccount, busyKeys, stagedKeys, delisting, onStage, onDeselect, onOpenItem }: {
  /** The selected listings, in the order they were selected. */
  rows: readonly NamedListing[];
  /** The key of the listing last pressed: the card that opens first. */
  subject: string | null;
  accountName: (accountId: string) => string;
  multiAccount: boolean;
  /** `accountId:localId` for every item some open command names. */
  busyKeys: ReadonlySet<string>;
  /** The keys of the listings already in the listing workspace. */
  stagedKeys: ReadonlySet<string>;
  delisting: Delisting;
  /** Stage these in the listing workspace, which opens; staging one already there only opens it. */
  onStage: (rows: readonly NamedListing[]) => void;
  /** Drop one listing from a multi-selection without clearing the rest. */
  onDeselect: (key: string) => void;
  /** Opens one market name on the Items page: the listed item's, or a sticker or charm pressed on the strip. */
  onOpenItem?: ((name: string) => void) | undefined;
}): React.JSX.Element {
  if (rows.length === 0) {
    return <aside className="inspector" aria-label="Listing inspector">
      <Empty icon="tag" title="No listing selected" />
    </aside>;
  }
  if (rows.length === 1) {
    const row = rows[0]!;
    return <OneListing
      row={row}
      account={accountName(row.accountId)}
      multiAccount={multiAccount}
      busy={itemIsBusy(busyKeys, row)}
      staged={stagedKeys.has(listingKey(row))}
      delisting={delisting}
      onReprice={(chosen) => onStage([chosen])}
      onOpenItem={onOpenItem}
    />;
  }
  return <ManyListings
    rows={rows}
    subject={subject}
    accountName={accountName}
    multiAccount={multiAccount}
    busyKeys={busyKeys}
    stagedKeys={stagedKeys}
    onStage={onStage}
    onDeselect={onDeselect}
  />;
}

/**
 * One listing: what it is, what it is priced at, and the two things that can be done to it.
 *
 * **Figures and controls, no sentences.** What a state means is in its chip's tip (a listing
 * waiting on the phone says *Confirm on phone* and nothing under it), when it went up is a relative
 * time whose tip is the date, and why nothing can be pressed is a *Busy* chip. The dates, the
 * account and the identifiers someone pastes elsewhere are folded under *Show more details*, as
 * they are for an item. A figure is never printed twice.
 *
 * The buyer's price leads and names its currency. What the seller receives is the line under it:
 * present for Steam, and absent for CSFloat, which does not report it — the fold says so in words,
 * because a figure silently missing reads as a bug. The listing date follows the same rule: CSFloat
 * names one and Steam's walk does not, so a Steam listing says when it was first *seen*.
 */
function OneListing({ row, account, multiAccount, busy, staged, delisting, onReprice, onOpenItem }: {
  row: NamedListing;
  account: string;
  multiAccount: boolean;
  /** An open command already names the item behind this listing. */
  busy: boolean;
  /** Already in the listing workspace, so the verb is "show me" rather than "stage". */
  staged: boolean;
  delisting: Delisting;
  onReprice: (row: NamedListing) => void;
  /** Opens one market name on the Items page: the listed item's, or a sticker or charm pressed on the strip. */
  onOpenItem?: ((name: string) => void) | undefined;
}): React.JSX.Element {
  const name = listingTitle(row);
  const shown = listingState(row.venue, row.state);
  const phase = delisting.phase(row);
  const noReprice = repriceBlocked(row);
  const noDelist = delistBlocked(row);
  const venue = VENUE_LABEL[row.venue];
  // What the state chip would otherwise need a sentence under it to say.
  const stateTip = row.awaitingConfirmation === 1
    ? 'Waiting for you to confirm in the Steam Mobile app. Until then it is not on the market.'
    : row.holdUntil ? `Held until ${formatDateTime(row.holdUntil)}.` : null;
  const state = <StatusBadge label={shown.label} tone={shown.tone} icon={shown.icon} />;
  // How long it has been up, as far as anyone has said: the venue's own date, or the first walk that showed it.
  const age = row.createdAt
    ? { text: `listed ${formatRelative(row.createdAt)}`, tip: `Listed ${formatDateTime(row.createdAt)}.` }
    : row.firstSeenAt
      ? { text: `seen ${formatRelative(row.firstSeenAt)}`, tip: `First seen listed ${formatDateTime(row.firstSeenAt)}. ${venue} does not report when a listing was made, so this is the first walk that showed it.` }
      : null;

  return <aside className="inspector" aria-label="Listing inspector">
    <InspectorHero
      name={name}
      imageUrl={row.imageUrl}
      rarity={row.rarity}
      collection={row.collection}
      account={multiAccount ? account : undefined}
      // What is applied to the item behind the listing, when the listing names a holding this app has.
      beneath={<InspectorAccessories accessories={row.accessories} value={row.appliedValue} onOpen={onOpenItem} />}
    />

    <div className="inspector-price">
      <span className="inspector-price-line">
        <Money cents={row.buyerPriceCents} currency={row.currency} />
        <span className="caption">buyer pays</span>
      </span>
      {row.receiveCents !== null ? (
        <span className="inspector-price-line" data-size="sm">
          <Money cents={row.receiveCents} currency={row.currency} />
          <span className="caption">you receive</span>
        </span>
      ) : null}
    </div>

    <div className="toolbar inspector-state">
      {stateTip ? <Tip content={stateTip}>{state}</Tip> : state}
      <Badge tone="quiet"><VenueMark venue={VENUE_ID[row.venue]} size={12} decorative /> {venue}</Badge>
      {age ? <Tip content={age.tip}><span className="caption" data-testid="listing-age">{age.text}</span></Tip> : null}
    </div>
    <RepriceNotes row={row} />
    {row.unresolved ? <Caption icon="info">{UNRESOLVED_REASON[row.unresolved] ?? row.unresolved}</Caption> : null}

    {/* The item inspector's market block, for the item behind the listing: Steam's book for its
        name (a CSFloat listing sells under it too), its float price, and its Items page. */}
    <InspectorMarket accountId={row.accountId} marketHashName={row.hashName} paintWear={row.paintWear} onOpenItem={onOpenItem} />

    <div className="inspector-actions">
      {busy ? (
        <InspectorBusy />
      ) : phase !== 'idle' ? (
        <DelistPrompt phase={phase} name={name} onAnswer={(yes) => delisting.answer(row, yes)} />
      ) : (
        <div className="inspector-action">
          {noReprice === null ? (
            <Button size="sm" variant="primary" icon="pencil" onClick={() => onReprice(row)}>
              {staged ? 'Open the listing workspace' : 'Reprice'}
            </Button>
          ) : null}
          {noDelist === null ? <Button size="sm" variant="danger" icon="trash" onClick={() => delisting.ask(row)}>Delist</Button> : null}
        </div>
      )}
      {/* A withheld action says why, once: it is the rare listing, and a missing button reads as a fault. */}
      {noReprice !== null ? <Caption icon="info">Reprice unavailable: {noReprice}.</Caption> : null}
      {noDelist !== null ? <Caption icon="info">Delist unavailable: {noDelist}.</Caption> : null}
    </div>

    <InspectorWear paintWear={row.paintWear} paintSeed={row.paintSeed} range={row} />
    {extensions.inspectorPanels?.({ kind: 'listing', row })}

    <details className="technical">
      <summary><Icon name="chevron-right" size={13} /> Show more details</summary>
      <KeyValue
        rows={[
          row.createdAt
            ? { label: 'Listed', value: formatDateTime(row.createdAt) }
            : { label: 'First seen listed', value: row.firstSeenAt ? formatDateTime(row.firstSeenAt) : <span className="quiet">Not recorded</span> },
          ...(row.holdUntil ? [{ label: 'Held until', value: formatDateTime(row.holdUntil) }] : []),
          {
            label: 'Last observed',
            value: row.observedAt
              ? <>{formatDateTime(row.observedAt)}{row.observationComplete === 1 ? '' : <span className="quiet"> · that walk did not finish</span>}</>
              : <span className="quiet">Never</span>
          },
          { label: 'Account', value: account },
          ...(row.receiveCents === null ? [{ label: 'You receive', value: <span className="quiet">Not reported by {venue}</span> }] : []),
          { label: 'Listing id', value: row.listingId, mono: true },
          { label: 'Asset id', value: row.assetId, mono: true },
          { label: 'Local id', value: row.localId ?? '—', mono: true },
          { label: 'Identity key', value: row.matchKey || '—', mono: true },
          { label: 'Venue state', value: humanize(row.state), mono: true }
        ]}
      />
    </details>
  </aside>;
}

/**
 * Several listings: one press that stages them, and every listing selected, one card each.
 *
 * The press stages only what is not staged yet (`stagePlan`), so a selection that mixes the two
 * adds the new ones and keeps what was typed on the rest; once all of them are staged it opens the
 * workspace instead. A listing left out says why, one caption per reason. A card opens for the
 * listing's details, the one last pressed opens first, and its X drops that listing alone. A long
 * selection draws a page of cards at a time, as the item inspector's does.
 */
function ManyListings({ rows, subject, accountName, multiAccount, busyKeys, stagedKeys, onStage, onDeselect }: {
  rows: readonly NamedListing[];
  subject: string | null;
  accountName: (accountId: string) => string;
  multiAccount: boolean;
  busyKeys: ReadonlySet<string>;
  stagedKeys: ReadonlySet<string>;
  onStage: (rows: readonly NamedListing[]) => void;
  onDeselect: (key: string) => void;
}): React.JSX.Element {
  const [openRow, setOpenRow] = useState<string | null>(subject);
  const [shown, setShown] = useState(ROSTER_PAGE);
  const lastSubject = useRef(subject);
  if (lastSubject.current !== subject) {
    // The tile just pressed opens in the roster. After that the roster owns which card is open, so
    // a card clicked shut stays shut until another tile is pressed.
    lastSubject.current = subject;
    setOpenRow(subject);
  }

  const busy = (row: NamedListing): boolean => itemIsBusy(busyKeys, row);
  const plan = stagePlan(rows, (key) => stagedKeys.has(key), busy);
  const verb = stageVerb(plan);
  const openIndex = openRow === null ? -1 : rows.findIndex((row) => listingKey(row) === openRow);
  const drawn = Math.min(rows.length, Math.max(shown, openIndex + 1));

  return <aside className="inspector" aria-label="Listing inspector">
    <div className="inspector-hero">
      <span className="panel-icon"><Icon name="list-checks" size={18} /></span>
      <div className="inspector-hero-text">
        <div className="inspector-name">{plural(rows.length, 'listing')} selected</div>
        <div className="inspector-meta quiet">{breakdown(rows, stagedKeys)}</div>
      </div>
    </div>

    <div className="inspector-actions">
      {verb ? (
        <div className="inspector-action">
          <Button size="sm" variant="primary" icon="pencil" onClick={() => onStage(plan.unstaged.length > 0 ? plan.unstaged : plan.staged)}>
            {verb}
          </Button>
        </div>
      ) : null}
      {plan.busy.length > 0 ? (
        <Caption icon="hourglass">Busy: an open command already names {plan.busy.length === 1 ? 'the item behind 1 of these' : `the items behind ${plan.busy.length} of these`}.</Caption>
      ) : null}
      {plan.blocked.map(({ reason, rows: held }) => (
        <Caption key={reason} icon="info">
          Reprice unavailable: {plural(held.length, 'listing')} {held.length === 1 ? 'is' : 'are'} {reason}.
        </Caption>
      ))}
    </div>

    <ul className="inspector-roster" aria-label="Selected listings">
      {rows.slice(0, drawn).map((row) => {
        const key = listingKey(row);
        const open = openRow === key;
        const name = listingTitle(row);
        const state = listingState(row.venue, row.state);
        const wear = row.paintWear ?? null;
        const tier = wear === null ? null : wearTier(wear);
        const rowBusy = busy(row);
        const staged = stagedKeys.has(key);
        const noReprice = repriceBlocked(row);
        return (
          <li className="roster-item" key={key} data-open={open}>
            <div className="roster-head">
              <button type="button" className="roster-row" aria-expanded={open} onClick={() => setOpenRow(open ? null : key)}>
                <Thumbnail url={row.imageUrl} name={name} size={34} />
                <span className="roster-text">
                  <span className="roster-name">{name}</span>
                  <span className="roster-meta quiet">
                    <VenueMark venue={VENUE_ID[row.venue]} size={11} decorative />
                    {' '}<span className="num">{formatAmount(row.buyerPriceCents, row.currency)}</span>
                    {tier ? ` · ${tier.label}` : ''}
                    {wear !== null ? <> · <span className="num">{formatFloat(wear)}</span></> : null}
                  </span>
                </span>
                {staged ? <span className="roster-mark" title="Staged in the listing workspace"><Icon name="pencil" size={12} /></span> : null}
                {rowBusy ? <span className="roster-mark" title="Busy: an open command names its item"><Icon name="hourglass" size={12} /></span> : null}
                {row.awaitingConfirmation === 1 ? <span className="roster-mark" title="Waiting for you to confirm on your phone"><Icon name="smartphone" size={12} /></span> : null}
                <Icon name={open ? 'chevron-up' : 'chevron-down'} size={13} className="roster-chevron" />
              </button>
              <button
                type="button"
                className="roster-remove"
                aria-label={`Remove ${name} from selection`}
                title={`Remove ${name} from selection`}
                onClick={() => {
                  if (openRow === key) setOpenRow(null);
                  onDeselect(key);
                }}
              >
                <Icon name="x" size={12} />
              </button>
            </div>
            {open ? (
              <div className="roster-detail">
                <Thumbnail url={row.imageUrl} name={name} size={84} />
                <div className="roster-detail-text">
                  <InspectorKind rarity={row.rarity} collection={row.collection} />
                  {multiAccount ? <div className="inspector-meta quiet">{accountName(row.accountId)}</div> : null}
                  <div className="toolbar">
                    <StatusBadge label={state.label} tone={state.tone} icon={state.icon} />
                    <Badge tone="quiet"><VenueMark venue={VENUE_ID[row.venue]} size={12} /> {VENUE_LABEL[row.venue]}</Badge>
                  </div>
                  <span className="caption">
                    <Money cents={row.buyerPriceCents} currency={row.currency} />
                    {row.receiveCents === null ? ' buyer pays' : ` buyer pays · you receive ${formatAmount(row.receiveCents, row.currency)}`}
                  </span>
                  <InspectorWear paintWear={wear} paintSeed={row.paintSeed} range={row} />
                  {noReprice !== null ? <Caption icon="info">Reprice unavailable: this listing is {noReprice}.</Caption> : null}
                </div>
              </div>
            ) : null}
          </li>
        );
      })}
      {drawn < rows.length ? (
        <RosterMore key={drawn} shown={drawn} total={rows.length} onMore={() => setShown(drawn + ROSTER_PAGE)} />
      ) : null}
    </ul>
  </aside>;
}

/** "2 on Steam, 1 on CSFloat, 1 staged", so a multi-selection says what it is made of. */
function breakdown(rows: readonly NamedListing[], stagedKeys: ReadonlySet<string>): string {
  const parts: string[] = [];
  for (const venue of ['STEAM', 'CSFLOAT'] as const) {
    const count = rows.filter((row) => row.venue === venue).length;
    if (count) parts.push(`${count} on ${VENUE_LABEL[venue]}`);
  }
  const waiting = rows.filter((row) => row.awaitingConfirmation === 1).length;
  if (waiting) parts.push(`${waiting} awaiting confirmation`);
  const staged = rows.filter((row) => stagedKeys.has(listingKey(row))).length;
  if (staged) parts.push(`${staged} staged`);
  return parts.join(', ');
}
