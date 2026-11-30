import { useEffect, useState, type FormEvent } from 'react';
import { Button, Notice, Panel } from '../components/UI';

type Mode = 'FIXED' | 'PERCENTAGE' | 'AMOUNT_TIERS';
interface PricingWorkspace {
  canPropose: boolean;
  canApprove: boolean;
  revisions: Array<{ id:string; scope:string; version:number; approved:boolean; policy:{kind:string; serviceFeeAed:string;
    operatingCostAed:string; margin:{kind:string; amount?:string; basisPoints?:number; bands?:{fromAed:string;amount:string}[]}} }>;
}

export function RemittancePricingPanel({ csrfToken }: { csrfToken:string }) {
  const [data,setData]=useState<PricingWorkspace>();
  const [kind,setKind]=useState<'REMITTANCE'|'CATALOGUE'>('REMITTANCE');
  const [mode,setMode]=useState<Mode>('FIXED');
  const [revision,setRevision]=useState(0);
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);

  useEffect(()=>{
    const controller=new AbortController();
    void fetch('/staff-api/remittance/pricing',{cache:'no-store',credentials:'same-origin',signal:controller.signal})
      .then(async response=>{
        if (!response.ok) throw new Error();
        const result=await response.json();
        if (!Array.isArray(result.revisions)) throw new Error();
        if (!controller.signal.aborted) setData(result);
      }).catch(()=>{if(!controller.signal.aborted)setNotice('Pricing policies are unavailable.');});
    return ()=>controller.abort();
  },[revision]);

  async function save(action:'proposals'|'approvals',body:Record<string,string>) {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      const result=await fetch('/staff-api/remittance/pricing/'+action,{method:'POST',credentials:'same-origin',cache:'no-store',
        headers:{'content-type':'application/json','x-csrf-token':csrfToken},body:JSON.stringify(body)});
      if (!result.ok) throw new Error();
      setRevision(value=>value+1);
      setNotice(action==='proposals'?'Policy submitted for approval.':'Policy approved.');
    } catch { setNotice('The pricing change could not be saved. Check the settings and your access.'); }
    finally { setBusy(false); }
  }

  function propose(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const get=(name:string)=>String(form.get(name)??'').trim();
    const margin=mode==='FIXED' ? {kind:kind==='REMITTANCE'?'FIXED_RATE':'FIXED_AED',amount:get('margin')}
      : mode==='PERCENTAGE' ? {kind:mode,basisPoints:Number(get('margin'))}
      : {kind:mode,bands:get('margin').split('\n').map(line=>{
        const [fromAed,amount]=line.split(',').map(value=>value.trim());
        return {fromAed,amount};
      })};
    const policy={kind,margin,serviceFeeAed:get('serviceFee'),operatingCostAed:get('operatingCost')};
    void save('proposals',{scope:get('scope'),policy:JSON.stringify(policy)});
  }

  return <Panel title="Pricing policies">
    {notice && <Notice>{notice}</Notice>}
    {data?.canPropose && <form className="form-grid" onSubmit={propose}>
      <label>Policy type
        <select value={kind} onChange={event=>setKind(event.target.value==='CATALOGUE'?'CATALOGUE':'REMITTANCE')}>
          <option value="REMITTANCE">Remittance</option><option value="CATALOGUE">Catalogue</option>
        </select>
      </label>
      <label>{kind==='REMITTANCE'?'Corridor code':'Catalogue policy scope'}<input name="scope" required maxLength={64}/></label>
      <label>Margin type
        <select value={mode} onChange={event=>setMode(event.target.value as Mode)}>
          <option value="FIXED">{kind==='REMITTANCE'?'Fixed exchange-rate spread':'Fixed AED markup'}</option>
          <option value="PERCENTAGE">Percentage</option><option value="AMOUNT_TIERS">Amount tiers</option>
        </select>
      </label>
      {mode==='AMOUNT_TIERS' ? <label>One tier per line, AED minimum and margin separated by a comma
        <textarea name="margin" required maxLength={1000} rows={3}/>
      </label> : <label>{mode==='PERCENTAGE'?'Margin in basis points':kind==='REMITTANCE'?'Destination currency units per AED':'Margin in AED'}
        <input name="margin" required maxLength={26} inputMode={mode==='PERCENTAGE'?'numeric':'decimal'}/>
      </label>}
      <label>Service fee in AED<input name="serviceFee" required inputMode="decimal" placeholder="0.00" maxLength={10}/></label>
      <label>Operating cost in AED<input name="operatingCost" required inputMode="decimal" placeholder="0.00" maxLength={10}/></label>
      <Button type="submit" disabled={busy}>Submit policy</Button>
    </form>}
    {data?.revisions.length===0 && <p>No pricing policies have been proposed.</p>}
    {data && data.revisions.length>0 && <ul>
      {data.revisions.map(row=><li key={row.id}><details>
        <summary>{row.policy.kind==='REMITTANCE'?'Remittance':'Catalogue'} · {row.scope} · v{row.version} · {row.approved?'Approved':'Awaiting approval'}</summary>
        <p>Service fee {row.policy.serviceFeeAed} AED · Operating cost {row.policy.operatingCostAed} AED</p>
        {row.policy.margin.amount && <p>Fixed margin {row.policy.margin.amount} {row.policy.kind==='REMITTANCE'?'destination units per AED':'AED'}</p>}
        {row.policy.margin.basisPoints!==undefined && <p>Margin {row.policy.margin.basisPoints} basis points</p>}
        {row.policy.margin.bands && <ul>{row.policy.margin.bands.map(band=><li key={band.fromAed}>
          From AED {band.fromAed} · margin {band.amount} {row.policy.kind==='REMITTANCE'?'destination units per AED':'AED'}</li>)}</ul>}
        {!row.approved && data.canApprove && <Button variant="secondary" disabled={busy}
          onClick={()=>void save('approvals',{id:row.id})}>Approve version {row.version}</Button>}
      </details></li>)}
    </ul>}
  </Panel>;
}
