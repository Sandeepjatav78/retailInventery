const Sale = require('../models/Sale');
const Medicine = require('../models/Medicine');

// Reports are grouped by Indian date, whatever timezone the server runs in.
const TZ_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const istKey = (date, groupBy) => {
  const d = new Date(new Date(date).getTime() + TZ_OFFSET_MS).toISOString();
  if (groupBy === 'year') return d.slice(0, 4);
  if (groupBy === 'month') return d.slice(0, 7);
  return d.slice(0, 10);
};
// "2026-11-28" (Indian date) -> start / end of that day as a real instant.
const istDayStart = (ymd) => new Date(new Date(`${ymd}T00:00:00.000Z`).getTime() - TZ_OFFSET_MS);
const istDayEnd = (ymd) => new Date(istDayStart(ymd).getTime() + 24 * 60 * 60 * 1000 - 1);

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const DOSE_LINE = 'Medical/Dose Charge';

// Cost of one sold line. The cost saved on the bill is used; older bills that
// never saved it fall back to the medicine's current cost price.
const lineCost = (item, costById) => {
  if (String(item.name || '').trim() === DOSE_LINE) return { cost: 0, known: true };
  const saved = Number(item.purchasePrice);
  const unitCost = saved > 0 ? saved : (item.medicineId ? costById.get(String(item.medicineId)) : undefined);
  if (!(unitCost > 0)) return { cost: 0, known: false };
  return { cost: unitCost * (Number(item.quantity) || 0), known: true };
};

const loadSales = async (from, to) => {
  const filter = {};
  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = istDayStart(from);
    if (to) filter.date.$lte = istDayEnd(to);
  }
  const sales = await Sale.find(filter).select('date invoiceNo totalAmount items.medicineId items.name items.quantity items.total items.price items.purchasePrice').lean();
  const ids = new Set();
  sales.forEach((s) => (s.items || []).forEach((it) => {
    if (it.medicineId && !(Number(it.purchasePrice) > 0)) ids.add(String(it.medicineId));
  }));
  const validIds = [...ids].filter((id) => /^[a-f0-9]{24}$/i.test(id));
  const meds = validIds.length ? await Medicine.find({ _id: { $in: validIds } }).select('costPrice').lean() : [];
  const costById = new Map(meds.map((m) => [String(m._id), Number(m.costPrice) || 0]));
  return { sales, costById };
};

// Sign of a line: return bills keep a positive quantity with a negative total.
const lineSign = (item) => (Number(item.total) < 0 ? -1 : 1);

// GET /api/reports/profit?groupBy=day|month|year&from=YYYY-MM-DD&to=YYYY-MM-DD
exports.getProfitReport = async (req, res) => {
  try {
    const groupBy = ['day', 'month', 'year'].includes(req.query.groupBy) ? req.query.groupBy : 'day';
    const { from, to } = req.query;
    const { sales, costById } = await loadSales(from, to);

    const rows = new Map();
    const totals = { sales: 0, cost: 0, profit: 0, bills: 0, unknownCostSales: 0 };
    for (const sale of sales) {
      const key = istKey(sale.date, groupBy);
      if (!rows.has(key)) rows.set(key, { period: key, sales: 0, cost: 0, profit: 0, bills: 0, unknownCostSales: 0 });
      const row = rows.get(key);
      row.bills += 1;
      totals.bills += 1;
      for (const item of sale.items || []) {
        const revenue = Number(item.total) || 0;
        const { cost, known } = lineCost(item, costById);
        const signedCost = cost * lineSign(item);
        row.sales += revenue;
        totals.sales += revenue;
        if (known) {
          row.cost += signedCost;
          row.profit += revenue - signedCost;
          totals.cost += signedCost;
          totals.profit += revenue - signedCost;
        } else {
          // No cost anywhere (manual item not in stock): kept out of profit, shown separately.
          row.unknownCostSales += revenue;
          totals.unknownCostSales += revenue;
        }
      }
    }

    const finish = (r) => {
      const knownSales = r.sales - r.unknownCostSales;
      return {
        ...r,
        sales: round2(r.sales),
        cost: round2(r.cost),
        profit: round2(r.profit),
        unknownCostSales: round2(r.unknownCostSales),
        marginPercent: knownSales > 0 ? round2((r.profit / knownSales) * 100) : 0
      };
    };
    const list = [...rows.values()].sort((a, b) => b.period.localeCompare(a.period)).map(finish);
    return res.json({ groupBy, rows: list, totals: finish(totals) });
  } catch (err) {
    console.error('[Error] getProfitReport:', err.message);
    return res.status(500).json({ message: 'Could not load the profit report' });
  }
};

