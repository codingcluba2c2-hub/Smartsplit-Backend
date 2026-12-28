const express = require('express');
const router = express.Router();
const tempTripController = require('../controllers/tempTripController');
const { protect, optionalProtect } = require('../middlewares/authMiddleware');

// Public / shared read-only temp settlement report sharing routes
router.post('/report/:reportId/send-email', optionalProtect, tempTripController.sendPublicTempReportEmail);
router.post('/report/:reportId/send-whatsapp', optionalProtect, tempTripController.sendPublicTempReportWhatsApp);

router.use(protect);

router.get('/', tempTripController.getMyTempTrips);
router.post('/', tempTripController.createTempTrip);
router.post('/sync', tempTripController.syncLocalTempTrips);
router.get('/:id', tempTripController.getTempTripById);
router.put('/:id', tempTripController.updateTempTrip);
router.delete('/:id', tempTripController.deleteTempTrip);

router.post('/:id/expenses', tempTripController.addTempTripExpense);
router.put('/:id/expenses/:expenseId', tempTripController.updateTempTripExpense);
router.delete('/:id/expenses/:expenseId', tempTripController.deleteTempTripExpense);

router.post('/:id/settlements', tempTripController.addTempTripSettlement);
router.delete('/:id/settlements/:settlementId', tempTripController.deleteTempTripSettlement);
router.post('/:id/send-report-email', tempTripController.sendTempTripReportEmail);
router.post('/:id/send-report-whatsapp', tempTripController.sendTempTripReportWhatsApp);

module.exports = router;
