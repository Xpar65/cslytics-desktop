import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ListingsSummary, ListingSort, ListingSortDirection, ListingVenue, PageEnvelope } from '@cslytics/engine';
import { Button, IconButton, Notice, Panel, Select } from '../../components/ui.js';
import { VenueFilter, useOfferedVenue } from '../../components/VenueFilter.js';
import { useOpenWork, useWorkRefresh } from '../work/WorkIndicator.js';
import { formatRelative, plural } from '../../lib/labels.js';
import { pressKeys, type TilePress } from '../../lib/tile-press.js';
import { busyKeysFromWork } from '../work/work-busy.js';
import { SortControl, type SortOption } from '../../components/SortControl.js';
import { FilterBar } from '../../components/FilterBar.js';
import { LISTING_CHIP_KINDS, chipsToListingFilter, type FilterChip } from '../../components/filter-grammar.js';
import { InspectorSplit } from '../../components/InspectorSplit.js';
import type { Workspace } from '../../components/ListingWorkspace.js';
import { useScopedChips } from '../../components/scoped-chips.js';
import { ListingInspector } from './ListingInspector.js';
import { ListingTiles } from './ListingTiles.js';
import { stageListing, useDelisting, type StagedListing } from './listing-actions.js';
import { listingKey, listingState, type NamedListing } from './listing-parts.js';
import { VENUE_LABEL, byVenue, venueOffer, type VenueId } from '../../lib/marketplaces.js';
import type { Message } from '../../components/ui.js';

/**
 * What the book can be sorted by, and what each direction means for it in words, for the arrow's
 * label. `seen` is when this app first saw the listing, which is the one date both venues' rows carry.
 */
const SORTS: ReadonlyArray<SortOption<ListingSort>> = [
  { id: 'name', label: 'Name', asc: 'A to Z', desc: 'Z to A' },
  { id: 'price', label: 'Price', asc: 'lowest first', desc: 'highest first' },
  { id: 'float', label: 'Float', asc: 'lowest first', desc: 'highest first' },
  { id: 'seen', label: 'First seen', asc: 'oldest first', desc: 'newest first' }
];

/** The chip a listing is found by: its number, which the engine matches as a typed name. */
function focusChip(listing: NamedListing): FilterChip {
  return { kind: 'name', text: listing.listingId };
}

/**
 * The selected listings by `listingKey`, in the order they were selected. Each holds its own copy of
 * the row and the question (accounts and filters) it was last seen under.
 */
type Picked = { row: NamedListing; question: string };
type Selection = Readonly<Record<string, Picked>>;

/**
 * The most listings Select all takes. Each is a row of its own in the listing workspace, and the
 * inventory's Select all highlights no more than this either.
 */
const SELECT_CAP = 1_000;

