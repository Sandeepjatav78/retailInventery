const mongoose = require('mongoose');
const Medicine = require('../models/Medicine');
const Sale = require('../models/Sale'); // <--- Sale model import is required
const PendingDose = require('../models/PendingDose');
const AuditLog = require('../models/AuditLog');
const PurchaseReturn = require('../models/PurchaseReturn');
const PurchaseBill = require('../models/PurchaseBill');
const Supplier = require('../models/Supplier');
const BillUpload = require('../models/BillUpload');
const BillSaveLock = require('../models/BillSaveLock');
const cloudinary = require('cloudinary').v2;
const { classifyMedicinesWithAI, SCHEDULE_CATEGORIES, SCHEDULE_INFO } = require('../utils/scheduleDetector');

// --- SHARED HELPERS (supplier matching / ledger) ---
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Lower + strip anything that isn't a letter/digit, so "ROSA MEDICAL AGNCY",
// "rosa medical agency", and "ROSA-MEDICAL. AGENCY" all match each other.
const normalizeForMatch = (value = '') => String(value).trim().toLowerCase().replace(/[^a-z0-9]/g, '');

// --- DUPLICATE PURCHASE BILL GUARD ---
// One key per real-world bill: same party + same invoice number, ignoring case,
// spaces and punctuation ("M16-10298" == "m16 10298" == "M16/10298").
const purchaseBillKey = (supplierName, invoiceNumber) => {
  const supplier = normalizeForMatch(supplierName);
  const invoice = normalizeForMatch(invoiceNumber);
  return supplier && invoice ? `${supplier}|${invoice}` : '';
};

// Finds an already-saved bill of this party with this invoice number.
const findDuplicatePurchaseBill = async (supplierName, invoiceNumber, excludeId = null) => {
  const supplierKey = normalizeForMatch(supplierName);
  const invoiceChars = normalizeForMatch(invoiceNumber).split('');
  if (!supplierKey || !invoiceChars.length) return null;
  const sep = '[^a-zA-Z0-9]*';
  const filter = { invoiceNumber: new RegExp(`^${sep}${invoiceChars.map(escapeRegex).join(sep)}${sep}$`, 'i') };
  if (excludeId) filter._id = { $ne: excludeId };
  const candidates = await PurchaseBill.find(filter).select('supplierName invoiceNumber invoiceDate grandTotal').lean();
  return candidates.find((bill) => normalizeForMatch(bill.supplierName) === supplierKey) || null;
};

// Claims the bill key for the length of one save. Returns a release function, or
// null when another save of the same bill is running right now.
const acquireBillSaveLock = async (key) => {
  if (!key) return async () => {};
  const tryCreate = async () => {
    try { await BillSaveLock.create({ _id: key }); return true; }
    catch (err) { if (err?.code === 11000) return false; throw err; }
  };
  let ok = await tryCreate();
  if (!ok) {
    // A lock older than 2 minutes belongs to a request that died: take it over.
    await BillSaveLock.deleteOne({ _id: key, createdAt: { $lt: new Date(Date.now() - 2 * 60 * 1000) } });
    ok = await tryCreate();
  }
  if (!ok) return null;
  return async () => { await BillSaveLock.deleteOne({ _id: key }).catch(() => {}); };
};
const BILL_SAVE_IN_PROGRESS = 'This bill is being saved right now (Save pressed twice, or from another device). No duplicate will be created — refresh the list to check.';

const levenshtein = (a, b) => {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
};

