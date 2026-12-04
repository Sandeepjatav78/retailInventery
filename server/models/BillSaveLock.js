const mongoose = require('mongoose');

// Short-lived claim on "supplier + invoice number" while a purchase bill is being
// saved. The unique _id makes MongoDB reject a second save of the same bill that
// arrives while the first is still running (double click, two devices), which a
// plain "findOne then create" check cannot stop. Locks are deleted when the save
// finishes; the TTL only cleans up after a crashed request.
const BillSaveLockSchema = new mongoose.Schema({
  _id: { type: String },
  createdAt: { type: Date, default: Date.now, expires: 300 }
});

module.exports = mongoose.model('BillSaveLock', BillSaveLockSchema);
