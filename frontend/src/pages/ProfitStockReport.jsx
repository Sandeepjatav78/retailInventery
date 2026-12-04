import React, { useCallback, useEffect, useState } from 'react';
import api from '../api/axios';

const money = (v) => `₹${Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const qtyFmt = (v) => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const localDate = (d = new Date()) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const monthStart = () => { const d = new Date(); return localDate(new Date(d.getFullYear(), d.getMonth(), 1)); };
const yearStart = () => localDate(new Date(new Date().getFullYear(), 0, 1));

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const periodLabel = (period, groupBy) => {
  if (groupBy === 'year') return period;
  const [y, m, d] = period.split('-');
  if (groupBy === 'month') return `${MONTHS[Number(m) - 1]} ${y}`;
  return `${d} ${MONTHS[Number(m) - 1]} ${y}`;
};

const TABS = [
  ['profit', '📈 Profit'],
  ['stock', '📦 Stock (CP)'],
  ['party', '⏱ Party Payment Days'],
];

const TONES = { slate: 'text-slate-700', green: 'text-green-700', red: 'text-red-600', indigo: 'text-indigo-700', teal: 'text-teal-700' };
const Card = ({ label, value, hint, tone = 'slate' }) => (
  <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
    <p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500">{label}</p>
    <p className={`text-xl font-extrabold mt-1 ${TONES[tone] || TONES.slate}`}>{value}</p>
    {hint && <p className="text-[11px] text-slate-400 mt-1">{hint}</p>}
  </div>
);

const ProfitStockReport = () => {
  const [tab, setTab] = useState('profit');
  const [groupBy, setGroupBy] = useState('day');
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(localDate());
  const [search, setSearch] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);

  // Picking Month / Year also widens the dates to match.
  const pickGroup = (value) => {
    setGroupBy(value);
    if (value === 'day') setFrom(monthStart());
    if (value === 'month') setFrom(yearStart());
    if (value === 'year') setFrom('');
    setTo(localDate());
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
      let res;
      if (tab === 'profit') res = await api.get('/reports/profit', { params: { ...params, groupBy } });
      else if (tab === 'stock') res = await api.get('/reports/stock', { params: { ...params, ...(search.trim() ? { search: search.trim() } : {}) } });
      else res = await api.get('/reports/party-payment-days', { params });
      setData(res.data);
    } catch (err) {
      setData(null);
      alert(err.response?.data?.message || 'Report load nahi ho saki.');
    } finally {
      setLoading(false);
    }
  }, [tab, groupBy, from, to, search]);

  useEffect(() => {
    const timer = setTimeout(load, 300);
    return () => clearTimeout(timer);
  }, [load]);

  const switchTab = (value) => { setData(null); setTab(value); };

  return (
    <div className="max-w-7xl mx-auto space-y-5">
      <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs">
        <h1 className="text-xl font-extrabold text-slate-900">📊 Profit & Stock Report</h1>
        <p className="text-xs text-slate-500 mt-1">Profit = bikri − CP (cost price). Stock = kitna maal bacha hai aur kitna bika, CP ke hisaab se. Party days = party ko bill ka payment kitne din me kiya.</p>
      </div>

      <div className="flex flex-wrap gap-3 items-end">
        <div className="flex rounded-lg border border-slate-300 overflow-hidden text-sm font-bold bg-white">
          {TABS.map(([value, label]) => (
            <button key={value} onClick={() => switchTab(value)} className={`px-4 py-2 ${tab === value ? 'bg-teal-600 text-white' : 'text-slate-600 hover:bg-slate-50'}`}>{label}</button>
          ))}
        </div>
        {tab === 'profit' && (
          <div className="flex rounded-lg border border-slate-300 overflow-hidden text-sm font-bold bg-white">
            {[['day', 'Roz'], ['month', 'Mahina'], ['year', 'Saal']].map(([value, label]) => (
              <button key={value} onClick={() => pickGroup(value)} className={`px-4 py-2 ${groupBy === value ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-50'}`}>{label}</button>
            ))}
          </div>
        )}
        <div>
          <label className="block text-[11px] font-bold uppercase text-slate-500 mb-1">{tab === 'party' ? 'Bill date se' : 'From'}</label>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white" />
        </div>
        <div>
          <label className="block text-[11px] font-bold uppercase text-slate-500 mb-1">To</label>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="px-3 py-2 rounded-lg border border-slate-300 text-sm bg-white" />
        </div>
        {tab === 'stock' && (
          <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="🔍 Medicine naam..." className="flex-1 min-w-[200px] px-4 py-2 rounded-lg border border-slate-300 text-sm bg-white" />
        )}
        {loading && <span className="text-sm text-slate-400 py-2">Loading...</span>}
      </div>

      {tab === 'profit' && data?.rows && <ProfitView data={data} groupBy={groupBy} />}
      {tab === 'stock' && data?.rows && <StockView data={data} />}
      {tab === 'party' && data?.rows && <PartyView data={data} />}
    </div>
  );
};

