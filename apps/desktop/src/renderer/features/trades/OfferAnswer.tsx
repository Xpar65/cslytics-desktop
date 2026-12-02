import React, { useState } from 'react';
import { Button, Spinner } from '../../components/ui.js';
import { useWorkRefresh } from '../work/WorkIndicator.js';
import { offerAnswerView, type NamedTradeEntry } from './trade-state.js';

type Response = 'accept' | 'decline';

const ASKED: Readonly<Record<Response, { question: string; yes: string; doing: string }>> = {
  accept: { question: 'Accept this offer?', yes: 'Accept', doing: 'Accepting…' },
  decline: { question: 'Decline this offer?', yes: 'Decline', doing: 'Declining…' }
};

/**
 * Accept and Decline on an offer the account received, asked once before anything is sent
 * (requirements §3.7.2).
 *
 * A press is a command of one hop, so the work panel reports it from admission until a walk of the
 * offers settles it, and the panel is asked to read again at once. Steam's reply is not the
 * outcome: the offer keeps reading as Steam last showed it, with the answer under way beside it,
 * until a later walk shows it accepted or declined. `onChanged` re-reads the trade.
 */
export function OfferAnswer({ entry, onChanged }: { entry: NamedTradeEntry; onChanged: () => void }): React.JSX.Element | null {
  const refreshWork = useWorkRefresh();
  const [asking, setAsking] = useState<Response | null>(null);
  const [sending, setSending] = useState<Response | null>(null);
  const [error, setError] = useState<string | null>(null);
  const view = offerAnswerView(entry);
  if (view.kind === 'none') return null;

  async function send(response: Response): Promise<void> {
    setAsking(null);
    setSending(response);
    setError(null);
    try {
      await window.trading.invoke({ type: 'tradeOffer.respond', accountId: entry.accountId, offerId: entry.offerId!, response });
    } catch (reason) {
      // The engine's own words, verbatim: why the offer could not be answered.
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSending(null);
      refreshWork();
      onChanged();
    }
  }

  if (sending || view.kind === 'answering') {
    const response = sending ?? (view.kind === 'answering' ? view.response : 'accept');
    const reason = view.kind === 'answering' ? view.reason : null;
    return (
      <div className="trade-answer" role="status" data-testid="trade-answer">
        <Spinner size={13} />
        <span>{reason ?? ASKED[response].doing}</span>
      </div>
    );
  }

  return (
    <div className="trade-answer-block">
      <div className="trade-answer" role="group" aria-label="Answer this offer" data-testid="trade-answer">
        {asking ? <>
          <span className="trade-answer-question">{ASKED[asking].question}</span>
          <Button size="sm" variant={asking === 'accept' ? 'primary' : 'danger'} onClick={() => void send(asking)}>{ASKED[asking].yes}</Button>
          <Button size="sm" onClick={() => setAsking(null)}>No</Button>
        </> : <>
          <Button size="sm" variant="primary" icon="check" onClick={() => setAsking('accept')}>Accept</Button>
          <Button size="sm" icon="x" onClick={() => setAsking('decline')}>Decline</Button>
        </>}
      </div>
      {(error ?? view.failed) ? <div className="caption" data-tone="warn" role="alert">{error ?? view.failed}</div> : null}
    </div>
  );
}
