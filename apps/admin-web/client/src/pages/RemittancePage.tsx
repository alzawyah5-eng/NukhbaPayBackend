import { useEffect, useState } from 'react';
import { Button, Notice, Panel } from '../components/UI';
import { RemittancePricingPanel } from './RemittancePricingPanel';

interface Transfer {
  id: string;
  state: string;
  paymentMethod: string;
  totalAmount: string;
  sendCurrency: string;
  receiveAmount: string;
  receiveCurrency: string;
  updatedAt: string;
}

export function RemittancePage({ csrfToken }: { csrfToken:string }) {
  const [rows, setRows] = useState<Transfer[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(()=>{
    const controller = new AbortController();
    setError('');
    setRows(undefined);
    void fetch('/staff-api/remittance/transfers',{credentials:'same-origin',cache:'no-store',signal:controller.signal})
      .then(async response=>{
        if (!response.ok) {
          throw new Error(response.status===403?'You do not have access to transfer activity.':
            response.status===401?'Sign in again to see transfer activity.':'Transfer activity is unavailable.');
        }
        const data = await response.json();
        if (!Array.isArray(data.transfers)) throw new Error('Transfer activity is unavailable.');
        if (!controller.signal.aborted) setRows(data.transfers);
      }).catch(error=>{ if (!controller.signal.aborted) setError(error.message); });
    return ()=>controller.abort();
  },[revision]);

  return <><Panel title="Recent transfers" action={<Button variant="secondary" onClick={()=>setRevision(n=>n+1)}>Refresh</Button>}>
    {error ? <Notice tone="warning">{error}</Notice> : !rows ? <p role="status">Loading transfer activity…</p>
      : rows.length===0 ? <p>No transfers yet.</p> : <div className="table-scroll"><table className="workspace-table">
      <thead><tr><th scope="col">Reference</th><th scope="col">Payment</th><th scope="col">Total</th>
        <th scope="col">Payout</th><th scope="col">Status</th><th scope="col">Updated</th></tr></thead>
      <tbody>{rows.map(row=><tr key={row.id}><td><code>{row.id}</code></td><td>{row.paymentMethod}</td>
        <td>{row.sendCurrency} {row.totalAmount}</td><td>{row.receiveCurrency} {row.receiveAmount}</td>
        <td>{row.state.replaceAll('_',' ').toLowerCase()}</td><td>{new Date(row.updatedAt).toLocaleString()}</td></tr>)}</tbody>
    </table></div>}
  </Panel><RemittancePricingPanel csrfToken={csrfToken}/></>;
}