// 0..1 similarity; 1 = identical after normalization.
const similarityRatio = (a, b) => {
  const na = normalizeForMatch(a);
  const nb = normalizeForMatch(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const maxLen = Math.max(na.length, nb.length);
  return 1 - levenshtein(na, nb) / maxLen;
};

const allKnownSupplierNames = async () => {
  const fromBills = await PurchaseBill.distinct('supplierName', { supplierName: { $ne: '', $exists: true } });
  const fromMeds = await Medicine.distinct('partyName', { partyName: { $exists: true, $nin: ['', null] } });
  return [...new Set([...fromBills, ...fromMeds].map((n) => String(n).trim()).filter(Boolean))];
};

// Party details read off a purchase bill only fill fields that are still
// empty — so each new bill completes the profile bit by bit, but never
// overwrites details already saved (or corrected manually by the user).
const SUPPLIER_BILL_FIELDS = ['gstin', 'phone', 'address', 'city', 'state', 'pincode', 'contactPerson', 'email', 'drugLicenseNo'];

const saveSupplierBillBasics = async (name, gstin = '', details = {}) => {
  const cleanName = String(name || '').trim();
  if (!cleanName) return;
  const incoming = { ...details, gstin };
  const normalizedName = normalizeForMatch(cleanName);
  const supplier = await Supplier.findOne({ normalizedName }) || new Supplier({ name: cleanName, normalizedName });
  let changed = supplier.isNew;
  SUPPLIER_BILL_FIELDS.forEach((field) => {
    const value = String(incoming[field] || '').trim();
    if (value && !String(supplier[field] || '').trim()) {
      supplier[field] = value;
      changed = true;
    }
  });
  if (changed) await supplier.save();
};

// Returns { similarTo, ratio } when the given party name is almost certainly a
// typo of an existing party (unless the caller explicitly opted in to a new party).
const ensureNoTypoSupplier = async (supplierName, allowNew = false) => {
  if (allowNew === 'true') return null;
  const nameStr = String(supplierName || '').trim();
  if (!nameStr) return null;
  const candidates = await allKnownSupplierNames();
  let best = null;
  for (const candidate of candidates) {
    if (candidate.toLowerCase() === nameStr.toLowerCase()) return null; // exact party already exists
    const ratio = similarityRatio(nameStr, candidate);
    // Require the same first character to cut down false positives on short names.
    if (ratio >= 0.78 && (candidate[0] || '').toLowerCase() === (nameStr[0] || '').toLowerCase() && (!best || ratio > best.ratio)) {
      best = { similarTo: candidate, ratio: ratio };
    }
  }
  return best;
};

// Lets the frontend build its "Sch." dropdown / ledger filter from one
// source of truth instead of hardcoding the A-Z list in multiple places.
const getScheduleCategories = (_req, res) => {
  res.json({ categories: SCHEDULE_CATEGORIES, info: SCHEDULE_INFO });
};

// Self-heals the Schedule H1/H register with zero manual effort: every time
// the inventory list is loaded, a small batch of medicines that have never
// been AI-classified gets classified right here and cached on the Medicine
// record. Over a handful of page loads the whole catalog (old + new stock)
// converges to fully tagged, without anyone ever clicking a button. Once a
// medicine is tagged it's skipped forever (fast no-op path).
const AUTO_TAG_BATCH_SIZE = 10;
const backgroundAutoTagSchedule = async () => {
  try {
    const untagged = await Medicine.find({
      $or: [{ scheduleAiChecked: { $ne: true } }, { scheduleAiChecked: { $exists: false } }]
    }).select('productName').limit(AUTO_TAG_BATCH_SIZE);

    if (untagged.length === 0) return;

    const aiMap = await classifyMedicinesWithAI(untagged.map((m) => m.productName));
    const writes = untagged.map((med) => {
      const result = aiMap.get(String(med.productName || '').trim());
      return {
        updateOne: {
          filter: { _id: med._id },
          update: { $set: { scheduleCategory: result?.category || 'None', scheduleAiChecked: true } }
        }
      };
    });
    if (writes.length) await Medicine.bulkWrite(writes);
  } catch (err) {
    // Never let this block the inventory list from loading.
    console.error('[Warn] Background schedule auto-tag failed (will retry next load):', err.message);
  }
};

// 1. GET ALL MEDICINES
const getMedicines = async (req, res) => {
  try {
    const userRole = req.user?.role || 'staff';
    const query = userRole === 'admin'
      ? {
          $or: [
            { isKachiEntry: { $ne: true } },
            { isKachiEntry: true, canShowInAdminInventory: true }
          ]
        }
      : { isKachiEntry: { $ne: true } };

    await backgroundAutoTagSchedule();

    const meds = await Medicine.find(query).sort({ productName: 1 });
    res.json(meds);
  } catch (err) {
    console.error('[Error] getMedicines:', err.message);
    res.status(500).json({ message: err.message });
  }
};


// 2.5 GET KNOWN SUPPLIERS (for autocomplete in purchase bill entry)
const getSuppliers = async (_req, res) => {
  try {
    const suppliers = await PurchaseBill.distinct('supplierName', { supplierName: { $ne: '' } });
    const extra = await Medicine.distinct('partyName', { partyName: { $exists: true, $nin: ['', null] } });
    const merged = [...new Set([...suppliers, ...extra])].filter(Boolean).sort((a, b) => a.localeCompare(b));
    res.json(merged);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// 2. SEARCH MEDICINES
const searchMedicines = async (req, res) => {
  const { q, includeOutOfStock } = req.query;
  const userRole = req.user?.role || 'staff';
  if (!q) return res.json([]);
  try {
    // By default, keep suggestions sale-safe by hiding out-of-stock medicines.
    const includeStockZero = String(includeOutOfStock || '').toLowerCase() === 'true' || includeOutOfStock === '1';
    const hideZeroStockOnly = !includeStockZero;

    const filters = [
      {
        $or: [
          { productName: { $regex: q, $options: 'i' } },
          { batchNumber: { $regex: q, $options: 'i' } }
        ]
      }
    ];

    if (hideZeroStockOnly) {
      filters.push({
        $or: [
          { quantity: { $gt: 0 } },
          { looseQty: { $gt: 0 } }
        ]
      });
    }

    if (userRole === 'staff') {
      filters.push({ isKachiEntry: { $ne: true } });
      filters.push({
        hsnCode: { $exists: true, $nin: [null, ''] }
      });
    }

    const query = filters.length > 1 ? { $and: filters } : filters[0];

    const meds = await Medicine.find(query)
      .sort({ expiryDate: 1 }) // <--- 🔥 THIS LINE DOES THE MAGIC (1 = Ascending/Oldest First)
      .limit(20); // Optional: Limit results to keep it fast

    res.json(meds);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// 3. ADD NEW STOCK
const addMedicine = async (req, res) => {
  try {
    // Validation helper
    const validateRequired = (val, fieldName) => {
      if (val === '' || val === null || val === undefined) {
        throw new Error(`${fieldName} is required`);
      }
      return val;
    };

    const safeNumber = (val, fieldName) => {
      if (val === '' || val === null || val === undefined) {
        throw new Error(`${fieldName} is required and must be a number`);
      }
      const num = Number(val);
      if (isNaN(num)) {
        throw new Error(`${fieldName} must be a valid number, got: ${val}`);
      }
      return num;
    };

    // Validate all required fields BEFORE creating the medicine
    validateRequired(req.body.productName, 'Product Name');
    validateRequired(req.body.batchNumber, 'Batch Number');
    validateRequired(req.body.expiryDate, 'Expiry Date');
    
    const mrp = safeNumber(req.body.mrp, 'MRP');
    const sellingPrice = safeNumber(req.body.sellingPrice, 'Selling Price');
    const costPrice = safeNumber(req.body.costPrice, 'Cost Price');
    const doctorPrice = (req.body.doctorPrice !== undefined && req.body.doctorPrice !== '')
      ? safeNumber(req.body.doctorPrice, 'Doctor Price')
      : sellingPrice;

    const medData = {
      ...req.body,
      mrp,
      sellingPrice,
      doctorPrice,
      costPrice,
      quantity: safeNumber(req.body.quantity || 0, 'Quantity'),
      packSize: Number(req.body.packSize) || 10,
      billImage: req.file ? req.file.path : null
    };

    if (req.body.scheduleCategory) {
      // Caller (e.g. admin edit) explicitly picked a schedule — respect it, no AI needed.
      medData.scheduleCategory = req.body.scheduleCategory;
      medData.scheduleAiChecked = true;
    } else {
      // AI-classify this single new medicine (Gemini, with keyword fallback baked in).
      const aiMap = await classifyMedicinesWithAI([req.body.productName]);
      const result = aiMap.get(String(req.body.productName || '').trim());
      medData.scheduleCategory = result?.category || 'None';
      medData.scheduleAiChecked = true;
    }

    const normalizedName = String(medData.productName || '').trim();
    const normalizedBatch = String(medData.batchNumber || '').trim();

    const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const existingMed = await Medicine.findOne({
      productName: { $regex: `^${escapeRegex(normalizedName)}$`, $options: 'i' },
      batchNumber: { $regex: `^${escapeRegex(normalizedBatch)}$`, $options: 'i' }
    });

    if (existingMed) {
      existingMed.quantity = Number(existingMed.quantity || 0) + Number(medData.quantity || 0);
      existingMed.mrp = medData.mrp;
      existingMed.sellingPrice = medData.sellingPrice;
      existingMed.doctorPrice = medData.doctorPrice;
      existingMed.costPrice = medData.costPrice;
      existingMed.packSize = medData.packSize;
      existingMed.gst = medData.gst !== undefined ? Number(medData.gst) : existingMed.gst;
      existingMed.maxDiscount = medData.maxDiscount !== undefined ? Number(medData.maxDiscount) : existingMed.maxDiscount;
      existingMed.hsnCode = medData.hsnCode || existingMed.hsnCode;
      existingMed.expiryDate = medData.expiryDate || existingMed.expiryDate;
      existingMed.partyName = medData.partyName || existingMed.partyName;
      existingMed.purchaseDate = medData.purchaseDate || existingMed.purchaseDate;
      existingMed.purchaseInvoiceNo = medData.purchaseInvoiceNo || existingMed.purchaseInvoiceNo;
      if (medData.billImage) {
        existingMed.billImage = medData.billImage;
      }

      const mergedMed = await existingMed.save();

      AuditLog.create({
        action: 'UPDATE_MEDICINE',
        entityType: 'Medicine',
        entityId: mergedMed._id.toString(),
        message: `Stock merged for ${mergedMed.productName} (${mergedMed.batchNumber})`,
        details: { productName: mergedMed.productName, batchNumber: mergedMed.batchNumber, mergedQuantity: medData.quantity },
        userRole: 'admin'
      }).catch(err => console.error('Audit log error (MERGE_MEDICINE_STOCK):', err.message));

      return res.status(200).json({ ...mergedMed.toObject(), merged: true });
    }

    const newMed = new Medicine({
      ...medData,
      productName: normalizedName,
      batchNumber: normalizedBatch
    });
    const savedMed = await newMed.save();

    AuditLog.create({
      action: 'CREATE_MEDICINE',
      entityType: 'Medicine',
      entityId: savedMed._id.toString(),
      message: `New stock added for ${savedMed.productName}`,
      details: { productName: savedMed.productName, batchNumber: savedMed.batchNumber },
      userRole: 'admin'
    }).catch(err => console.error('Audit log error (CREATE_MEDICINE):', err.message));

    res.status(201).json(savedMed);
  } catch (err) {
    console.error('[Error] addMedicine:', err.message);
    if (err.message && err.message.includes('is required')) {
      return res.status(400).json({ message: `Validation Error: ${err.message}` });
    }
    res.status(500).json({ message: `Server Error: ${err.message}` });
  }
};

// 3B. AUTO-DETECT SCHEDULE (H / H1) — runs every not-yet-checked medicine
// (old stock AND anything created before this feature existed) through
// Gemini in batches, tags None/H/H1, and marks it scheduleAiChecked so it's
// never re-classified again unless the admin edits it. Covers old + new
// medicines alike, as requested.
const autoDetectScheduleH1 = async (req, res) => {
  try {
    const candidates = await Medicine.find({
      $or: [{ scheduleAiChecked: { $ne: true } }, { scheduleAiChecked: { $exists: false } }]
    }).select('productName');

    if (candidates.length === 0) {
      return res.json({ success: true, taggedCount: 0, byCategory: {}, tagged: [] });
    }

    const BATCH_SIZE = 40; // keep each Gemini prompt a reasonable size
    const tagged = [];
    const byCategory = {};

    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      const batch = candidates.slice(i, i + BATCH_SIZE);
      const aiMap = await classifyMedicinesWithAI(batch.map((m) => m.productName));

      const writes = batch.map((med) => {
        const result = aiMap.get(String(med.productName || '').trim());
        const category = result?.category || 'None';
        byCategory[category] = (byCategory[category] || 0) + 1;
        tagged.push({ id: med._id, productName: med.productName, category, confidence: result?.confidence });
        return {
          updateOne: {
            filter: { _id: med._id },
            update: { $set: { scheduleCategory: category, scheduleAiChecked: true } }
          }
        };
      });

      if (writes.length) await Medicine.bulkWrite(writes);
    }

    AuditLog.create({
      action: 'AUTO_TAG_SCHEDULE',
      entityType: 'Medicine',
      entityId: 'bulk',
      message: `AI-classified ${tagged.length} medicine(s) for drug schedule — ${Object.entries(byCategory).filter(([, n]) => n > 0).map(([cat, n]) => `${cat}: ${n}`).join(', ')}`,
      details: { count: tagged.length, byCategory },
      userRole: req.user?.role || 'admin'
    }).catch(err => console.error('Audit log error (AUTO_TAG_SCHEDULE):', err.message));

    res.json({ success: true, taggedCount: tagged.length, byCategory, tagged });
  } catch (err) {
    console.error('[Error] autoDetectScheduleH1:', err.message);
    res.status(500).json({ success: false, message: 'Auto-detect failed', error: err.message });
  }
};

// 4. UPDATE MEDICINE (Fixed Logic)
const updateMedicine = async (req, res) => {
  try {
    // Helper to safely convert to number, or return undefined if missing
    // (returning undefined prevents overwriting existing value with 0)
    const safeNumber = (val) => (val !== undefined && val !== '') ? Number(val) : undefined;

    let updateData = {
      ...req.body,
      // Explicitly cast numeric fields to ensure updates work
      // If a field is not sent, it remains undefined and won't delete the DB value
      mrp: safeNumber(req.body.mrp),
      sellingPrice: safeNumber(req.body.sellingPrice),
      doctorPrice: safeNumber(req.body.doctorPrice),
      costPrice: safeNumber(req.body.costPrice),
      quantity: safeNumber(req.body.quantity),
      looseQty: safeNumber(req.body.looseQty),
      packSize: safeNumber(req.body.packSize), // <--- FIX FOR PACK SIZE
      gst: safeNumber(req.body.gst),
    };

    // An explicit schedule value from the edit form counts as a confirmed,
    // manual decision — stop the AI auto-tagger from ever touching it again.
    if (req.body.scheduleCategory !== undefined && req.body.scheduleCategory !== '') {
      updateData.scheduleAiChecked = true;
    }

    // Expiry date can be corrected from the inventory edit (e.g. expired stock entered with a wrong date).
    if (req.body.expiryDate !== undefined) {
      if (req.body.expiryDate === '') {
        delete updateData.expiryDate;
      } else {
        const expiry = new Date(req.body.expiryDate);
        if (Number.isNaN(expiry.getTime())) return res.status(400).json({ message: 'Invalid expiry date' });
        updateData.expiryDate = expiry;
      }
    }

    // Remove undefined keys so we don't accidentally unset fields
    Object.keys(updateData).forEach(key => updateData[key] === undefined && delete updateData[key]);

    // Handle File Upload
    if (req.file) {
      updateData.billImage = req.file.path;
    }

    const before = await Medicine.findById(req.params.id).select('expiryDate').lean();
    const updatedMed = await Medicine.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true }
    );
    if (!updatedMed) return res.status(404).json({ message: 'Medicine not found' });

    const expiryChanged = before?.expiryDate && updatedMed.expiryDate
      && new Date(before.expiryDate).getTime() !== new Date(updatedMed.expiryDate).getTime();
    AuditLog.create({
      action: 'UPDATE_MEDICINE',
      entityType: 'Medicine',
      entityId: req.params.id,
      message: `Medicine updated (${updatedMed?.productName || ''})${expiryChanged ? ' — expiry date changed' : ''}`,
      details: {
        productName: updatedMed?.productName,
        batchNumber: updatedMed?.batchNumber,
        ...(expiryChanged ? { oldExpiryDate: before.expiryDate, newExpiryDate: updatedMed.expiryDate } : {})
      },
      userRole: req.user?.role || 'admin'
    }).catch(err => console.error('Audit log error (UPDATE_MEDICINE):', err.message));

    res.json(updatedMed);
  } catch (err) {
    console.error("Update Error:", err);
    res.status(400).json({ message: err.message });
  }
};

// 4B. BULK UPDATE — save several edited inventory rows in one request.
// Only these fields can be changed from the inventory grid.
const BULK_EDIT_NUMBER_FIELDS = ['mrp', 'sellingPrice', 'doctorPrice', 'costPrice', 'quantity', 'packSize', 'gst'];
const BULK_EDIT_STRING_FIELDS = ['productName', 'batchNumber', 'hsnCode', 'partyName', 'scheduleCategory'];

const bulkUpdateMedicines = async (req, res) => {
  try {
    const rows = Array.isArray(req.body.updates) ? req.body.updates : [];
    if (rows.length === 0) return res.status(400).json({ message: 'No items to update' });
    if (rows.length > 500) return res.status(400).json({ message: 'At most 500 items can be edited at once' });

    const ops = [];
    for (const row of rows) {
      const id = String(row?._id || '').trim();
      if (!id) return res.status(400).json({ message: 'Every item needs an _id' });
      const update = {};
      BULK_EDIT_NUMBER_FIELDS.forEach((field) => {
        if (row[field] === undefined || row[field] === null || row[field] === '') return;
        const value = Number(row[field]);
        if (!Number.isFinite(value) || value < 0) throw new Error(`${row.productName || id}: invalid ${field}`);
        update[field] = value;
      });
      BULK_EDIT_STRING_FIELDS.forEach((field) => {
        if (row[field] !== undefined && row[field] !== null) update[field] = String(row[field]).trim();
      });
      if (row.expiryDate !== undefined && row.expiryDate !== null && row.expiryDate !== '') {
        const expiry = new Date(row.expiryDate);
        if (Number.isNaN(expiry.getTime())) throw new Error(`${row.productName || id}: invalid expiry date`);
        update.expiryDate = expiry;
      }
      if (update.productName === '' || update.batchNumber === '') throw new Error('Name and Batch cannot be empty');
      if (update.scheduleCategory === '') delete update.scheduleCategory;
      if (update.scheduleCategory !== undefined) {
        if (!SCHEDULE_CATEGORIES.includes(update.scheduleCategory)) throw new Error(`Invalid schedule '${update.scheduleCategory}'`);
        update.scheduleAiChecked = true; // same as single edit: a manual schedule is final
      }
      if (Object.keys(update).length) ops.push({ updateOne: { filter: { _id: id }, update: { $set: update } } });
    }

    const result = ops.length ? await Medicine.bulkWrite(ops) : { matchedCount: 0, modifiedCount: 0 };

    AuditLog.create({
      action: 'BULK_UPDATE_MEDICINE',
      entityType: 'Medicine',
      entityId: 'bulk',
      message: `${result.modifiedCount} medicines updated in bulk edit`,
      details: { ids: rows.map((row) => row._id), matched: result.matchedCount, modified: result.modifiedCount },
      userRole: req.user?.role || 'admin'
    }).catch(err => console.error('Audit log error (BULK_UPDATE_MEDICINE):', err.message));

    return res.json({ success: true, message: `${result.modifiedCount} items updated`, matched: result.matchedCount, modified: result.modifiedCount });
  } catch (err) {
    console.error('[Error] bulkUpdateMedicines:', err.message);
    return res.status(400).json({ message: err.message || 'Bulk update failed' });
  }
};

// 5. DELETE MEDICINE
const deleteMedicine = async (req, res) => {
  try {
    await Medicine.findByIdAndDelete(req.params.id);

    AuditLog.create({
      action: 'DELETE_MEDICINE',
      entityType: 'Medicine',
      entityId: req.params.id,
      message: `Medicine deleted`,
      details: {},
      userRole: 'admin'
    }).catch(err => console.error('Audit log error (DELETE_MEDICINE):', err.message));

    res.json({ message: 'Medicine Deleted Successfully' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// 3B. ADMIN: ADD KACHI ENTRY
const addKachiEntry = async (req, res) => {
  try {
    const productName = String(req.body.productName || '').trim();
    const expiryDate = req.body.expiryDate;
    const costPrice = Number(req.body.costPrice);
    const canShowInAdminInventory = String(req.body.canShowInAdminInventory ?? 'true').toLowerCase() !== 'false';

    if (!productName) {
      return res.status(400).json({ message: 'Product Name is required' });
    }
    if (!expiryDate) {
      return res.status(400).json({ message: 'Expiry is required' });
    }
    if (!Number.isFinite(costPrice) || costPrice < 0) {
      return res.status(400).json({ message: 'Cost Price must be a valid non-negative number' });
    }

    const timeCode = Date.now().toString().slice(-8);
    const batchNumber = `KACHI-${timeCode}`;

    const newEntry = new Medicine({
      productName,
      batchNumber,
      hsnCode: '',
      mrp: costPrice,
      sellingPrice: costPrice,
      doctorPrice: costPrice,
      costPrice,
      gst: 0,
      maxDiscount: 0,
      quantity: 0,
      looseQty: 0,
      packSize: 1,
      expiryDate,
      partyName: 'Kachi Entry',
      purchaseDate: new Date(),
      billImage: req.file ? req.file.path : null,
      isKachiEntry: true,
      canShowInAdminInventory
    });

    const saved = await newEntry.save();

    AuditLog.create({
      action: 'CREATE_KACHI_ENTRY',
      entityType: 'Medicine',
      entityId: saved._id.toString(),
      message: `Kachi entry added for ${saved.productName}`,
      details: { productName: saved.productName, costPrice: saved.costPrice },
      userRole: 'admin'
    }).catch(err => console.error('Audit log error (CREATE_KACHI_ENTRY):', err.message));

    return res.status(201).json(saved);
  } catch (err) {
    console.error('[Error] addKachiEntry:', err.message);
    return res.status(500).json({ message: err.message });
  }
};

// 3C. ADMIN: LIST KACHI ENTRIES
const getKachiEntries = async (req, res) => {
  try {
    const items = await Medicine.find({ isKachiEntry: true }).sort({ createdAt: -1 });
    return res.json(items);
  } catch (err) {
    console.error('[Error] getKachiEntries:', err.message);
    return res.status(500).json({ message: err.message });
  }
};

// 6. EXPIRY ALERTS
const getExpiringMedicines = async (req, res) => {
  try {
    const userRole = req.user?.role || 'staff';
    const today = new Date();
    const futureDate = new Date();

    // 1. Get the number of days from the URL (e.g., ?days=90)
    // 2. If no days provided, DEFAULT to 90 days (3 months)
    const daysThreshold = req.query.days ? parseInt(req.query.days) : 90;

    // Add the days to the current date
    futureDate.setDate(today.getDate() + daysThreshold);

    const query = {
      expiryDate: {
        $gte: today,
        $lte: futureDate
      }
    };

    if (userRole !== 'admin') {
      query.isKachiEntry = { $ne: true };
    }

    const expiring = await Medicine.find(query);

    res.json(expiring);
  } catch (err) {
    console.error('[Error] getExpiringMedicines:', err.message);
    res.status(500).json({ message: err.message });
  }
};

// ---------------------------------------------------------
// --- SPECIAL LOGIC FOR LOOSE SALES (DOSE) ---
// ---------------------------------------------------------

// 7. SELL DOSE (Updates Stock + Creates Sale Record)
const sellLooseMedicine = async (req, res) => {
  const { items, amountCollected, customerName, reason } = req.body;

  try {
    const saleItems = []; // List to save in Sale History

    for (const item of items) {
      const med = await Medicine.findById(item.id);
      if (!med) continue;

      const needed = parseInt(item.count);
      const packSize = med.packSize || 1;

      // --- SAFE STOCK LOGIC (No negative stock) ---
      // Convert all stock to tablets for accurate comparison
      const totalTabsBefore = Math.round((med.quantity || 0) * packSize) + (med.looseQty || 0);

      if (needed > totalTabsBefore) {
        return res.status(400).json({
          success: false,
          message: `Insufficient stock for ${med.productName}. Available: ${totalTabsBefore} tabs, Requested: ${needed} tabs`
        });
      }

      const totalTabsAfter = totalTabsBefore - needed;
      med.quantity = Math.floor(totalTabsAfter / packSize);
      med.looseQty = totalTabsAfter % packSize;

      // Fix for old data missing CP
      if (med.costPrice === undefined) med.costPrice = 0;

      await med.save();

      // Add to Report List
      saleItems.push({
        medicineId: med._id,
        name: med.productName,
        batch: med.batchNumber,
        expiry: med.expiryDate,
        quantity: needed, // Tablets
        price: 0, // Item price is 0 because the total amount was entered manually
        total: 0
      });
    }

    // --- CREATE SALE RECORD (so it shows up in reports) ---
    const newSale = new Sale({
      invoiceNo: `DOSE-${Date.now().toString().slice(-6)}`,
      customerDetails: {
        name: customerName || 'Dose Client',
        phone: '',
        doctor: reason || 'General Dose' // Show the reason in the Doctor field
      },
      items: saleItems,
      totalAmount: amountCollected, // Manual Amount
      paymentMode: 'Cash'
    });

    await newSale.save();

    AuditLog.create({
      action: 'SELL_DOSE',
      entityType: 'Sale',
      entityId: newSale._id.toString(),
      message: `Dose sale created`,
      details: { totalItems: saleItems.length, totalAmount: amountCollected },
      userRole: 'admin'
    }).catch(err => console.error('Audit log error (SELL_DOSE):', err.message));

    res.json({ success: true, message: "Dose Sold & Recorded!" });

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Error: " + err.message });
  }
};

// 8. QUICK SAVE (Pending List)
const addQuickEntry = async (req, res) => {
  try {
    const { amount, reason } = req.body;
    const newEntry = new PendingDose({ amountCollected: amount, reason });
    await newEntry.save();
    res.json({ success: true, message: "Saved to Pending!" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// 9. GET PENDING ENTRIES
const getPendingEntries = async (req, res) => {
  try {
    const list = await PendingDose.find({ isResolved: false }).sort({ date: -1 });
    res.json(list);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// 10. RESOLVE PENDING (Stock Minus + Sale Create)
const resolvePendingEntry = async (req, res) => {
  const { id, items } = req.body;

  try {
    const pending = await PendingDose.findById(id);
    if (!pending) return res.status(404).json({ message: "Entry not found" });

    const saleItems = [];

    for (const item of items) {
      const med = await Medicine.findById(item.id);
      if (med) {
        const needed = parseInt(item.count);
        const packSize = med.packSize || 1;

        const totalTabsBefore = Math.round((med.quantity || 0) * packSize) + (med.looseQty || 0);

        if (needed > totalTabsBefore) {
          return res.status(400).json({
            success: false,
            message: `Insufficient stock for ${med.productName}. Available: ${totalTabsBefore} tabs, Requested: ${needed} tabs`
          });
        }

        const totalTabsAfter = totalTabsBefore - needed;
        med.quantity = Math.floor(totalTabsAfter / packSize);
        med.looseQty = totalTabsAfter % packSize;

        if (med.costPrice === undefined) med.costPrice = 0;
        await med.save();

        saleItems.push({
          medicineId: med._id,
          name: med.productName,
          batch: med.batchNumber,
          quantity: needed,
          price: 0, total: 0
        });
      }
    }

    // CREATE SALE RECORD
    const newSale = new Sale({
      invoiceNo: `DOSE-${Date.now().toString().slice(-6)}`,
      customerDetails: {
        name: 'Pending Resolved',
        doctor: pending.reason
      },
      items: saleItems,
      totalAmount: pending.amountCollected,
      paymentMode: 'Cash'
    });
    await newSale.save();

    AuditLog.create({
      action: 'RESOLVE_PENDING_DOSE',
      entityType: 'PendingDose',
      entityId: id,
      message: `Pending dose resolved`,
      details: { saleId: newSale._id.toString(), amount: pending.amountCollected },
      userRole: 'admin'
    }).catch(err => console.error('Audit log error (RESOLVE_PENDING_DOSE):', err.message));

    // Delete form Pending
    await PendingDose.findByIdAndDelete(id);

    res.json({ success: true, message: "Managed Successfully!" });

  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// ADMIN: Return purchased stock to a wholesaler and retain an auditable bill record.
const createPurchaseReturn = async (req, res) => {
  try {
    const { wholesalerName, supplierBillNumber = '', returnDate, notes = '', items } = req.body;
    if (!String(wholesalerName || '').trim()) return res.status(400).json({ message: 'Wholesaler name is required' });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ message: 'Add at least one medicine to return' });

    const seen = new Set();
    const validated = [];
    for (const item of items) {
      const medicineId = String(item.medicineId || '');
      const returnedStrips = Number(item.returnedStrips || 0);
      const returnedLoose = Number(item.returnedLoose || 0);
      if (!medicineId || seen.has(medicineId) || !Number.isInteger(returnedStrips) || !Number.isInteger(returnedLoose) || returnedStrips < 0 || returnedLoose < 0 || (!returnedStrips && !returnedLoose)) {
        return res.status(400).json({ message: 'Each return item needs a unique medicine batch and valid quantity' });
      }
      seen.add(medicineId);
      const med = await Medicine.findById(medicineId);
      if (!med || med.isKachiEntry) return res.status(404).json({ message: 'A selected medicine was not found' });
      const packSize = Number(med.packSize) || 1;
      const availableTabs = (Math.max(0, Number(med.quantity) || 0) * packSize) + Math.max(0, Number(med.looseQty) || 0);
      const returnedTabs = returnedStrips * packSize + returnedLoose;
      if (returnedTabs > availableTabs) return res.status(400).json({ message: `Insufficient stock for ${med.productName} (${med.batchNumber})` });
      validated.push({ med, returnedStrips, returnedLoose, packSize, returnedTabs, availableTabs });
    }

    let totalAmount = 0;
    const returnItems = [];
    for (const entry of validated) {
      const { med, returnedStrips, returnedLoose, packSize, returnedTabs, availableTabs } = entry;
      const remainingTabs = availableTabs - returnedTabs;
      const unitCost = Number(med.costPrice) || 0;
      const lineTotal = (returnedTabs / packSize) * unitCost;
      med.quantity = Math.floor(remainingTabs / packSize);
      med.looseQty = remainingTabs % packSize;
      await med.save();
      totalAmount += lineTotal;
      returnItems.push({ medicineId: med._id, productName: med.productName, batchNumber: med.batchNumber, expiryDate: med.expiryDate, packSize, returnedStrips, returnedLoose, unitCost, lineTotal, stockBefore: { strips: Math.floor(availableTabs / packSize), loose: availableTabs % packSize }, stockAfter: { strips: med.quantity, loose: med.looseQty } });
    }

    const purchaseReturn = await PurchaseReturn.create({
      returnNumber: `PR-${Date.now().toString().slice(-8)}`, wholesalerName: String(wholesalerName).trim(), supplierBillNumber: String(supplierBillNumber).trim(), returnDate: returnDate || new Date(), notes: String(notes).trim(), items: returnItems, totalAmount: Number(totalAmount.toFixed(2)), createdByRole: req.user?.role || 'admin'
    });
    AuditLog.create({ action: 'CREATE_PURCHASE_RETURN', entityType: 'PurchaseReturn', entityId: purchaseReturn._id.toString(), message: `Purchase return ${purchaseReturn.returnNumber} created for ${purchaseReturn.wholesalerName}`, details: { returnNumber: purchaseReturn.returnNumber, totalAmount: purchaseReturn.totalAmount, itemCount: returnItems.length }, userRole: req.user?.role || 'admin' }).catch(err => console.error('Audit log error (CREATE_PURCHASE_RETURN):', err.message));
    return res.status(201).json(purchaseReturn);
  } catch (err) {
    console.error('[Error] createPurchaseReturn:', err.message);
    return res.status(500).json({ message: 'Could not create purchase return' });
  }
};

const getPurchaseReturns = async (req, res) => {
  try { return res.json(await PurchaseReturn.find().sort({ returnDate: -1, createdAt: -1 }).limit(100)); }
  catch (err) { return res.status(500).json({ message: 'Could not load purchase return history' }); }
};

// ADMIN: Save one complete supplier invoice and add all of its medicines to stock.
// Lightweight check used by the frontend to warn the user (before they fill the
// whole form) that a bill with this supplier + invoice number is already saved.
const checkDuplicateBill = async (req, res) => {
  try {
    const supplierName = String(req.query.supplierName || '').trim();
    const invoiceNumber = String(req.query.invoiceNumber || '').trim();
    if (!supplierName || !invoiceNumber) return res.json({ duplicate: false });

    const duplicate = await findDuplicatePurchaseBill(supplierName, invoiceNumber);

    return res.json({
      duplicate: !!duplicate,
      bill: duplicate ? {
        invoiceNumber: duplicate.invoiceNumber,
        invoiceDate: duplicate.invoiceDate,
        grandTotal: duplicate.grandTotal,
        supplierName: duplicate.supplierName
      } : null
    });
  } catch (err) {
    console.error('[Error] checkDuplicateBill:', err.message);
    return res.status(500).json({ message: 'Could not check duplicate bill' });
  }
};

const createPurchaseBill = async (req, res) => {
  let releaseLock = null;
  try {
    const supplierName = String(req.body.supplierName || '').trim();
    const invoiceNumber = String(req.body.invoiceNumber || '').trim();
    const invoiceDate = req.body.invoiceDate;
    let items;
    try { items = JSON.parse(req.body.items || '[]'); } catch (_) { return res.status(400).json({ message: 'Medicine details are invalid' }); }

    if (!supplierName || !invoiceNumber || !invoiceDate) return res.status(400).json({ message: 'Supplier name, invoice number and invoice date are required' });
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ message: 'Add at least one medicine' });

    const fromUpload = req.body.uploadId ? await BillUpload.findById(req.body.uploadId) : null;

    // Claim the bill before checking, so two saves of it running at once can't both pass the check.
    releaseLock = await acquireBillSaveLock(purchaseBillKey(supplierName, invoiceNumber));
    if (!releaseLock) return res.status(409).json({ message: BILL_SAVE_IN_PROGRESS });

    const duplicate = await findDuplicatePurchaseBill(supplierName, invoiceNumber);
    if (duplicate) {
      // The mobile upload's bill is already in the ledger — close the upload instead of leaving it Pending.
      if (fromUpload && fromUpload.status !== 'Done') {
        await BillUpload.updateOne({ _id: fromUpload._id }, { $set: { status: 'Done', purchaseBillId: duplicate._id, completedAt: new Date(), remark: 'Bill was already saved' } });
        return res.status(409).json({ message: 'This supplier invoice is already saved. The mobile upload has been marked Done.', uploadClosed: true });
      }
      return res.status(409).json({ message: `This bill is already saved: ${duplicate.supplierName} invoice ${duplicate.invoiceNumber}. The same bill will not be saved again and its stock will not be added twice.` });
    }

    const typoCheck = await ensureNoTypoSupplier(supplierName, String(req.body.confirmNewSupplier || ''));
    if (typoCheck) {
      return res.status(409).json({
        message: `Party '${supplierName}' looks like '${typoCheck.similarTo}', which is already in the ledger (${typoCheck.ratio * 100 | 0}% match). Is it the same party? If so, use the correct name; otherwise confirm creating a new ledger.`,
        similarTo: typoCheck.similarTo,
        ratio: Math.round(typoCheck.ratio * 100),
        confirmable: true
      });
    }

    const number = (value, fallback = 0) => value === '' || value === null || value === undefined ? fallback : Number(value);
    const preItems = items.map((item, index) => {
      const productName = String(item.productName || '').trim();
      const batchNumber = String(item.batchNumber || '').trim();
      const expiryDate = item.expiryDate;
      const quantity = number(item.quantity);
      const freeQuantity = number(item.freeQuantity);
      const mrp = number(item.mrp);
      const rate = number(item.rate);
      const netRate = number(item.netRate, rate);
      const sellingPrice = number(item.sellingPrice, rate);
      const discount = number(item.discount);
      const gst = number(item.gst);
      if (!productName || !batchNumber || !expiryDate || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(mrp) || mrp < 0 || !Number.isFinite(rate) || rate < 0 || !Number.isFinite(netRate) || netRate < 0 || !Number.isFinite(sellingPrice) || sellingPrice < 0 || !Number.isFinite(freeQuantity) || freeQuantity < 0 || !Number.isFinite(discount) || discount < 0 || !Number.isFinite(gst) || gst < 0) {
        throw new Error(`Medicine row ${index + 1} has missing or invalid details`);
      }
      const gross = quantity * rate;
      const discountAmount = gross * (discount / 100);
      const taxableAmount = gross - discountAmount;
      return { productName, packing: String(item.packing || '').trim(), batchNumber, manufacturer: String(item.manufacturer || '').trim(), hsnCode: String(item.hsnCode || '').trim(), expiryDate, quantity, freeQuantity, mrp, rate, netRate, sellingPrice, discount, gst, gross, discountAmount, taxableAmount };
    });

    const subtotal = preItems.reduce((sum, item) => sum + item.gross, 0);
    const discountTotal = preItems.reduce((sum, item) => sum + item.discountAmount, 0);
    const taxableTotal = preItems.reduce((sum, item) => sum + item.taxableAmount, 0);
    // Extra bill discount is deducted (proportionally per item) from the taxable
    // amount BEFORE GST is computed, same as the item-level discount already is.
    const additionalDiscount = Math.max(0, Math.min(number(req.body.additionalDiscount), taxableTotal));
    const validItems = preItems.map(({ gross, taxableAmount, discountAmount, ...item }) => {
      const share = taxableTotal > 0 ? taxableAmount / taxableTotal : 0;
      const taxableAfterExtraDiscount = taxableAmount - additionalDiscount * share;
      const gstAmount = taxableAfterExtraDiscount * (item.gst / 100);
      const lineAmount = Number((taxableAmount + gstAmount).toFixed(2));
      return { ...item, amount: lineAmount, taxableAmount, discountAmount, gstAmount };
    });

    let gstTotal, roundOff, grandTotal;
    gstTotal = validItems.reduce((sum, item) => sum + item.gstAmount, 0);
    const preRoundTotal = subtotal - discountTotal - additionalDiscount + gstTotal;
    roundOff = Number((Math.round(preRoundTotal) - preRoundTotal).toFixed(2));
    grandTotal = Number((preRoundTotal + roundOff).toFixed(2));

    let rawPaymentStatus = String(req.body.paymentStatus || 'Credit').trim();
    let amountPaid = Number(req.body.amountPaid || 0);
    if (rawPaymentStatus === 'Paid') {
      amountPaid = grandTotal;
    } else if (rawPaymentStatus === 'Credit' && !req.body.amountPaid) {
      amountPaid = 0;
    }
    amountPaid = Math.min(grandTotal, Math.max(0, amountPaid));
    const balanceDue = Number(Math.max(0, grandTotal - amountPaid).toFixed(2));
    let paymentStatus = 'Credit';
    if (balanceDue <= 0) paymentStatus = 'Paid';
    else if (amountPaid > 0) paymentStatus = 'Partial';

    const paymentRemarks = String(req.body.paymentRemarks || req.body.notes || '').trim();
    const paymentHistory = [];
    if (amountPaid > 0) {
      paymentHistory.push({
        date: invoiceDate ? new Date(invoiceDate) : new Date(),
        amount: amountPaid,
        paymentMode: String(req.body.paymentMode || 'Cash'),
        remark: 'Initial bill payment'
      });
    }

    // Mobile upload pages + any extra pages attached on the web are all kept with the bill.
    const billImagePaths = [
      ...(fromUpload ? fromUpload.pages.map((page) => page.url) : []),
      ...(Array.isArray(req.files) ? req.files.map(f => f.path) : [])
    ];
    const primaryBillImage = billImagePaths[0] || null;

    // Look up which items are brand-new medicines first, so their schedule
    // (H/H1/None) can be AI-classified in ONE batched Gemini call instead of
    // one call per item.
    const existingByItem = new Map();
    for (const item of validItems) {
      const existing = await Medicine.findOne({ productName: { $regex: `^${item.productName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' }, batchNumber: { $regex: `^${item.batchNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
      existingByItem.set(item, existing);
    }
    const newItemNames = validItems.filter((item) => !existingByItem.get(item)).map((item) => item.productName);
    const newItemScheduleMap = newItemNames.length ? await classifyMedicinesWithAI(newItemNames) : new Map();

    for (const item of validItems) {
      const existing = existingByItem.get(item);
      const stockAdded = item.quantity + item.freeQuantity;
      const medicineData = { mrp: item.mrp, sellingPrice: item.sellingPrice, doctorPrice: item.sellingPrice, costPrice: item.netRate || item.rate, gst: item.gst, hsnCode: item.hsnCode, expiryDate: item.expiryDate, partyName: supplierName, purchaseDate: invoiceDate, purchaseInvoiceNo: invoiceNumber, billImage: primaryBillImage };
      if (existing) {
        existing.quantity = Number(existing.quantity || 0) + stockAdded;
        Object.assign(existing, medicineData);
        await existing.save();
      } else {
        const scheduleResult = newItemScheduleMap.get(String(item.productName || '').trim());
        await Medicine.create({ productName: item.productName, batchNumber: item.batchNumber, quantity: stockAdded, packSize: 1, scheduleCategory: scheduleResult?.category || 'None', scheduleAiChecked: true, ...medicineData });
      }
    }

    const bill = await PurchaseBill.create({
      supplierName,
      supplierGstin: String(req.body.supplierGstin || '').trim(),
      invoiceNumber,
      invoiceDate,
      billType: String(req.body.billType || 'Credit'),
      paymentMode: String(req.body.paymentMode || 'Credit'),
      notes: String(req.body.notes || '').trim(),
      billImage: primaryBillImage,
      billImages: billImagePaths,
      items: validItems.map(({ taxableAmount, discountAmount, gstAmount, ...item }) => item),
      subtotal: Number(subtotal.toFixed(2)),
      discountTotal: Number(discountTotal.toFixed(2)),
      additionalDiscount: Number(additionalDiscount.toFixed(2)),
      gstTotal: Number(gstTotal.toFixed(2)),
      roundOff,
      grandTotal,
      amountPaid: Number(amountPaid.toFixed(2)),
      balanceDue,
      paymentStatus,
      paymentRemarks,
      paymentHistory,
      createdBy: req.user?.role || 'admin'
    });
    await saveSupplierBillBasics(supplierName, req.body.supplierGstin, {
      phone: req.body.supplierPhone,
      address: req.body.supplierAddress,
      city: req.body.supplierCity,
      state: req.body.supplierState,
      pincode: req.body.supplierPincode,
      contactPerson: req.body.supplierContactPerson,
      email: req.body.supplierEmail,
      drugLicenseNo: req.body.supplierDrugLicenseNo
    });

    if (fromUpload) {
      await BillUpload.updateOne({ _id: fromUpload._id }, { $set: { status: 'Done', purchaseBillId: bill._id, completedAt: new Date() } });
    }
    // Same bill entered without opening its mobile upload: close pending uploads whose AI scan
    // found this supplier + invoice number, so they don't stay in the Pending list.
    await closeMatchingPendingUploads(bill).catch((err) => console.error('[Warn] closeMatchingPendingUploads:', err.message));

    AuditLog.create({ action: 'CREATE_PURCHASE_BILL', entityType: 'PurchaseBill', entityId: bill._id.toString(), message: `Purchase invoice ${invoiceNumber} saved`, details: { supplierName, invoiceNumber, itemCount: validItems.length, grandTotal, balanceDue, paymentStatus }, userRole: req.user?.role || 'admin' }).catch(err => console.error('Audit log error (CREATE_PURCHASE_BILL):', err.message));
    return res.status(201).json(bill);
  } catch (err) {
    console.error('[Error] createPurchaseBill:', err.message);
    return res.status(400).json({ message: err.message || 'Could not save purchase bill' });
  } finally {
    if (releaseLock) await releaseLock();
  }
};

const updatePurchaseBill = async (req, res) => {
  try {
    const billId = req.params.id;
    const existingBill = await PurchaseBill.findById(billId);
    if (!existingBill) return res.status(404).json({ message: 'Purchase bill not found.' });

    const supplierName = String(req.body.supplierName || '').trim();
    const invoiceNumber = String(req.body.invoiceNumber || '').trim();
    const invoiceDate = req.body.invoiceDate;
    let items;
    try { items = JSON.parse(req.body.items || '[]'); } catch (_) { return res.status(400).json({ message: 'Medicine details are invalid' }); }

    if (!supplierName || !invoiceNumber || !invoiceDate) return res.status(400).json({ message: 'Supplier name, invoice number and invoice date are required' });
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ message: 'Add at least one medicine' });

    const duplicate = await findDuplicatePurchaseBill(supplierName, invoiceNumber, billId);
    if (duplicate) return res.status(409).json({ message: `This party's invoice ${duplicate.invoiceNumber} is already saved in another bill` });

    const number = (value, fallback = 0) => value === '' || value === null || value === undefined ? fallback : Number(value);
    const preItems = items.map((item, index) => {
      const productName = String(item.productName || '').trim();
      const batchNumber = String(item.batchNumber || '').trim();
      const expiryDate = item.expiryDate;
      const quantity = number(item.quantity);
      const freeQuantity = number(item.freeQuantity);
      const mrp = number(item.mrp);
      const rate = number(item.rate);
      const netRate = number(item.netRate, rate);
      const sellingPrice = number(item.sellingPrice, rate);
      const discount = number(item.discount);
      const gst = number(item.gst);
      if (!productName || !batchNumber || !expiryDate || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(mrp) || mrp < 0 || !Number.isFinite(rate) || rate < 0 || !Number.isFinite(netRate) || netRate < 0 || !Number.isFinite(sellingPrice) || sellingPrice < 0 || !Number.isFinite(freeQuantity) || freeQuantity < 0 || !Number.isFinite(discount) || discount < 0 || !Number.isFinite(gst) || gst < 0) {
        throw new Error(`Medicine row ${index + 1} has missing or invalid details`);
      }
      const gross = quantity * rate;
      const discountAmount = gross * (discount / 100);
      const taxableAmount = gross - discountAmount;
      return { productName, packing: String(item.packing || '').trim(), batchNumber, manufacturer: String(item.manufacturer || '').trim(), hsnCode: String(item.hsnCode || '').trim(), expiryDate, quantity, freeQuantity, mrp, rate, netRate, sellingPrice, discount, gst, gross, discountAmount, taxableAmount };
    });

    const subtotal = preItems.reduce((sum, item) => sum + item.gross, 0);
    const discountTotal = preItems.reduce((sum, item) => sum + item.discountAmount, 0);
    const taxableTotal = preItems.reduce((sum, item) => sum + item.taxableAmount, 0);
    // Extra bill discount is deducted (proportionally per item) from the taxable
    // amount BEFORE GST is computed, same as the item-level discount already is.
    const additionalDiscount = Math.max(0, Math.min(number(req.body.additionalDiscount), taxableTotal));
    const validItems = preItems.map(({ gross, taxableAmount, discountAmount, ...item }) => {
      const share = taxableTotal > 0 ? taxableAmount / taxableTotal : 0;
      const taxableAfterExtraDiscount = taxableAmount - additionalDiscount * share;
      const gstAmount = taxableAfterExtraDiscount * (item.gst / 100);
      const lineAmount = Number((taxableAmount + gstAmount).toFixed(2));
      return { ...item, amount: lineAmount, taxableAmount, discountAmount, gstAmount };
    });

    let gstTotal, roundOff, grandTotal;
    gstTotal = validItems.reduce((sum, item) => sum + item.gstAmount, 0);
    const preRoundTotal = subtotal - discountTotal - additionalDiscount + gstTotal;
    roundOff = Number((Math.round(preRoundTotal) - preRoundTotal).toFixed(2));
    grandTotal = Number((preRoundTotal + roundOff).toFixed(2));

    // Revert OLD stock first (so edited/deleted lines don't leave phantom stock)
    for (const oldItem of existingBill.items || []) {
      const med = await Medicine.findOne({ productName: { $regex: `^${oldItem.productName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' }, batchNumber: { $regex: `^${oldItem.batchNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
      if (!med) continue;
      const revertQty = Number(oldItem.quantity || 0) + Number(oldItem.freeQuantity || 0);
      med.quantity = Math.max(0, Number(med.quantity || 0) - revertQty);
      if (med.quantity === 0) await Medicine.deleteOne({ _id: med._id });
      else await med.save();
    }

    const newBillImagePaths = Array.isArray(req.files) ? req.files.map(f => f.path) : [];
    const updatedBillImages = newBillImagePaths.length > 0 ? newBillImagePaths : (existingBill.billImages && existingBill.billImages.length > 0 ? existingBill.billImages : (existingBill.billImage ? [existingBill.billImage] : []));
    const updatedPrimaryBillImage = updatedBillImages[0] || null;

    // Apply NEW stock (batch AI-classify schedule for brand-new items first)
    const existingByUpdateItem = new Map();
    for (const item of validItems) {
      const existing = await Medicine.findOne({ productName: { $regex: `^${item.productName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' }, batchNumber: { $regex: `^${item.batchNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
      existingByUpdateItem.set(item, existing);
    }
    const newUpdateItemNames = validItems.filter((item) => !existingByUpdateItem.get(item)).map((item) => item.productName);
    const newUpdateScheduleMap = newUpdateItemNames.length ? await classifyMedicinesWithAI(newUpdateItemNames) : new Map();

    for (const item of validItems) {
      const existing = existingByUpdateItem.get(item);
      const stockAdded = item.quantity + item.freeQuantity;
      const medicineData = { mrp: item.mrp, sellingPrice: item.sellingPrice, doctorPrice: item.sellingPrice, costPrice: item.netRate || item.rate, gst: item.gst, hsnCode: item.hsnCode, expiryDate: item.expiryDate, partyName: supplierName, purchaseDate: invoiceDate, purchaseInvoiceNo: invoiceNumber, billImage: updatedPrimaryBillImage };
      if (existing) {
        existing.quantity = Number(existing.quantity || 0) + stockAdded;
        Object.assign(existing, medicineData);
        await existing.save();
      } else {
        const scheduleResult = newUpdateScheduleMap.get(String(item.productName || '').trim());
        await Medicine.create({ productName: item.productName, batchNumber: item.batchNumber, quantity: stockAdded, packSize: 1, scheduleCategory: scheduleResult?.category || 'None', scheduleAiChecked: true, ...medicineData });
      }
    }

    // Keep existing payment records; recompute status from new total
    let amountPaid = Math.min(Number(existingBill.amountPaid || 0), grandTotal);
    const balanceDue = Number(Math.max(0, grandTotal - amountPaid).toFixed(2));
    let paymentStatus = 'Credit';
    if (balanceDue <= 0) paymentStatus = 'Paid';
    else if (amountPaid > 0) paymentStatus = 'Partial';

    existingBill.supplierName = supplierName;
    existingBill.supplierGstin = String(req.body.supplierGstin || '').trim();
    existingBill.invoiceNumber = invoiceNumber;
    existingBill.invoiceDate = invoiceDate;
    existingBill.billType = String(req.body.billType || 'Credit');
    existingBill.paymentMode = String(req.body.paymentMode || 'Credit');
    existingBill.notes = String(req.body.notes || '').trim();
    existingBill.billImage = updatedPrimaryBillImage;
    existingBill.billImages = updatedBillImages;
    existingBill.items = validItems.map(({ taxableAmount, discountAmount, gstAmount, ...item }) => item);
    existingBill.subtotal = Number(subtotal.toFixed(2));
    existingBill.discountTotal = Number(discountTotal.toFixed(2));
    existingBill.additionalDiscount = Number(additionalDiscount.toFixed(2));
    existingBill.gstTotal = Number(gstTotal.toFixed(2));
    existingBill.roundOff = roundOff;
    existingBill.grandTotal = grandTotal;
    existingBill.amountPaid = Number(amountPaid.toFixed(2));
    existingBill.balanceDue = balanceDue;
    existingBill.paymentStatus = paymentStatus;
    existingBill.paymentRemarks = String(req.body.paymentRemarks || req.body.notes || '').trim();
    await existingBill.save();

    AuditLog.create({ action: 'UPDATE_PURCHASE_BILL', entityType: 'PurchaseBill', entityId: existingBill._id.toString(), message: `Purchase invoice ${invoiceNumber} updated`, details: { supplierName, invoiceNumber, itemCount: validItems.length, grandTotal, balanceDue, paymentStatus }, userRole: req.user?.role || 'admin' }).catch(err => console.error('Audit log error (UPDATE_PURCHASE_BILL):', err.message));
    return res.json(existingBill);
  } catch (err) {
    console.error('[Error] updatePurchaseBill:', err.message);
    return res.status(400).json({ message: err.message || 'Could not update purchase bill' });
  }
};

const getPurchaseBills = async (req, res) => {
  try {
    const { search = '', supplier, from, to, status, page = 1, limit = 50 } = req.query;
    const duplicatesOnly = ['1', 'true'].includes(String(req.query.duplicates || ''));
    const filter = {};
    if (search) {
      // Also match the note / remark typed when the bill photo was uploaded from mobile.
      const q = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const uploads = await BillUpload.find({ purchaseBillId: { $ne: null }, $or: [{ note: q }, { remark: q }] }).select('purchaseBillId').limit(500).lean();
      filter.$or = [
        { supplierName: q }, { invoiceNumber: q }, { notes: q },
        ...(uploads.length ? [{ _id: { $in: uploads.map((u) => u.purchaseBillId) } }] : [])
      ];
    }
    if (supplier) filter.supplierName = new RegExp(`^${supplier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    if (status && status !== 'ALL' && status !== 'all') filter.paymentStatus = status;
    // Duplicate view looks across all dates: a copy can be saved on a different day than the original.
    // A search for a specific bill (invoice no. / note) looks across all dates too.
    if ((from || to) && !duplicatesOnly && !search) {
      filter.invoiceDate = {};
      if (from) filter.invoiceDate.$gte = new Date(from);
      if (to) filter.invoiceDate.$lte = new Date(new Date(to).setHours(23, 59, 59, 999));
    }
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));

    // Bills that share party + invoice number with another bill (across all bills).
    const keyed = await PurchaseBill.find({}).select('supplierName invoiceNumber').lean();
    const groups = new Map();
    for (const b of keyed) {
      const key = purchaseBillKey(b.supplierName, b.invoiceNumber);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(String(b._id));
    }
    const duplicateKeyById = new Map();
    for (const [key, ids] of groups) if (ids.length > 1) ids.forEach((id) => duplicateKeyById.set(id, key));

    let bills;
    let total;
    if (duplicatesOnly) {
      filter._id = { $in: [...duplicateKeyById.keys()].map((id) => new mongoose.Types.ObjectId(id)) };
      // Copies of one bill sit next to each other, newest bill first.
      const all = await PurchaseBill.find(filter).sort({ invoiceDate: -1, createdAt: -1 }).lean();
      const groupOrder = new Map();
      all.forEach((b) => { const key = duplicateKeyById.get(String(b._id)); if (!groupOrder.has(key)) groupOrder.set(key, groupOrder.size); });
      all.sort((a, b) => groupOrder.get(duplicateKeyById.get(String(a._id))) - groupOrder.get(duplicateKeyById.get(String(b._id))) || new Date(a.createdAt) - new Date(b.createdAt));
      total = all.length;
      bills = all.slice((pageNum - 1) * limitNum, pageNum * limitNum);
    } else {
      [bills, total] = await Promise.all([
        PurchaseBill.find(filter).sort({ invoiceDate: -1, createdAt: -1 }).skip((pageNum - 1) * limitNum).limit(limitNum).lean(),
        PurchaseBill.countDocuments(filter)
      ]);
    }
    bills.forEach((b) => { b.isDuplicate = duplicateKeyById.has(String(b._id)); });
    const summary = bills.reduce((acc, b) => {
      acc.totalBills += 1;
      acc.totalPurchased += Number(b.grandTotal || 0);
      acc.totalPaid += Number(b.amountPaid || 0);
      acc.totalDue += Number(b.balanceDue ?? Math.max(0, (b.grandTotal || 0) - (b.amountPaid || 0)));
      return acc;
    }, { totalBills: 0, totalPurchased: 0, totalPaid: 0, totalDue: 0 });
    return res.json({ bills, summary, total, page: pageNum, limit: limitNum, duplicateBillCount: duplicateKeyById.size });
  } catch (err) {
    console.error('[Error] getPurchaseBills:', err.message);
    return res.status(500).json({ message: 'Could not load purchase bills' });
  }
};

// ADMIN: Delete a purchase bill and revert the stock it had added.
const deletePurchaseBill = async (req, res) => {
  try {
    const billId = req.params.id;
    const bill = await PurchaseBill.findById(billId);
    if (!bill) return res.status(404).json({ message: 'Purchase bill not found.' });

    for (const item of bill.items || []) {
      const med = await Medicine.findOne({ productName: { $regex: `^${item.productName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' }, batchNumber: { $regex: `^${item.batchNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
      if (!med) continue;
      const revertQty = Number(item.quantity || 0) + Number(item.freeQuantity || 0);
      med.quantity = Math.max(0, Number(med.quantity || 0) - revertQty);
      if (med.quantity === 0) await Medicine.deleteOne({ _id: med._id });
      else await med.save();
    }

    await PurchaseBill.deleteOne({ _id: billId });

    AuditLog.create({ action: 'DELETE_PURCHASE_BILL', entityType: 'PurchaseBill', entityId: billId, message: `Purchase invoice ${bill.invoiceNumber} deleted`, details: { supplierName: bill.supplierName, invoiceNumber: bill.invoiceNumber, grandTotal: bill.grandTotal }, userRole: req.user?.role || 'admin' }).catch(err => console.error('Audit log error (DELETE_PURCHASE_BILL):', err.message));
    return res.json({ message: 'Purchase bill deleted and stock adjusted.' });
  } catch (err) {
    console.error('[Error] deletePurchaseBill:', err.message);
    return res.status(500).json({ message: 'Could not delete the bill.' });
  }
};

// Clean & normalize items extracted by the AI scanner:
// - merge pure-FREE lines into their parent item's freeQuantity
// - merge exact duplicates (same name + batch)
// - derive rate from line amount when rate is missing
// - cross-check GST % against the printed line amount (fixes CGST/SGST half-reads)
// - collect warnings for rows the user must fix manually
const VALID_GST_RATES = [0, 5, 12, 18, 28, 40];

// Same formula the bill save uses: paid qty × rate, less item discount, plus GST.
const scannedLineAmount = (row, gst = row.gst) => row.quantity * row.rate * (1 - row.discount / 100) * (1 + gst / 100);
const amountMatches = (calc, printed) => Math.abs(calc - printed) <= Math.max(0.05, printed * 0.0015);

const cleanScannedItems = (items = []) => {
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const str = (v) => String(v ?? '').trim();
  const stripFreeWords = (name) => str(name).toLowerCase().replace(/\b(free|foc|n\.c\.?|nc|with purchase|complementary)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const similarName = (a, b) => {
    const sa = stripFreeWords(a);
    const sb = stripFreeWords(b);
    if (!sa || !sb) return false;
    return sa === sb || sa.includes(sb) || sb.includes(sa);
  };

  const rows = items.map(item => ({
    productName: str(item.productName),
    packing: str(item.packing),
    manufacturer: str(item.manufacturer),
    batchNumber: str(item.batchNumber),
    hsnCode: str(item.hsnCode),
    expiryDate: str(item.expiryDate),
    mrp: Math.max(0, num(item.mrp)),
    rate: Math.max(0, num(item.rate)),
    netRate: Math.max(0, num(item.netRate ?? item.rate)),
    sellingPrice: Math.max(0, num(item.sellingPrice)),
    discount: Math.max(0, num(item.discount)),
    gst: Math.max(0, num(item.gst)),
    quantity: Math.max(1, num(item.quantity)),
    freeQuantity: Math.max(0, num(item.freeQuantity)),
    amount: Math.max(0, num(item.amount))
  })).filter(r => r.productName);

  // 0. GST cross-check. Bills print SGST/CGST as separate half columns (9 + 9 for 18%)
  // and often mix 5% medicines with 18% cosmetics/FMCG, so the AI sometimes returns half
  // the rate or a neighbour row's/column's value. The printed line amount tells us the
  // real rate: keep the AI's GST if it matches, otherwise pick the one valid slab that does.
  const hasAmount = (row) => row.amount > 0 && row.rate > 0 && row.quantity > 0;
  // Some bills print the line amount BEFORE GST — then the amount can't tell us the rate.
  // Decide that once for the whole bill from the rows the AI read consistently.
  const billAmountsPreTax = (() => {
    const sure = rows.filter(r => hasAmount(r) && r.gst > 0 && r.discount !== r.gst / 2);
    const preTax = sure.filter(r => amountMatches(scannedLineAmount(r, 0), r.amount)).length;
    const withTax = sure.filter(r => amountMatches(scannedLineAmount(r), r.amount)).length;
    return preTax > withTax;
  })();
  for (const row of rows) {
    const validGst = VALID_GST_RATES.includes(row.gst);
    const rowHasAmount = hasAmount(row);
    if (validGst && rowHasAmount && amountMatches(scannedLineAmount(row, billAmountsPreTax ? 0 : row.gst), row.amount)) continue;
    // Disc% equal to half the GST = the SGST/CGST column was read as discount (e.g. 9 on an
    // 18% row). Work the real discount back out of the printed amount.
    if (validGst && rowHasAmount && row.gst > 0 && row.discount === row.gst / 2) {
      const taxFactor = billAmountsPreTax ? 1 : 1 + row.gst / 100;
      const discount = (1 - row.amount / (row.quantity * row.rate * taxFactor)) * 100;
      if (discount > -0.05 && discount < 100) {
        row.discount = Math.max(0, Number(discount.toFixed(2)));
        continue;
      }
    }
    const amountIsPreTax = rowHasAmount && row.gst > 0 && billAmountsPreTax;
    const matching = rowHasAmount && !amountIsPreTax
      ? VALID_GST_RATES.filter(g => (g > 0 || row.gst === 0) && amountMatches(scannedLineAmount(row, g), row.amount))
      : [];
    if (matching.length === 1) {
      row.gst = matching[0];
    } else if (!validGst && VALID_GST_RATES.includes(row.gst * 2)) {
      // Only one of CGST/SGST was read (e.g. 9 instead of 18)
      row.gst = row.gst * 2;
      row.gstIssue = `GST taken as ${row.gst}% (CGST+SGST) — check against the bill`;
    } else if (!validGst) {
      row.gstIssue = `GST ${row.gst}% is not a valid slab — check against the bill`;
    } else if (rowHasAmount && !amountIsPreTax) {
      row.gstIssue = `Amount ${row.amount} does not match the bill (check Qty/Rate/Disc%/GST%)`;
    }
  }

  // 1. Merge pure-FREE lines into a matching parent item (e.g. "TAB X" then "TAB X FREE")
  const merged = [];
  for (const row of rows) {
    const isFreeLine = row.rate === 0 && row.amount === 0 && /\b(free|foc|n\.c\.?|nc)\b/.test(row.productName.toLowerCase());
    if (isFreeLine) {
      const parent = merged.find(m => m.rate > 0 && similarName(m.productName, row.productName));
      if (parent) {
        parent.freeQuantity += row.quantity;
        continue;
      }
    }
    merged.push(row);
  }

  // 2. Merge exact duplicates (same name + batch)
  const final = [];
  for (const row of merged) {
    const dup = final.find(f => f.productName.toLowerCase() === row.productName.toLowerCase() && f.batchNumber === row.batchNumber);
    if (dup) {
      dup.quantity += row.quantity;
      dup.freeQuantity += row.freeQuantity;
      dup.amount += row.amount;
    } else {
      final.push({ ...row });
    }
  }

  // 3. Fold FREE pieces into quantity (combined stock qty in form) while keeping line amount identical
  for (const row of final) {
    if (row.freeQuantity > 0) {
      const paidQty = row.quantity;
      row.quantity += row.freeQuantity;
      row.freeQuantity = 0;
      if (row.amount > 0 && row.rate > 0 && paidQty > 0) {
        const factor = (1 - row.discount / 100) * (1 + row.gst / 100);
        if (factor > 0) row.rate = Number((row.amount / (row.quantity * factor)).toFixed(2));
      }
    }
  }

  // 4. Derive rate from line amount when rate is missing
  for (const row of final) {
    if (row.rate === 0 && row.amount > 0 && row.quantity > 0) {
      const factor = (1 - row.discount / 100) * (1 + row.gst / 100);
      row.rate = factor > 0 ? Number((row.amount / (row.quantity * factor)).toFixed(2)) : 0;
    }
  }

  // 5. Warnings for rows the user must review manually
  const warnings = [];
  final.forEach((row, i) => {
    const issues = [];
    if (!row.batchNumber) issues.push('Batch number missing');
    if (!row.expiryDate) issues.push('Expiry date missing');
    if (row.rate === 0 && row.freeQuantity === 0 && row.amount === 0) issues.push('Rate missing (may be FREE item)');
    if (row.mrp === 0) issues.push('MRP missing');
    if (row.gstIssue) issues.push(row.gstIssue);
    delete row.gstIssue;
    if (issues.length) warnings.push({ index: i + 1, productName: row.productName, issues });
  });

  return { items: final, warnings };
};

// AI MULTIMODAL BILL SCANNER: Parses purchase bill photos into structured JSON
const scanPurchaseBill = async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ message: 'GEMINI_API_KEY is not configured in server environment' });
    }

    // Gemini only accepts image/* or application/pdf as inlineData mimeType. Cloudinary
    // sometimes serves a PDF URL with a generic/incorrect Content-Type header, so we trust
    // the mimetype multer captured from the browser upload first, and only fall back to the
    // fetched header (or the file extension) when that original mimetype isn't usable.
    const isUsableMime = (m) => !!m && (m.startsWith('image/') || m === 'application/pdf');
    const guessFromPath = (path) => (String(path || '').toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg');

    const readFileAsBase64 = async (file) => {
      let mimeType = isUsableMime(file.mimetype) ? file.mimetype : null;
      let data = '';
      if (file.buffer) {
        data = file.buffer.toString('base64');
      } else if (file.path && file.path.startsWith('http')) {
        let imgRes = await fetch(file.path);
        // Cloudinary blocks direct/public delivery of PDFs (and other "restricted media
        // types") with a 401 placeholder by default. When that happens, fall back to a
        // signed Admin API download URL (using the public_id multer-storage-cloudinary
        // saved as file.filename), which is allowed to fetch the real bytes.
        if (!imgRes.ok && file.filename) {
          const format = (file.path.split('.').pop() || 'pdf').split('?')[0];
          const downloadUrl = cloudinary.utils.private_download_url(file.filename, format, { resource_type: 'image', type: 'upload' });
          imgRes = await fetch(downloadUrl);
        }
        const arrayBuf = await imgRes.arrayBuffer();
        data = Buffer.from(arrayBuf).toString('base64');
        if (!mimeType) {
          const contentType = imgRes.headers.get('content-type');
          mimeType = isUsableMime(contentType) ? contentType : guessFromPath(file.path);
        }
      } else if (file.path) {
        const fs = require('fs');
        data = fs.readFileSync(file.path).toString('base64');
      }
      if (!mimeType) mimeType = guessFromPath(file.path) || 'image/jpeg';
      return { mimeType, data };
    };

    let pages = [];
    const bodyBase64 = req.body.imageBase64 || req.body.base64 || req.body.image;
    // Scan a bill sent from the mobile app (pages already stored on Cloudinary).
    const upload = req.body.uploadId ? await BillUpload.findById(req.body.uploadId) : null;
    if (req.body.uploadId && !upload) return res.status(404).json({ message: 'Mobile upload not found' });
    if (upload && upload.scanData && req.body.rescan !== 'true' && req.body.rescan !== true) {
      return res.json({ success: true, data: upload.scanData, cached: true });
    }
    if (upload) {
      pages = await Promise.all(upload.pages.map((page) => readFileAsBase64({ path: page.url, filename: page.publicId, mimetype: page.mimeType })));
    } else if (Array.isArray(req.files) && req.files.length > 0) {
      pages = await Promise.all(req.files.map(readFileAsBase64));
    } else if (bodyBase64) {
      pages = [{
        mimeType: req.body.mimeType || 'image/jpeg',
        data: bodyBase64.replace(/^data:image\/\w+;base64,/, '')
      }];
    } else if (req.file) {
      pages = [await readFileAsBase64(req.file)];
    }

    if (pages.length === 0) {
      return res.status(400).json({ message: 'Bill image (file or base64) is required for AI scanning' });
    }

    const prompt = `You are an expert OCR parser for Indian pharmacy purchase bills and GST tax invoices.
${pages.length > 1
  ? `You have been given ${pages.length} images which are MULTIPLE PAGES / PHOTOS of the SAME single invoice (e.g. a long bill photographed in parts, or a multi-page GST invoice). Treat them as one continuous document: merge every item row from every page into ONE combined "items" array (preserve the order pages were given in), and do not duplicate a row that appears on two overlapping photos. Header fields (supplier, invoice number, invoice date, GSTIN, additionalDiscount, etc.) usually appear once — take them from whichever page shows them (commonly the first page for header info, and the last page for the totals/discount section).`
  : ''}
Analyze this invoice image${pages.length > 1 ? 's' : ''} and extract all details into a strict JSON object with this format:

{
  "supplierName": "Name of supplier or vendor issuing the bill",
  "supplierGstin": "GSTIN number of the supplier",
  "supplierPhone": "Supplier phone/mobile number if printed, otherwise empty string",
  "supplierAddress": "Supplier address if printed, otherwise empty string",
  "supplierCity": "Supplier city if printed, otherwise empty string",
  "supplierState": "Supplier state if printed, otherwise empty string",
  "supplierPincode": "Supplier pincode if printed, otherwise empty string",
  "supplierContactPerson": "Supplier contact person if printed, otherwise empty string",
  "supplierEmail": "Supplier email if printed, otherwise empty string",
  "supplierDrugLicenseNo": "Supplier drug license number(s) (D.L. No.) if printed, otherwise empty string",
  "invoiceNumber": "Invoice or Bill Number e.g. A001437",
  "invoiceDate": "YYYY-MM-DD date format e.g. 2026-07-24",
  "billType": "Credit or Cash or GST Invoice",
  "paymentMode": "Credit or Cash",
  "notes": "Any transport or invoice notes",
  "additionalDiscount": 0,
  "grandTotal": "Final GRAND TOTAL / Net Payable printed at the bottom of the bill, as a number",
  "items": [
    {
      "productName": "Name of medicine / item e.g. ARISTO POVIDON 10 LOTION",
      "packing": "Pack size e.g. 100 ML, 15CAP, 15 TAB, 10 TAB",
      "manufacturer": "Mfr name e.g. ARISTO, CADILA, ELDER, ALKEM",
      "batchNumber": "Batch number e.g. PS226127",
      "expiryDate": "YYYY-MM-DD format e.g. 2028-03-31",
      "hsnCode": "6-digit HSN/SAC code e.g. 300490. If a column labelled HSN/SAC/HSN Code is present, ALWAYS extract it — never skip it. Use empty string only if truly absent.",
      "mrp": 103.95,
      "rate": 45.00,
      "netRate": "The ACTUAL per-unit price the pharmacy pays AFTER all scheme/discount is applied. If the bill shows a separate Net Rate / Net Price / Effective Rate column, use that EXACT value. If not shown, calculate it: netRate = lineAmount / quantity. For scheme items (e.g. 1+1 free) divide by TOTAL pieces received (paid + free). Never leave it blank — use rate as fallback.",
      "sellingPrice": 0,
      "discount": 0,
      "gst": 5,
      "quantity": 5.00,
      "freeQuantity": 0,
      "amount": 236.25
    }
  ]
}

QUANTITY & FREE ITEMS RULES (CRITICAL — READ CAREFULLY):
- "quantity" = ONLY the PAID quantity of that item. Never include free pieces in it.
- "freeQuantity" = pieces given FREE with the item (schemes like 1+1, 2+1, Buy 1 Get 1, BOGO, X FREE with Y).
- Scheme like "1+1", "1+1 FREE", "2+1", "BUY 1 GET 1 FREE" means one paid item plus free pieces. Split it correctly, e.g. "1+1" => quantity: 1, freeQuantity: 1. "2+1" => quantity: 2, freeQuantity: 1.
- If a whole line is FREE / no charge (marked "FREE", "FOC", "N.C.", "NC", "FREE WITH PURCHASE", or has rate blank / 0): output it as its OWN item with rate: 0, quantity = number of free pieces, freeQuantity: 0, amount: 0.
- "rate" is the per-unit charge for the item. A free line always has rate 0.
- "netRate" is the real per-unit cost paid after scheme/discount (very important). Prefer the bill's printed Net Rate column; else compute lineAmount / totalPiecesReceived.
- "amount" = final line amount EXACTLY as printed on the bill. NEVER recalculate it — trust the printed value. If no printed amount, calculate: quantity × rate × (1 − discount/100) × (1 + gst/100).
- "sellingPrice" = the price this pharmacy should sell at. If the bill does not show a selling price, use rate.

DISCOUNT EXTRACTION RULES (IMPORTANT — read carefully, this is commonly missed):
- "discount" (per item, inside "items") is the PERCENTAGE discount for that line, taken from a column labelled "Disc", "Disc%", "Sch%", "Discount %" etc. in the items table. Read the printed number exactly (e.g. column shows "10" -> discount: 10). Do NOT leave it at 0 just because it is easy to miss — scan every row's discount column carefully. Only use 0 if the bill truly has no discount column or the cell is blank/dash.
- "additionalDiscount" (top-level, NOT inside items) is a LUMP-SUM discount amount printed in the bill's TOTALS/SUMMARY section at the BOTTOM of the invoice — separate from the per-item Disc% column. Look for lines like "Discount", "Less: Discount", "Scheme Discount", "Cash Discount", "Trade Discount", "Additional Discount" near the Subtotal/Total/Grand Total area. Extract that as a positive rupee amount (e.g. if it shows "Discount: -150.00" or "(-) 150.00", output additionalDiscount: 150). If no such bottom-level discount line exists, output additionalDiscount: 0.

GST RULES (CRITICAL — bills often mix 5% medicines with 18% cosmetics/FMCG items):
- "gst" is the TOTAL GST PERCENT of that row. Many bills print it split into two columns "SGST" and "CGST" (each is HALF) — ADD them: SGST 9 + CGST 9 => gst: 18. SGST 2.5 + CGST 2.5 => gst: 5. SGST 6 + CGST 6 => gst: 12. If an "IGST" column is used instead, gst = IGST %.
- gst must be one of 0, 5, 12, 18, 28, 40. Never output a half value like 9, 2.5 or 6, and never a value like 10.
- SGST/CGST values are NOT discount. If you are about to output a discount equal to half the GST (like 9 on an 18% row, or 2.5 on a 5% row), you have almost certainly read the SGST/CGST column as DIS% — re-read that row.
- Every row has its OWN rate — read it from that same row. Never copy the GST of the row above/below.
- Columns like "SCM%", "DIS%", "SGST", "CGST" sit next to each other — do not shift a value into the neighbouring column or row. Read each row strictly along its own line (the photo may be rotated).
- Self-check every row: quantity × rate × (1 − discount/100) × (1 + gst/100) should be ≈ the printed line amount. If it is not, re-read that row's discount and GST columns.
- Cross-check with the GST summary table at the bottom (e.g. "GST 5%", "GST 12%", "GST 18%" / "OTHER GST" taxable totals).

HSN EXTRACTION RULES (IMPORTANT):
- Look for a column with header "HSN", "HSN Code", "SAC", "HSN/SAC" in the items table.
- Each item row has its OWN hsnCode from that column — copy it exactly (usually 4 to 8 digits).
- If the item table has NO HSN column, set hsnCode to "" (empty string). Do NOT guess or make up HSN codes.
- Also extract supplier GSTIN carefully from the header.

DATE RULES:
- Always output YYYY-MM-DD.
- "3/28" or "03/2028" or "3-28" (month/year only) -> last day of that month: 2028-03-31.
- "28/3/25", "28-03-25" -> 2025-03-28. "12/27" -> 2027-12-31.
- Text dates like "MAR 28", "MARCH 2028" -> 2028-03-31.

NUMBER RULES:
- All numbers (mrp, rate, sellingPrice, discount, gst, quantity, freeQuantity, amount, additionalDiscount, grandTotal) must be JSON numbers, never strings.
- If a value is missing or illegible, use 0 for numbers and "" for text.

Return ONLY raw valid JSON with no markdown tags or conversational text.`;

    const { GoogleGenAI } = require('@google/genai');
    const ai = new GoogleGenAI({ apiKey });

    const contents = [
      {
        role: 'user',
        parts: [
          ...pages.map(page => ({ inlineData: { mimeType: page.mimeType, data: page.data } })),
          { text: prompt }
        ]
      }
    ];

    const configuredModel = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
    const candidateModels = [configuredModel, 'gemini-flash-lite-latest', 'gemini-flash-latest'].filter((m, i, arr) => arr.indexOf(m) === i);

    let response;
    let lastError = null;
    for (const model of candidateModels) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          response = await ai.models.generateContent({ model, contents });
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          const code = err?.error?.code || err?.status || err?.code;
          const statusText = String(err?.error?.status || err?.status || err?.message || '');
          const isRetryable = code === 429 || code === 503 || code === 500 || statusText.includes('UNAVAILABLE');
          if (!isRetryable) break;
          console.warn(`[WARN] Gemini model ${model} attempt ${attempt} failed (${code}): ${err.message}`);
          await new Promise(resolve => setTimeout(resolve, attempt * 2000));
        }
      }
      if (response) break;
    }
    if (!response) {
      throw lastError || new Error('All Gemini models are currently unavailable. Please try again in a few minutes.');
    }

    let rawText = response.text || '';
    rawText = rawText.replace(/^[\s\S]*?(\{[\s\S]*\})[\s\S]*$/, '$1').trim();

    let parsedData;
    try {
      parsedData = JSON.parse(rawText);
    } catch (parseErr) {
      console.error('[Error] JSON Parse error from Gemini response:', rawText);
      return res.status(500).json({ message: 'AI Scanner could not parse bill text as valid JSON. Please retry with a clearer photo.' });
    }

    // Post-process: merge free lines & duplicates, derive missing rates, flag warnings
    const cleaned = cleanScannedItems(parsedData.items);
    parsedData.items = cleaned.items;
    parsedData.warnings = cleaned.warnings;

    // Bill-level check: our computed total (same formula as save) vs the printed grand total
    const printedGrandTotal = Number(parsedData.grandTotal);
    if (Number.isFinite(printedGrandTotal) && printedGrandTotal > 0 && cleaned.items.length > 0) {
      const taxables = cleaned.items.map(item => scannedLineAmount(item, 0));
      const taxableTotal = taxables.reduce((sum, t) => sum + t, 0);
      const extraDiscount = Math.min(Math.max(0, Number(parsedData.additionalDiscount) || 0), taxableTotal);
      // Extra discount comes off each item's taxable value before GST, same as the bill save
      const computedTotal = Math.round(cleaned.items.reduce((sum, item, i) => {
        const taxableAfterExtra = taxables[i] - (taxableTotal > 0 ? extraDiscount * taxables[i] / taxableTotal : 0);
        return sum + taxableAfterExtra * (1 + item.gst / 100);
      }, 0));
      if (Math.abs(computedTotal - printedGrandTotal) > 2) {
        parsedData.warnings.unshift({ index: 0, productName: 'BILL TOTAL', issues: [`Bill Grand Total is ${printedGrandTotal}, but the scan adds up to ${computedTotal} — check the Qty/Rate/Disc%/GST% rows`] });
      }
    }

    if (upload) await BillUpload.updateOne({ _id: upload._id }, { $set: { scanData: parsedData } });
    return res.json({ success: true, data: parsedData });

} catch (err) {
    console.error('[Error] scanPurchaseBill:', err);
    const code = err?.error?.code || err?.status || err?.code;
    const statusText = String(err?.error?.status || err?.status || err?.message || 'Unknown error');
    if (code === 404 || statusText.includes('NOT_FOUND')) {
      return res.status(500).json({ message: 'AI Scanner: Gemini model unavailable on this account. Check GEMINI_MODEL in server .env.' });
    }
    if (code === 429 || code === 503 || statusText.includes('UNAVAILABLE')) {
      return res.status(503).json({ message: 'AI Bill Scanning: Google AI service is busy right now (high demand). Please wait a moment and try again.' });
    }
    if (code === 400 || statusText.includes('INVALID_ARGUMENT')) {
      return res.status(400).json({ message: 'The AI scanner could not read this file (the PDF/image may be corrupt or too large). Please try another photo/PDF, or replace the PDF with a photo.' });
    }
    return res.status(500).json({ message: 'AI Bill Scanning failed: ' + (err.message || 'Unknown error') });
  }
};

// Close Pending mobile uploads that are the same bill as `bill` (matched on the AI-scanned
// invoice number + supplier name). Used when a bill is entered without opening its upload.
const closeMatchingPendingUploads = async (bill) => {
  const invoiceKey = normalizeForMatch(bill.invoiceNumber);
  if (!invoiceKey) return 0;
  const pending = await BillUpload.find({ status: 'Pending', scanData: { $ne: null } }).select('scanData').lean();
  const matches = pending.filter((upload) => {
    const scanned = upload.scanData || {};
    if (normalizeForMatch(scanned.invoiceNumber) !== invoiceKey) return false;
    const scannedSupplier = String(scanned.supplierName || '').trim();
    return !scannedSupplier || similarityRatio(scannedSupplier, bill.supplierName) >= 0.78;
  });
  if (matches.length === 0) return 0;
  await BillUpload.updateMany(
    { _id: { $in: matches.map((upload) => upload._id) }, status: 'Pending' },
    { $set: { status: 'Done', purchaseBillId: bill._id, completedAt: new Date(), remark: 'Bill save hone par auto Done' } }
  );
  return matches.length;
};

// --- MOBILE BILL UPLOADS (phone photo -> web entry queue) ---
// STAFF/ADMIN (mobile app): send photographed bill pages; nothing is scanned or added to stock yet.
const createBillUpload = async (req, res) => {
  try {
    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) return res.status(400).json({ message: 'Send at least one photo' });
    const upload = await BillUpload.create({
      pages: files.map((file) => ({ url: file.path, publicId: file.filename, mimeType: file.mimetype })),
      note: String(req.body.note || '').trim().slice(0, 500),
      uploadedBy: req.user?.role || 'staff'
    });
    return res.status(201).json({ success: true, message: 'Bill photo sent', upload });
  } catch (err) {
    console.error('[Error] createBillUpload:', err.message);
    return res.status(500).json({ message: 'Photo upload failed' });
  }
};

// List uploads, newest first. ?status=Pending|Done|Rejected|all
const getBillUploads = async (req, res) => {
  try {
    const status = String(req.query.status || 'Pending');
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 300);
    const search = String(req.query.search || '').trim();
    const filter = status === 'all' ? {} : { status };
    if (search) {
      // Match the note, who sent it, the AI-read party / invoice no., or the saved bill's party / invoice no.
      const q = new RegExp(escapeRegex(search), 'i');
      const bills = await PurchaseBill.find({ $or: [{ supplierName: q }, { invoiceNumber: q }] }).select('_id').limit(500).lean();
      filter.$or = [
        { note: q }, { remark: q }, { uploadedBy: q },
        { 'scanData.supplierName': q }, { 'scanData.invoiceNumber': q },
        ...(bills.length ? [{ purchaseBillId: { $in: bills.map((b) => b._id) } }] : [])
      ];
    }
    const [rawUploads, pendingCount] = await Promise.all([
      BillUpload.find(filter).sort({ createdAt: -1 }).limit(limit)
        .select('pages note status uploadedBy purchaseBillId remark completedAt createdAt updatedAt scanData.supplierName scanData.invoiceNumber scanData.invoiceDate')
        .populate('purchaseBillId', 'supplierName invoiceNumber invoiceDate grandTotal')
        .lean(),
      BillUpload.countDocuments({ status: 'Pending' })
    ]);
    const uploads = rawUploads.map(({ scanData, purchaseBillId, ...upload }) => {
      const bill = purchaseBillId && typeof purchaseBillId === 'object' ? purchaseBillId : null;
      return {
        ...upload,
        purchaseBillId: bill ? bill._id : purchaseBillId,
        supplierName: bill?.supplierName || scanData?.supplierName || '',
        invoiceNumber: bill?.invoiceNumber || scanData?.invoiceNumber || '',
        grandTotal: bill?.grandTotal ?? null
      };
    });
    return res.json({ uploads, pendingCount });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

const getBillUpload = async (req, res) => {
  try {
    const upload = await BillUpload.findById(req.params.id).select('-scanData').lean();
    if (!upload) return res.status(404).json({ message: 'Mobile upload not found' });
    return res.json({ upload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// ADMIN: mark Done / Rejected / back to Pending, with an optional remark.
const updateBillUpload = async (req, res) => {
  try {
    const status = String(req.body.status || '');
    if (!['Pending', 'Done', 'Rejected'].includes(status)) return res.status(400).json({ message: 'Invalid status' });
    const update = { status, completedAt: status === 'Pending' ? null : new Date() };
    if (req.body.remark !== undefined) update.remark = String(req.body.remark || '').trim().slice(0, 500);
    const upload = await BillUpload.findByIdAndUpdate(req.params.id, { $set: update }, { new: true }).select('-scanData');
    if (!upload) return res.status(404).json({ message: 'Mobile upload not found' });
    return res.json({ success: true, upload });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

const deleteBillUpload = async (req, res) => {
  try {
    const upload = await BillUpload.findByIdAndDelete(req.params.id);
    if (!upload) return res.status(404).json({ message: 'Mobile upload not found' });
    // Photos still referenced by a saved purchase bill are kept on Cloudinary.
    if (!upload.purchaseBillId) {
      upload.pages.filter((page) => page.publicId).forEach((page) => {
        cloudinary.uploader.destroy(page.publicId).catch(() => {});
      });
    }
    return res.json({ success: true, message: 'Upload deleted' });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// ADMIN: Get Wholesaler/Supplier Party Ledger summary, per-party statistics, and bills
const getSupplierLedger = async (req, res) => {
  try {
    // .lean() avoids Mongoose schema defaults (amountPaid=0, balanceDue=0, paymentStatus='Credit')
    // being applied to older bills that were saved before those fields existed.
    // Without it, legacy credit bills wrongly appear as fully paid (due = 0).
    const bills = await PurchaseBill.find().sort({ invoiceDate: -1, createdAt: -1 }).lean();

    let totalPurchased = 0;
    let totalPaid = 0;
    let totalCreditDue = 0;
    const supplierMap = {};

    bills.forEach(bill => {
      const grandTotal = Number(bill.grandTotal || 0);
      const hasPaidField = bill.amountPaid !== undefined && bill.amountPaid !== null;
      const hasDueField = bill.balanceDue !== undefined && bill.balanceDue !== null;
      const paid = hasPaidField
        ? Number(bill.amountPaid || 0)
        : (bill.paymentStatus === 'Paid' ? grandTotal : 0);
      const due = hasDueField
        ? Number(bill.balanceDue)
        : Math.max(0, grandTotal - paid);

      totalPurchased += grandTotal;
      totalPaid += paid;
      totalCreditDue += due;

      const supplier = String(bill.supplierName || 'Unknown').trim();
      // Case-insensitive grouping — same matching the pay/merge/delete routes use.
      const key = supplier.toLowerCase();
      if (!supplierMap[key]) {
        supplierMap[key] = {
          supplierName: supplier,
          supplierGstin: bill.supplierGstin || '',
          totalPurchased: 0,
          totalPaid: 0,
          balanceDue: 0,
          billCount: 0,
          bills: []
        };
      }

      supplierMap[key].totalPurchased += grandTotal;
      supplierMap[key].totalPaid += paid;
      supplierMap[key].balanceDue += due;
      supplierMap[key].billCount += 1;
      supplierMap[key].bills.push({
        ...bill,
        amountPaid: paid,
        balanceDue: due
      });
    });

    const suppliersList = Object.values(supplierMap).sort((a, b) => b.balanceDue - a.balanceDue);

    // Attach full party profile (address/phone/bank etc.) to each supplier row.
    const profiles = await Supplier.find().lean();
    const profileMap = new Map(profiles.map((s) => [s.normalizedName, s]));
    const suppliersWithProfiles = suppliersList.map((s) => ({
      ...s,
      profile: profileMap.get(normalizeForMatch(s.supplierName)) || null
    }));

    return res.json({
      summary: {
        totalPurchased: Number(totalPurchased.toFixed(2)),
        totalPaid: Number(totalPaid.toFixed(2)),
        totalCreditDue: Number(totalCreditDue.toFixed(2)),
        supplierCount: suppliersList.length
      },
      suppliers: suppliersWithProfiles,
      bills
    });
  } catch (err) {
    console.error('[Error] getSupplierLedger:', err.message);
    return res.status(500).json({ message: 'Could not load supplier ledger' });
  }
};

// ADMIN: Full party profile of a single supplier (name + extended details)
const getSupplierDetails = async (req, res) => {
  try {
    const name = decodeURIComponent(req.params.name).trim();
    if (!name) return res.status(400).json({ message: 'Party name is required' });
    const supplier = await Supplier.findOne({ normalizedName: normalizeForMatch(name) }).lean();
    return res.json({ success: true, supplier: supplier || null });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// ADMIN: Save/update full party profile (creates the Supplier doc on first save)
const updateSupplierDetails = async (req, res) => {
  try {
    const name = decodeURIComponent(req.params.name).trim();
    if (!name) return res.status(400).json({ message: 'Party name is required' });

    const stringFields = ['gstin', 'phone', 'altPhone', 'email', 'contactPerson', 'address', 'city', 'state', 'pincode', 'bankName', 'accountNumber', 'ifsc', 'upiId', 'drugLicenseNo', 'notes'];
    const data = { name, normalizedName: normalizeForMatch(name) };
    stringFields.forEach((field) => {
      if (req.body[field] !== undefined && req.body[field] !== null) {
        data[field] = String(req.body[field]).trim();
      }
    });

    const supplier = await Supplier.findOneAndUpdate(
      { normalizedName: normalizeForMatch(name) },
      { $set: data },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    return res.json({ success: true, message: `${name} details saved`, supplier });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ message: 'This party name already exists' });
    return res.status(500).json({ message: err.message });
  }
};

// Paid / due of a hydrated PurchaseBill. Legacy bills were saved before
// amountPaid/balanceDue existed, so Mongoose fills defaults — $isDefault spots those.
const billPaidAmount = (bill) => (!bill.$isDefault('amountPaid')
  ? Number(bill.amountPaid || 0)
  : (bill.paymentStatus === 'Paid' ? Number(bill.grandTotal || 0) : 0));
const billDueAmount = (bill) => (!bill.$isDefault('balanceDue')
  ? Math.max(0, Number(bill.balanceDue || 0))
  : Math.max(0, Number(bill.grandTotal || 0) - billPaidAmount(bill)));

const roundMoney = (value) => Number(Number(value || 0).toFixed(2));

const setBillPaid = (bill, paid) => {
  const grandTotal = Number(bill.grandTotal || 0);
  bill.amountPaid = roundMoney(Math.min(grandTotal, Math.max(0, paid)));
  bill.balanceDue = roundMoney(Math.max(0, grandTotal - bill.amountPaid));
  if (bill.balanceDue <= 0.005) bill.paymentStatus = 'Paid';
  else bill.paymentStatus = bill.amountPaid > 0.005 ? 'Partial' : 'Credit';
};

// Spread `amount` over `bills` in the given order, filling each bill's due. Does not save.
// `entry` = { paymentId, date, paymentMode, remark } written to each bill's payment history.
const applyPaymentToBills = (bills, amount, entry) => {
  let remaining = roundMoney(amount);
  const applied = [];
  const touched = [];
  for (const bill of bills) {
    if (remaining <= 0.005) break;
    const due = billDueAmount(bill);
    if (due <= 0.005) continue;
    const apply = roundMoney(Math.min(remaining, due));
    setBillPaid(bill, billPaidAmount(bill) + apply);
    if (!Array.isArray(bill.paymentHistory)) bill.paymentHistory = [];
    bill.paymentHistory.push({ ...entry, amount: apply });
    touched.push(bill);
    applied.push({
      _id: bill._id,
      invoiceNumber: bill.invoiceNumber,
      invoiceDate: bill.invoiceDate,
      grandTotal: Number(bill.grandTotal || 0),
      amount: apply,
      balanceDue: bill.balanceDue,
      paymentStatus: bill.paymentStatus
    });
    remaining = roundMoney(remaining - apply);
  }
  return { applied, remaining, touched };
};

// ADMIN: Edit or delete one payment made to a party. A payment is either every history entry
// sharing `paymentId` (bulk payment over several bills) or the given `entryIds` (older payments
// saved before paymentId existed). The payment is reversed, then the new amount is applied again —
// first to the same bills, any extra to the party's other open bills (oldest first).
const editSupplierPayment = async (req, res) => {
  try {
    const supplierName = String(req.body.supplierName || '').trim();
    const paymentId = String(req.body.paymentId || '').trim();
    const entryIds = Array.isArray(req.body.entryIds) ? req.body.entryIds.map(String).filter(Boolean) : [];
    const isDelete = req.body.delete === true;
    if (!supplierName || (!paymentId && entryIds.length === 0)) {
      return res.status(400).json({ message: 'Party and payment are required' });
    }

    const bills = await PurchaseBill.find({ supplierName: new RegExp(`^${escapeRegex(supplierName)}$`, 'i') })
      .sort({ invoiceDate: 1, createdAt: 1 });
    const isTarget = (entry) => (paymentId && entry.paymentId === paymentId) || entryIds.includes(String(entry._id));

    const affected = bills.filter((bill) => (bill.paymentHistory || []).some(isTarget));
    if (affected.length === 0) return res.status(404).json({ message: 'Payment not found (it may have been changed already). Refresh the page.' });

    const oldEntries = affected.flatMap((bill) => bill.paymentHistory.filter(isTarget).map((entry) => ({ bill, entry })));
    const oldAmount = roundMoney(oldEntries.reduce((sum, { entry }) => sum + Number(entry.amount || 0), 0));
    const first = oldEntries[0].entry;

    // 1. Reverse the old payment.
    for (const bill of affected) {
      const removed = bill.paymentHistory.filter(isTarget).reduce((sum, entry) => sum + Number(entry.amount || 0), 0);
      const paidBefore = billPaidAmount(bill);
      bill.paymentHistory = bill.paymentHistory.filter((entry) => !isTarget(entry));
      setBillPaid(bill, paidBefore - removed);
    }

    let applied = [];
    let newAmount = 0;
    const toSave = new Set(affected);
    if (!isDelete) {
      newAmount = roundMoney(req.body.amount);
      if (!Number.isFinite(newAmount) || newAmount <= 0) return res.status(400).json({ message: 'Enter a valid amount' });

      const affectedIds = new Set(affected.map((bill) => String(bill._id)));
      const ordered = [...affected, ...bills.filter((bill) => !affectedIds.has(String(bill._id)))];
      const capacity = roundMoney(ordered.reduce((sum, bill) => sum + billDueAmount(bill), 0));
      if (newAmount - capacity > 0.009) {
        return res.status(400).json({ message: `Amount ₹${newAmount.toFixed(2)} is more than the party's total due ₹${capacity.toFixed(2)}.` });
      }

      const result = applyPaymentToBills(ordered, newAmount, {
        paymentId: paymentId || new mongoose.Types.ObjectId().toString(),
        date: req.body.paymentDate ? new Date(req.body.paymentDate) : first.date,
        paymentMode: String(req.body.paymentMode || first.paymentMode || 'Cash').trim(),
        remark: req.body.remark !== undefined ? String(req.body.remark || '').trim() : (first.remark || '')
      });
      applied = result.applied;
      result.touched.forEach((bill) => toSave.add(bill));
    }

    for (const bill of toSave) await bill.save();

    AuditLog.create({
      action: isDelete ? 'DELETE_SUPPLIER_PAYMENT' : 'EDIT_SUPPLIER_PAYMENT',
      entityType: 'PurchaseBill',
      entityId: supplierName,
      message: isDelete
        ? `₹${oldAmount} payment deleted for ${supplierName}`
        : `Payment for ${supplierName} changed ₹${oldAmount} -> ₹${newAmount}`,
      details: {
        supplierName, paymentId, entryIds, oldAmount, newAmount,
        oldBills: oldEntries.map(({ bill, entry }) => ({ invoiceNumber: bill.invoiceNumber, amount: entry.amount })),
        applied
      },
      userRole: req.user?.role || 'admin'
    }).catch(err => console.error('Audit log error (EDIT_SUPPLIER_PAYMENT):', err.message));

    return res.json({
      success: true,
      message: isDelete
        ? `Removed the ₹${oldAmount} payment; the bills' due went back up.`
        : `Payment changed from ₹${oldAmount} to ₹${newAmount} (on ${applied.length} bills).`,
      applied
    });
  } catch (err) {
    console.error('[Error] editSupplierPayment:', err.message);
    return res.status(500).json({ message: err.message || 'Could not edit the payment' });
  }
};

// ADMIN: Edit the remarks / notes of a purchase bill from the party ledger
const updatePurchaseBillRemarks = async (req, res) => {
  try {
    const update = {};
    if (req.body.paymentRemarks !== undefined) update.paymentRemarks = String(req.body.paymentRemarks || '').trim();
    if (req.body.notes !== undefined) update.notes = String(req.body.notes || '').trim();
    if (Object.keys(update).length === 0) return res.status(400).json({ message: 'Nothing to update' });

    const bill = await PurchaseBill.findByIdAndUpdate(req.params.id, { $set: update }, { new: true });
    if (!bill) return res.status(404).json({ message: 'Purchase bill not found' });

    AuditLog.create({
      action: 'UPDATE_PURCHASE_BILL_REMARKS',
      entityType: 'PurchaseBill',
      entityId: bill._id.toString(),
      message: `Remarks updated for ${bill.supplierName} (Inv: ${bill.invoiceNumber})`,
      details: update,
      userRole: req.user?.role || 'admin'
    }).catch(err => console.error('Audit log error (UPDATE_PURCHASE_BILL_REMARKS):', err.message));

    return res.json({ success: true, message: 'Remarks saved', bill });
  } catch (err) {
    console.error('[Error] updatePurchaseBillRemarks:', err.message);
    return res.status(500).json({ message: 'Could not save remarks' });
  }
};

// ADMIN: Bulk payment — pay a lump-sum amount across a party's open bills
// (oldest invoice first; optionally restricted to selected billIds).
const paySupplierParty = async (req, res) => {
  try {
    const supplierName = String(req.body.supplierName || '').trim();
    const paymentAmount = Number(req.body.amount || 0);
    const paymentMode = String(req.body.paymentMode || 'Cash').trim();
    const remark = String(req.body.remark || '').trim();
    const paymentDate = req.body.paymentDate || new Date().toISOString().slice(0, 10);
    const billIds = Array.isArray(req.body.billIds) ? req.body.billIds.filter(Boolean) : [];

    if (!supplierName || !Number.isFinite(paymentAmount) || paymentAmount <= 0) {
      return res.status(400).json({ message: 'Supplier name and a valid amount are required' });
    }

    const baseFilter = { supplierName: new RegExp(`^${escapeRegex(supplierName)}$`, 'i') };
    if (billIds.length > 0) baseFilter._id = { $in: billIds };
    const bills = await PurchaseBill.find(baseFilter).sort({ invoiceDate: 1, createdAt: 1 });

    const openDue = Number(bills.reduce((sum, bill) => sum + billDueAmount(bill), 0).toFixed(2));
    if (openDue <= 0.005) {
      return res.status(400).json({ message: 'This party has no open bills (all are paid).' });
    }
    if (paymentAmount - openDue > 0.009) {
      return res.status(400).json({ message: `Payment ₹${paymentAmount.toFixed(2)} is more than the total due ₹${openDue.toFixed(2)}.` });
    }

    const paymentId = new mongoose.Types.ObjectId().toString();
    const { applied, remaining, touched } = applyPaymentToBills(bills, paymentAmount, {
      paymentId,
      date: paymentDate ? new Date(paymentDate) : new Date(),
      paymentMode,
      remark: remark || `Bulk party payment (${supplierName})`
    });
    for (const bill of touched) await bill.save();

    if (applied.length === 0) {
      return res.status(400).json({ message: 'This party has no open bills (all are paid).' });
    }

    AuditLog.create({
      action: 'SUPPLIER_BULK_PAYMENT',
      entityType: 'PurchaseBill',
      entityId: supplierName,
      message: `₹${Number(paymentAmount.toFixed(2))} bulk payment for ${supplierName} across ${applied.length} bills`,
      details: { supplierName, paymentId, paymentAmount, appliedCount: applied.length, paymentMode, unallocated: remaining, applied },
      userRole: req.user?.role || 'admin'
    }).catch(err => console.error('Audit log error (SUPPLIER_BULK_PAYMENT):', err.message));

    const billsTotal = Number(applied.reduce((sum, row) => sum + row.grandTotal, 0).toFixed(2));
    return res.json({
      success: true,
      message: `Payment of ₹${Number(paymentAmount.toFixed(2))} spread over ${applied.length} bill(s) of ${supplierName} (bills total ₹${billsTotal}).`,
      paymentId,
      applied,
      billsTotal,
      unallocated: remaining
    });
  } catch (err) {
    console.error('[Error] paySupplierParty:', err.message);
    return res.status(500).json({ message: err.message || 'Party payment failed' });
  }
};

// ADMIN: Medicines whose expiry month has already ended (cannot be sold)
const getExpiredMedicines = async (req, res) => {
  try {
    const now = new Date();
    const startOfCurrentMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const meds = await Medicine.find({
      expiryDate: { $lt: startOfCurrentMonth },
      $or: [{ quantity: { $gt: 0 } }, { looseQty: { $gt: 0 } }]
    })
      .sort({ expiryDate: 1 })
      .lean();
    return res.json(meds);
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// Party-typo checker: returns names in the ledger similar to the entered name.
const getSimilarSuppliers = async (req, res) => {
  try {
    const name = String(req.query.name || '').trim();
    if (name.length < 2) return res.json({ similar: [], exact: null });

    const candidates = await allKnownSupplierNames();
    const exact = candidates.find((c) => c.toLowerCase() === name.toLowerCase()) || null;
    if (exact) return res.json({ similar: [], exact });

    const matches = [];
    for (const candidate of candidates) {
      const ratio = similarityRatio(name, candidate);
      if (ratio >= 0.78 && (candidate[0] || '').toLowerCase() === (name[0] || '').toLowerCase()) {
        matches.push({ name: candidate, ratio: Math.round(ratio * 100) });
      }
    }
    matches.sort((a, b) => b.ratio - a.ratio);
    return res.json({ similar: matches.slice(0, 3), exact: null });
  } catch (err) {
    return res.status(500).json({ message: err.message });
  }
};

// ADMIN: Delete an entire supplier party (all their purchase bills) from the ledger
const deleteSupplierParty = async (req, res) => {
  try {
    const partyName = decodeURIComponent(req.params.name).trim();
    if (!partyName) {
      return res.status(400).json({ message: 'Party name is required' });
    }
    const escapedName = String(partyName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const nameRegex = new RegExp(`^${escapedName}$`, 'i');

    const bills = await PurchaseBill.find({ supplierName: nameRegex }).lean();
    if (bills.length === 0) {
      return res.status(404).json({ message: `No bills found for party '${partyName}'.` });
    }

    // Same due calculation as getSupplierLedger (.lean() avoids schema defaults)
    let totalDue = 0;
    bills.forEach(bill => {
      const grandTotal = Number(bill.grandTotal || 0);
      const hasPaidField = bill.amountPaid !== undefined && bill.amountPaid !== null;
      const paid = hasPaidField
        ? Number(bill.amountPaid || 0)
        : (bill.paymentStatus === 'Paid' ? grandTotal : 0);
      const due = bill.balanceDue !== undefined && bill.balanceDue !== null
        ? Number(bill.balanceDue)
        : Math.max(0, grandTotal - paid);
      totalDue += due;
    });

    if (totalDue > 0 && req.body.force !== true) {
      return res.status(400).json({
        message: `Party '${partyName}' has ₹${totalDue.toFixed(2)} credit due. Send force=true to confirm the delete.`,
        due: totalDue
      });
    }

    const result = await PurchaseBill.deleteMany({ supplierName: nameRegex });

    AuditLog.create({
      action: 'DELETE_SUPPLIER_PARTY',
      entityType: 'PurchaseBill',
      entityId: partyName,
      message: `Supplier party '${partyName}' deleted with ${result.deletedCount} bills`,
      details: { supplierName: partyName, deletedBills: result.deletedCount },
      userRole: req.user?.role || 'admin'
    }).catch(err => console.error('Audit log error (DELETE_SUPPLIER_PARTY):', err.message));

    return res.json({
      message: `Party '${partyName}' and its ${result.deletedCount} bills were deleted from the ledger.`
    });
  } catch (err) {
    console.error('[Error] deleteSupplierParty:', err.stack);
    return res.status(500).json({ message: 'Could not delete the party' });
  }
};

// ADMIN: Merge a typo/duplicate party into the canonical party name.
const mergeSupplierParties = async (req, res) => {
  try {
    const sourceName = String(req.body.sourceName || '').trim();
    const targetName = String(req.body.targetName || '').trim();
    // Only an exact match is a no-op: "rosa medical" -> "ROSA MEDICAL" is a valid name correction.
    if (!sourceName || !targetName || sourceName === targetName) {
      return res.status(400).json({ message: 'Source and target party must be different.' });
    }
    const sameProfile = normalizeForMatch(sourceName) === normalizeForMatch(targetName);

    const sourceRegex = new RegExp(`^${escapeRegex(sourceName)}$`, 'i');
    const sourceBills = await PurchaseBill.find({ supplierName: sourceRegex }).select('_id').lean();
    if (sourceBills.length === 0) {
      return res.status(404).json({ message: `Source party '${sourceName}' not found.` });
    }

    await PurchaseBill.updateMany({ supplierName: sourceRegex }, { $set: { supplierName: targetName } });
    await Medicine.updateMany({ partyName: sourceRegex }, { $set: { partyName: targetName } });

    const sourceProfile = await Supplier.findOne({ normalizedName: normalizeForMatch(sourceName) }).lean();
    const targetProfile = await Supplier.findOne({ normalizedName: normalizeForMatch(targetName) });
    if (sameProfile) {
      // Both names share one profile doc — just correct its display name (never delete it).
      if (targetProfile) {
        targetProfile.name = targetName;
        await targetProfile.save();
      }
    } else if (sourceProfile) {
      if (targetProfile) {
        const fields = ['gstin', 'phone', 'altPhone', 'email', 'contactPerson', 'address', 'city', 'state', 'pincode', 'bankName', 'accountNumber', 'ifsc', 'upiId', 'drugLicenseNo', 'notes'];
        fields.forEach((field) => {
          if (!targetProfile[field] && sourceProfile[field]) targetProfile[field] = sourceProfile[field];
        });
        await targetProfile.save();
        await Supplier.deleteOne({ _id: sourceProfile._id });
      } else {
        await Supplier.updateOne(
          { _id: sourceProfile._id },
          { $set: { name: targetName, normalizedName: normalizeForMatch(targetName) } }
        );
      }
    }

    AuditLog.create({
      action: 'MERGE_SUPPLIER_PARTIES',
      entityType: 'Supplier',
      entityId: targetName,
      message: `Supplier party '${sourceName}' merged into '${targetName}'`,
      details: { sourceName, targetName, movedBills: sourceBills.length },
      userRole: req.user?.role || 'admin'
    }).catch(err => console.error('Audit log error (MERGE_SUPPLIER_PARTIES):', err.message));

    return res.json({ success: true, message: `Merged ${sourceName} into the ${targetName} ledger.`, movedBills: sourceBills.length });
  } catch (err) {
    console.error('[Error] mergeSupplierParties:', err.message);
    return res.status(500).json({ message: err.message || 'Could not merge the party' });
  }
};

// ADMIN: Manually add an old purchase bill to the supplier ledger (no stock added)
const createManualSupplierBill = async (req, res) => {
  let releaseLock = null;
  try {
    const supplierName = String(req.body.supplierName || '').trim();
    const invoiceNumber = String(req.body.invoiceNumber || '').trim();
    const invoiceDate = req.body.invoiceDate || new Date().toISOString().slice(0, 10);
    const billAmount = Number(req.body.billAmount);
    let amountPaid = Number(req.body.amountPaid || 0);

    if (!supplierName || !invoiceNumber || !Number.isFinite(billAmount) || billAmount <= 0) {
      return res.status(400).json({ message: 'Supplier name, invoice number and bill amount are required' });
    }

    releaseLock = await acquireBillSaveLock(purchaseBillKey(supplierName, invoiceNumber));
    if (!releaseLock) return res.status(409).json({ message: BILL_SAVE_IN_PROGRESS });

    const duplicate = await findDuplicatePurchaseBill(supplierName, invoiceNumber);
    if (duplicate) return res.status(409).json({ message: `This bill is already saved: ${duplicate.supplierName} invoice ${duplicate.invoiceNumber}` });

    const typoCheckManual = await ensureNoTypoSupplier(supplierName, String(req.body.confirmNewSupplier || ''));
    if (typoCheckManual) {
      return res.status(409).json({
        message: `Party '${supplierName}' looks like '${typoCheckManual.similarTo}', which is already in the ledger (${Math.round(typoCheckManual.ratio * 100)}% match). Is it the same party? If so, use the correct name; otherwise confirm creating a new ledger.`,
        similarTo: typoCheckManual.similarTo,
        ratio: Math.round(typoCheckManual.ratio * 100),
        confirmable: true
      });
    }

    amountPaid = Math.min(billAmount, Math.max(0, amountPaid));
    const balanceDue = Number(Math.max(0, billAmount - amountPaid).toFixed(2));
    let paymentStatus = 'Credit';
    if (balanceDue <= 0) paymentStatus = 'Paid';
    else if (amountPaid > 0) paymentStatus = 'Partial';

    const grandTotal = Number(billAmount.toFixed(2));
    const paymentMode = String(req.body.paymentMode || 'Cash').trim();
    const paymentDate = req.body.paymentDate || invoiceDate;
    const paymentProof = String(req.body.paymentProof || '').trim();
    const notes = String(req.body.notes || '').trim();

    const paymentHistory = [];
    if (amountPaid > 0) {
      paymentHistory.push({
        date: paymentDate ? new Date(paymentDate) : new Date(),
        amount: Number(amountPaid.toFixed(2)),
        paymentMode,
        remark: paymentProof ? `Manual old bill - ${paymentProof}` : 'Manual old bill - initial payment'
      });
    }

    const bill = await PurchaseBill.create({
      supplierName,
      supplierGstin: String(req.body.supplierGstin || '').trim(),
      invoiceNumber,
      invoiceDate,
      billType: String(req.body.billType || 'Credit').trim() || 'Credit',
      paymentMode,
      notes,
      billImage: null,
      items: [{
        productName: 'OPENING / MANUAL ENTRY',
        packing: '',
        batchNumber: 'MANUAL',
        manufacturer: '',
        hsnCode: '',
        expiryDate: invoiceDate,
        quantity: 1,
        freeQuantity: 0,
        mrp: grandTotal,
        rate: grandTotal,
        sellingPrice: grandTotal,
        discount: 0,
        gst: 0,
        amount: grandTotal
      }],
      subtotal: grandTotal,
      discountTotal: 0,
      gstTotal: 0,
      roundOff: 0,
      grandTotal,
      amountPaid: Number(amountPaid.toFixed(2)),
      balanceDue,
      paymentStatus,
      paymentRemarks: notes,
      paymentHistory,
      createdBy: req.user?.role || 'admin'
    });
    await saveSupplierBillBasics(supplierName, req.body.supplierGstin);

    AuditLog.create({
      action: 'CREATE_MANUAL_SUPPLIER_BILL',
      entityType: 'PurchaseBill',
      entityId: bill._id.toString(),
      message: `Manual old bill ${invoiceNumber} (₹${grandTotal}) added for ${supplierName}`,
      details: { supplierName, invoiceNumber, grandTotal, amountPaid, balanceDue, paymentMode, paymentProof },
      userRole: req.user?.role || 'admin'
    }).catch(err => console.error('Audit log error (CREATE_MANUAL_SUPPLIER_BILL):', err.message));

    return res.status(201).json({ success: true, message: 'Old bill added to the ledger (stock was not added)', bill });
  } catch (err) {
    console.error('[Error] createManualSupplierBill:', err.message);
    return res.status(500).json({ message: err.message || 'Could not add the old bill' });
  } finally {
    if (releaseLock) await releaseLock();
  }
};

// ADMIN: Record repayment against an open purchase bill
const recordSupplierPayment = async (req, res) => {
  try {
    const { id } = req.params;
    const paymentAmount = Number(req.body.amount || 0);
    const paymentMode = String(req.body.paymentMode || 'Cash').trim();
    const remark = String(req.body.remark || '').trim();

    if (!paymentAmount || paymentAmount <= 0) {
      return res.status(400).json({ message: 'Valid payment amount is required' });
    }

    const bill = await PurchaseBill.findById(id);
    if (!bill) {
      return res.status(404).json({ message: 'Purchase bill not found' });
    }

    // Older bills were saved before amountPaid/balanceDue/paymentStatus existed.
    // Mongoose fills schema defaults (0 / 'Credit') for those missing fields, so we must
    // detect them via $isDefault() and fall back to grandTotal for the true due amount.
    const hasStoredPaid = !bill.$isDefault('amountPaid');
    const hasStoredDue = !bill.$isDefault('balanceDue');
    const currentPaid = hasStoredPaid
      ? Number(bill.amountPaid || 0)
      : (bill.paymentStatus === 'Paid' ? bill.grandTotal : 0);
    const currentDue = hasStoredDue
      ? Number(bill.balanceDue)
      : Math.max(0, Number(bill.grandTotal || 0) - currentPaid);

    if (currentDue <= 0) {
      return res.status(400).json({ message: 'This bill is already fully paid' });
    }

    if (paymentAmount - currentDue > 0.009) {
      return res.status(400).json({ message: `Payment cannot exceed remaining due of ₹${currentDue.toFixed(2)}` });
    }

    const newPaid = Number((currentPaid + paymentAmount).toFixed(2));
    const newDue = Number(Math.max(0, bill.grandTotal - newPaid).toFixed(2));
    const newStatus = newDue <= 0 ? 'Paid' : 'Partial';

    bill.amountPaid = newPaid;
    bill.balanceDue = newDue;
    bill.paymentStatus = newStatus;
    if (remark) bill.paymentRemarks = remark;

    if (!Array.isArray(bill.paymentHistory)) bill.paymentHistory = [];
    bill.paymentHistory.push({
      date: req.body.paymentDate ? new Date(req.body.paymentDate) : new Date(),
      amount: paymentAmount,
      paymentMode,
      remark,
      paymentId: new mongoose.Types.ObjectId().toString()
    });

    await bill.save();

    AuditLog.create({
      action: 'RECORD_SUPPLIER_PAYMENT',
      entityType: 'PurchaseBill',
      entityId: bill._id.toString(),
      message: `Payment of ₹${paymentAmount} recorded for ${bill.supplierName} (Inv: ${bill.invoiceNumber})`,
      details: { paymentAmount, remainingDue: newDue, paymentMode },
      userRole: req.user?.role || 'admin'
    }).catch(err => console.error('Audit log error (RECORD_SUPPLIER_PAYMENT):', err.message));

    return res.json({ success: true, message: 'Payment recorded successfully', bill });
  } catch (err) {
    console.error('[Error] recordSupplierPayment:', err.message);
    return res.status(500).json({ message: 'Could not record payment' });
  }
};

module.exports = {
  getMedicines, searchMedicines, addKachiEntry, getKachiEntries, createPurchaseReturn,
  getPurchaseReturns, addMedicine, updateMedicine, bulkUpdateMedicines, deleteMedicine, getExpiringMedicines,
  sellLooseMedicine, addQuickEntry, getPendingEntries, resolvePendingEntry, createPurchaseBill,
  getPurchaseBills, scanPurchaseBill, getSuppliers, getSupplierLedger, deleteSupplierParty, createManualSupplierBill, recordSupplierPayment, updatePurchaseBill, deletePurchaseBill, checkDuplicateBill,
  getExpiredMedicines, getSupplierDetails, updateSupplierDetails, paySupplierParty, updatePurchaseBillRemarks, getSimilarSuppliers, mergeSupplierParties,
  autoDetectScheduleH1, getScheduleCategories,
  createBillUpload, getBillUploads, getBillUpload, updateBillUpload, deleteBillUpload,
  editSupplierPayment
};
