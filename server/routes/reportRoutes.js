const express = require('express');
const router = express.Router();
const reportController = require('../controllers/reportController');
const { authenticateToken, authorizeRoles } = require('../middleware/auth');

router.use(authenticateToken, authorizeRoles('admin'));

router.get('/profit', reportController.getProfitReport);
router.get('/stock', reportController.getStockReport);
router.get('/party-payment-days', reportController.getPartyPaymentDays);

module.exports = router;