/**
 * Every open advertisement, on every account, at every venue.
 *
 * A seller with three accounts and two venues has six books to read and one question. This is the
 * question: *what have I got listed.* The account strip above narrows it exactly as it narrows
 * inventory — all accounts, or one — and the scope is always named, because there is no ambient
 * current account (rule 8).
 *
 * The search is Inventory's filter bar, less what a listed item cannot answer: names, collections,
 * rarities, StatTrak™ and Souvenir, float, normalised float, pattern and account all narrow the
 * book exactly as they narrow inventory, and a location, storage unit or lock is never offered,
 * because a listing is at the venue by definition. A typed name also finds a listing number.
 *
 * There are no headline figures. Steam prices in each wallet's currency and CSFloat in US dollars,
 * and this app has no FX source (`cslytics-app-docs/steam/wallet.md`), so the only honest totals
 * were one card per venue and currency — which the tiles already say row by row.
 *
 * The book itself is Inventory's page again: tiles on the left built from the same tile, what is
 * selected in the same inspector column on the right, and the same divider between them. Tiles
 * select the way Inventory's do (`pressKeys`), Select all takes everything the filters leave, and
 * several listings selected are staged with one press. A tile adds the one thing a listing has that
 * an item does not — its price — and the two things that can be done about it. Changing a price
 * stages the listing in the listing workspace, the same dock Inventory lists from, because that is
 * where a figure is read through a venue's fees before anything is sent; what is sent then shows in
 * the work panel like any other work. The shell holds that workspace (`reprice`), so a staged
 * listing outlives this page the way a staged item outlives Inventory. Delisting asks first.
 *
 * The selection holds its own copy of each listing, so it survives a new filter, a new sort and a
 * page scrolled out of the grid, as Inventory's does. A re-read refreshes the copies it holds. It
 * lets one go only on proof the listing has left the book: a read that reached its last page, under
 * the same accounts and filters the listing was last seen under, and did not hold it.
 *
 * The venue control offers the venues the accounts in view have set up, and a plus for each they
 * have not, which opens that venue's page in Settings (`VenueFilter`, `venueOffer`).
 *
 * The item inspector's *Go to listing* opens the page on one listing (`focus`): the bar holds its
 * listing number, which a typed name finds, so the grid shows that listing and the chip says why,
 * and the inspector holds it. Taking the chip off is the way back to the whole book.
 */