const ProfitView = ({ data, groupBy }) => {
  const t = data.totals;
  return (
    <>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card label="Total Bikri" value={money(t.sales)} hint={`${t.bills} bills`} />
        <Card label="CP (Cost)" value={money(t.cost)} hint="Biki dawai ki laagat" />
        <Card label="Profit" value={money(t.profit)} tone={t.profit >= 0 ? 'green' : 'red'} />
        <Card label="Margin" value={`${t.marginPercent}%`} tone="indigo" hint="Profit ÷ bikri" />
      </div>
      {t.unknownCostSales !== 0 && (
        <p className="text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          ⚠️ {money(t.unknownCostSales)} ki bikri aise items ki hai jinka CP nahi pata (manual item, stock me nahi) — ye profit me shamil nahi.
        </p>
      )}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-[11px] uppercase text-slate-500 font-extrabold">
            <tr>
              <th className="px-4 py-3 text-left">{groupBy === 'day' ? 'Din' : groupBy === 'month' ? 'Mahina' : 'Saal'}</th>
              <th className="px-4 py-3 text-right">Bills</th>
              <th className="px-4 py-3 text-right">Bikri</th>
              <th className="px-4 py-3 text-right">CP</th>
              <th className="px-4 py-3 text-right">Profit</th>
              <th className="px-4 py-3 text-right">Margin</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.rows.length === 0 ? (
              <tr><td colSpan="6" className="text-center py-8 text-slate-400 italic">Is time me koi bikri nahi.</td></tr>
            ) : data.rows.map((r) => (
              <tr key={r.period} className="hover:bg-slate-50">
                <td className="px-4 py-2.5 font-bold text-slate-700">{periodLabel(r.period, groupBy)}</td>
                <td className="px-4 py-2.5 text-right">{r.bills}</td>
                <td className="px-4 py-2.5 text-right font-semibold">{money(r.sales)}</td>
                <td className="px-4 py-2.5 text-right text-slate-500">{money(r.cost)}</td>
                <td className={`px-4 py-2.5 text-right font-extrabold ${r.profit >= 0 ? 'text-green-700' : 'text-red-600'}`}>{money(r.profit)}</td>
                <td className="px-4 py-2.5 text-right font-bold text-indigo-700">{r.marginPercent}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
};

const StockView = ({ data }) => {
  const t = data.totals;
  return (
    <>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card label="Bacha Stock (CP)" value={money(t.leftCpValue)} hint={`${qtyFmt(t.leftQty)} qty · ${data.itemCount} items`} tone="teal" />
        <Card label="Bacha Stock (MRP)" value={money(t.leftMrpValue)} />
        <Card label="Bika (CP)" value={money(t.soldCpValue)} hint={`${qtyFmt(t.soldQty)} qty, chune gaye dates me`} tone="indigo" />
        <Card label="Bika (Sale value)" value={money(t.soldSaleValue)} tone="green" />
      </div>
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-[11px] uppercase text-slate-500 font-extrabold">
            <tr>
              <th className="px-4 py-3 text-left">Medicine</th>
              <th className="px-4 py-3 text-right">Bacha Qty</th>
              <th className="px-4 py-3 text-right">Bacha (CP)</th>
              <th className="px-4 py-3 text-right">Bika Qty</th>
              <th className="px-4 py-3 text-right">Bika (CP)</th>
              <th className="px-4 py-3 text-right">Bika (Sale)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {data.rows.length === 0 ? (
              <tr><td colSpan="6" className="text-center py-8 text-slate-400 italic">Kuch nahi mila.</td></tr>
            ) : data.rows.map((r) => (
              <tr key={r.productName} className="hover:bg-slate-50">
                <td className="px-4 py-2.5 font-bold text-slate-700">{r.productName}{r.batches > 1 && <span className="text-[11px] text-slate-400 font-semibold"> · {r.batches} batch</span>}</td>
                <td className="px-4 py-2.5 text-right">{qtyFmt(r.leftQty)}</td>
                <td className="px-4 py-2.5 text-right font-semibold text-teal-700">{money(r.leftCpValue)}</td>
                <td className="px-4 py-2.5 text-right">{qtyFmt(r.soldQty)}</td>
                <td className="px-4 py-2.5 text-right font-semibold text-indigo-700">{money(r.soldCpValue)}{r.unknownCostSold !== 0 && <span title="Kuch qty ka CP nahi pata" className="text-amber-600"> *</span>}</td>
                <td className="px-4 py-2.5 text-right">{money(r.soldSaleValue)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
};

const PartyView = ({ data }) => (
  <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-x-auto">
    <table className="w-full text-sm">
      <thead className="bg-slate-50 text-[11px] uppercase text-slate-500 font-extrabold">
        <tr>
          <th className="px-4 py-3 text-left">Party</th>
          <th className="px-4 py-3 text-right">Bills</th>
          <th className="px-4 py-3 text-right">Paid bills</th>
          <th className="px-4 py-3 text-right">Average din me payment</th>
          <th className="px-4 py-3 text-right">Sabse zyada din</th>
          <th className="px-4 py-3 text-right">Baaki bills</th>
          <th className="px-4 py-3 text-right">Baaki amount</th>
          <th className="px-4 py-3 text-right">Sabse purana baaki</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {data.rows.length === 0 ? (
          <tr><td colSpan="8" className="text-center py-8 text-slate-400 italic">Koi bill nahi.</td></tr>
        ) : data.rows.map((r) => (
          <tr key={r.supplierName} className="hover:bg-slate-50">
            <td className="px-4 py-2.5 font-bold text-slate-700">{r.supplierName}</td>
            <td className="px-4 py-2.5 text-right">{r.bills}</td>
            <td className="px-4 py-2.5 text-right">{r.paidBills}</td>
            <td className="px-4 py-2.5 text-right font-extrabold text-indigo-700">{r.avgPaidDays === null ? '—' : `${r.avgPaidDays} din`}</td>
            <td className="px-4 py-2.5 text-right">{r.paidBills ? `${r.maxPaidDays} din` : '—'}</td>
            <td className="px-4 py-2.5 text-right">{r.openBills}</td>
            <td className="px-4 py-2.5 text-right font-semibold text-red-600">{r.openBills ? money(r.openAmount) : '—'}</td>
            <td className={`px-4 py-2.5 text-right font-bold ${r.oldestOpenDays > 60 ? 'text-red-600' : 'text-slate-600'}`}>{r.openBills ? `${r.oldestOpenDays} din se` : '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

export default ProfitStockReport;
