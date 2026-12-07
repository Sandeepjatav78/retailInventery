import React, { useState, useEffect, useCallback, useRef } from 'react';
import api from '../api/axios';
import { generateBillHTML, PHARMACY_DETAILS } from '../utils/BillGenerator';
import '../styles/CreditLedger.css';

const CreditLedger = () => {
  const CACHE_KEY = 'credit_summary_cache_v1';
  const [credits, setCredits] = useState([]);
  const [selectedCredit, setSelectedCredit] = useState(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentMode, setPaymentMode] = useState('Cash');
  const [paymentNote, setPaymentNote] = useState('');
  const [loading, setLoading] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [showPaymentForm, setShowPaymentForm] = useState(false);
  const [openingForm, setOpeningForm] = useState({
    customerName: '',
    customerPhone: '',
    customerDoctor: '',
    amount: '',
    note: ''
  });
  const [showOpeningForm, setShowOpeningForm] = useState(false);
  const [accountView, setAccountView] = useState('active');
  const [sortBy, setSortBy] = useState('due-desc');

  // --- Quick entry bar: name -> amount -> Enter. 'udhar' (Credit) adds due, 'jama' (Payment) records a payment. ---
  const emptyQuick = { creditId: '', customerName: '', customerPhone: '', amount: '', type: 'udhar', paymentMode: 'Cash', note: '' };
  const [quick, setQuick] = useState(emptyQuick);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickMsg, setQuickMsg] = useState(null);
  const quickNameRef = useRef(null);
  const quickAmountRef = useRef(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.items)) {
          setCredits(parsed.items);
        }
      }
    } catch {
      // Ignore cache failures
    }

    fetchCredits();
  }, []);

  const fetchCredits = async () => {
    try {
      setLoading(true);
      const res = await api.get('/credits?summary=1&limit=1000');
      const items = res.data.data || [];
      setCredits(items);

      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), items }));
      } catch {
        // Ignore cache write failures
      }
    } catch (err) {
      console.error('Error fetching credits:', err);
      alert('Failed to load credit ledger');
    } finally {
      setLoading(false);
    }
  };

  const fetchCreditDetails = useCallback(async (creditId) => {
    if (!creditId) return;

    try {
      setDetailsLoading(true);
      const res = await api.get(`/credits/${creditId}?slice=300`);
      if (res.data?.success && res.data?.data) {
        setSelectedCredit(res.data.data);
      }
    } catch (err) {
      console.error('Error fetching credit details:', err);
      alert('Failed to load account details');
    } finally {
      setDetailsLoading(false);
    }
  }, []);

  const handleOpenBillByReference = async (bill) => {
    if (!bill?.invoiceNo) return;

    try {
      const res = await api.get(`/sales/filter?search=${encodeURIComponent(bill.invoiceNo)}`);
      const sales = res?.data?.transactions || [];

      const matchedSale = sales.find((sale) => {
        const sameInvoice = String(sale.invoiceNo || '').toLowerCase() === String(bill.invoiceNo || '').toLowerCase();
        const sameId = bill.billId && String(sale._id || '') === String(bill.billId || '');
        return sameInvoice || sameId;
      });

      if (!matchedSale) {
        alert(`Bill not found for reference: ${bill.invoiceNo}`);
        return;
      }

      const doseItem = matchedSale.items.find((i) => i.name === 'Medical/Dose Charge');
      const doseAmount = doseItem ? doseItem.total : 0;

      const itemsToPrint = matchedSale.items
        .filter((i) => i.name !== 'Medical/Dose Charge')
        .map((i) => {
          let visualQty = i.quantity;
          if (i.unit === 'loose' && i.packSize) {
            visualQty = Math.round(i.quantity * i.packSize);
          }
          return { ...i, quantity: visualQty };
        });

      const saleDate = new Date(matchedSale.date);
      const invoicePayload = {
        no: matchedSale.invoiceNo,
        name: matchedSale.customerDetails?.name || 'Cash',
        phone: matchedSale.customerDetails?.phone || '',
        doctor: matchedSale.customerDetails?.doctor || 'Self',
        buyerParty: matchedSale.isPartySale ? matchedSale.buyerParty : null,
        mode: matchedSale.paymentMode,
        isDuplicate: true,
        grandTotal: matchedSale.totalAmount,
        doseAmount,
        customDate: saleDate.toISOString().split('T')[0],
        customTime: saleDate.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true })
      };

      const billHTML = await generateBillHTML(itemsToPrint, invoicePayload);
      const popup = window.open('', '', 'width=900,height=900');

      if (popup) {
        popup.document.write(billHTML);
        popup.document.close();
      } else {
        alert('Popup blocked! Please allow popups to open the bill.');
      }
    } catch (err) {
      console.error('Failed to open bill by reference:', err);
      alert('Unable to open bill right now.');
    }
  };

  const handleAddPayment = async () => {
    if (!selectedCredit || !paymentAmount || Number(paymentAmount) <= 0) {
      alert('Please select a credit and enter valid payment amount');
      return;
    }

    const remainingRounded = Number((selectedCredit.remainingAmount || 0).toFixed(2));
    const paymentRounded = Number(Number(paymentAmount).toFixed(2));

    if (paymentRounded > remainingRounded) {
      alert('Payment amount cannot exceed remaining amount');
      return;
    }

    try {
      const res = await api.post(`/credits/add-payment/${selectedCredit._id}`, {
        paymentAmount: parseFloat(paymentAmount),
        paymentMode,
        paymentNote,
        recordedBy: localStorage.getItem('userName') || 'admin'
      });

      if (res.data.success) {
        alert('Payment recorded successfully');
        setPaymentAmount('');
        setPaymentNote('');
        setPaymentMode('Cash');
        setShowPaymentForm(false);
        
        // Update selected credit and refresh list
        setSelectedCredit(res.data.data);
        const updatedCredits = credits.map(c => 
          c._id === selectedCredit._id ? res.data.data : c
        );
        setCredits(updatedCredits);
      }
    } catch (err) {
      console.error('Error adding payment:', err);
      alert('Failed to add payment');
    }
  };

  const handleAddOpeningMoney = async () => {
    const amount = Number(openingForm.amount);
    if (!openingForm.customerName.trim() || !openingForm.customerPhone.trim() || !Number.isFinite(amount) || amount <= 0) {
      alert('Please enter name, phone and valid amount');
      return;
    }

    try {
      const res = await api.post('/credits/add-opening', {
        customerName: openingForm.customerName.trim(),
        customerPhone: openingForm.customerPhone.trim(),
        customerDoctor: openingForm.customerDoctor.trim(),
        amount,
        note: openingForm.note.trim(),
        recordedBy: localStorage.getItem('userName') || localStorage.getItem('userRole') || 'admin'
      });

      if (res.data.success) {
        const newOrUpdated = res.data.data;
        setCredits((prev) => {
          const found = prev.some((c) => c._id === newOrUpdated._id);
          if (found) return prev.map((c) => (c._id === newOrUpdated._id ? newOrUpdated : c));
          return [newOrUpdated, ...prev];
        });
        setSelectedCredit(newOrUpdated);
        setOpeningForm({ customerName: '', customerPhone: '', customerDoctor: '', amount: '', note: '' });
        alert('Opening amount added successfully');
      }
    } catch (err) {
      console.error('Error adding opening money:', err);
      alert(err.response?.data?.error || 'Failed to add opening amount');
    }
  };

  const quickMatches = (() => {
    const q = quick.customerName.trim().toLowerCase();
    if (!q || quick.creditId) return [];
    return credits
      .filter((c) => String(c.customerName || '').toLowerCase().includes(q) || String(c.customerPhone || '').includes(q))
      .sort((a, b) => Number(b.remainingAmount || 0) - Number(a.remainingAmount || 0))
      .slice(0, 8);
  })();
  const quickPicked = quick.creditId ? credits.find((c) => c._id === quick.creditId) : null;

  const pickQuickCustomer = (credit) => {
    setQuick((prev) => ({ ...prev, creditId: credit._id, customerName: credit.customerName || '', customerPhone: credit.customerPhone || '' }));
    setQuickOpen(false);
    setTimeout(() => quickAmountRef.current?.focus(), 0);
  };

  const submitQuick = async (typeOverride) => {
    const type = typeOverride || quick.type;
    const amount = Number(quick.amount);
    if (!quick.customerName.trim() && !quick.creditId) { quickNameRef.current?.focus(); return; }
    if (!Number.isFinite(amount) || amount <= 0) { quickAmountRef.current?.focus(); return; }
    if (quickBusy) return;
    setQuickBusy(true);
    setQuickMsg(null);
    try {
      const res = await api.post('/credits/quick', {
        creditId: quick.creditId || undefined,
        customerName: quick.customerName.trim(),
        customerPhone: quick.customerPhone.trim(),
        amount,
        type,
        paymentMode: quick.paymentMode,
        note: quick.note.trim(),
        recordedBy: localStorage.getItem('userName') || localStorage.getItem('userRole') || 'admin'
      });
      const updated = res.data.data;
      setCredits((prev) => (prev.some((c) => c._id === updated._id) ? prev.map((c) => (c._id === updated._id ? updated : c)) : [updated, ...prev]));
      setSelectedCredit(updated);
      setQuickMsg({ ok: true, text: `✓ ${updated.customerName}: ₹${amount.toFixed(2)} ${type === 'udhar' ? 'credit added' : 'payment received'} · Balance now ₹${Number(updated.remainingAmount || 0).toFixed(2)}` });
      setQuick({ ...emptyQuick, type });
      setTimeout(() => quickNameRef.current?.focus(), 0);
    } catch (err) {
      setQuickMsg({ ok: false, text: err.response?.data?.error || 'Could not save the entry' });
    } finally {
      setQuickBusy(false);
    }
  };

  const formatPhoneForWhatsApp = (phone = '') => {
    const digits = String(phone).replace(/\D/g, '');
    if (!digits) return '';

    // Default to India country code when a 10-digit number is provided.
    if (digits.length === 10) return `91${digits}`;
    return digits;
  };

  const buildWhatsAppReminder = (credit) => {
    const amount = (value) => `₹${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const customerName = credit?.customerName || 'Customer';
    const pendingBills = (credit?.bills || [])
      .filter((bill) => bill.billStatus !== 'Paid')
      .map((bill) => ({ ...bill, due: Number(bill.billAmount || 0) - Number(bill.billPaid || 0) }))
      .filter((bill) => bill.due > 0.009);
    const billLines = pendingBills.slice(0, 5).map((bill) => {
      const date = bill.billDate ? new Date(bill.billDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
      const ref = String(bill.invoiceNo || '').startsWith('OPENING-') ? 'Previous balance' : `Invoice ${bill.invoiceNo}`;
      return `• ${ref}${date ? ` (${date})` : ''}: ${amount(bill.due)}`;
    });
    if (pendingBills.length > 5) billLines.push(`• ...and ${pendingBills.length - 5} more`);

    return [
      `Dear ${customerName},`,
      '',
      `Greetings from ${PHARMACY_DETAILS.name}.`,
      `This is a gentle reminder that an outstanding balance of *${amount(credit?.remainingAmount)}* is pending on your account.`,
      ...(billLines.length ? ['', 'Pending bills:', ...billLines] : []),
      '',
      `You may pay at the store or via UPI to *${PHARMACY_DETAILS.upiId}*.`,
      'If you have already made the payment, please ignore this message.',
      '',
      `For any queries, call us at ${PHARMACY_DETAILS.phone}.`,
      '',
      'Thank you for your continued trust.',
      'Warm regards,',
      PHARMACY_DETAILS.name,
    ].join('\n');
  };

  const handleSendWhatsApp = (credit) => {
    const phone = formatPhoneForWhatsApp(credit?.customerPhone);
    if (!phone) {
      alert('Valid customer phone number not found');
      return;
    }

    const message = buildWhatsAppReminder(credit);
    const whatsappUrl = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
    window.open(whatsappUrl, '_blank', 'noopener,noreferrer');
  };

  const formatMoney = (value) => `₹${Number(value || 0).toFixed(2)}`;

  const normalizedSearch = searchTerm.trim().toLowerCase();
  const filteredCredits = credits.filter((credit) => {
    const name = String(credit.customerName || '').toLowerCase();
    const phone = String(credit.customerPhone || '').toLowerCase();
    return name.includes(normalizedSearch) || phone.includes(normalizedSearch);
  });

  const sortCredits = (list) => {
    const next = [...list];
    if (sortBy === 'due-desc') {
      next.sort((a, b) => Number(b.remainingAmount || 0) - Number(a.remainingAmount || 0));
    } else if (sortBy === 'due-asc') {
      next.sort((a, b) => Number(a.remainingAmount || 0) - Number(b.remainingAmount || 0));
    } else if (sortBy === 'name') {
      next.sort((a, b) => String(a.customerName || '').localeCompare(String(b.customerName || '')));
    } else if (sortBy === 'recent') {
      next.sort((a, b) => new Date(b.lastUpdated || b.createdDate || 0) - new Date(a.lastUpdated || a.createdDate || 0));
    }
    return next;
  };

  const sortedCredits = sortCredits(filteredCredits);
  const accountsWithBalance = sortedCredits.filter((c) => Number(c.remainingAmount || 0) > 0);
  const closedAccounts = sortedCredits.filter((c) => Number(c.remainingAmount || 0) <= 0);
  const visibleCredits = accountView === 'active'
    ? accountsWithBalance
    : (accountView === 'closed' ? closedAccounts : sortedCredits);

  const totalDue = accountsWithBalance.reduce((sum, c) => sum + Number(c.remainingAmount || 0), 0);

  useEffect(() => {
    if (!visibleCredits.length) {
      setSelectedCredit(null);
      return;
    }

    if (!selectedCredit || !visibleCredits.some((c) => c._id === selectedCredit._id)) {
      setSelectedCredit(visibleCredits[0]);
      fetchCreditDetails(visibleCredits[0]._id);
    }
  }, [visibleCredits, selectedCredit, fetchCreditDetails]);

  return (
    <div className="credit-ledger-container">
      <div className="credit-header">
        <h1>📋 Credit Ledger (उधारी खाता)</h1>
        <input
          type="text"
          placeholder="Search customer by name or phone..."
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          className="search-input"
        />
        <div className="ledger-stats">
          <div className="stat-card emphasis">
            <span>Active Accounts</span>
            <strong>{accountsWithBalance.length}</strong>
          </div>
          <div className="stat-card alert">
            <span>Total Due</span>
            <strong>{formatMoney(totalDue)}</strong>
          </div>
          <div className="stat-card">
            <span>Closed</span>
            <strong>{closedAccounts.length}</strong>
          </div>
        </div>
      </div>

      {/* QUICK ENTRY — sabse tez: naam, amount, Enter */}
      <div style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 14, padding: 14, margin: '0 0 16px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <strong style={{ fontSize: 14, color: '#0f172a' }}>⚡ Quick Entry</strong>
          <div style={{ display: 'flex', border: '1px solid #cbd5e1', borderRadius: 8, overflow: 'hidden' }}>
            {[['udhar', '➕ Credit'], ['jama', '✅ Payment']].map(([value, label]) => (
              <button key={value} type="button" onClick={() => setQuick((p) => ({ ...p, type: value }))}
                style={{ padding: '8px 14px', fontWeight: 700, fontSize: 13, border: 'none', cursor: 'pointer', background: quick.type === value ? (value === 'udhar' ? '#dc2626' : '#16a34a') : '#fff', color: quick.type === value ? '#fff' : '#475569' }}>
                {label}
              </button>
            ))}
          </div>
          <div style={{ position: 'relative', flex: '2 1 200px' }}>
            <input
              ref={quickNameRef}
              type="text"
              className="form-input"
              style={{ margin: 0 }}
              placeholder="Customer name or phone..."
              value={quick.customerName}
              onChange={(e) => { setQuick((p) => ({ ...p, customerName: e.target.value, creditId: '' })); setQuickOpen(true); }}
              onFocus={() => setQuickOpen(true)}
              onBlur={() => setTimeout(() => setQuickOpen(false), 150)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); if (quickMatches[0]) pickQuickCustomer(quickMatches[0]); else quickAmountRef.current?.focus(); }
              }}
            />
            {quickOpen && quickMatches.length > 0 && (
              <div style={{ position: 'absolute', zIndex: 20, top: '100%', left: 0, right: 0, background: '#fff', border: '1px solid #cbd5e1', borderRadius: 8, boxShadow: '0 8px 20px rgba(0,0,0,.08)', maxHeight: 260, overflowY: 'auto' }}>
                {quickMatches.map((c) => (
                  <div key={c._id} onMouseDown={() => pickQuickCustomer(c)} style={{ padding: '8px 12px', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 13, borderBottom: '1px solid #f1f5f9' }}>
                    <span><b>{c.customerName}</b> <span style={{ color: '#64748b' }}>{c.customerPhone}</span></span>
                    <span style={{ color: Number(c.remainingAmount) > 0 ? '#dc2626' : '#16a34a', fontWeight: 700 }}>₹{Number(c.remainingAmount || 0).toFixed(0)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          {!quick.creditId && (
            <input type="text" className="form-input" style={{ margin: 0, flex: '1 1 130px' }} placeholder="Phone (for new customer)"
              value={quick.customerPhone} onChange={(e) => setQuick((p) => ({ ...p, customerPhone: e.target.value }))} />
          )}
          <input
            ref={quickAmountRef}
            type="number"
            min="0"
            step="0.01"
            className="form-input"
            style={{ margin: 0, flex: '1 1 110px' }}
            placeholder="Amount ₹"
            value={quick.amount}
            onChange={(e) => setQuick((p) => ({ ...p, amount: e.target.value }))}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submitQuick(); } }}
          />
          {quick.type === 'jama' && quickPicked && Number(quickPicked.remainingAmount) > 0 && (
            <button type="button" className="btn-secondary" style={{ margin: 0 }} onClick={() => setQuick((p) => ({ ...p, amount: String(Number(quickPicked.remainingAmount).toFixed(2)) }))}>
              Full ₹{Number(quickPicked.remainingAmount).toFixed(0)}
            </button>
          )}
          {quick.type === 'jama' && (
            <select className="form-input" style={{ margin: 0, flex: '0 1 110px' }} value={quick.paymentMode} onChange={(e) => setQuick((p) => ({ ...p, paymentMode: e.target.value }))}>
              <option value="Cash">Cash</option>
              <option value="Online">Online</option>
              <option value="Check">Check</option>
            </select>
          )}
          <input type="text" className="form-input" style={{ margin: 0, flex: '1 1 140px' }} placeholder="Note (optional)"
            value={quick.note} onChange={(e) => setQuick((p) => ({ ...p, note: e.target.value }))}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submitQuick(); } }} />
          <button type="button" className="btn-primary" style={{ margin: 0, width: 'auto', background: quick.type === 'udhar' ? '#dc2626' : '#16a34a' }} disabled={quickBusy} onClick={() => submitQuick()}>
            {quickBusy ? 'Saving...' : quick.type === 'udhar' ? 'Save Credit ↵' : 'Save Payment ↵'}
          </button>
        </div>
        {quickPicked && (
          <p style={{ margin: '8px 0 0', fontSize: 12, color: '#475569' }}>
            Account: <b>{quickPicked.customerName}</b> · Balance due <b style={{ color: '#dc2626' }}>₹{Number(quickPicked.remainingAmount || 0).toFixed(2)}</b>
            <button type="button" onClick={() => { setQuick((p) => ({ ...p, creditId: '', customerName: '', customerPhone: '' })); quickNameRef.current?.focus(); }} style={{ marginLeft: 8, border: 'none', background: 'none', color: '#0d9488', cursor: 'pointer', fontWeight: 700 }}>change</button>
          </p>
        )}
        {!quickPicked && quick.customerName.trim() && quickMatches.length === 0 && quick.type === 'udhar' && (
          <p style={{ margin: '8px 0 0', fontSize: 12, color: '#b45309' }}>A new account will be created: "{quick.customerName.trim()}"</p>
        )}
        {quickMsg && <p style={{ margin: '8px 0 0', fontSize: 13, fontWeight: 700, color: quickMsg.ok ? '#15803d' : '#dc2626' }}>{quickMsg.text}</p>}
      </div>

      <div className="credit-content">
        {/* Left Panel - Credit List */}
        <div className="credit-list-panel">
          <div className="opening-money-box">
            <div className="opening-money-toggle-row">
              <h3>➕ Add Old Pending Amount</h3>
              <button
                type="button"
                className="btn-toggle-opening"
                onClick={() => setShowOpeningForm((prev) => !prev)}
              >
                {showOpeningForm ? 'No' : 'Yes'}
              </button>
            </div>

            {showOpeningForm && (
              <>
                <input
                  type="text"
                  className="form-input"
                  placeholder="Customer Name"
                  value={openingForm.customerName}
                  onChange={(e) => setOpeningForm((prev) => ({ ...prev, customerName: e.target.value }))}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Phone Number"
                  value={openingForm.customerPhone}
                  onChange={(e) => setOpeningForm((prev) => ({ ...prev, customerPhone: e.target.value }))}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Doctor (optional)"
                  value={openingForm.customerDoctor}
                  onChange={(e) => setOpeningForm((prev) => ({ ...prev, customerDoctor: e.target.value }))}
                />
                <input
                  type="number"
                  min="0"
                  className="form-input"
                  placeholder="Old due amount"
                  value={openingForm.amount}
                  onChange={(e) => setOpeningForm((prev) => ({ ...prev, amount: e.target.value }))}
                />
                <textarea
                  className="form-input"
                  rows="2"
                  placeholder="Note (optional)"
                  value={openingForm.note}
                  onChange={(e) => setOpeningForm((prev) => ({ ...prev, note: e.target.value }))}
                ></textarea>
                <button type="button" className="btn-primary" onClick={handleAddOpeningMoney}>
                  Add Money
                </button>
              </>
            )}
          </div>

          <div className="list-controls">
            <div className="account-tabs">
              <button
                type="button"
                className={`tab-btn ${accountView === 'active' ? 'active' : ''}`}
                onClick={() => setAccountView('active')}
              >
                Active ({accountsWithBalance.length})
              </button>
              <button
                type="button"
                className={`tab-btn ${accountView === 'all' ? 'active' : ''}`}
                onClick={() => setAccountView('all')}
              >
                All ({sortedCredits.length})
              </button>
              <button
                type="button"
                className={`tab-btn ${accountView === 'closed' ? 'active' : ''}`}
                onClick={() => setAccountView('closed')}
              >
                Closed ({closedAccounts.length})
              </button>
            </div>
            <select
              className="sort-select"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
            >
              <option value="due-desc">Sort: Highest Due</option>
              <option value="due-asc">Sort: Lowest Due</option>
              <option value="recent">Sort: Recently Updated</option>
              <option value="name">Sort: Name A-Z</option>
            </select>
          </div>

          <div className="list-header">
            <h3>
              {accountView === 'active' ? 'Active Accounts' : accountView === 'closed' ? 'Closed Accounts' : 'All Accounts'}
              ({visibleCredits.length})
            </h3>
          </div>

          {loading ? (
            <div className="loading">Loading...</div>
          ) : visibleCredits.length === 0 ? (
            <div className="no-credits">No accounts found for this filter</div>
          ) : (
            <div className="credits-list">
              {visibleCredits.map((credit) => (
                <div
                  key={credit._id}
                  className={`credit-card ${selectedCredit?._id === credit._id ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedCredit(credit);
                    fetchCreditDetails(credit._id);
                  }}
                >
                  <div className="card-header">
                    <h4>{credit.customerName}</h4>
                    <span className={`status-badge ${credit.status.toLowerCase()}`}>
                      {credit.status}
                    </span>
                  </div>
                  <div className="card-details">
                    <p className="phone">📱 {credit.customerPhone}</p>
                    {credit.customerDoctor && <p className="doctor">🏥 {credit.customerDoctor}</p>}
                    <p className="updated-at">
                      Updated: {new Date(credit.lastUpdated || credit.createdDate || Date.now()).toLocaleDateString('en-IN')}
                    </p>
                    <div className="amounts">
                      <div className="amount-item">
                        <span className="label">Total Due:</span>
                        <span className="value">{formatMoney(credit.totalAmount)}</span>
                      </div>
                      <div className="amount-item">
                        <span className="label">Paid:</span>
                        <span className="value">{formatMoney(credit.paidAmount)}</span>
                      </div>
                      <div className="amount-item remaining">
                        <span className="label">Remaining:</span>
                        <span className="value">{formatMoney(credit.remainingAmount)}</span>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right Panel - Details */}
        <div className="credit-details-panel">
          {selectedCredit ? (
            <>
              {detailsLoading && (
                <div className="loading">Loading details...</div>
              )}

              <div className="details-header">
                <h2>{selectedCredit.customerName}</h2>
                <span className={`status-badge ${selectedCredit.status.toLowerCase()}`}>
                  {selectedCredit.status}
                </span>
              </div>

              <div className="details-grid">
                <div className="detail-item">
                  <label>Phone</label>
                  <p>{selectedCredit.customerPhone || '-'}</p>
                  <button
                    type="button"
                    className="btn-whatsapp"
                    onClick={() => handleSendWhatsApp(selectedCredit)}
                    disabled={!selectedCredit.customerPhone}
                  >
                    Send WhatsApp Reminder
                  </button>
                </div>
                <div className="detail-item">
                  <label>Doctor</label>
                  <p>{selectedCredit.customerDoctor || '-'}</p>
                </div>
                <div className="detail-item">
                  <label>Current Due</label>
                  <p className="amount">₹{selectedCredit.remainingAmount.toFixed(2)}</p>
                </div>
                <div className="detail-item">
                  <label>Amount Paid</label>
                  <p className="amount">₹{selectedCredit.paidAmount.toFixed(2)}</p>
                </div>
              </div>

              {selectedCredit.remainingAmount > 0 && (
                <div className="payment-section">
                  <h3>💳 Record Payment</h3>
                  <div className="remaining-alert">
                    Remaining Amount: <strong>₹{selectedCredit.remainingAmount.toFixed(2)}</strong>
                  </div>

                  {!showPaymentForm ? (
                    <button onClick={() => setShowPaymentForm(true)} className="btn-primary">
                      Accept Payment
                    </button>
                  ) : (
                    <>
                      <div className="form-group">
                        <label>Payment Amount</label>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          max={Number((selectedCredit.remainingAmount || 0).toFixed(2))}
                          value={paymentAmount}
                          onChange={(e) => setPaymentAmount(e.target.value)}
                          placeholder="Enter amount"
                          className="form-input"
                        />
                        <button type="button" className="btn-secondary" style={{ marginTop: 6 }} onClick={() => setPaymentAmount(String(Number(selectedCredit.remainingAmount || 0).toFixed(2)))}>
                          Full balance ₹{Number(selectedCredit.remainingAmount || 0).toFixed(2)}
                        </button>
                      </div>

                      <div className="form-group">
                        <label>Payment Mode</label>
                        <select
                          value={paymentMode}
                          onChange={(e) => setPaymentMode(e.target.value)}
                          className="form-input"
                        >
                          <option value="Cash">Cash (नकद)</option>
                          <option value="Online">Online (ऑनलाइन)</option>
                          <option value="Check">Check (चेक)</option>
                        </select>
                      </div>

                      <div className="form-group">
                        <label>Notes</label>
                        <textarea
                          value={paymentNote}
                          onChange={(e) => setPaymentNote(e.target.value)}
                          placeholder="Add any notes..."
                          className="form-input"
                          rows="3"
                        ></textarea>
                      </div>

                      <div className="payment-actions-row">
                        <button onClick={handleAddPayment} className="btn-primary">
                          Confirm Payment
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowPaymentForm(false)}
                          className="btn-secondary"
                        >
                          Cancel
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              <div className="bills-section">
                <h3>📑 Bills</h3>
                {(selectedCredit.bills || []).length > 0 ? (
                  <table className="bills-table">
                    <thead>
                      <tr>
                        <th>Invoice</th>
                        <th>Date</th>
                        <th>Amount</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(selectedCredit.bills || []).map((bill, idx) => (
                        <tr key={idx}>
                          <td>
                            <button
                              type="button"
                              className="invoice-link-btn"
                              onClick={() => handleOpenBillByReference(bill)}
                              title={`Open ${bill.invoiceNo}`}
                            >
                              {bill.invoiceNo}
                            </button>
                          </td>
                          <td>{new Date(bill.billDate).toLocaleDateString('en-IN')}</td>
                          <td>₹{bill.billAmount.toFixed(2)}</td>
                          <td>
                            <span className={`status-badge ${bill.billStatus.toLowerCase()}`}>
                              {bill.billStatus}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p>No bills associated</p>
                )}
              </div>

              <div className="payments-section">
                <h3>💰 Payment History</h3>
                {(selectedCredit.payments || []).length > 0 ? (
                  <table className="payments-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Amount</th>
                        <th>Mode</th>
                        <th>Notes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(selectedCredit.payments || []).map((payment, idx) => (
                        <tr key={idx}>
                          <td>{new Date(payment.paymentDate).toLocaleDateString('en-IN')}</td>
                          <td>₹{payment.paymentAmount.toFixed(2)}</td>
                          <td>{payment.paymentMode}</td>
                          <td>{payment.paymentNote || '-'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p>No payment recorded yet</p>
                )}
              </div>
            </>
          ) : (
            <div className="no-selection">
              <p>👈 Select a credit account to view details</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default CreditLedger;