export function ListingsView({ accountIds, accounts = [], setUp, onAddVenue, reprice, onOpenItem, focus, onFocusTaken }: {
  accountIds: string[];
  accounts?: ReadonlyArray<{ id: string; name: string; avatarRef?: string | null; currency?: number | null | undefined }> | undefined;
  /** Which venues each account has set up (`setUpByAccount`); an account is absent until known. */
  setUp: Readonly<Record<string, ReadonlySet<VenueId>>>;
  /** Opens one venue's page in Settings for one account. */
  onAddVenue: (accountId: string, venue: VenueId) => void;
  /** The shell's workspace for new prices: the pencil stages a listing in it. */
  reprice: Workspace<StagedListing>;
  /** Opens one market name on the Items page: the item page, or a sticker or charm pressed in the inspector. */
  onOpenItem?: ((name: string) => void) | undefined;
  /** A listing to open the page on: the item inspector's *Go to listing*. */
  focus?: NamedListing | null | undefined;
  /** Told once the page has opened on `focus`, so the shell lets go of it and a later visit starts afresh. */
  onFocusTaken?: (() => void) | undefined;
}): React.JSX.Element {
  const [venue, setVenue] = useState<'' | ListingVenue>('');
  const [state, setState] = useState('');
  const { chips, setChips, scope, queryScope, scopeAccounts } = useScopedChips(accountIds, accounts, focus ? [focusChip(focus)] : []);
  const [sort, setSort] = useState<ListingSort>('name');
  const [direction, setDirection] = useState<ListingSortDirection>('asc');
  const [summary, setSummary] = useState<ListingsSummary | null>(null);
  // A listing another page sent here arrives selected, alone, and is the one the inspector shows.
  const [selection, setSelection] = useState<Selection>(() => (focus ? { [listingKey(focus)]: { row: focus, question: '' } } : {}));
  /** The key of the listing last pressed: the card the inspector opens first. */
  const [subject, setSubject] = useState<string | null>(focus ? listingKey(focus) : null);
  const [selecting, setSelecting] = useState(false);
  /** The selection the last Select all made. While it is still the one held, the button reads Unselect all. */
  const [selectedAll, setSelectedAll] = useState<Selection | null>(null);
  const anchor = useRef<string | null>(null);
  // A focus that arrives while the page is open replaces what the bar held and what was selected, as one at mount did.
  useEffect(() => {
    if (!focus) return;
    setVenue('');
    setState('');
    setChips([focusChip(focus)]);
    setSelection({ [listingKey(focus)]: { row: focus, question: '' } });
    setSubject(listingKey(focus));
    onFocusTaken?.();
  }, [focus]);
  const [message, setMessage] = useState<Message | null>(null);
  const [revision, setRevision] = useState(0);
  const work = useOpenWork(accountIds);
  const busyKeys = useMemo(() => busyKeysFromWork(work), [work]);
  const delisting = useDelisting(setMessage, useWorkRefresh());
  const nameOf = useCallback((id: string): string => accounts.find((account) => account.id === id)?.name ?? id, [accounts]);
  /** The pencil, on a tile or in the inspector, and Stage listings: the listings join the shell's reprice workspace. */
  const stageReprice = (rows: readonly NamedListing[]): void => reprice.stage(rows.map(stageListing));
  const stagedKeys = useMemo(() => new Set(reprice.state.rows.map((entry) => entry.key)), [reprice.state.rows]);

  // A state that belongs to the other venue would match nothing, and a list that empties itself
  // when the venue changes reads as a failure rather than as a filter being reset.
  useEffect(() => { setState(''); }, [venue]);

  // The chips are the inventory's, turned into the listings half of the same filter: numbers to
  // the engine, catalogue chips to main, a typed name to the engine as the venue's own name.
  const filterKey = JSON.stringify({
    ...(venue ? { venue } : {}),
    ...(state ? { state } : {}),
    ...chipsToListingFilter(chips)
  });
  const hasFilter = Boolean(venue || state || chips.length > 0);
  // What the grid is asking: the accounts and the filters, and not the order, which moves no row
  // in or out. A listing remembers the last question it was seen under.
  const question = `${queryScope}\u0001${filterKey}`;
  const questionRef = useRef(question);
  questionRef.current = question;

  /**
   * Each read replaces the rows the selection copied from. Point every selected listing at its
   * fresh copy, so a repriced one shows its new price, and let go of one only when the read proves
   * it gone: the read reached its last page, under the question the listing was last seen under.
   * A read that stopped short, or asked something else, proves nothing about what it did not show.
   */
  const followRows = useCallback((rows: NamedListing[], read: { complete: boolean }) => {
    const fresh = new Map(rows.map((row) => [listingKey(row), row]));
    const now = questionRef.current;
    setSelection((current) => {
      let changed = false;
      const next: Record<string, Picked> = {};
      for (const [key, picked] of Object.entries(current)) {
        const row = fresh.get(key);
        if (row) {
          if (row !== picked.row || picked.question !== now) changed = true;
          next[key] = { row, question: now };
        } else if (read.complete && picked.question === now) {
          changed = true;
        } else {
          next[key] = picked;
        }
      }
      return changed ? next : current;
    });
  }, []);

  // A listing on an account no longer in view is not offered to act on.
  useEffect(() => {
    const inScope = new Set(scope.split('\0'));
    setSelection((current) => {
      const kept = Object.entries(current).filter(([, picked]) => inScope.has(picked.row.accountId));
      return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
    });
  }, [scope]);

  /** A press on a tile: one selected alone, Ctrl or the check toggling one, Shift a range. */
  function press(row: NamedListing, loaded: readonly NamedListing[], how: TilePress): void {
    const key = listingKey(row);
    const pressed = pressKeys(Object.keys(selection), loaded.map(listingKey), key, anchor.current, how);
    anchor.current = pressed.anchor;
    const onScreen = new Map(loaded.map((entry) => [listingKey(entry), entry]));
    const next: Record<string, Picked> = {};
    for (const member of pressed.keys) {
      next[member] = selection[member] ?? { row: onScreen.get(member) ?? row, question };
    }
    setSelection(next);
    if (key in next) {
      // A toggle adds without moving the inspector, unless it drew a range.
      if (!how.toggle || how.range) setSubject(key);
    } else if (subject === key) {
      setSubject(Object.keys(next)[0] ?? null);
    }
  }

  function clearSelection(): void {
    setSelection({});
    setSubject(null);
  }

  function deselect(key: string): void {
    const next = { ...selection };
    delete next[key];
    setSelection(next);
    if (subject === key) setSubject(Object.keys(next)[0] ?? null);
  }

  /**
   * Select every listing the filters leave, reading the whole book in the order on screen.
   *
   * Every one is staged as a row of its own, so above `SELECT_CAP` the press refuses and says to
   * narrow the filters, rather than select a first part of the book and let it pass for all of it.
   */
  async function selectAll(): Promise<void> {
    setSelecting(true);
    setMessage(null);
    try {
      const asked = question;
      const collected: NamedListing[] = [];
      let cursor: string | undefined;
      let restarted = false;
      for (;;) {
        const page = await window.trading.invoke({
          type: 'listings.page', accountIds: queryScope.split('\0'), sort, direction, filter: JSON.parse(filterKey), pageSize: 250, ...(cursor ? { cursor } : {})
        }) as PageEnvelope<NamedListing>;
        if (page.kind === 'stale-page') {
          if (restarted) throw new Error('The listings changed while they were being selected. Try again.');
          restarted = true;
          collected.length = 0;
          cursor = undefined;
          continue;
        }
        if (page.kind !== 'page') throw new Error('Could not read the listings that match these filters.');
        collected.push(...page.rows);
        if (collected.length > SELECT_CAP) {
          throw new Error(`More than ${SELECT_CAP.toLocaleString()} listings match. Narrow the filters to select them all.`);
        }
        if (!page.hasNext || !page.nextCursor) break;
        cursor = page.nextCursor;
      }
      if (collected.length === 0) {
        clearSelection();
        setMessage({ tone: 'info', title: 'Nothing to select', detail: 'Nothing matches these filters.' });
        return;
      }
      const next: Selection = Object.fromEntries(collected.map((row) => [listingKey(row), { row, question: asked }]));
      setSelection(next);
      setSelectedAll(next);
      setSubject(listingKey(collected[0]!));
    } catch (error) {
      setMessage({ tone: 'error', title: 'Could not select', detail: error instanceof Error ? error.message : String(error) });
    } finally {
      setSelecting(false);
    }
  }

  const selectedRows = useMemo(() => Object.values(selection).map((picked) => picked.row), [selection]);
  const selectedKeys = useMemo(() => new Set(Object.keys(selection)), [selection]);
  const subjectKey = subject !== null && subject in selection ? subject : null;
  // Select all reads Unselect all while the selection is still the one it made; a press on a tile
  // makes a different selection, which Clear selection lets go of.
  const header = selectedAll !== null && selectedAll === selection
    ? <Button size="sm" icon="x" onClick={clearSelection} title="Clears the selection Select all made.">Unselect all</Button>
    : (
      <span className="toolbar">
        {selectedRows.length > 0 ? <Button size="sm" variant="ghost" icon="x" onClick={clearSelection}>Clear selection</Button> : null}
        <Button size="sm" icon="list-checks" loading={selecting} onClick={() => void selectAll()} title={hasFilter ? 'Selects every listing that matches the current filters.' : 'Selects every listing in view.'}>Select all</Button>
      </span>
    );

  // `revision` is in the dependency list and deliberately absent from the body: changing the
  // identity of `load` is how the grid is told to go back and read again.
  const load = useCallback(async (cursor?: string) => await window.trading.invoke({
    type: 'listings.page',
    accountIds: queryScope.split('\0'),
    sort,
    direction,
    filter: JSON.parse(filterKey),
    ...(cursor ? { cursor } : {})
  }) as PageEnvelope<NamedListing>, [queryScope, sort, direction, filterKey, revision]);

  // The summary is its own read: the list turns pages as the user scrolls, and the state counts
  // and coverage beside it describe the whole filtered set rather than the page in view.
  useEffect(() => {
    let current = true;
    void window.trading.invoke({ type: 'listings.summary', accountIds: queryScope.split('\0'), filter: JSON.parse(filterKey) })
      .then((answer) => { if (current) setSummary(answer as ListingsSummary); })
      .catch(() => { if (current) setSummary(null); });
    return () => { current = false; };
  }, [queryScope, filterKey, revision]);

  // A walk that lands while this page is open changes what is listed, so re-read rather than
  // leave a screen the engine already knows is out of date. So does a catalogue that arrives
  // after the page did: names and pictures come with it, and so do the keys a collection or
  // rarity chip resolves to, which matched nothing while there was no catalogue to ask.
  // `scope` rather than `accountIds` is the dependency: the array is rebuilt on every render of
  // the shell, and resubscribing that often would drop notices. The joined string is the same
  // fact, and the set is read back out of it so nothing here closes over a stale array.
  useEffect(() => {
    const watched = ['steam-market', 'steam-wallet', 'csfloat-stall', 'csfloat-listing'];
    const inScope = new Set(scope.split('\0'));
    return window.trading.subscribe((notice) => {
      if (notice.surfaces.includes('catalogue')) { setRevision((n) => n + 1); return; }
      if (!inScope.has(notice.accountId)) return;
      if (notice.surfaces.some((surface) => watched.includes(surface))) setRevision((n) => n + 1);
    });
  }, [scope]);

  const venueCounts = useMemo(() => {
    const counts = new Map<ListingVenue, number>();
    for (const bucket of summary?.states ?? []) counts.set(bucket.venue, (counts.get(bucket.venue) ?? 0) + bucket.listings);
    return counts;
  }, [summary]);
  const offer = useMemo(() => venueOffer({ accountIds, setUp, counts: venueCounts }), [accountIds, setUp, venueCounts]);
  useOfferedVenue(offer, venue, () => setVenue(''));
  const stateOptions = useMemo(
    () => (summary?.states ?? []).filter((bucket) => !venue || bucket.venue === venue),
    [summary, venue]
  );
  const coverage = useMemo(() => [...(summary?.coverage ?? [])].sort(byVenue), [summary]);
  // One incomplete or never-run walk makes every figure here a floor. Say which one, by name.
  const unproven = coverage.filter((row) => row.complete !== 1);

  /**
   * Listings inside the current filter that are waiting on a phone tap.
   *
   * `summary.states` is deliberately computed without the venue and state filters applied, so it
   * can offer a count for an option that is not currently chosen. That makes it the wrong number
   * to subtract from a figure that *is* filtered, and the three cases below are that correction:
   * CSFloat has no such state at all, any other state filter excludes them by construction, and
   * only the unfiltered case can take the count at face value.
   */
  const awaitingInView = useMemo(() => {
    if (venue === 'CSFLOAT') return 0;
    if (state && state !== 'PENDING_CONFIRMATION') return 0;
    return (summary?.states ?? [])
      .filter((bucket) => bucket.venue === 'STEAM' && bucket.state === 'PENDING_CONFIRMATION')
      .reduce((total, bucket) => total + bucket.listings, 0);
  }, [summary, venue, state]);

  const inspector = (
    <ListingInspector
      rows={selectedRows}
      subject={subjectKey}
      accountName={nameOf}
      multiAccount={accountIds.length > 1}
      busyKeys={busyKeys}
      stagedKeys={stagedKeys}
      delisting={delisting}
      onStage={stageReprice}
      onDeselect={deselect}
      onOpenItem={onOpenItem}
    />
  );

  return (
    <div className="stack-lg" data-testid="listings-screen">
      {/*
        Above the coverage caveat on purpose. An unfinished walk is a reason to distrust the
        list; an unconfirmed listing is something to go and do, and the thing to do outranks the
        thing to know. These rows are in the book below, and a seller reading a book of thirty
        as thirty things on the market is the mistake this band is here to stop.

        `Show them` sets the state filter and never the venue: changing the venue resets the state
        (the effect above), so setting both would land on every Steam listing instead of these.
        CSFloat has no such state, so the state alone already narrows to the Steam rows.
      */}
      {awaitingInView > 0 && state !== 'PENDING_CONFIRMATION' ? (
        <Notice
          tone="warn"
          role="status"
          title={`${plural(awaitingInView, 'listing')} ${awaitingInView === 1 ? 'is' : 'are'} waiting for you to confirm on your phone`}
          action={<Button size="sm" icon="smartphone" onClick={() => setState('PENDING_CONFIRMATION')}>Show them</Button>}
        >
          Steam is holding {awaitingInView === 1 ? 'it' : 'them'} until you confirm in the Steam Mobile
          app. Until then {awaitingInView === 1 ? 'it is' : 'they are'} not on the market and cannot sell,
          though {awaitingInView === 1 ? 'it is' : 'they are'} in the list below.
        </Notice>
      ) : null}

      {unproven.length > 0 ? (
        <Notice tone="warn" role="status" title="This is a floor, not a total">
          {unproven.map((row) => `${nameOf(row.accountId)} on ${VENUE_LABEL[row.venue]} ${row.observedAt ? `was last walked ${formatRelative(row.observedAt)} and the walk did not finish` : 'has never been walked'}`).join('; ')}.
          Nothing is concluded from an unfinished walk, so a listing it did not reach is still missing from this list.
        </Notice>
      ) : null}

      <Panel className="enter">

        {message ? (
          <div className="panel-body tight">
            <Notice tone={message.tone} role="status" title={message.title} action={<IconButton icon="x" size="sm" label="Dismiss" onClick={() => setMessage(null)} />}>{message.detail}</Notice>
          </div>
        ) : null}

        <InspectorSplit layout="listings" inspector={inspector}>
          <div className="toolbar page-controls">
            <FilterBar
              chips={chips}
              onChange={setChips}
              accounts={scopeAccounts}
              kinds={LISTING_CHIP_KINDS}
              holdingsOf={queryScope.split('\0')}
              label="Filter listings"
              placeholder="Filter: awp fn st, f > 0.15, or a listing number"
            />
            <VenueFilter
              offer={offer}
              value={venue}
              onChange={setVenue}
              counts={venueCounts}
              onAdd={onAddVenue}
              nameOf={nameOf}
              multiAccount={accountIds.length > 1}
            />
            {/* Only the states actually present in this scope are offered, so no option here can
                be chosen and find nothing. */}
            {stateOptions.length > 1 ? (
              <Select label="Listing state" value={state} onChange={setState}>
                <option value="">All states</option>
                {stateOptions.map((bucket) => (
                  <option key={`${bucket.venue}:${bucket.state}`} value={bucket.state}>
                    {listingState(bucket.venue, bucket.state).label}{venue || offer.shown.length < 2 ? '' : ` (${VENUE_LABEL[bucket.venue]})`}
                  </option>
                ))}
              </Select>
            ) : null}
            <SortControl label="Sort listings by" options={SORTS} value={sort} direction={direction} onSort={setSort} onDirection={setDirection} />
            {hasFilter ? <Button size="sm" variant="ghost" icon="filter" onClick={() => { setVenue(''); setState(''); setChips([]); }}>Reset filters</Button> : null}
          </div>

          <ListingTiles
            load={load}
            onRows={followRows}
            selection={selectedKeys}
            onPress={press}
            subject={subjectKey}
            onClear={clearSelection}
            onReprice={(row) => stageReprice([row])}
            delisting={delisting}
            busyKeys={busyKeys}
            accounts={accounts}
            multiAccount={accountIds.length > 1}
            header={header}
            emptyTitle={hasFilter ? 'Nothing matches these filters' : 'Nothing is listed'}
            emptyHint={hasFilter
              ? 'Try a broader search, or reset the filters.'
              : 'Listings appear here once a market or CSFloat walk has read them. Select items in Inventory to list them.'}
          />
        </InspectorSplit>
      </Panel>
    </div>
  );
}
