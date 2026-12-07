const mongoose = require('mongoose');

const PendingDoseSchema = new mongoose.Schema({
  amountCollected: { type: Number, required: true },
  reason: { type: String, required: true }, // e.g., "Fever"
  isResolved: { type: Boolean, default: false }, // False = stock not deducted yet
  date: { type: Date, default: Date.now }
});

module.exports = mongoose.model('PendingDose', PendingDoseSchema);