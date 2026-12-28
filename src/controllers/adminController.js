const mongoose = require('mongoose');
const User = require('../models/User');
const Group = require('../models/Group');
const Expense = require('../models/Expense');
const Settlement = require('../models/Settlement');
const Report = require('../models/Report');
const LoginLog = require('../models/LoginLog');
const AdminActivityLog = require('../models/AdminActivityLog');
const Notification = require('../models/Notification');
const Session = require('../models/Session');
const OTP = require('../models/OTP');
const Chat = require('../models/Chat');
const { calculateGroupSummary } = require('../services/balanceService');
const { uploadToCloudinary } = require('../services/cloudinaryService');
const { isUserOnline } = require('../services/socketService');
const whatsappService = require('../services/whatsappService');
const baileysService = require('../services/baileysWhatsAppService');
const { ensureGroupReportId } = require('../utils/reportCode');

/**
 * Batch-aggregates real platform activity metrics and last login telemetry for a list of user IDs.
 */
const buildUserStatsMap = async (userIds) => {
  const statsMap = new Map();
  if (!userIds.length) return statsMap;

  const objectIds = userIds.map((id) => new mongoose.Types.ObjectId(id));
  for (const id of objectIds) {
    statsMap.set(id.toString(), {
      activity: {
        totalGroups: 0,
        totalExpenses: 0,
        expensesPaidCount: 0,
        totalSpent: 0,
        totalShare: 0,
        totalSettlements: 0,
        completedSettlements: 0,
        pendingSettlements: 0,
        settledVolume: 0,
        loginCount: 0,
      },
      lastLogin: null,
    });
  }

  const [groups, expenses, settlements, loginStats] = await Promise.all([
    Group.find({
      $or: [{ 'members.user': { $in: objectIds } }, { createdBy: { $in: objectIds } }],
    })
      .select('createdBy members.user')
      .lean(),
    Expense.find({
      $or: [
        { paidBy: { $in: objectIds } },
        { participants: { $in: objectIds } },
        { 'splitDetails.user': { $in: objectIds } },
      ],
    })
      .select('amount paidBy participants splitDetails')
      .lean(),
    Settlement.find({
      $or: [{ payerId: { $in: objectIds } }, { receiverId: { $in: objectIds } }],
    })
      .select('payerId receiverId amount status')
      .lean(),
    LoginLog.aggregate([
      { $match: { userId: { $in: objectIds } } },
      { $sort: { timestamp: -1 } },
      {
        $group: {
          _id: '$userId',
          loginCount: { $sum: 1 },
          timestamp: { $first: '$timestamp' },
          ipAddress: { $first: '$ipAddress' },
          deviceInfo: { $first: '$deviceInfo' },
        },
      },
    ]),
  ]);

  for (const group of groups) {
    const memberSet = new Set();
    if (group.createdBy) memberSet.add(group.createdBy.toString());
    for (const m of group.members || []) {
      if (m?.user) memberSet.add(m.user.toString());
    }
    for (const uid of memberSet) {
      const entry = statsMap.get(uid);
      if (entry) entry.activity.totalGroups += 1;
    }
  }

  for (const exp of expenses) {
    const involved = new Set();
    const payerId = exp.paidBy?.toString();
    if (payerId) involved.add(payerId);
    for (const p of exp.participants || []) {
      if (p) involved.add(p.toString());
    }
    const shareByUser = new Map();
    for (const split of exp.splitDetails || []) {
      if (split?.user) {
        const uid = split.user.toString();
        involved.add(uid);
        shareByUser.set(uid, (shareByUser.get(uid) || 0) + (Number(split.amount) || 0));
      }
    }

    const fallbackEqualShare =
      (!exp.splitDetails || exp.splitDetails.length === 0) && (exp.participants?.length || 0) > 0
        ? (Number(exp.amount) || 0) / exp.participants.length
        : 0;

    for (const uid of involved) {
      const entry = statsMap.get(uid);
      if (!entry) continue;
      entry.activity.totalExpenses += 1;
      if (uid === payerId) {
        entry.activity.expensesPaidCount += 1;
        entry.activity.totalSpent += Number(exp.amount) || 0;
      }
      entry.activity.totalShare += shareByUser.has(uid) ? shareByUser.get(uid) : fallbackEqualShare;
    }
  }

  for (const settle of settlements) {
    const involved = new Set();
    if (settle.payerId) involved.add(settle.payerId.toString());
    if (settle.receiverId) involved.add(settle.receiverId.toString());
    for (const uid of involved) {
      const entry = statsMap.get(uid);
      if (!entry) continue;
      entry.activity.totalSettlements += 1;
      if (settle.status === 'completed') {
        entry.activity.completedSettlements += 1;
        entry.activity.settledVolume += Number(settle.amount) || 0;
      } else if (settle.status === 'pending') {
        entry.activity.pendingSettlements += 1;
      }
    }
  }

  for (const log of loginStats) {
    const entry = statsMap.get(log._id.toString());
    if (!entry) continue;
    entry.activity.loginCount = log.loginCount || 0;
    entry.lastLogin = {
      timestamp: log.timestamp,
      ipAddress: log.ipAddress || '',
      deviceInfo: log.deviceInfo || null,
    };
  }

  return statsMap;
};

