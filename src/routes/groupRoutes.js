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
  sendGroupReportWhatsApp
} = require('../controllers/groupController');
const { protect } = require('../middlewares/authMiddleware');

router.use(protect);

router.get('/friends', getFriends);
router.get('/whatsapp-status', getWhatsAppStatus);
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
