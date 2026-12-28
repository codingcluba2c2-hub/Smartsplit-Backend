const express = require('express');
const router = express.Router();
const {
  createGroup,
  getGroups,
  getGroupById,
  getGroupMembers,
  addMember,
  removeMember,
  getFriends,
  updateGroup,
  deleteGroup,
  getGroupPayments,
  sendGroupReportEmail,
  getWhatsAppStatus,
  sendGroupReportWhatsApp,
  searchReportByCode,
  sendPublicReportEmail,
  sendPublicReportWhatsApp
} = require('../controllers/groupController');
const { protect, optionalProtect } = require('../middlewares/authMiddleware');

// Public / shared read-only report lookup & sharing (members still get full info)
router.get('/whatsapp-status', optionalProtect, getWhatsAppStatus);
router.get('/search-report/:reportId', optionalProtect, searchReportByCode);
router.post('/report/:reportId/send-email', optionalProtect, sendPublicReportEmail);
router.post('/report/:reportId/send-whatsapp', optionalProtect, sendPublicReportWhatsApp);

router.use(protect);

router.get('/friends', getFriends);
router.post('/', createGroup);
router.get('/', getGroups);
router.get('/:id', getGroupById);
router.get('/:id/payments', getGroupPayments);
router.put('/:id', updateGroup);
router.delete('/:id', deleteGroup);
router.get('/:id/members', getGroupMembers);
router.post('/:id/add-member', addMember);
router.delete('/:id/members', removeMember);
router.post('/:id/send-report-email', sendGroupReportEmail);
router.post('/:id/send-report-whatsapp', sendGroupReportWhatsApp);

module.exports = router;
