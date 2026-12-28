const express = require('express');
const router = express.Router();
const adminController = require('../controllers/adminController');
const tempTripController = require('../controllers/tempTripController');
const { protect } = require('../middlewares/authMiddleware');
const adminMiddleware = require('../middlewares/adminMiddleware');

// All admin routes require authentication and admin role
router.use(protect);
router.use(adminMiddleware);

// Dashboard
router.get('/dashboard', adminController.getDashboardStats);

// User Management
router.get('/users', adminController.getAllUsers);
router.post('/users', adminController.createUser);
router.get('/users/:id/details', adminController.getUserDetails);
router.put('/users/:id', adminController.updateUser);
router.patch('/users/:id/block', adminController.blockUser);
router.patch('/users/:id/unblock', adminController.unblockUser);
router.patch('/users/:id/update-upi', adminController.updateUserUpi);
router.delete('/users/:id', adminController.deleteUser);

// Group Management
router.get('/groups', adminController.getAllGroups);
router.get('/groups/:id', adminController.getGroupById);
router.put('/groups/:id', adminController.updateGroup);
router.post('/groups/:id/members', adminController.addGroupMember);
router.delete('/groups/:id/members/:userId', adminController.removeGroupMember);
router.post('/groups/:id/expenses', adminController.addGroupExpense);
router.post('/groups/:id/settlements', adminController.addGroupSettlement);
router.delete('/groups/:id', adminController.deleteGroup);

// Expense Monitoring
router.get('/expenses', adminController.getAllExpenses);

// Settlement Monitoring
router.get('/settlements', adminController.getAllSettlements);
router.patch('/settlements/:id/force-complete', adminController.forceCompleteSettlement);
router.patch('/settlements/:id/reject', adminController.rejectSettlement);
router.patch('/settlements/:id/flag', adminController.flagSettlement);
router.delete('/settlements/:id', adminController.deleteSettlement);

// Temporary Settlements Management
router.get('/temp-trips', tempTripController.adminGetAllTempTrips);
router.get('/temp-trips/:id', tempTripController.adminGetTempTripById);
router.put('/temp-trips/:id', tempTripController.adminUpdateTempTrip);
router.delete('/temp-trips/:id/expenses/:expenseId', tempTripController.adminDeleteTempTripExpense);
router.delete('/temp-trips/:id', tempTripController.adminDeleteTempTrip);

// User Chats & Message Audit
router.get('/chats', adminController.getAllChatThreads);
router.get('/chats/:threadId/messages', adminController.getChatThreadMessages);
router.delete('/chats/messages/:messageId', adminController.deleteAdminChatMessage);

// Report/Dispute System
router.get('/reports', adminController.getAllReports);
router.patch('/reports/:id/resolve', adminController.resolveReport);

// Activity Logs
router.get('/login-logs', adminController.getLoginLogs);
router.get('/activity-logs', adminController.getAdminActivityLogs);

// Notifications System
router.get('/notifications', adminController.getAllNotifications);
router.patch('/notifications/read-all', adminController.markAllNotificationsAsRead);
router.patch('/notifications/:id/read', adminController.markNotificationAsRead);
router.delete('/notifications/:id', adminController.deleteNotification);

// Enterprise WhatsApp Gateway Management
router.get('/whatsapp/status', adminController.getWhatsAppGatewayStatus);
router.post('/whatsapp/connect', adminController.connectWhatsAppGateway);
router.post('/whatsapp/disconnect', adminController.disconnectWhatsAppGateway);

// AI Studio Routes
const conversationAdminRoutes = require('../../modules/ai/routes/conversationAdmin.routes');
router.use('/ai/conversations', conversationAdminRoutes);

module.exports = router;