// GET /api/reports/stock?from=YYYY-MM-DD&to=YYYY-MM-DD&search=
// Per medicine: stock left now (qty, value at CP and MRP) and what was sold in the period (qty, value at CP, sale value).
exports.getStockReport = async (req, res) => {
  try {
    const { from, to } = req.query;
    const search = String(req.query.search || '').trim().toLowerCase();
    const [medicines, { sales, costById }] = await Promise.all([
      Medicine.find({}).select('productName batchNumber quantity looseQty packSize costPrice mrp expiryDate isKachiEntry').lean(),
      loadSales(from, to)
    ]);

    const byName = new Map();
    const rowFor = (name) => {
      const key = String(name || '').trim().toLowerCase();
      if (!byName.has(key)) {
        byName.set(key, { productName: String(name || '').trim(), batches: 0, leftQty: 0, leftCpValue: 0, leftMrpValue: 0, soldQty: 0, soldCpValue: 0, soldSaleValue: 0, unknownCostSold: 0 });
      }
      return byName.get(key);
    };

    for (const med of medicines) {
      const row = rowFor(med.productName);
      const packSize = Number(med.packSize) > 0 ? Number(med.packSize) : 1;
      const qty = (Number(med.quantity) || 0) + (Number(med.looseQty) || 0) / packSize;
      row.batches += 1;
      row.leftQty += qty;
      row.leftCpValue += qty * (Number(med.costPrice) || 0);
      row.leftMrpValue += qty * (Number(med.mrp) || 0);
    }

    for (const sale of sales) {
      for (const item of sale.items || []) {
        if (String(item.name || '').trim() === DOSE_LINE) continue;
        const row = rowFor(item.name);
        const sign = lineSign(item);
        const { cost, known } = lineCost(item, costById);
        row.soldQty += (Number(item.quantity) || 0) * sign;
        row.soldSaleValue += Number(item.total) || 0;
        if (known) row.soldCpValue += cost * sign;
        else row.unknownCostSold += (Number(item.quantity) || 0) * sign;
      }
    }

    let rows = [...byName.values()].filter((r) => Math.abs(r.leftQty) > 1e-6 || Math.abs(r.soldQty) > 1e-6);
    if (search) rows = rows.filter((r) => r.productName.toLowerCase().includes(search));
    rows = rows.map((r) => ({
      ...r,
      leftQty: round2(r.leftQty),
      leftCpValue: round2(r.leftCpValue),
      leftMrpValue: round2(r.leftMrpValue),
      soldQty: round2(r.soldQty),
      soldCpValue: round2(r.soldCpValue),
      soldSaleValue: round2(r.soldSaleValue),
      unknownCostSold: round2(r.unknownCostSold)
    })).sort((a, b) => b.soldCpValue - a.soldCpValue || b.leftCpValue - a.leftCpValue);

    const totals = rows.reduce((t, r) => {
      ['leftQty', 'leftCpValue', 'leftMrpValue', 'soldQty', 'soldCpValue', 'soldSaleValue'].forEach((k) => { t[k] += r[k]; });
      return t;
    }, { leftQty: 0, leftCpValue: 0, leftMrpValue: 0, soldQty: 0, soldCpValue: 0, soldSaleValue: 0 });
    Object.keys(totals).forEach((k) => { totals[k] = round2(totals[k]); });

    return res.json({ rows, totals, itemCount: rows.length });
  } catch (err) {
    console.error('[Error] getStockReport:', err.message);
    return res.status(500).json({ message: 'Could not load the stock report' });
  }
};

// --- Party payment days ---
const PurchaseBill = require('../models/PurchaseBill');
const DAY_MS = 24 * 60 * 60 * 1000;

// Days from invoice date until the bill was fully paid (or, if still due, days it has been open).
const paymentDaysOf = (bill, now = new Date()) => {
  const invoiceDate = new Date(bill.invoiceDate);
  const grandTotal = Number(bill.grandTotal) || 0;
  const history = [...(bill.paymentHistory || [])].filter((p) => p && p.date).sort((a, b) => new Date(a.date) - new Date(b.date));
  let paid = 0;
  let paidOn = null;
  for (const p of history) {
    paid += Number(p.amount) || 0;
    if (paid >= grandTotal - 0.5) { paidOn = new Date(p.date); break; }
  }
  const fullyPaid = (Number(bill.balanceDue) || 0) <= 0.5 || bill.paymentStatus === 'Paid';
  if (fullyPaid) {
    if (!paidOn) return { status: 'Paid', days: null }; // old bill without payment dates
    return { status: 'Paid', days: Math.max(0, Math.round((paidOn - invoiceDate) / DAY_MS)), paidOn };
  }
  return { status: 'Due', days: Math.max(0, Math.floor((now - invoiceDate) / DAY_MS)) };
};
exports.paymentDaysOf = paymentDaysOf;

// GET /api/reports/party-payment-days?from&to — per party: average / max days taken to pay, and bills still open.
exports.getPartyPaymentDays = async (req, res) => {
  try {
    const { from, to } = req.query;
    const filter = {};
    if (from || to) {
      filter.invoiceDate = {};
      if (from) filter.invoiceDate.$gte = istDayStart(from);
      if (to) filter.invoiceDate.$lte = istDayEnd(to);
    }
    const bills = await PurchaseBill.find(filter).select('supplierName invoiceNumber invoiceDate grandTotal balanceDue paymentStatus paymentHistory').lean();
    const parties = new Map();
    for (const bill of bills) {
      const key = String(bill.supplierName || '').trim().toUpperCase();
      if (!parties.has(key)) parties.set(key, { supplierName: bill.supplierName, bills: 0, paidBills: 0, totalPaidDays: 0, maxPaidDays: 0, openBills: 0, openAmount: 0, oldestOpenDays: 0 });
      const p = parties.get(key);
      p.bills += 1;
      const { status, days } = paymentDaysOf(bill);
      if (status === 'Paid' && days !== null) {
        p.paidBills += 1;
        p.totalPaidDays += days;
        p.maxPaidDays = Math.max(p.maxPaidDays, days);
      } else if (status === 'Due') {
        p.openBills += 1;
        p.openAmount += Number(bill.balanceDue) || 0;
        p.oldestOpenDays = Math.max(p.oldestOpenDays, days);
      }
    }
    const rows = [...parties.values()].map(({ totalPaidDays, ...p }) => ({
      ...p,
      openAmount: round2(p.openAmount),
      avgPaidDays: p.paidBills ? Math.round(totalPaidDays / p.paidBills) : null
    })).sort((a, b) => b.oldestOpenDays - a.oldestOpenDays || (b.avgPaidDays ?? 0) - (a.avgPaidDays ?? 0));
    return res.json({ rows });
  } catch (err) {
    console.error('[Error] getPartyPaymentDays:', err.message);
    return res.status(500).json({ message: 'Could not load the party payment report' });
  }
};
