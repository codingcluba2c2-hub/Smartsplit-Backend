const Group = require('../models/Group');
const TempTrip = require('../models/TempTrip');
const User = require('../models/User');
const Expense = require('../models/Expense');
const Settlement = require('../models/Settlement');
const Chat = require('../models/Chat');
const { calculateGroupSummary } = require('../services/balanceService');
const { serializeTempTrip } = require('../services/tempTripService');
const emailService = require('../services/emailService');
const whatsappService = require('../services/whatsappService');
const { isUserOnline } = require('../services/socketService');
const { generateUniqueReportId, ensureGroupReportId, ensureTempTripReportId } = require('../utils/reportCode');

const findTempTripByReportCode = async (rawCode) => {
  const code = normalizeReportCode(rawCode);
  if (!code) return null;

  let trip = await TempTrip.findOne({ reportId: code }).populate('owner', 'name email avatar');
  if (trip) return trip;

  // Legacy SST-YYYYMMDD-XXXX fallback
  const legacyMatch = code.match(/^SST-\d{8}-([A-F0-9]{4})$/i);
  if (legacyMatch) {
    const suffix = legacyMatch[1].toLowerCase();
    const candidates = await TempTrip.find({}).select('_id').lean();
    const matched = candidates.find((t) => t._id.toString().toLowerCase().endsWith(suffix));
    if (matched) {
      trip = await TempTrip.findById(matched._id).populate('owner', 'name email avatar');
      if (trip) return trip;
    }
  }

  return null;
};