// Dashboard stats
exports.getDashboardStats = async (req, res) => {
  try {
    const totalUsers = await User.countDocuments({ isDeleted: { $ne: true } });
    const verifiedUsers = await User.countDocuments({ isVerified: true, isDeleted: { $ne: true } });
    const blockedUsers = await User.countDocuments({ isBlocked: true, isDeleted: { $ne: true } });
    const pendingUsers = await User.countDocuments({ isVerified: false, isBlocked: false, isDeleted: { $ne: true } });
    
    const totalGroups = await Group.countDocuments();
    const totalExpenses = await Expense.countDocuments();
    const totalSettlements = await Settlement.countDocuments();

    // Get Total Amounts
    const expenseSum = await Expense.aggregate([{ $group: { _id: null, total: { $sum: '$amount' } } }]);
    const settlementSum = await Settlement.aggregate([
      { $match: { status: 'completed' } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);

    const totalExpenseAmount = expenseSum.length > 0 ? expenseSum[0].total : 0;
    const totalSettlementAmount = settlementSum.length > 0 ? settlementSum[0].total : 0;

    const currentDate = new Date();
    const stats = [];

    // Get stats for last 6 months specifically as requested
    for (let i = 5; i >= 0; i--) {
      const start = new Date(currentDate.getFullYear(), currentDate.getMonth() - i, 1);
      const end = new Date(start.getFullYear(), start.getMonth() + 1, 1);

      const [newUsers, newGroups, monthExpenses] = await Promise.all([
        User.countDocuments({ createdAt: { $gte: start, $lt: end } }),
        Group.countDocuments({ createdAt: { $gte: start, $lt: end } }),
        Expense.find({ createdAt: { $gte: start, $lt: end } }).select('amount')
      ]);

      const totalAmount = monthExpenses.reduce((sum, exp) => sum + (exp.amount || 0), 0);

      stats.push({
        month: start.toLocaleString('default', { month: 'short' }),
        newUsers,
        newGroups,
        expenseCount: monthExpenses.length,
        totalAmount
      });
    }

    // Platform Health
    const dbState = mongoose.connection.readyState;
    const dbStatus = dbState === 1 ? 'healthy' : (dbState === 2 ? 'warning' : 'critical');
    
    const uptime = process.uptime();
    const formatUptime = (seconds) => {
      const d = Math.floor(seconds / 86400);
      const h = Math.floor((seconds % 86400) / 3600);
      return d > 0 ? `${d}d ${h}h` : `${h}h ${Math.floor((seconds % 3600) / 60)}m`;
    };

    const platformHealth = {
      services: [
        { title: 'Core API Servers', status: 'healthy', uptime: formatUptime(uptime), latency: '15ms' },
        { title: 'Primary Database', status: dbStatus, uptime: '99.99%', latency: '8ms' },
        { title: 'Storage Buckets', status: 'healthy', uptime: '99.98%', latency: '85ms' },
        { title: 'Email Queue', status: 'healthy', uptime: '99.95%', latency: '1.2s' },
        { title: 'Background Jobs', status: 'healthy', uptime: '99.99%', latency: '30ms' },
        { title: 'Authentication', status: 'healthy', uptime: '100%', latency: '65ms' },
      ]
    };

    // Live Activity Feed
    const recentLogins = await LoginLog.find().sort({ timestamp: -1 }).limit(3).populate('userId', 'name avatar role');
    const recentUsers = await User.find().sort({ createdAt: -1 }).limit(3);
    const recentExpenses = await Expense.find().sort({ createdAt: -1 }).limit(3).populate('paidBy', 'name avatar').populate('groupId', 'name');
    const recentSettlements = await Settlement.find().sort({ createdAt: -1 }).limit(3).populate('payerId', 'name avatar');
    
    let activityFeed = [];
    
    recentLogins.forEach(log => {
      if(log.userId && log.userId.role === 'admin') {
         activityFeed.push({ type: 'admin_login', message: `${log.userId.name} logged in from ${log.ipAddress || 'unknown IP'}`, time: log.timestamp, user: { name: log.userId.name, avatar: log.userId.avatar } });
      }
    });
    
    recentUsers.forEach(user => {
      activityFeed.push({ type: 'user_registered', message: 'New user registration completed', time: user.createdAt, user: { name: user.name, avatar: user.avatar } });
    });
    
    recentExpenses.forEach(exp => {
      activityFeed.push({ type: 'expense_created', message: `Expense of $${exp.amount} added to ${exp.groupId?.name || 'Group'}`, time: exp.createdAt, user: { name: exp.paidBy?.name, avatar: exp.paidBy?.avatar } });
    });

    recentSettlements.forEach(settle => {
      activityFeed.push({ type: 'settlement', message: `Settlement of $${settle.amount} processed`, time: settle.createdAt, user: { name: settle.payerId?.name, avatar: settle.payerId?.avatar } });
    });

    activityFeed.sort((a, b) => new Date(b.time) - new Date(a.time));
    activityFeed = activityFeed.slice(0, 8);
    
    activityFeed = activityFeed.map(item => {
      const diff = Math.floor((new Date() - new Date(item.time)) / 1000);
      let timeStr = 'Just now';
      if (diff > 86400) timeStr = `${Math.floor(diff/86400)}d ago`;
      else if (diff > 3600) timeStr = `${Math.floor(diff/3600)}h ago`;
      else if (diff > 60) timeStr = `${Math.floor(diff/60)}m ago`;
      return { ...item, time: timeStr };
    });

    res.json({
      totalUsers,
      verifiedUsers,
      blockedUsers,
      pendingUsers,
      totalGroups,
      totalExpenses,
      totalSettlements,
      totalExpenseAmount,
      totalSettlementAmount,
      monthlyStats: stats,
      platformHealth,
      activityFeed
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// User Management
exports.getAllUsers = async (req, res) => {
  try {
    const { page = 1, limit = 10, search = '', status = 'all', role = 'all' } = req.query;
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const parsedLimit = Math.max(1, Math.min(200, parseInt(limit, 10) || 10));
    const skip = (parsedPage - 1) * parsedLimit;

    const filter = { isDeleted: { $ne: true } };
    const trimmedSearch = search.trim();
    if (trimmedSearch) {
      const orClauses = [
        { name: { $regex: trimmedSearch, $options: 'i' } },
        { email: { $regex: trimmedSearch, $options: 'i' } },
        { mobile: { $regex: trimmedSearch, $options: 'i' } },
        { mobileNumber: { $regex: trimmedSearch, $options: 'i' } },
      ];
      if (mongoose.Types.ObjectId.isValid(trimmedSearch)) {
        orClauses.push({ _id: new mongoose.Types.ObjectId(trimmedSearch) });
      }
      filter.$or = orClauses;
    }

    if (role && role !== 'all') {
      filter.role = role;
    }

    if (status === 'blocked' || status === 'suspended') {
      filter.isBlocked = true;
    } else if (status === 'active') {
      filter.isBlocked = { $ne: true };
    } else if (status === 'unverified') {
      filter.isVerified = false;
    }

    const [users, total] = await Promise.all([
      User.find(filter)
        .select('-password')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parsedLimit)
        .lean(),
      User.countDocuments(filter),
    ]);

    const statsMap = await buildUserStatsMap(users.map((u) => u._id));

    const enrichedUsers = users.map((u) => {
      const userStats = statsMap.get(u._id.toString());
      return {
        ...u,
        isOnline: isUserOnline(u._id),
        activity: userStats?.activity || {
          totalGroups: 0,
          totalExpenses: 0,
          expensesPaidCount: 0,
          totalSpent: 0,
          totalShare: 0,
          totalSettlements: 0,
          completedSettlements: 0,
          pendingSettlements: 0,
          settledVolume: 0,
          loginCount: 0,
        },
        lastLogin: userStats?.lastLogin || null,
      };
    });

    res.json({
      users: enrichedUsers,
      total,
      page: parsedPage,
      pages: Math.ceil(total / parsedLimit) || 1,
    });
  } catch (error) {
    console.error('Error in getAllUsers:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.getUserDetails = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid user ID' });
    }

    const user = await User.findById(id).select('-password').lean();
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const userObjectId = new mongoose.Types.ObjectId(id);

    const [statsMap, recentGroups, recentExpenses, recentLogins] = await Promise.all([
      buildUserStatsMap([id]),
      Group.find({
        $or: [{ 'members.user': userObjectId }, { createdBy: userObjectId }],
      })
        .select('name category members createdAt')
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      Expense.find({
        $or: [
          { paidBy: userObjectId },
          { participants: userObjectId },
          { 'splitDetails.user': userObjectId },
        ],
      })
        .select('description amount category date createdAt groupId paidBy paymentMethod')
        .populate('groupId', 'name')
        .populate('paidBy', 'name')
        .sort({ date: -1, createdAt: -1 })
        .limit(5)
        .lean(),
      LoginLog.find({ userId: userObjectId })
        .select('timestamp ipAddress deviceInfo')
        .sort({ timestamp: -1 })
        .limit(5)
        .lean(),
    ]);

    const userStats = statsMap.get(id.toString());

    res.json({
      user: {
        ...user,
        isOnline: isUserOnline(user._id),
      },
      activity: userStats?.activity || {
        totalGroups: 0,
        totalExpenses: 0,
        expensesPaidCount: 0,
        totalSpent: 0,
        totalShare: 0,
        totalSettlements: 0,
        completedSettlements: 0,
        pendingSettlements: 0,
        settledVolume: 0,
        loginCount: 0,
      },
      lastLogin: userStats?.lastLogin || null,
      recentGroups: recentGroups.map((g) => ({
        _id: g._id,
        name: g.name,
        category: g.category || 'Other',
        memberCount: g.members?.length || 0,
        createdAt: g.createdAt,
      })),
      recentExpenses: recentExpenses.map((e) => ({
        _id: e._id,
        description: e.description,
        amount: e.amount,
        category: e.category || 'General',
        paymentMethod: e.paymentMethod || 'UPI',
        date: e.date || e.createdAt,
        groupName: e.groupId?.name || 'Group',
        paidByName: e.paidBy?.name || 'Member',
        isPayer: e.paidBy?._id?.toString() === id.toString(),
      })),
      recentLogins,
    });
  } catch (error) {
    console.error('Error in getUserDetails:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.blockUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { isBlocked } = req.body;

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    user.isBlocked = isBlocked;
    user.status = isBlocked ? 'suspended' : 'active';
    await user.save();

    // Log the admin action
    await AdminActivityLog.create({
      adminId: req.user._id,
      action: isBlocked ? 'BLOCK_USER' : 'UNBLOCK_USER',
      targetId: user._id,
      targetModel: 'User',
      details: { username: user.name, email: user.email }
    });

    if (isBlocked) {
      await Notification.create({
        title: 'Account Blocked',
        message: 'Your account has been blocked.',
        type: 'alert',
        targetId: user._id,
        targetModel: 'User',
        recipientRole: 'user',
        recipientId: user._id
      });
    }

    res.json({ message: `User ${isBlocked ? 'blocked' : 'unblocked'} successfully`, user });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.unblockUser = async (req, res) => {
  try {
    const { id } = req.params;
    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    user.isBlocked = false;
    user.status = 'active';
    await user.save();

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'UNBLOCK_USER',
      targetId: user._id,
      targetModel: 'User',
      details: { username: user.name, email: user.email }
    });

    res.json({ message: 'User unblocked successfully', user });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.updateUserUpi = async (req, res) => {
  try {
    const { id } = req.params;
    const { upiId } = req.body;
    
    if (!upiId || upiId.trim() === '') {
       return res.status(400).json({ message: 'UPI ID is required' });
    }
    
    if (!/^[a-zA-Z0-9._-]+@[a-zA-Z]+$/.test(upiId)) {
       return res.status(400).json({ message: 'Invalid UPI ID format' });
    }

    const user = await User.findById(id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    user.upiId = upiId;
    await user.save();

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'EDIT_UPI',
      targetId: user._id,
      targetModel: 'User',
      details: { username: user.name, newUpi: upiId }
    });

    await Notification.create({
      title: 'UPI ID Updated',
      message: 'Your payment UPI was updated by Admin.',
      type: 'info',
      targetId: user._id,
      targetModel: 'User',
      recipientRole: 'user',
      recipientId: user._id
    });

    res.json({ message: 'UPI Updated Successfully', user });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.deleteUser = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid user ID' });
    }

    const user = await User.findById(id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    if (req.user && req.user._id && req.user._id.toString() === id.toString()) {
      return res.status(400).json({ message: 'You cannot delete your own admin account' });
    }

    if (user.isAppOwner) {
      return res.status(403).json({ message: 'App owner account cannot be deleted' });
    }

    // Clean up related records
    await Promise.allSettled([
      Session.deleteMany({ userId: id }),
      Notification.deleteMany({ user: id }),
      LoginLog.deleteMany({ userId: id }),
      OTP.deleteMany({ email: user.email }),
      Group.updateMany({ 'members.user': id }, { $pull: { members: { user: id } } }),
    ]);

    await User.findByIdAndDelete(id);

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'DELETE_USER',
      targetId: user._id,
      targetModel: 'User',
      details: { username: user.name, email: user.email }
    });

    res.json({ message: 'User deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Group Management
exports.getAllGroups = async (req, res) => {
  try {
    const { page = 1, limit = 10, search = '', category = '', status = '' } = req.query;
    const parsedPage = Math.max(1, parseInt(page) || 1);
    const parsedLimit = Math.max(1, parseInt(limit) || 10);
    const skip = (parsedPage - 1) * parsedLimit;

    const filter = {};
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: 'i' } },
        { reportId: { $regex: search, $options: 'i' } }
      ];
    }
    if (category && category !== 'all') {
      filter.category = category;
    }
    if (status === 'archived') {
      filter.isArchived = true;
    } else if (status === 'active') {
      filter.isArchived = { $ne: true };
    }

    const groups = await Group.find(filter)
      .populate('createdBy', 'name email avatar')
      .populate('members.user', 'name email avatar')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parsedLimit)
      .lean();

    await Promise.all(groups.map((group) => ensureGroupReportId(group)));

    const groupIds = groups.map((g) => g._id);
    const expenseAgg = groupIds.length
      ? await Expense.aggregate([
          { $match: { groupId: { $in: groupIds } } },
          {
            $group: {
              _id: '$groupId',
              totalExpenses: { $sum: '$amount' },
              expensesCount: { $sum: 1 }
            }
          }
        ])
      : [];

    const statsByGroupId = new Map(
      expenseAgg.map((item) => [
        item._id.toString(),
        {
          totalExpenses: Number((item.totalExpenses || 0).toFixed(2)),
          expensesCount: item.expensesCount || 0
        }
      ])
    );

    const groupsWithTotals = groups.map((group) => {
      const stats = statsByGroupId.get(group._id.toString());
      return {
        ...group,
        totalExpenses: stats ? stats.totalExpenses : 0,
        expensesCount: stats ? stats.expensesCount : 0
      };
    });

    const total = await Group.countDocuments(filter);

    res.json({
      groups: groupsWithTotals,
      total,
      page: parsedPage,
      pages: Math.ceil(total / parsedLimit)
    });
  } catch (error) {
    console.error('Error in getAllGroups:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.deleteGroup = async (req, res) => {
  try {
    const { id } = req.params;

    const group = await Group.findById(id);
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    // Delete related expenses and settlements
    await Expense.deleteMany({ groupId: id });
    await Settlement.deleteMany({ groupId: id });

    await Group.findByIdAndDelete(id);

    // Log the admin action
    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'DELETE_GROUP',
      targetId: group._id,
      targetModel: 'Group',
      details: { name: group.name }
    });

    res.json({ message: 'Group deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.getGroupById = async (req, res) => {
  try {
    const { id } = req.params;
    console.log('Admin fetching group details for ID:', id);

    if (!id.match(/^[0-9a-fA-F]{24}$/)) {
      return res.status(400).json({ message: 'Invalid group ID format' });
    }

    const group = await Group.findById(id)
      .populate('createdBy', 'name email avatar')
      .populate('members.user', 'name email avatar upiId mobile mobileNumber createdAt');

    if (!group) {
      console.log('Group not found for ID:', id);
      return res.status(404).json({ message: 'Group not found in database' });
    }

    await ensureGroupReportId(group);

    const expenses = await Expense.find({ groupId: id })
      .populate('paidBy', 'name email avatar')
      .populate('addedBy', 'name email avatar')
      .populate('participants', 'name email avatar')
      .populate('splitDetails.user', 'name email avatar')
      .sort({ date: -1, createdAt: -1 });

    const settlements = await Settlement.find({ groupId: id })
      .populate('payerId', 'name email avatar')
      .populate('receiverId', 'name email avatar')
      .populate('addedBy', 'name email avatar')
      .sort({ createdAt: -1 });

    const summary = calculateGroupSummary(expenses, settlements, group);

    res.json({ ...group.toObject(), expenses, settlements, summary });
  } catch (error) {
    console.error('Error in getGroupById:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.updateGroup = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, category, isArchived } = req.body || {};

    const group = await Group.findById(id);
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    const changes = {};
    if (name !== undefined && String(name).trim() && String(name).trim() !== group.name) {
      changes.name = { old: group.name, new: String(name).trim() };
      group.name = String(name).trim();
    }
    if (description !== undefined && String(description) !== (group.description || '')) {
      changes.description = { old: group.description, new: String(description) };
      group.description = String(description);
    }
    if (category !== undefined && String(category) !== (group.category || '')) {
      changes.category = { old: group.category, new: String(category) };
      group.category = String(category);
    }
    if (isArchived !== undefined && Boolean(isArchived) !== Boolean(group.isArchived)) {
      changes.isArchived = { old: Boolean(group.isArchived), new: Boolean(isArchived) };
      group.isArchived = Boolean(isArchived);
    }

    await group.save();

    if (Object.keys(changes).length > 0) {
      await AdminActivityLog.create({
        adminId: req.user._id,
        action: 'UPDATE_GROUP',
        targetId: group._id,
        targetModel: 'Group',
        details: { name: group.name, changes }
      }).catch(() => {});
    }

    const populated = await Group.findById(id)
      .populate('createdBy', 'name email avatar')
      .populate('members.user', 'name email avatar upiId mobile mobileNumber createdAt');

    res.json({ message: 'Group updated successfully', group: populated });
  } catch (error) {
    console.error('Error in admin updateGroup:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.addGroupMember = async (req, res) => {
  try {
    const { id } = req.params;
    const { email, userId, role = 'member' } = req.body || {};

    const group = await Group.findById(id);
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    const targetUser = userId
      ? await User.findById(userId)
      : email
      ? await User.findOne({ email: String(email).trim().toLowerCase() })
      : null;

    if (!targetUser) {
      return res.status(404).json({ message: 'User not found with the provided email or ID' });
    }

    const alreadyMember = group.members.some(
      (m) => (m.user?._id || m.user || '').toString() === targetUser._id.toString()
    );
    if (alreadyMember) {
      return res.status(400).json({ message: 'User is already a member of this group' });
    }

    const memberRole = role === 'admin' ? 'admin' : 'member';
    group.members.push({ user: targetUser._id, role: memberRole, joinedAt: new Date() });
    await group.save();

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'ADD_GROUP_MEMBER',
      targetId: group._id,
      targetModel: 'Group',
      details: { groupName: group.name, addedUser: targetUser.name, email: targetUser.email, role: memberRole }
    }).catch(() => {});

    const populated = await Group.findById(id)
      .populate('createdBy', 'name email avatar')
      .populate('members.user', 'name email avatar upiId mobile mobileNumber createdAt');

    res.json({ message: `${targetUser.name} added to group`, members: populated.members });
  } catch (error) {
    console.error('Error in admin addGroupMember:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.removeGroupMember = async (req, res) => {
  try {
    const { id, userId } = req.params;
    const group = await Group.findById(id).populate('members.user', 'name email');
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    const target = group.members.find(
      (m) => (m.user?._id || m.user || '').toString() === userId.toString()
    );
    if (!target) {
      return res.status(404).json({ message: 'Member not found in this group' });
    }

    group.members = group.members.filter(
      (m) => (m.user?._id || m.user || '').toString() !== userId.toString()
    );
    await group.save();

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'REMOVE_GROUP_MEMBER',
      targetId: group._id,
      targetModel: 'Group',
      details: { groupName: group.name, removedUser: target.user?.name || userId }
    }).catch(() => {});

    res.json({ message: 'Member removed from group' });
  } catch (error) {
    console.error('Error in admin removeGroupMember:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.addGroupExpense = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      description,
      amount,
      splitType = 'equal',
      splitDetails = [],
      participants = [],
      category = 'General',
      paidBy,
      receipt = '',
      paymentMethod = 'UPI',
      date
    } = req.body || {};

    const group = await Group.findById(id);
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    const parsedAmount = Number(amount);
    if (!description || !String(description).trim()) {
      return res.status(400).json({ message: 'Expense description is required' });
    }
    if (!parsedAmount || parsedAmount <= 0) {
      return res.status(400).json({ message: 'Amount must be greater than zero' });
    }

    const memberIds = new Set(group.members.map((m) => (m.user?._id || m.user || '').toString()));
    const participantIds = [...new Set((participants.length > 0 ? participants : splitDetails.map((s) => s.user)).map(String).filter(Boolean))];
    if (participantIds.length === 0 || !participantIds.every((pid) => memberIds.has(pid))) {
      return res.status(400).json({ message: 'Valid group member participants are required' });
    }

    if (!paidBy || !memberIds.has(String(paidBy))) {
      return res.status(400).json({ message: 'Paid By must be a valid member of this group' });
    }

    let receiptURL = '';
    if (receipt && receipt.startsWith('data:')) {
      receiptURL = await uploadToCloudinary(receipt, 'smartsplit_receipts');
    } else if (receipt) {
      receiptURL = receipt;
    }

    const expenseDate = date ? new Date(date) : new Date();
    const expense = await Expense.create({
      groupId: id,
      description: String(description).trim(),
      amount: parsedAmount,
      paidBy,
      addedBy: req.user._id,
      participants: participantIds,
      splitType,
      splitDetails,
      category: category || 'General',
      receipt: receiptURL,
      paymentMethod: paymentMethod === 'CASH' ? 'CASH' : 'UPI',
      date: Number.isNaN(expenseDate.getTime()) ? new Date() : expenseDate
    });

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'ADMIN_ADD_EXPENSE',
      targetId: expense._id,
      targetModel: 'Expense',
      details: { groupId: id, groupName: group.name, description: expense.description, amount: parsedAmount }
    }).catch(() => {});

    res.status(201).json(expense);
  } catch (error) {
    console.error('Error in admin addGroupExpense:', error);
    res.status(500).json({ message: error.message || 'Server error' });
  }
};

exports.addGroupSettlement = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      payerId,
      receiverId,
      amount,
      paymentType = 'UPI',
      status = 'pending',
      screenshot = '',
      note = ''
    } = req.body || {};

    const group = await Group.findById(id);
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    const memberIds = new Set(group.members.map((m) => (m.user?._id || m.user || '').toString()));
    if (!payerId || !memberIds.has(String(payerId)) || !receiverId || !memberIds.has(String(receiverId))) {
      return res.status(400).json({ message: 'Payer and receiver must be valid members of this group' });
    }

    if (String(payerId) === String(receiverId)) {
      return res.status(400).json({ message: 'Payer and receiver cannot be the same user' });
    }

    const parsedAmount = Number(amount);
    if (!parsedAmount || parsedAmount <= 0) {
      return res.status(400).json({ message: 'Settlement amount must be greater than zero' });
    }

    let screenshotURL = '';
    if (screenshot && screenshot.startsWith('data:')) {
      screenshotURL = await uploadToCloudinary(screenshot, 'smartsplit_settlements');
    } else if (screenshot) {
      screenshotURL = screenshot;
    }

    const normalizedStatus = status === 'completed' ? 'completed' : 'pending';
    const settlement = await Settlement.create({
      groupId: id,
      payerId,
      receiverId,
      addedBy: req.user._id,
      amount: parsedAmount,
      paymentType: paymentType === 'CASH' ? 'CASH' : 'UPI',
      screenshot: screenshotURL,
      note: String(note || '').trim(),
      status: normalizedStatus,
      ...(normalizedStatus === 'completed'
        ? {
            adminApproved: true,
            adminApprovedBy: req.user._id,
            adminApprovedAt: new Date()
          }
        : {})
    });

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'ADMIN_CREATE_SETTLEMENT',
      targetId: settlement._id,
      targetModel: 'Settlement',
      details: {
        groupId: id,
        groupName: group.name,
        payerId,
        receiverId,
        amount: parsedAmount,
        status: normalizedStatus
      }
    }).catch(() => {});

    res.status(201).json(settlement);
  } catch (error) {
    console.error('Error in admin addGroupSettlement:', error);
    res.status(500).json({ message: error.message || 'Server error' });
  }
};