const normalizeReportCode = (raw) => {
  return String(raw || '').trim().replace(/^#/, '').replace(/\s+/g, '').toUpperCase();
};

const findGroupByReportCode = async (rawCode) => {
  const code = normalizeReportCode(rawCode);
  if (!code) return null;

  // 1. Exact match on stored 6-digit reportId (primary)
  let group = await Group.findOne({ reportId: code }).populate([
    { path: 'members.user', select: 'name email avatar upiId mobile mobileNumber createdAt' },
    { path: 'createdBy', select: 'name' }
  ]);
  if (group) return group;

  // 2. Legacy SSR-YYYYMMDD-XXXX QR link fallback (match last 4 hex chars of _id if unambiguous)
  const legacyMatch = code.match(/^SSR-\d{8}-([A-F0-9]{4})$/i);
  if (legacyMatch) {
    const suffix = legacyMatch[1].toLowerCase();
    const candidates = await Group.find({}).select('_id').lean();
    const matched = candidates.find((g) => g._id.toString().toLowerCase().endsWith(suffix));
    if (matched) {
      group = await Group.findById(matched._id).populate([
        { path: 'members.user', select: 'name email avatar upiId mobile mobileNumber createdAt' },
        { path: 'createdBy', select: 'name' }
      ]);
      if (group) return group;
    }
  }

  return null;
};

const sanitizeUserForPublic = (u) => {
  if (!u || typeof u !== 'object') return u;
  return {
    _id: u._id,
    name: u.name || 'Member',
    avatar: u.avatar || ''
  };
};

const sanitizeGroupPayloadForViewer = ({ groupObj, summary, expenses, settlements, isMember }) => {
  if (isMember) {
    return {
      group: {
        ...groupObj,
        summary,
        expenses,
        settlements,
        expensesCount: expenses.length,
        settlementsCount: settlements.length
      },
      expenses,
      settlements,
      isMember: true,
      readOnly: false
    };
  }

  // Strip private contact info (email, mobile, upiId) for non-members/guests
  const publicMembers = (groupObj.members || []).map((m) => ({
    ...m,
    user: sanitizeUserForPublic(m.user)
  }));

  const publicSummary = {
    ...summary,
    memberBalances: (summary?.memberBalances || []).map((mb) => ({
      ...mb,
      user: sanitizeUserForPublic(mb.user)
    }))
  };

  const publicExpenses = (expenses || []).map((exp) => {
    const obj = typeof exp.toObject === 'function' ? exp.toObject() : { ...exp };
    return {
      ...obj,
      paidBy: sanitizeUserForPublic(obj.paidBy),
      addedBy: sanitizeUserForPublic(obj.addedBy),
      participants: (obj.participants || []).map(sanitizeUserForPublic),
      splitDetails: (obj.splitDetails || []).map((sd) => ({
        ...sd,
        user: sanitizeUserForPublic(sd.user)
      }))
    };
  });

  const publicSettlements = (settlements || []).map((s) => {
    const obj = typeof s.toObject === 'function' ? s.toObject() : { ...s };
    return {
      ...obj,
      payerId: sanitizeUserForPublic(obj.payerId),
      receiverId: sanitizeUserForPublic(obj.receiverId),
      addedBy: sanitizeUserForPublic(obj.addedBy)
    };
  });

  return {
    group: {
      ...groupObj,
      members: publicMembers,
      summary: publicSummary,
      expenses: publicExpenses,
      settlements: publicSettlements,
      expensesCount: publicExpenses.length,
      settlementsCount: publicSettlements.length
    },
    expenses: publicExpenses,
    settlements: publicSettlements,
    isMember: false,
    readOnly: true
  };
};

const ensureGroupMember = (group, userId) => group.members.some((member) => {
  const memberId = member.user && member.user._id ? member.user._id.toString() : member.user.toString();
  return memberId === userId;
});

exports.createGroup = async (req, res) => {
  const { name, description, category, memberEmails } = req.body;

  try {
    const members = [{ user: req.user._id, role: 'admin', joinedAt: new Date() }];

    if (memberEmails && Array.isArray(memberEmails) && memberEmails.length > 0) {
      const users = await User.find({ email: { $in: memberEmails } });
      users.forEach((user) => {
        if (user._id.toString() !== req.user._id.toString()) {
          const alreadyAdded = members.some((member) => member.user.toString() === user._id.toString());
          if (!alreadyAdded) {
            members.push({ user: user._id, role: 'member', joinedAt: new Date() });
          }
        }
      });
    }

    const reportId = await generateUniqueReportId();

    const group = await Group.create({
      name,
      description,
      category,
      members,
      reportId,
      createdBy: req.user._id
    });

    const populatedGroup = await Group.populate(group, { path: 'members.user', select: 'name email avatar upiId mobile mobileNumber createdAt' });
    res.status(201).json(populatedGroup);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getGroups = async (req, res) => {
  try {
    const groups = await Group.find({ 'members.user': req.user._id })
      .sort({ createdAt: -1 })
      .populate([
        { path: 'members.user', select: 'name email avatar upiId mobile mobileNumber createdAt' },
        { path: 'createdBy', select: 'name' }
      ]);

    const groupsWithSummary = await Promise.all(groups.map(async (group) => {
      await ensureGroupReportId(group);
      const [expenses, settlements] = await Promise.all([
        Expense.find({ groupId: group._id }),
        Settlement.find({ groupId: group._id })
      ]);
      const summary = calculateGroupSummary(expenses, settlements, group);
      return {
        ...group.toObject(),
        summary,
        expensesCount: expenses.length,
        settlementsCount: settlements.length
      };
    }));

    res.json(groupsWithSummary);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getGroupById = async (req, res) => {
  try {
    const group = await Group.findById(req.params.id)
      .populate([
        { path: 'members.user', select: 'name email avatar upiId mobile mobileNumber createdAt' },
        { path: 'createdBy', select: 'name' }
      ]);

    if (!group) return res.status(404).json({ message: 'Group not found' });

    const isMember = ensureGroupMember(group, req.user._id.toString());
    if (!isMember) return res.status(403).json({ message: 'Not authorized to view this group' });

    await ensureGroupReportId(group);

    const [expenses, settlements] = await Promise.all([
      Expense.find({ groupId: group._id })
        .sort({ date: -1, createdAt: -1 })
        .populate([
          { path: 'paidBy', select: 'name avatar upiId' },
          { path: 'addedBy', select: 'name avatar upiId' },
          { path: 'participants', select: 'name avatar upiId' },
          { path: 'splitDetails.user', select: 'name avatar upiId' }
        ]),
      Settlement.find({ groupId: group._id })
        .sort({ createdAt: -1 })
        .populate([
          { path: 'payerId', select: 'name avatar email upiId' },
          { path: 'receiverId', select: 'name avatar email upiId' },
          { path: 'addedBy', select: 'name avatar email upiId' }
        ])
    ]);

    const summary = calculateGroupSummary(expenses, settlements, group);
    res.json({
      ...group.toObject(),
      summary,
      expenses,
      settlements,
      expensesCount: expenses.length,
      settlementsCount: settlements.length
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getGroupMembers = async (req, res) => {
  try {
    const group = await Group.findById(req.params.id).populate('members.user', 'name email avatar upiId mobile mobileNumber createdAt');
    if (!group) return res.status(404).json({ message: 'Group not found' });

    const isMember = ensureGroupMember(group, req.user._id.toString());
    if (!isMember) return res.status(403).json({ message: 'Not authorized to view members' });

    res.json(group.members);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.addMember = async (req, res) => {
  const { email } = req.body;
  try {
    const group = await Group.findById(req.params.id);
    if (!group) return res.status(404).json({ message: 'Group not found' });

    const requester = group.members.find((member) => member.user.toString() === req.user._id.toString());
    if (!requester || requester.role !== 'admin') {
      return res.status(403).json({ message: 'Only admins can add members' });
    }

    const userToAdd = await User.findOne({ email });
    if (!userToAdd) return res.status(404).json({ message: 'User not found' });

    const alreadyMember = group.members.some((member) => member.user.toString() === userToAdd._id.toString());
    if (alreadyMember) return res.status(400).json({ message: 'User is already a member of this group' });

    group.members.push({ user: userToAdd._id, role: 'member', joinedAt: new Date() });
    await group.save();

    const populatedGroup = await Group.populate(group, { path: 'members.user', select: 'name email avatar upiId mobile mobileNumber createdAt' });
    res.json(populatedGroup.members);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.removeMember = async (req, res) => {
  const { userId } = req.body;
  try {
    const group = await Group.findById(req.params.id);
    if (!group) return res.status(404).json({ message: 'Group not found' });

    const requester = group.members.find((member) => member.user.toString() === req.user._id.toString());
    if (!requester || requester.role !== 'admin') {
      return res.status(403).json({ message: 'Only admins can remove members' });
    }

    group.members = group.members.filter((member) => member.user.toString() !== userId);
    await group.save();

    res.json({ message: 'Member removed successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const resolveEffectiveLastSeen = (userObj, latestChatActivityMs) => {
  const recordedMs = userObj?.lastSeen ? new Date(userObj.lastSeen).getTime() : 0;
  const activityMs = Number.isFinite(latestChatActivityMs) ? latestChatActivityMs : 0;
  const primaryMs = Math.max(recordedMs || 0, activityMs || 0);
  if (primaryMs > 0) {
    return new Date(primaryMs);
  }
  const fallbackVal = userObj?.updatedAt || userObj?.createdAt || null;
  return fallbackVal ? new Date(fallbackVal) : null;
};

exports.getFriends = async (req, res) => {
  const { search } = req.query;
  try {
    const userPresenceFields = 'name email avatar upiId mobile lastSeen updatedAt createdAt';

    if (search) {
      const users = await User.find({
        $and: [
          { _id: { $ne: req.user._id } },
          {
            $or: [
              { name: { $regex: search, $options: 'i' } },
              { email: { $regex: search, $options: 'i' } }
            ]
          }
        ]
      }).select(userPresenceFields).limit(10);

      return res.json(
        users.map((u) => {
          const obj = u.toObject();
          return {
            ...obj,
            isOnline: isUserOnline(obj._id),
            lastSeen: resolveEffectiveLastSeen(obj, 0)
          };
        })
      );
    }

    const fs = require('fs');
    const path = require('path');
    
    // Fallback to a dynamic path in the workspace or process.cwd(), with a fallback to /tmp on serverless
    let logFile = path.join(process.cwd(), 'friends_debug.log');
    
    const safeLog = (message) => {
      try {
        fs.appendFileSync(logFile, message);
      } catch (err) {
        // If writing failed (e.g. read-only filesystem), fallback to standard console logging
        console.log(`[friends_debug]: ${message.trim()}`);
      }
    };

    const friendsMap = new Map();
    const latestFriendActivityMap = new Map();
    
    // 1. Collect friends from shared groups
    const groups = await Group.find({ 'members.user': req.user._id })
      .populate('members.user', userPresenceFields);

    groups.forEach(group => {
      group.members.forEach(member => {
        const friend = member.user;
        if (friend && friend._id) {
          if (friend._id.toString() !== req.user._id.toString()) {
            friendsMap.set(friend._id.toString(), friend);
          }
        }
      });
    });

    // 2. Collect friends and their latest message timestamp from direct chat history
    const directChats = await Chat.find({
      $or: [
        { senderId: req.user._id, recipientId: { $exists: true, $ne: null } },
        { recipientId: req.user._id }
      ]
    }).populate('senderId recipientId', userPresenceFields);

    directChats.forEach(chat => {
      const sender = chat.senderId;
      const recipient = chat.recipientId;

      if (sender && sender._id && sender._id.toString() !== req.user._id.toString()) {
        const senderIdStr = sender._id.toString();
        friendsMap.set(senderIdStr, sender);

        const msgTime = chat.timestamp || chat.createdAt;
        if (msgTime) {
          const msgMs = new Date(msgTime).getTime();
          if (Number.isFinite(msgMs) && msgMs > (latestFriendActivityMap.get(senderIdStr) || 0)) {
            latestFriendActivityMap.set(senderIdStr, msgMs);
          }
        }
      }
      if (recipient && recipient._id && recipient._id.toString() !== req.user._id.toString()) {
        friendsMap.set(recipient._id.toString(), recipient);
      }
    });

    const friends = Array.from(friendsMap.values()).map((friend) => {
      const obj = typeof friend.toObject === 'function' ? friend.toObject() : { ...friend };
      const idStr = obj._id.toString();
      return {
        ...obj,
        isOnline: isUserOnline(obj._id),
        lastSeen: resolveEffectiveLastSeen(obj, latestFriendActivityMap.get(idStr) || 0)
      };
    });
    res.json(friends);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateGroup = async (req, res) => {
  const { name, description, category } = req.body;
  try {
    const group = await Group.findById(req.params.id);
    if (!group) return res.status(404).json({ message: 'Group not found' });

    const requester = group.members.find((member) => member.user.toString() === req.user._id.toString());
    if (!requester || requester.role !== 'admin') {
      return res.status(403).json({ message: 'Only admins can update group details' });
    }

    group.name = name || group.name;
    group.description = description || group.description;
    group.category = category || group.category;

    await group.save();
    res.json(group);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.deleteGroup = async (req, res) => {
  try {
    const group = await Group.findById(req.params.id);
    if (!group) return res.status(404).json({ message: 'Group not found' });

    const requester = group.members.find((member) => member.user.toString() === req.user._id.toString());
    if (!requester || requester.role !== 'admin') {
      return res.status(403).json({ message: 'Only admins can delete the group' });
    }

    // Delete associated expenses and settlements
    await Promise.all([
      Expense.deleteMany({ groupId: group._id }),
      Settlement.deleteMany({ groupId: group._id }),
      group.deleteOne()
    ]);

    res.json({ message: 'Group deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getGroupPayments = async (req, res) => {
  try {
    const { id } = req.params; // groupId
    const { payerId, category, startDate, endDate, sort, search, page = 1, limit = 10 } = req.query;

    const group = await Group.findById(id);
    if (!group) return res.status(404).json({ message: 'Group not found' });

    const isMember = ensureGroupMember(group, req.user._id.toString());
    if (!isMember) return res.status(403).json({ message: 'Not authorized to view this group' });

    const filter = { groupId: id };
    
    if (payerId) filter.paidBy = payerId;
    if (category) filter.category = category;
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate);
    }
    if (search) {
      filter.description = { $regex: search, $options: 'i' };
    }

    let sortOptions = { date: -1, createdAt: -1 }; // default Newest
    if (sort === 'oldest') sortOptions = { date: 1, createdAt: 1 };
    else if (sort === 'highest') sortOptions = { amount: -1 };
    else if (sort === 'lowest') sortOptions = { amount: 1 };

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [payments, total, allFilteredPayments] = await Promise.all([
      Expense.find(filter)
        .populate('paidBy', 'name email avatar')
        .populate('addedBy', 'name email avatar')
        .sort(sortOptions)
        .skip(skip)
        .limit(parseInt(limit)),
      Expense.countDocuments(filter),
      Expense.find(filter).select('amount date createdAt')
    ]);

    // Calculate Summary
    const summary = {
      totalPaid: 0,
      totalExpensesPaid: total,
      averageExpense: 0,
      largestExpense: 0,
      recentExpense: null,
      totalReimbursed: 0,
      netBalance: 0
    };

    if (allFilteredPayments.length > 0) {
      summary.totalPaid = allFilteredPayments.reduce((sum, exp) => sum + exp.amount, 0);
      summary.averageExpense = summary.totalPaid / total;
      summary.largestExpense = Math.max(...allFilteredPayments.map(exp => exp.amount));
      
      const sortedByDate = [...allFilteredPayments].sort((a, b) => new Date(b.date || b.createdAt) - new Date(a.date || a.createdAt));
      summary.recentExpense = sortedByDate[0];
    }

    if (payerId) {
      const settlements = await Settlement.find({
        groupId: id,
        receiverId: payerId,
        status: { $in: ['admin_approved', 'completed'] }
      });
      summary.totalReimbursed = settlements.reduce((sum, s) => sum + s.amount, 0);
      summary.netBalance = summary.totalPaid - summary.totalReimbursed;
    }

    res.json({
      summary,
      payments,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.sendGroupReportEmail = async (req, res) => {
  try {
    const { id } = req.params;
    const { recipientEmail, note, pdfBase64 } = req.body;

    if (!recipientEmail) {
      return res.status(400).json({ message: 'Recipient email is required' });
    }

    const group = await Group.findById(id).populate('members.user', 'name email');
    if (!group) {
      return res.status(404).json({ message: 'Group not found' });
    }

    // Verify requesting user is a member of the group or system admin
    const isMember = group.members.some(
      (m) => (m.user?._id || m.user || '').toString() === req.user._id.toString()
    );
    if (!isMember && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied: not a group member' });
    }

    const [expenses, settlements] = await Promise.all([
      Expense.find({ groupId: id }),
      Settlement.find({ groupId: id })
    ]);
    const serverSummary = calculateGroupSummary(expenses, settlements, group);
    const settledAmount = settlements
      .filter((s) => s.status === 'completed' || s.status === 'admin_approved')
      .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
    const memberBalances = Array.isArray(serverSummary?.memberBalances) ? serverSummary.memberBalances : [];
    const settlementTransfers = computeSettlementTransfers(memberBalances);

    const reportId = await ensureGroupReportId(group);

    await emailService.sendReportEmail({
      to: String(recipientEmail).trim(),
      groupName: group.name,
      reportId,
      subject: '',
      summary: {
        totalExpense: serverSummary.totalExpense || 0,
        settledAmount,
        pendingDues: serverSummary.totalOwed || 0,
        totalMembers: group.members.length,
        memberBalances,
        settlementTransfers
      },
      note: String(note || '').trim().slice(0, 300),
      pdfBase64: pdfBase64 || null,
      senderName: req.user?.name || 'A group member',
      reportLabel: 'Group Financial Report'
    });

    res.json({ success: true, message: `Report successfully emailed to ${String(recipientEmail).trim()}` });
  } catch (error) {
    console.error('Error sending report email:', error);
    res.status(500).json({ message: error.message || 'Failed to send report email' });
  }
};

const computeSettlementTransfers = (memberBalances = []) => {
  const creditors = [];
  const debtors = [];

  memberBalances.forEach((m) => {
    const name = m.user?.name || 'Member';
    const cents = Math.round((Number(m.netBalance) || 0) * 100);
    if (cents > 0) creditors.push({ name, cents });
    else if (cents < 0) debtors.push({ name, cents: Math.abs(cents) });
  });

  creditors.sort((a, b) => b.cents - a.cents);
  debtors.sort((a, b) => b.cents - a.cents);

  const transfers = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amountCents = Math.min(debtors[i].cents, creditors[j].cents);
    if (amountCents > 0) {
      transfers.push({
        from: debtors[i].name,
        to: creditors[j].name,
        amount: (amountCents / 100).toFixed(2)
      });
    }
    debtors[i].cents -= amountCents;
    creditors[j].cents -= amountCents;
    if (debtors[i].cents === 0) i += 1;
    if (creditors[j].cents === 0) j += 1;
  }

  return transfers;
};

const resolvePublicAppUrl = () => {
  const raw = (process.env.PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
  if (raw && !raw.includes('localhost') && !raw.includes('127.0.0.1')) {
    return raw;
  }
  return 'https://smartsplitakhlaque.vercel.app';
};

const buildOfficialWhatsAppCaption = ({ senderName, groupId, groupName, reportId, summary, settledAmount, note, isGuest = false }) => {
  const totalExp = Number(summary?.totalExpense || 0).toFixed(2);
  const settled = Number(settledAmount || 0).toFixed(2);
  const pending = Number(summary?.totalOwed || 0).toFixed(2);
  const memberBalances = Array.isArray(summary?.memberBalances) ? summary.memberBalances : [];
  const reportUrl = reportId
    ? `${resolvePublicAppUrl()}/report/${encodeURIComponent(reportId)}`
    : `${resolvePublicAppUrl()}/group/${groupId}`;

  const lines = [
    `📊 *SMARTSPLIT FINANCIAL STATEMENT*`,
    `━━━━━━━━━━━━━━━━━━━━━`,
    `👤 *Sent By:* ${senderName} ${isGuest ? '_(Shared Viewer)_' : '_(Verified User)_'}`,
    `🏷️ *Group:* ${groupName}`,
    `🆔 *Report ID:* ${reportId}`,
    ``,
    `💼 *Financial Summary*`,
    `▪ Total Expenses: *₹${totalExp}*`,
    `▪ Settled Amount: *₹${settled}*`,
    `▪ Pending Dues: *₹${pending}*`,
    ``,
    `👥 *Member Net Balances*`
  ];

  memberBalances.forEach((m) => {
    const name = m.user?.name || 'Member';
    const bal = Number(m.netBalance || 0);
    if (bal > 0.005) {
      lines.push(`🟢 *${name}:* +₹${bal.toFixed(2)} _(To receive)_`);
    } else if (bal < -0.005) {
      lines.push(`🔴 *${name}:* -₹${Math.abs(bal).toFixed(2)} _(To pay)_`);
    } else {
      lines.push(`⚪ *${name}:* ₹0.00 _(Settled)_`);
    }
  });

  const transfers = computeSettlementTransfers(memberBalances);
  if (transfers.length > 0) {
    lines.push(``, `🤝 *Settlement Guide (Who Pays Whom)*`);
    transfers.forEach((t) => {
      lines.push(`➡️ ${t.from} ➜ ${t.to}: *₹${t.amount}*`);
    });
  } else if (memberBalances.length > 0) {
    lines.push(``, `✅ *All members are settled up!*`);
  }

  const cleanNote = String(note || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 250);
  if (cleanNote) {
    lines.push(``, `📝 *Note from ${senderName}:* ${cleanNote}`);
  }

  lines.push(
    ``,
    `🔗 *View Report Online:*`,
    reportUrl,
    ``,
    `🔒 _Verified & auto-generated by SmartSplit Enterprise_`
  );

  return lines.join('\n');
};

exports.getWhatsAppStatus = async (req, res) => {
  try {
    const status = await whatsappService.getWhatsAppGatewayStatus();
    const isConnected =
      status.provider === 'baileys'
        ? Boolean(status.baileys?.connected)
        : Boolean(status.configured);
    const gatewayState =
      status.provider === 'baileys'
        ? (status.baileys?.status || (isConnected ? 'connected' : 'disconnected'))
        : (isConnected ? 'connected' : 'disconnected');

    res.json({
      success: true,
      configured: status.configured,
      provider: status.provider,
      connected: isConnected,
      status: gatewayState,
      hasSavedSession: Boolean(status.baileys?.hasSavedSession),
      wakingUp: Boolean(status.baileys?.wakingUp),
      isRemoteBridge: Boolean(status.baileys?.isRemoteBridge),
      isServerless: Boolean(status.baileys?.isServerless),
      lastError: status.baileys?.lastError || null
    });
  } catch (error) {
    console.error('Error checking WhatsApp gateway status:', error);
    res.status(500).json({ success: false, message: 'Failed to check WhatsApp gateway status' });
  }
};

exports.sendGroupReportWhatsApp = async (req, res) => {
  try {
    const { id } = req.params;
    const { phoneNumber, countryCode, note, imageBase64, reportId } = req.body || {};

    if (!phoneNumber || !String(phoneNumber).trim()) {
      return res.status(400).json({ success: false, message: 'Recipient WhatsApp number is required' });
    }
    if (!imageBase64) {
      return res.status(400).json({ success: false, message: 'Report image payload is required' });
    }

    const group = await Group.findById(id).populate('members.user', 'name email');
    if (!group) {
      return res.status(404).json({ success: false, message: 'Group not found' });
    }

    if (!ensureGroupMember(group, req.user._id.toString()) && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Access denied: not a group member' });
    }

    const [expenses, settlements] = await Promise.all([
      Expense.find({ groupId: id }),
      Settlement.find({ groupId: id })
    ]);

    const summary = calculateGroupSummary(expenses, settlements, group);
    const settledAmount = settlements
      .filter((s) => s.status === 'completed')
      .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);

    const resolvedReportId = await ensureGroupReportId(group);

    const senderName = req.user?.name || 'SmartSplit User';
    const authoritativeCaption = buildOfficialWhatsAppCaption({
      senderName,
      groupId: id,
      groupName: group.name,
      reportId: resolvedReportId,
      summary,
      settledAmount,
      note
    });

    const result = await whatsappService.sendReportImage({
      phoneNumber: String(phoneNumber),
      countryCode: countryCode || '+91',
      imageBase64,
      caption: authoritativeCaption,
      groupName: group.name,
      reportId: resolvedReportId
    });

    res.json({
      success: true,
      message: `Report image sent to ${result.recipient} on WhatsApp`,
      recipient: result.recipient,
      provider: result.provider,
      messageId: result.messageId
    });
  } catch (error) {
    console.error('Error sending report on WhatsApp:', error);
    const statusCode = error?.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      code: error?.code || 'WHATSAPP_SEND_FAILED',
      message: error?.message || 'Failed to send report image on WhatsApp',
      ...(error?.details ? { details: error.details } : {})
    });
  }
};

// =========================================================================
// PUBLIC / GLOBAL SEARCH REPORT ENDPOINTS (READ-ONLY FOR NON-MEMBERS)
// =========================================================================

exports.searchReportByCode = async (req, res) => {
  try {
    const rawCode = req.params.reportId;
    const code = normalizeReportCode(rawCode);
    if (!code || code.length < 4) {
      return res.status(400).json({ message: 'Please enter a valid 4 to 6 digit Report ID.' });
    }

    const group = await findGroupByReportCode(code);
    if (!group) {
      // Fall back to searching Temp Settlement trips (TempTrip)
      const tempTrip = await findTempTripByReportCode(code);
      if (!tempTrip) {
        return res.status(404).json({ message: `No report found with Report ID "${code}".` });
      }

      const reportId = await ensureTempTripReportId(tempTrip);
      const isOwner = Boolean(req.user && tempTrip.owner?._id?.toString() === req.user._id.toString());
      const serialized = serializeTempTrip(tempTrip);
      serialized.reportId = reportId;

      if (!isOwner) {
        // Strip private contact info (phone, email) for non-owners/guests
        serialized.members = (serialized.members || []).map((m) => ({
          id: m.id,
          name: m.name,
          phone: '',
          email: ''
        }));
        serialized.owner = serialized.owner
          ? { _id: serialized.owner._id, name: serialized.owner.name || 'Organizer', avatar: serialized.owner.avatar || '' }
          : null;
      }

      return res.json({
        success: true,
        reportType: 'temp',
        reportId,
        trip: serialized,
        summary: serialized.summary,
        isMember: isOwner,
        isOwner,
        readOnly: !isOwner
      });
    }

    const reportId = await ensureGroupReportId(group);
    const isMember = req.user ? ensureGroupMember(group, req.user._id.toString()) : false;

    const [expenses, settlements] = await Promise.all([
      Expense.find({ groupId: group._id })
        .sort({ date: -1, createdAt: -1 })
        .populate([
          { path: 'paidBy', select: 'name avatar upiId' },
          { path: 'addedBy', select: 'name avatar upiId' },
          { path: 'participants', select: 'name avatar upiId' },
          { path: 'splitDetails.user', select: 'name avatar upiId' }
        ]),
      Settlement.find({ groupId: group._id })
        .sort({ createdAt: -1 })
        .populate([
          { path: 'payerId', select: 'name avatar email upiId' },
          { path: 'receiverId', select: 'name avatar email upiId' },
          { path: 'addedBy', select: 'name avatar email upiId' }
        ])
    ]);

    const summary = calculateGroupSummary(expenses, settlements, group);
    const groupObj = group.toObject();
    groupObj.reportId = reportId;

    const payload = sanitizeGroupPayloadForViewer({
      groupObj,
      summary,
      expenses,
      settlements,
      isMember
    });

    return res.json({
      success: true,
      reportType: 'group',
      reportId,
      ...payload
    });
  } catch (error) {
    console.error('Error searching report by code:', error);
    return res.status(500).json({ message: 'Failed to look up report. Please try again.' });
  }
};

exports.sendPublicReportEmail = async (req, res) => {
  try {
    const code = normalizeReportCode(req.params.reportId);
    const { recipientEmail, note, subject, pdfBase64, summary: clientSummary } = req.body || {};

    if (!recipientEmail || !String(recipientEmail).trim().includes('@')) {
      return res.status(400).json({ message: 'Valid recipient email is required' });
    }

    const group = await findGroupByReportCode(code);
    if (!group) {
      return res.status(404).json({ message: 'Report not found' });
    }

    const reportId = await ensureGroupReportId(group);
    const [expenses, settlements] = await Promise.all([
      Expense.find({ groupId: group._id }),
      Settlement.find({ groupId: group._id })
    ]);
    const serverSummary = calculateGroupSummary(expenses, settlements, group);
    const settledAmount = settlements
      .filter((s) => s.status === 'completed' || s.status === 'admin_approved')
      .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
    const memberBalances = Array.isArray(serverSummary?.memberBalances) ? serverSummary.memberBalances : [];
    const settlementTransfers = computeSettlementTransfers(memberBalances);

    await emailService.sendReportEmail({
      to: String(recipientEmail).trim(),
      groupName: group.name,
      reportId,
      subject: '',
      summary: {
        totalExpense: serverSummary.totalExpense ?? clientSummary?.totalExpense ?? 0,
        settledAmount,
        pendingDues: serverSummary.totalOwed ?? clientSummary?.pendingDues ?? 0,
        totalMembers: group.members.length,
        memberBalances,
        settlementTransfers
      },
      note: String(note || '').trim().slice(0, 300),
      pdfBase64: pdfBase64 || null,
      senderName: req.user?.name || 'SmartSplit Shared Viewer',
      reportLabel: 'Group Financial Report'
    });

    return res.json({ success: true, message: `Report #${reportId} emailed to ${String(recipientEmail).trim()}` });
  } catch (error) {
    console.error('Error sending public report email:', error);
    return res.status(500).json({ message: error.message || 'Failed to send report email' });
  }
};

exports.sendPublicReportWhatsApp = async (req, res) => {
  try {
    const code = normalizeReportCode(req.params.reportId);
    const { phoneNumber, countryCode, note, imageBase64 } = req.body || {};

    if (!phoneNumber || !String(phoneNumber).trim()) {
      return res.status(400).json({ success: false, message: 'Recipient WhatsApp number is required' });
    }
    if (!imageBase64) {
      return res.status(400).json({ success: false, message: 'Report image payload is required' });
    }

    const group = await findGroupByReportCode(code);
    if (!group) {
      return res.status(404).json({ success: false, message: 'Report not found' });
    }

    const reportId = await ensureGroupReportId(group);
    const isMember = req.user ? ensureGroupMember(group, req.user._id.toString()) : false;

    const [expenses, settlements] = await Promise.all([
      Expense.find({ groupId: group._id }),
      Settlement.find({ groupId: group._id })
    ]);

    const summary = calculateGroupSummary(expenses, settlements, group);
    const settledAmount = settlements
      .filter((s) => s.status === 'completed')
      .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);

    const senderName = req.user?.name || 'SmartSplit Viewer';
    const authoritativeCaption = buildOfficialWhatsAppCaption({
      senderName,
      groupId: group._id.toString(),
      groupName: group.name,
      reportId,
      summary,
      settledAmount,
      note,
      isGuest: !isMember
    });

    const result = await whatsappService.sendReportImage({
      phoneNumber: String(phoneNumber),
      countryCode: countryCode || '+91',
      imageBase64,
      caption: authoritativeCaption,
      groupName: group.name,
      reportId
    });

    return res.json({
      success: true,
      message: `Report image sent to ${result.recipient} on WhatsApp`,
      recipient: result.recipient,
      provider: result.provider,
      messageId: result.messageId
    });
  } catch (error) {
    console.error('Error sending public report on WhatsApp:', error);
    const statusCode = error?.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'WHATSAPP_SEND_FAILED',
      message: error?.message || 'Failed to send report image on WhatsApp',
      ...(error?.details ? { details: error.details } : {})
    });
  }
};