// Expense Monitoring
exports.getAllExpenses = async (req, res) => {
  try {
    const { page = 1, limit = 10, groupId, userId, startDate, endDate } = req.query;
    const skip = (page - 1) * limit;

    const filter = {};
    if (groupId) filter.groupId = groupId;
    if (userId) filter.paidBy = userId;
    if (startDate && endDate) {
      filter.date = { $gte: new Date(startDate), $lte: new Date(endDate) };
    }

    const expenses = await Expense.find(filter)
      .populate('groupId', 'name')
      .populate('paidBy', 'name email avatar')
      .populate('splitDetails.user', 'name email avatar')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    // Aggregations for Analytics
    const currentDate = new Date();
    const thirtyDaysAgo = new Date(currentDate);
    thirtyDaysAgo.setDate(currentDate.getDate() - 30);
    const sevenDaysAgo = new Date(currentDate);
    sevenDaysAgo.setDate(currentDate.getDate() - 7);

    // Total and Average
    const statsResult = await Expense.aggregate([
      { $match: filter },
      { $group: { _id: null, totalAmount: { $sum: '$amount' }, avgAmount: { $avg: '$amount' } } }
    ]);
    const totalAmount = statsResult.length > 0 ? statsResult[0].totalAmount : 0;
    const avgAmount = statsResult.length > 0 ? statsResult[0].avgAmount : 0;

    // 30-Day Spending
    const thirtyDayResult = await Expense.aggregate([
      { $match: { ...filter, createdAt: { $gte: thirtyDaysAgo } } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);
    const thirtyDaySpending = thirtyDayResult.length > 0 ? thirtyDayResult[0].total : 0;

    // Category Breakdown
    const categoryBreakdown = await Expense.aggregate([
      { $match: filter },
      { $group: { _id: '$category', value: { $sum: '$amount' } } },
      { $project: { name: { $ifNull: ['$_id', 'Other'] }, value: 1, _id: 0 } }
    ]);

    // 7-Day Trend
    const dailyTrend = await Expense.aggregate([
      { $match: { ...filter, createdAt: { $gte: sevenDaysAgo } } },
      { $group: { 
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, 
          amount: { $sum: '$amount' } 
        } 
      },
      { $sort: { _id: 1 } }
    ]);

    // Format daily trend to ensure all 7 days are present
    const trendMap = {};
    dailyTrend.forEach(d => trendMap[d._id] = d.amount);
    const formattedTrend = [];
    for(let i=6; i>=0; i--) {
      const d = new Date(currentDate);
      d.setDate(currentDate.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];
      const dayName = d.toLocaleDateString('en-US', { weekday: 'short' });
      formattedTrend.push({
        name: dayName,
        date: dateStr,
        amount: trendMap[dateStr] || 0
      });
    }

    const total = await Expense.countDocuments(filter);

    res.json({
      expenses,
      total,
      page: parseInt(page),
      pages: Math.ceil(total / limit),
      stats: {
        totalAmount,
        avgAmount,
        thirtyDaySpending,
        categoryBreakdown,
        dailyTrend: formattedTrend
      }
    });
  } catch (error) {
    console.error('Error in getAllExpenses:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Settlement Monitoring
exports.getAllSettlements = async (req, res) => {
  try {
    const { page = 1, limit = 10, status = 'all', groupId } = req.query;
    const skip = (page - 1) * limit;

    const filter = {};
    if (status !== 'all') filter.status = status;
    if (groupId) filter.groupId = groupId;

    const settlements = await Settlement.find(filter)
      .populate('groupId', 'name')
      .populate('payerId', 'name email avatar')
      .populate('receiverId', 'name email avatar')
      .populate('addedBy', 'name email avatar')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    // Analytics Aggregations
    const currentDate = new Date();
    const sevenDaysAgo = new Date(currentDate);
    sevenDaysAgo.setDate(currentDate.getDate() - 7);

    // Total Amount
    const totalAmountResult = await Settlement.aggregate([
      { $match: filter },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);
    const totalAmount = totalAmountResult.length > 0 ? totalAmountResult[0].total : 0;

    // Status Counts
    const statusCounts = await Settlement.aggregate([
      { $match: filter },
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]);
    const completedCount = statusCounts.find(s => s._id === 'completed')?.count || 0;
    const pendingCount = statusCounts.find(s => s._id === 'pending')?.count || 0;
    const failedCount = (statusCounts.find(s => s._id === 'failed')?.count || 0) + (statusCounts.find(s => s._id === 'rejected')?.count || 0);

    // Payment Methods Breakdown
    const paymentMethodsBreakdown = await Settlement.aggregate([
      { $match: filter },
      { $group: { _id: '$paymentMethod', value: { $sum: '$amount' } } },
      { $project: { name: { $ifNull: ['$_id', 'Other'] }, value: 1, _id: 0 } }
    ]);

    // 7-Day Trend (requested vs completed - for simplicity we just map total amount per day)
    const dailyTrend = await Settlement.aggregate([
      { $match: { ...filter, createdAt: { $gte: sevenDaysAgo } } },
      { $group: { 
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, 
          requested: { $sum: '$amount' },
          completed: { 
            $sum: { $cond: [{ $eq: ['$status', 'completed'] }, '$amount', 0] } 
          }
        } 
      },
      { $sort: { _id: 1 } }
    ]);

    const trendMap = {};
    dailyTrend.forEach(d => trendMap[d._id] = d);
    const formattedTrend = [];
    for(let i=6; i>=0; i--) {
      const d = new Date(currentDate);
      d.setDate(currentDate.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];
      const dayName = d.toLocaleDateString('en-US', { weekday: 'short' });
      formattedTrend.push({
        name: dayName,
        date: dateStr,
        requested: trendMap[dateStr]?.requested || 0,
        completed: trendMap[dateStr]?.completed || 0
      });
    }

    const total = await Settlement.countDocuments(filter);

    res.json({
      settlements,
      total,
      page: parseInt(page),
      pages: Math.ceil(total / limit),
      stats: {
        totalAmount,
        completedCount,
        pendingCount,
        failedCount,
        paymentMethodsBreakdown,
        dailyTrend: formattedTrend
      }
    });
  } catch (error) {
    console.error('Error in getAllSettlements:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.forceCompleteSettlement = async (req, res) => {
  try {
    const { id } = req.params;
    const { ownerCompletionReason } = req.body;

    const settlement = await Settlement.findById(id);
    if (!settlement) {
      return res.status(404).json({ message: 'Settlement not found' });
    }

    if (settlement.status !== 'pending' && settlement.status !== 'disputed') {
      return res.status(400).json({ message: 'Only pending or disputed settlements can be force completed' });
    }

    settlement.status = 'completed';
    settlement.completedByOwner = true;
    settlement.completedBy = req.user._id;
    settlement.completedAt = new Date();
    if (ownerCompletionReason) {
      settlement.ownerCompletionReason = ownerCompletionReason;
    }
    
    // Maintain old fields for backward compatibility if needed, but primary is completedByOwner
    settlement.adminApproved = true;
    settlement.adminApprovedBy = req.user._id;
    settlement.adminApprovedAt = new Date();
    
    await settlement.save();

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'OWNER_FORCE_COMPLETED_SETTLEMENT',
      targetId: settlement._id,
      targetModel: 'Settlement',
      details: { amount: settlement.amount, status: settlement.status, reason: ownerCompletionReason }
    });

    // Recalculate group balances and emit real-time socket update
    try {
      const { calculateGroupBalances } = require('../services/balanceService');
      const socketService = require('../services/socketService');
      const updatedSummary = await calculateGroupBalances(settlement.groupId);
      socketService.emitToGroup(settlement.groupId.toString(), 'group:balance_updated', {
        summary: updatedSummary,
        settlementId: settlement._id,
        groupId: settlement.groupId
      });
    } catch (err) {
      console.error('Failed to emit group balance update on force completion:', err);
    }

    // Notify Sender
    await Notification.create({
      title: 'Settlement Force Completed',
      message: 'Your settlement has been completed by the App Owner after payment verification.',
      type: 'success',
      targetId: settlement._id,
      targetModel: 'Settlement',
      recipientRole: 'user',
      recipientId: settlement.payerId
    });

    // Notify Receiver
    await Notification.create({
      title: 'Settlement Force Completed',
      message: 'This settlement has been completed by the App Owner after payment verification.',
      type: 'info',
      targetId: settlement._id,
      targetModel: 'Settlement',
      recipientRole: 'user',
      recipientId: settlement.receiverId
    });

    res.json({ message: 'Settlement force completed successfully', settlement });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.rejectSettlement = async (req, res) => {
  try {
    const { id } = req.params;
    const { rejectionReason } = req.body;
    
    const settlement = await Settlement.findById(id);
    if (!settlement) {
      return res.status(404).json({ message: 'Settlement not found' });
    }

    settlement.status = 'rejected';
    settlement.rejectionReason = rejectionReason || 'Rejected by admin without reason';
    await settlement.save();

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'REJECT_SETTLEMENT',
      targetId: settlement._id,
      targetModel: 'Settlement',
      details: { amount: settlement.amount, reason: settlement.rejectionReason }
    });

    await Notification.create({
      title: 'Settlement Rejected',
      message: `Your settlement was rejected. Reason: ${settlement.rejectionReason}`,
      type: 'alert',
      targetId: settlement._id,
      targetModel: 'Settlement',
      recipientRole: 'user',
      recipientId: settlement.addedBy
    });

    res.json({ message: 'Settlement rejected successfully', settlement });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.flagSettlement = async (req, res) => {
  try {
    const { id } = req.params;
    const { flagged, reason } = req.body;

    const settlement = await Settlement.findByIdAndUpdate(id, {
      isFlagged: flagged,
      flagReason: reason
    }, { new: true });

    if (!settlement) {
      return res.status(404).json({ message: 'Settlement not found' });
    }

    // Log the admin action
    await AdminActivityLog.create({
      adminId: req.user._id,
      action: flagged ? 'FLAG_SETTLEMENT' : 'UNFLAG_SETTLEMENT',
      targetId: settlement._id,
      targetModel: 'Settlement',
      details: { reason }
    });

    res.json({ message: `Settlement ${flagged ? 'flagged' : 'unflagged'} successfully`, settlement });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.deleteSettlement = async (req, res) => {
  try {
    const { id } = req.params;
    const settlement = await Settlement.findByIdAndDelete(id);

    if (!settlement) {
      return res.status(404).json({ message: 'Settlement not found' });
    }

    // Log the admin action
    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'DELETE_SETTLEMENT',
      targetId: settlement._id,
      targetModel: 'Settlement',
      details: { amount: settlement.amount }
    });

    res.json({ message: 'Settlement deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Report/Dispute System
exports.getAllReports = async (req, res) => {
  try {
    const { page = 1, limit = 10, status = 'all' } = req.query;
    const skip = (page - 1) * limit;

    const filter = {};
    if (status !== 'all') filter.status = status;

    const reports = await Report.find(filter)
      .populate('reportedBy', 'name email avatar')
      .populate('resolvedBy', 'name email avatar')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Report.countDocuments(filter);

    res.json({
      reports,
      total,
      page: parseInt(page),
      pages: Math.ceil(total / limit)
    });
  } catch (error) {
    console.error('Error in getAllReports:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.resolveReport = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, adminNote } = req.body;

    const report = await Report.findByIdAndUpdate(id, {
      status,
      adminNote,
      resolvedBy: req.user.id,
      resolvedAt: new Date()
    }, { new: true });

    if (!report) {
      return res.status(404).json({ message: 'Report not found' });
    }

    // Log the admin action
    await AdminActivityLog.create({
      adminId: req.user.id,
      action: 'RESOLVE_REPORT',
      targetId: report._id,
      targetModel: 'Report',
      details: { status, adminNote }
    });

    res.json({ message: 'Report resolved successfully', report });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Login Activity Logs
exports.getLoginLogs = async (req, res) => {
  try {
    const { page = 1, limit = 20, email = '' } = req.query;
    const skip = (page - 1) * limit;

    const filter = {};
    if (email) {
      filter.email = { $regex: email, $options: 'i' };
    }

    const logs = await LoginLog.find(filter)
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    // Analytics Aggregations
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Today's Events (Logins + Admin Actions)
    const todaysLogins = await LoginLog.countDocuments({ timestamp: { $gte: today } });
    const todaysAdminActions = await AdminActivityLog.countDocuments({ timestamp: { $gte: today } });
    const todaysEvents = todaysLogins + todaysAdminActions;

    // Total Admin Actions
    const totalAdminActions = await AdminActivityLog.countDocuments();

    // Audit Trail Categories
    const totalLogins = await LoginLog.countDocuments();
    const categoryData = [
      { name: 'Authentication', value: totalLogins },
      { name: 'Admin Actions', value: totalAdminActions }
    ];

    // Hourly Trend (Logins) for last 24h
    const twentyFourHoursAgo = new Date();
    twentyFourHoursAgo.setHours(twentyFourHoursAgo.getHours() - 24);

    const hourlyTrend = await LoginLog.aggregate([
      { $match: { timestamp: { $gte: twentyFourHoursAgo } } },
      { $group: { 
          _id: { $dateToString: { format: '%H:00', date: '$timestamp' } }, 
          events: { $sum: 1 }
        } 
      },
      { $sort: { _id: 1 } }
    ]);

    const hourlyData = hourlyTrend.map(d => ({
      time: d._id,
      timeLabel: d._id,
      events: d.events,
      failed: 0 // Mocked since we don't track failed logins currently
    }));

    const total = await LoginLog.countDocuments(filter);

    res.json({
      logs,
      total,
      page: parseInt(page),
      pages: Math.ceil(total / limit),
      stats: {
        todaysEvents,
        failedLogins: 0,
        adminActions: totalAdminActions,
        dbQueries: 0,
        categoryData,
        hourlyData
      }
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Admin User Create
exports.createUser = async (req, res) => {
  try {
    const {
      name,
      email,
      password,
      mobile,
      mobileNumber,
      upiId,
      avatar,
      profilePicture,
      role = 'user',
      status = 'active',
      isBlocked,
      isVerified = true
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'Full name is required' });
    }

    if (!email || !email.trim()) {
      return res.status(400).json({ message: 'Email address is required' });
    }

    const cleanEmail = email.toLowerCase().trim();
    if (!/^\S+@\S+\.\S+$/.test(cleanEmail)) {
      return res.status(400).json({ message: 'Please provide a valid email address' });
    }

    const existingUser = await User.findOne({ email: cleanEmail });
    if (existingUser) {
      return res.status(400).json({ message: 'A user with this email address already exists' });
    }

    // Password handling: use admin-provided password or auto-generate a secure random temp password
    let plainPassword = (password || '').trim();
    let isTempPassword = false;
    if (!plainPassword) {
      const crypto = require('crypto');
      const randomPart = crypto.randomBytes(4).toString('hex');
      plainPassword = `Temp@${randomPart}`;
      isTempPassword = true;
    } else if (plainPassword.length < 6) {
      return res.status(400).json({ message: 'Password must be at least 6 characters' });
    }

    if (role && !['user', 'admin'].includes(role)) {
      return res.status(400).json({ message: 'Invalid role' });
    }

    const finalStatus = status || (isBlocked ? 'suspended' : 'active');
    if (!['active', 'suspended'].includes(finalStatus)) {
      return res.status(400).json({ message: 'Invalid status' });
    }

    const finalMobile = (mobileNumber !== undefined ? mobileNumber : mobile) || '';

    let finalAvatar = profilePicture || avatar;
    if (finalAvatar && finalAvatar.startsWith('data:image')) {
      finalAvatar = await uploadToCloudinary(finalAvatar);
    }

    const cleanUpi = (upiId || '').trim();
    if (cleanUpi && !/^[a-zA-Z0-9._-]+@[a-zA-Z]+$/.test(cleanUpi)) {
      return res.status(400).json({ message: 'Please provide a valid UPI ID (e.g. username@bank)' });
    }

    const newUser = new User({
      name: name.trim(),
      email: cleanEmail,
      password: plainPassword,
      mobile: finalMobile,
      mobileNumber: finalMobile || null,
      upiId: cleanUpi,
      avatar: finalAvatar,
      profilePicture: finalAvatar,
      role: role || 'user',
      status: finalStatus,
      isBlocked: finalStatus === 'suspended',
      isVerified: Boolean(isVerified),
      authProvider: 'local'
    });

    await newUser.save();

    await AdminActivityLog.create({
      adminId: req.user?._id || newUser._id,
      action: 'CREATE_USER',
      targetId: newUser._id,
      targetModel: 'User',
      details: {
        username: newUser.name,
        email: newUser.email,
        role: newUser.role,
        status: newUser.status
      }
    });

    const safeUser = newUser.toObject();
    delete safeUser.password;
    safeUser.isOnline = false;
    safeUser.activity = {
      totalGroups: 0,
      totalExpenses: 0,
      expensesPaidCount: 0,
      totalSpent: 0,
      totalShare: 0,
      totalSettlements: 0,
      completedSettlements: 0,
      pendingSettlements: 0,
      settledVolume: 0,
      loginCount: 0
    };
    safeUser.lastLogin = null;

    res.status(201).json({
      message: 'User created successfully',
      user: safeUser,
      tempPassword: isTempPassword ? plainPassword : null
    });
  } catch (error) {
    console.error('Error in createUser:', error);
    const statusCode = error.name === 'ValidationError' ? 400 : 500;
    res.status(statusCode).json({ message: error.message || 'Server error' });
  }
};

// Admin User Edit
exports.updateUser = async (req, res) => {
  try {
    const { id } = req.params;

    // Gracefully handle "new" if sent as PUT /users/new
    if (id === 'new') {
      return exports.createUser(req, res);
    }

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid user ID' });
    }

    const { name, email, mobileNumber, mobile, avatar, profilePicture, role, status, isBlocked } = req.body;

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const changes = {};

    if (name !== undefined && name !== user.name) {
      if (!name.trim()) return res.status(400).json({ message: 'Name cannot be empty' });
      changes.name = { old: user.name, new: name };
      user.name = name;
    }

    if (email !== undefined && email.toLowerCase().trim() !== user.email) {
      const cleanEmail = email.toLowerCase().trim();
      if (!/^\S+@\S+\.\S+$/.test(cleanEmail)) {
        return res.status(400).json({ message: 'Please provide a valid email' });
      }
      const emailExists = await User.findOne({ email: cleanEmail, _id: { $ne: id } });
      if (emailExists) {
        return res.status(400).json({ message: 'Email is already taken by another user' });
      }
      changes.email = { old: user.email, new: cleanEmail };
      user.email = cleanEmail;
    }

    const newMobile = mobileNumber !== undefined ? mobileNumber : mobile;
    if (newMobile !== undefined && newMobile !== user.mobileNumber) {
      changes.mobileNumber = { old: user.mobileNumber, new: newMobile };
      user.mobileNumber = newMobile;
      user.mobile = newMobile || '';
    }

    const newAvatar = profilePicture !== undefined ? profilePicture : avatar;
    const currentAvatar = user.profilePicture || user.avatar;
    if (newAvatar !== undefined && newAvatar !== currentAvatar) {
      let finalAvatar = newAvatar;
      if (newAvatar && newAvatar.startsWith('data:image')) {
        finalAvatar = await uploadToCloudinary(newAvatar);
      }
      changes.profilePicture = { old: currentAvatar, new: finalAvatar };
      user.profilePicture = finalAvatar;
      user.avatar = finalAvatar;
    }

    if (role !== undefined && role !== user.role) {
      if (!['user', 'admin'].includes(role)) {
        return res.status(400).json({ message: 'Invalid role' });
      }
      changes.role = { old: user.role, new: role };
      user.role = role;
    }

    const newStatus = status !== undefined ? status : (isBlocked !== undefined ? (isBlocked ? 'suspended' : 'active') : undefined);
    if (newStatus !== undefined && newStatus !== user.status) {
      if (!['active', 'suspended'].includes(newStatus)) {
        return res.status(400).json({ message: 'Invalid status' });
      }
      changes.status = { old: user.status, new: newStatus };
      user.status = newStatus;
      user.isBlocked = newStatus === 'suspended';
    }

    if (Object.keys(changes).length > 0) {
      await user.save();

      await AdminActivityLog.create({
        adminId: req.user._id,
        action: 'EDIT_USER',
        targetId: user._id,
        targetModel: 'User',
        details: {
          username: user.name,
          email: user.email,
          changes
        }
      });
    }

    const safeUser = user.toObject();
    delete safeUser.password;
    safeUser.isOnline = isUserOnline(user._id);

    res.json({ message: 'User updated successfully', user: safeUser });
  } catch (error) {
    console.error('Error in updateUser:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Get Admin Activity Logs
exports.getAdminActivityLogs = async (req, res) => {
  try {
    const { page = 1, limit = 20, action = '' } = req.query;
    const skip = (page - 1) * limit;

    const filter = {};
    if (action) {
      filter.action = action;
    }

    const logs = await AdminActivityLog.find(filter)
      .populate('adminId', 'name email avatar')
      .sort({ timestamp: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await AdminActivityLog.countDocuments(filter);

    res.json({
      logs,
      total,
      page: parseInt(page),
      pages: Math.ceil(total / limit)
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Notifications Management
exports.getAllNotifications = async (req, res) => {
  try {
    const { page = 1, limit = 15, type = 'all', isRead = 'all' } = req.query;
    const skip = (page - 1) * limit;

    const filter = { recipientRole: 'admin' };
    if (type !== 'all') filter.type = type;
    if (isRead !== 'all') filter.isRead = isRead === 'true';

    const notifications = await Notification.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const total = await Notification.countDocuments(filter);
    const unreadCount = await Notification.countDocuments({ recipientRole: 'admin', isRead: false });

    res.json({
      notifications,
      total,
      unreadCount,
      page: parseInt(page),
      pages: Math.ceil(total / limit)
    });
  } catch (error) {
    console.error('Error fetching admin notifications:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.markNotificationAsRead = async (req, res) => {
  try {
    const { id } = req.params;
    const notification = await Notification.findByIdAndUpdate(
      id,
      { isRead: true },
      { new: true }
    );

    if (!notification) {
      return res.status(404).json({ message: 'Notification not found' });
    }

    res.json({ message: 'Notification marked as read', notification });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.markAllNotificationsAsRead = async (req, res) => {
  try {
    await Notification.updateMany(
      { recipientRole: 'admin', isRead: false },
      { isRead: true }
    );
    res.json({ message: 'All notifications marked as read' });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

exports.deleteNotification = async (req, res) => {
  try {
    const { id } = req.params;
    const notification = await Notification.findByIdAndDelete(id);

    if (!notification) {
      return res.status(404).json({ message: 'Notification not found' });
    }

    res.json({ message: 'Notification deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Enterprise WhatsApp Gateway Management (Admin Only)
exports.getWhatsAppGatewayStatus = async (req, res) => {
  try {
    const status = await whatsappService.getWhatsAppGatewayStatus();
    res.json({ success: true, ...status });
  } catch (error) {
    console.error('Error checking admin WhatsApp gateway status:', error);
    res.status(500).json({ success: false, message: 'Failed to check WhatsApp gateway status' });
  }
};

exports.connectWhatsAppGateway = async (req, res) => {
  try {
    const baileys = await baileysService.connectBaileys({ waitForQrMs: 7000 });
    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'WHATSAPP_GATEWAY_CONNECT',
      targetId: req.user._id,
      targetModel: 'User',
      details: {
        status: baileys?.status,
        connected: Boolean(baileys?.connected),
        phone: baileys?.connectedUser?.phone || null
      }
    }).catch(() => {});

    res.json({ success: true, baileys });
  } catch (error) {
    console.error('Error connecting admin WhatsApp gateway:', error);
    res.status(error?.statusCode || 500).json({
      success: false,
      code: error?.code || 'WHATSAPP_CONNECT_FAILED',
      message: error?.message || 'Failed to start WhatsApp QR session'
    });
  }
};

exports.disconnectWhatsAppGateway = async (req, res) => {
  try {
    const prev = await baileysService.getBaileysStatus();
    const baileys = await baileysService.disconnectBaileys();

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'WHATSAPP_GATEWAY_DISCONNECT',
      targetId: req.user._id,
      targetModel: 'User',
      details: {
        previousPhone: prev?.connectedUser?.phone || null
      }
    }).catch(() => {});

    res.json({ success: true, baileys });
  } catch (error) {
    console.error('Error disconnecting admin WhatsApp gateway:', error);
    res.status(error?.statusCode || 500).json({
      success: false,
      message: error?.message || 'Failed to unlink WhatsApp gateway'
    });
  }
};

// Enterprise User Chats & Messages Audit (Admin Only)
exports.getAllChatThreads = async (req, res) => {
  try {
    const { type = 'all', search = '', userId = '' } = req.query;

    const allChats = await Chat.find({})
      .sort({ timestamp: -1 })
      .lean();

    const userIds = new Set();
    const groupIds = new Set();

    for (const msg of allChats) {
      if (msg.senderId) userIds.add(msg.senderId.toString());
      if (msg.recipientId) userIds.add(msg.recipientId.toString());
      if (msg.groupId) groupIds.add(msg.groupId.toString());
    }

    const validUserIds = [...userIds].filter((id) => mongoose.Types.ObjectId.isValid(id));
    const validGroupIds = [...groupIds].filter((id) => mongoose.Types.ObjectId.isValid(id));

    const [users, groups] = await Promise.all([
      validUserIds.length
        ? User.find({ _id: { $in: validUserIds } })
            .select('name email avatar mobile mobileNumber role')
            .lean()
        : [],
      validGroupIds.length
        ? Group.find({ _id: { $in: validGroupIds } })
            .select('name category members')
            .lean()
        : []
    ]);

    const userMap = new Map(users.map((u) => [u._id.toString(), u]));
    const groupMap = new Map(groups.map((g) => [g._id.toString(), g]));

    const threadsMap = new Map();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    let totalMessages = 0;
    let mediaMessages = 0;
    let activeTodayMessages = 0;

    for (const msg of allChats) {
      const senderIdStr = msg.senderId ? msg.senderId.toString() : '';
      const recipientIdStr = msg.recipientId ? msg.recipientId.toString() : '';
      const groupIdStr = msg.groupId ? msg.groupId.toString() : '';

      const isGroup = Boolean(groupIdStr);
      const isDirect = !isGroup && Boolean(senderIdStr && recipientIdStr);
      if (!isGroup && !isDirect) continue;

      if (type === 'direct' && !isDirect) continue;
      if (type === 'group' && !isGroup) continue;

      let threadId = '';
      let participants = [];
      let groupInfo = null;

      if (isDirect) {
        const pair = [senderIdStr, recipientIdStr].sort();
        if (userId && !pair.includes(userId)) continue;
        threadId = `direct_${pair[0]}_${pair[1]}`;
        participants = pair.map((uid) => {
          const found = userMap.get(uid);
          return (
            found || {
              _id: uid,
              name: uid === senderIdStr ? (msg.senderName || 'Unknown User') : 'Unknown User',
              email: '',
              avatar: ''
            }
          );
        });
      } else {
        const grp = groupMap.get(groupIdStr);
        if (
          userId &&
          senderIdStr !== userId &&
          !(grp?.members || []).some((m) => (m.user?._id || m.user || '').toString() === userId)
        ) {
          continue;
        }
        threadId = `group_${groupIdStr}`;
        groupInfo = grp
          ? {
              _id: grp._id,
              name: grp.name,
              category: grp.category || 'General',
              membersCount: grp.members?.length || 0
            }
          : {
              _id: groupIdStr,
              name: 'Deleted Group',
              category: 'General',
              membersCount: 0
            };
      }

      totalMessages += 1;
      if (msg.mediaUrl || (msg.messageType && msg.messageType !== 'text')) {
        mediaMessages += 1;
      }
      if (msg.timestamp && new Date(msg.timestamp) >= todayStart) {
        activeTodayMessages += 1;
      }

      if (!threadsMap.has(threadId)) {
        threadsMap.set(threadId, {
          threadId,
          type: isDirect ? 'direct' : 'group',
          participants,
          group: groupInfo,
          lastMessage: msg.message || (msg.fileName ? `[${msg.messageType || 'file'}] ${msg.fileName}` : `[${msg.messageType || 'media'}]`),
          lastMessageType: msg.messageType || 'text',
          lastSenderId: senderIdStr,
          lastSenderName: userMap.get(senderIdStr)?.name || msg.senderName || 'User',
          lastTimestamp: msg.timestamp,
          lastIsDeletedForEveryone: Boolean(msg.isDeletedForEveryone),
          messageCount: 0,
          mediaCount: 0,
          editedCount: 0,
          deletedCount: 0,
          unreadCount: 0,
          searchableChunks: []
        });
      }

      const thread = threadsMap.get(threadId);
      thread.messageCount += 1;
      if (msg.mediaUrl || (msg.messageType && msg.messageType !== 'text')) thread.mediaCount += 1;
      if (msg.isEdited) thread.editedCount += 1;
      if (msg.isDeletedForEveryone) thread.deletedCount += 1;
      if (!msg.isRead && isDirect) thread.unreadCount += 1;
      if (msg.message) thread.searchableChunks.push(msg.message.toLowerCase());
      if (msg.fileName) thread.searchableChunks.push(msg.fileName.toLowerCase());
    }

    const q = search.trim().toLowerCase();
    let threads = [...threadsMap.values()].filter((t) => {
      if (!q) return true;
      const participantMatch = (t.participants || []).some(
        (p) =>
          (p.name || '').toLowerCase().includes(q) ||
          (p.email || '').toLowerCase().includes(q) ||
          (p.mobile || p.mobileNumber || '').toLowerCase().includes(q)
      );
      const groupMatch = (t.group?.name || '').toLowerCase().includes(q);
      const msgMatch = t.searchableChunks.some((chunk) => chunk.includes(q));
      return participantMatch || groupMatch || msgMatch;
    });

    threads = threads.map(({ searchableChunks, ...rest }) => rest);
    threads.sort((a, b) => new Date(b.lastTimestamp || 0) - new Date(a.lastTimestamp || 0));

    res.json({
      threads,
      stats: {
        totalThreads: threads.length,
        directThreads: threads.filter((t) => t.type === 'direct').length,
        groupThreads: threads.filter((t) => t.type === 'group').length,
        totalMessages,
        mediaMessages,
        activeTodayMessages
      }
    });
  } catch (error) {
    console.error('Error in getAllChatThreads:', error);
    res.status(500).json({ message: 'Failed to load chat threads', error: error.message });
  }
};

exports.getChatThreadMessages = async (req, res) => {
  try {
    const { threadId } = req.params;
    const { search = '' } = req.query;

    let query = null;
    let threadMeta = null;

    if (threadId.startsWith('direct_')) {
      const parts = threadId.split('_');
      if (parts.length !== 3) {
        return res.status(400).json({ message: 'Invalid direct thread ID format' });
      }
      const [, userA, userB] = parts;
      const aVariants = mongoose.Types.ObjectId.isValid(userA)
        ? [new mongoose.Types.ObjectId(userA), userA]
        : [userA];
      const bVariants = mongoose.Types.ObjectId.isValid(userB)
        ? [new mongoose.Types.ObjectId(userB), userB]
        : [userB];

      query = {
        $and: [
          { $or: [{ groupId: null }, { groupId: { $exists: false } }] },
          {
            $or: [
              { senderId: { $in: aVariants }, recipientId: { $in: bVariants } },
              { senderId: { $in: bVariants }, recipientId: { $in: aVariants } }
            ]
          }
        ]
      };

      const validPair = [userA, userB].filter((id) => mongoose.Types.ObjectId.isValid(id));
      const participantUsers = validPair.length
        ? await User.find({ _id: { $in: validPair } })
            .select('name email avatar mobile mobileNumber role')
            .lean()
        : [];
      const uMap = new Map(participantUsers.map((u) => [u._id.toString(), u]));
      threadMeta = {
        threadId,
        type: 'direct',
        participants: [userA, userB].map((id) => uMap.get(id) || { _id: id, name: 'Unknown User', email: '' })
      };
    } else if (threadId.startsWith('group_')) {
      const groupId = threadId.slice('group_'.length);
      if (!mongoose.Types.ObjectId.isValid(groupId)) {
        return res.status(400).json({ message: 'Invalid group thread ID' });
      }
      query = { groupId: { $in: [new mongoose.Types.ObjectId(groupId), groupId] } };
      const group = await Group.findById(groupId)
        .select('name category description members')
        .populate('members.user', 'name email avatar')
        .lean();
      threadMeta = {
        threadId,
        type: 'group',
        group: group || { _id: groupId, name: 'Deleted Group', category: 'General', members: [] }
      };
    } else {
      return res.status(400).json({ message: 'Unsupported thread ID format' });
    }

    const messages = await Chat.find(query)
      .sort({ timestamp: 1 })
      .limit(1000)
      .lean();

    const senderIds = [...new Set(messages.map((m) => m.senderId?.toString()).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
    const recipientIds = [...new Set(messages.map((m) => m.recipientId?.toString()).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
    const lookupIds = [...new Set([...senderIds, ...recipientIds])];

    const lookupUsers = lookupIds.length
      ? await User.find({ _id: { $in: lookupIds } })
          .select('name email avatar mobile mobileNumber')
          .lean()
      : [];
    const lookupMap = new Map(lookupUsers.map((u) => [u._id.toString(), u]));

    const q = search.trim().toLowerCase();
    const enrichedMessages = messages
      .filter((m) => {
        if (!q) return true;
        return (
          (m.message || '').toLowerCase().includes(q) ||
          (m.senderName || '').toLowerCase().includes(q) ||
          (m.fileName || '').toLowerCase().includes(q)
        );
      })
      .map((m) => {
        const sId = m.senderId?.toString();
        const rId = m.recipientId?.toString();
        return {
          ...m,
          sender: sId ? lookupMap.get(sId) || { _id: sId, name: m.senderName || 'User' } : { name: m.senderName || 'User' },
          recipient: rId ? lookupMap.get(rId) || { _id: rId, name: 'User' } : null
        };
      });

    res.json({
      thread: threadMeta,
      messages: enrichedMessages,
      total: enrichedMessages.length
    });
  } catch (error) {
    console.error('Error in getChatThreadMessages:', error);
    res.status(500).json({ message: 'Failed to load conversation messages', error: error.message });
  }
};

exports.deleteAdminChatMessage = async (req, res) => {
  try {
    const { messageId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(messageId)) {
      return res.status(400).json({ message: 'Invalid message ID' });
    }

    const chatMsg = await Chat.findById(messageId);
    if (!chatMsg) {
      return res.status(404).json({ message: 'Message not found' });
    }

    await Chat.findByIdAndDelete(messageId);

    await AdminActivityLog.create({
      adminId: req.user._id,
      action: 'DELETE_CHAT_MESSAGE',
      targetId: chatMsg._id,
      targetModel: 'Chat',
      details: {
        senderId: chatMsg.senderId,
        senderName: chatMsg.senderName,
        recipientId: chatMsg.recipientId || null,
        groupId: chatMsg.groupId || null,
        messageType: chatMsg.messageType,
        messagePreview: (chatMsg.message || '').slice(0, 120)
      }
    }).catch(() => {});

    res.json({ success: true, message: 'Message permanently removed by Admin' });
  } catch (error) {
    console.error('Error in deleteAdminChatMessage:', error);
    res.status(500).json({ message: 'Failed to delete message', error: error.message });
  }
};