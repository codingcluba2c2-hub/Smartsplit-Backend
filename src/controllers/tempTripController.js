const mongoose = require('mongoose');
const TempTrip = require('../models/TempTrip');
const User = require('../models/User');
const AdminActivityLog = require('../models/AdminActivityLog');
const emailService = require('../services/emailService');
const whatsappService = require('../services/whatsappService');
const { serializeTempTrip, calculateTempTripSummary } = require('../services/tempTripService');
const { generateUniqueReportId, ensureTempTripReportId } = require('../utils/reportCode');

const normalizeReportCode = (raw) =>
  String(raw || '').trim().replace(/^#/, '').replace(/\s+/g, '').toUpperCase();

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

const buildTempTripWhatsAppCaption = ({ trip, summary, senderName, reportId, note, isGuest = false }) => {
  const memberNameById = (trip.members || []).reduce((acc, m) => {
    acc[m.id] = m.name;
    return acc;
  }, {});
  const rawAppUrl = (process.env.PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
  const publicBase =
    rawAppUrl && !rawAppUrl.includes('localhost') && !rawAppUrl.includes('127.0.0.1')
      ? rawAppUrl
      : 'https://smartsplitakhlaque.vercel.app';
  const reportUrl = `${publicBase}/report/${encodeURIComponent(reportId)}`;

  const lines = [
    `*SmartSplit Enterprise — Temp Settlement Report*`,
    `Sent By: ${senderName}${isGuest ? ' (Shared Viewer)' : ''}`,
    `Trip: *${trip.name}*`,
    `Report ID: *${reportId}*`,
    `Total: ₹${summary.totalSpent.toFixed(2)} | Settled: ₹${summary.totalSettled.toFixed(2)} | Pending: ₹${summary.totalToSettle.toFixed(2)}`,
    ''
  ];
  lines.push('*MEMBER NET BALANCES*');
  summary.memberBalances.forEach((m) => {
    const sign =
      m.netBalance > 0.01
        ? `+₹${m.netBalance.toFixed(2)} (To receive)`
        : m.netBalance < -0.01
          ? `-₹${Math.abs(m.netBalance).toFixed(2)} (To pay)`
          : '₹0.00 (Settled)';
    lines.push(`• ${m.name}: ${sign}`);
  });
  if (summary.settlements.length > 0) {
    lines.push('', '*PENDING TRANSFERS*');
    summary.settlements.forEach((s, i) => {
      lines.push(`${i + 1}. ${s.fromName} → ${s.toName}: ₹${s.amount.toFixed(2)}`);
    });
  }
  if ((trip.settlements || []).length > 0) {
    lines.push('', '*RECORDED PAYMENTS*');
    trip.settlements.slice(0, 5).forEach((s) => {
      lines.push(
        `✓ ${memberNameById[s.fromId] || 'Member'} paid ${memberNameById[s.toId] || 'Member'} ₹${Number(s.amount || 0).toFixed(2)} (${s.paymentMethod || 'UPI'})`
      );
    });
  }
  const cleanNote = String(note || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 250);
  if (cleanNote) {
    lines.push('', `Note: ${cleanNote}`);
  }
  lines.push('', `View Report Online: ${reportUrl}`);
  return lines.join('\n');
};

const ALLOWED_STATUSES = ['active', 'settled', 'archived'];

const sanitizeMembers = (members) => {
  if (!Array.isArray(members)) return { error: 'Members must be an array' };
  const cleaned = members
    .map((m, idx) => ({
      id: String(m?.id || `m_${Date.now()}_${idx}`).trim(),
      name: String(m?.name || '').trim(),
      phone: String(m?.phone || '').trim(),
      email: String(m?.email || '').trim()
    }))
    .filter((m) => m.name.length > 0);

  if (cleaned.length < 2) {
    return { error: 'At least 2 members are required' };
  }

  const lowerNames = cleaned.map((m) => m.name.toLowerCase());
  if (new Set(lowerNames).size !== lowerNames.length) {
    return { error: 'Member names must be unique' };
  }

  const ids = cleaned.map((m) => m.id);
  if (new Set(ids).size !== ids.length) {
    return { error: 'Member IDs must be unique' };
  }

  return { members: cleaned };
};

const sanitizeExpense = (payload, memberIds) => {
  const description = String(payload?.description || '').trim();
  if (!description) return { error: 'Expense description is required' };

  const amount = Number(payload?.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { error: 'Amount must be greater than 0' };
  }

  const paidBy = String(payload?.paidBy || '').trim();
  if (!paidBy || !memberIds.includes(paidBy)) {
    return { error: 'Please select a valid member who paid' };
  }

  const participants = Array.isArray(payload?.participants)
    ? [...new Set(payload.participants.map(String).filter((id) => memberIds.includes(id)))]
    : [];

  if (participants.length === 0) {
    return { error: 'At least 1 participant must be included' };
  }

  const splitType = payload?.splitType === 'exact' ? 'exact' : 'equal';
  let splitDetails = [];

  if (splitType === 'exact') {
    const rawDetails = Array.isArray(payload?.splitDetails) ? payload.splitDetails : [];
    splitDetails = participants.map((memberId) => {
      const match = rawDetails.find((d) => String(d?.memberId) === memberId);
      return { memberId, amount: Math.max(0, Number(match?.amount) || 0) };
    });
    const sum = splitDetails.reduce((acc, item) => acc + item.amount, 0);
    if (Math.abs(sum - amount) > 0.05) {
      return { error: `Exact split total (${sum.toFixed(2)}) must match expense amount (${amount.toFixed(2)})` };
    }
  }

  return {
    expense: {
      id: String(payload?.id || `exp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`).trim(),
      description,
      location: String(payload?.location || '').trim(),
      amount: Number(amount.toFixed(2)),
      paidBy,
      category: String(payload?.category || 'General').trim() || 'General',
      dateTime: payload?.dateTime ? String(payload.dateTime) : new Date().toISOString(),
      splitType,
      participants,
      splitDetails,
      updatedAt: new Date()
    }
  };
};

const logAdminAction = async (adminId, action, targetId, details = {}) => {
  try {
    await AdminActivityLog.create({
      adminId,
      action,
      targetId,
      targetModel: 'TempTrip',
      details
    });
  } catch (err) {
    console.error('Failed to log admin temp trip action:', err.message);
  }
};

// ========================
// USER ENDPOINTS
// ========================

exports.getMyTempTrips = async (req, res) => {
  try {
    const trips = await TempTrip.find({ owner: req.user._id })
      .sort({ updatedAt: -1 })
      .lean();

    await Promise.all(trips.map((trip) => ensureTempTripReportId(trip)));

    res.json({
      trips: trips.map(serializeTempTrip)
    });
  } catch (err) {
    console.error('getMyTempTrips error:', err);
    res.status(500).json({ message: 'Failed to load temporary trips' });
  }
};

exports.getTempTripById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id).populate('owner', 'name email avatar');
    if (!trip) {
      return res.status(404).json({ message: 'Temporary trip not found' });
    }

    const isOwner = trip.owner?._id?.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to view this trip' });
    }

    await ensureTempTripReportId(trip);

    res.json({ trip: serializeTempTrip(trip) });
  } catch (err) {
    console.error('getTempTripById error:', err);
    res.status(500).json({ message: 'Failed to load temporary trip' });
  }
};

exports.createTempTrip = async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) {
      return res.status(400).json({ message: 'Trip name is required' });
    }

    const { members, error } = sanitizeMembers(req.body?.members);
    if (error) return res.status(400).json({ message: error });

    const description = String(req.body?.description || '').trim();
    const clientTripId = req.body?.clientTripId ? String(req.body.clientTripId).trim() : undefined;

    const reportId = await generateUniqueReportId();

    const trip = new TempTrip({
      owner: req.user._id,
      clientTripId,
      reportId,
      name,
      description,
      members,
      expenses: [],
      status: 'active'
    });

    await trip.save();
    res.status(201).json({ trip: serializeTempTrip(trip) });
  } catch (err) {
    console.error('createTempTrip error:', err);
    res.status(500).json({ message: err.message || 'Failed to create temporary trip' });
  }
};

exports.syncLocalTempTrips = async (req, res) => {
  try {
    const incomingTrips = Array.isArray(req.body?.trips) ? req.body.trips : [];
    if (incomingTrips.length === 0) {
      const existing = await TempTrip.find({ owner: req.user._id }).sort({ updatedAt: -1 }).lean();
      return res.json({ imported: 0, trips: existing.map(serializeTempTrip) });
    }

    let imported = 0;

    for (const raw of incomingTrips) {
      const name = String(raw?.name || '').trim();
      if (!name) continue;

      const clientTripId = raw?.id ? String(raw.id).trim() : '';
      if (clientTripId) {
        const alreadyExists = await TempTrip.exists({ owner: req.user._id, clientTripId });
        if (alreadyExists) continue;
      }

      const { members, error } = sanitizeMembers(raw?.members);
      if (error) continue;

      const memberIds = members.map((m) => m.id);
      const expenses = [];
      for (const rawExp of Array.isArray(raw?.expenses) ? raw.expenses : []) {
        const { expense } = sanitizeExpense(rawExp, memberIds);
        if (expense) {
          expense.createdAt = rawExp?.createdAt ? new Date(rawExp.createdAt) : new Date();
          expenses.push(expense);
        }
      }

      const reportId = await generateUniqueReportId();
      const trip = new TempTrip({
        owner: req.user._id,
        clientTripId: clientTripId || undefined,
        reportId,
        name,
        description: String(raw?.description || '').trim(),
        status: ALLOWED_STATUSES.includes(raw?.status) ? raw.status : 'active',
        members,
        expenses
      });
      await trip.save();
      imported += 1;
    }

    const trips = await TempTrip.find({ owner: req.user._id }).sort({ updatedAt: -1 }).lean();
    await Promise.all(trips.map((trip) => ensureTempTripReportId(trip)));
    res.json({ imported, trips: trips.map(serializeTempTrip) });
  } catch (err) {
    console.error('syncLocalTempTrips error:', err);
    res.status(500).json({ message: 'Failed to sync local trips' });
  }
};

exports.updateTempTrip = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id);
    if (!trip) return res.status(404).json({ message: 'Temporary trip not found' });

    const isOwner = trip.owner.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to update this trip' });
    }

    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return res.status(400).json({ message: 'Trip name cannot be empty' });
      trip.name = name;
    }

    if (req.body?.description !== undefined) {
      trip.description = String(req.body.description).trim();
    }

    if (req.body?.status !== undefined && ALLOWED_STATUSES.includes(req.body.status)) {
      trip.status = req.body.status;
    }

    if (req.body?.members !== undefined) {
      const { members, error } = sanitizeMembers(req.body.members);
      if (error) return res.status(400).json({ message: error });
      trip.members = members;
    }

    await trip.save();
    res.json({ trip: serializeTempTrip(trip) });
  } catch (err) {
    console.error('updateTempTrip error:', err);
    res.status(500).json({ message: err.message || 'Failed to update temporary trip' });
  }
};

exports.deleteTempTrip = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id);
    if (!trip) return res.status(404).json({ message: 'Temporary trip not found' });

    const isOwner = trip.owner.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to delete this trip' });
    }

    await TempTrip.deleteOne({ _id: trip._id });
    res.json({ message: 'Temporary trip deleted successfully' });
  } catch (err) {
    console.error('deleteTempTrip error:', err);
    res.status(500).json({ message: 'Failed to delete temporary trip' });
  }
};

exports.addTempTripExpense = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id);
    if (!trip) return res.status(404).json({ message: 'Temporary trip not found' });

    const isOwner = trip.owner.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to edit this trip' });
    }

    const memberIds = trip.members.map((m) => m.id);
    const { expense, error } = sanitizeExpense(req.body, memberIds);
    if (error) return res.status(400).json({ message: error });

    expense.createdAt = new Date();
    trip.expenses.unshift(expense);
    await trip.save();

    res.status(201).json({ trip: serializeTempTrip(trip), expense });
  } catch (err) {
    console.error('addTempTripExpense error:', err);
    res.status(500).json({ message: 'Failed to add expense' });
  }
};

exports.updateTempTripExpense = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id);
    if (!trip) return res.status(404).json({ message: 'Temporary trip not found' });

    const isOwner = trip.owner.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to edit this trip' });
    }

    const expenseIndex = trip.expenses.findIndex((e) => e.id === req.params.expenseId);
    if (expenseIndex === -1) {
      return res.status(404).json({ message: 'Expense not found' });
    }

    const memberIds = trip.members.map((m) => m.id);
    const { expense, error } = sanitizeExpense(
      { ...req.body, id: req.params.expenseId },
      memberIds
    );
    if (error) return res.status(400).json({ message: error });

    expense.createdAt = trip.expenses[expenseIndex].createdAt || new Date();
    trip.expenses[expenseIndex] = expense;
    trip.markModified('expenses');
    await trip.save();

    res.json({ trip: serializeTempTrip(trip), expense });
  } catch (err) {
    console.error('updateTempTripExpense error:', err);
    res.status(500).json({ message: 'Failed to update expense' });
  }
};

exports.deleteTempTripExpense = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id);
    if (!trip) return res.status(404).json({ message: 'Temporary trip not found' });

    const isOwner = trip.owner.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to edit this trip' });
    }

    const beforeCount = trip.expenses.length;
    trip.expenses = trip.expenses.filter((e) => e.id !== req.params.expenseId);
    if (trip.expenses.length === beforeCount) {
      return res.status(404).json({ message: 'Expense not found' });
    }

    await trip.save();
    res.json({ trip: serializeTempTrip(trip) });
  } catch (err) {
    console.error('deleteTempTripExpense error:', err);
    res.status(500).json({ message: 'Failed to delete expense' });
  }
};

exports.addTempTripSettlement = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id);
    if (!trip) return res.status(404).json({ message: 'Temporary trip not found' });

    const isOwner = trip.owner.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to edit this trip' });
    }

    const memberIds = trip.members.map((m) => m.id);
    const fromId = String(req.body?.fromId || '').trim();
    const toId = String(req.body?.toId || '').trim();
    const amount = Number(req.body?.amount);

    if (!fromId || !memberIds.includes(fromId)) {
      return res.status(400).json({ message: 'Please select a valid member who paid' });
    }
    if (!toId || !memberIds.includes(toId)) {
      return res.status(400).json({ message: 'Please select a valid member who received' });
    }
    if (fromId === toId) {
      return res.status(400).json({ message: 'Payer and receiver cannot be the same member' });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: 'Amount must be greater than 0' });
    }

    const paymentMethod = ['UPI', 'Cash', 'Bank', 'Other'].includes(req.body?.paymentMethod)
      ? req.body.paymentMethod
      : 'UPI';

    const settlement = {
      id: `set_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      fromId,
      toId,
      amount: Number(amount.toFixed(2)),
      paymentMethod,
      note: String(req.body?.note || '').trim(),
      dateTime: req.body?.dateTime ? String(req.body.dateTime) : new Date().toISOString(),
      createdAt: new Date()
    };

    trip.settlements = trip.settlements || [];
    trip.settlements.unshift(settlement);

    // Auto-mark trip as settled when all pending dues clear (with expenses logged)
    const updatedSummary = calculateTempTripSummary(trip);
    if (updatedSummary.expenseCount > 0 && updatedSummary.totalToSettle <= 0.01 && trip.status === 'active') {
      trip.status = 'settled';
    }

    await trip.save();
    res.status(201).json({ trip: serializeTempTrip(trip), settlement });
  } catch (err) {
    console.error('addTempTripSettlement error:', err);
    res.status(500).json({ message: 'Failed to record settlement' });
  }
};

exports.deleteTempTripSettlement = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id);
    if (!trip) return res.status(404).json({ message: 'Temporary trip not found' });

    const isOwner = trip.owner.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to edit this trip' });
    }

    const before = (trip.settlements || []).length;
    trip.settlements = (trip.settlements || []).filter((s) => s.id !== req.params.settlementId);
    if (trip.settlements.length === before) {
      return res.status(404).json({ message: 'Settlement record not found' });
    }

    const updatedSummary = calculateTempTripSummary(trip);
    if (updatedSummary.totalToSettle > 0.01 && trip.status === 'settled') {
      trip.status = 'active';
    }

    await trip.save();
    res.json({ trip: serializeTempTrip(trip) });
  } catch (err) {
    console.error('deleteTempTripSettlement error:', err);
    res.status(500).json({ message: 'Failed to remove settlement' });
  }
};

exports.sendTempTripReportEmail = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const { recipientEmail, subject, note, pdfBase64 } = req.body || {};
    if (!recipientEmail || !String(recipientEmail).trim().includes('@')) {
      return res.status(400).json({ message: 'Please enter a valid recipient email address' });
    }

    const trip = await TempTrip.findById(req.params.id).populate('owner', 'name email');
    if (!trip) return res.status(404).json({ message: 'Temporary trip not found' });

    const isOwner = trip.owner?._id?.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to email this trip report' });
    }

    const reportId = await ensureTempTripReportId(trip);
    const summary = calculateTempTripSummary(trip);

    await emailService.sendReportEmail({
      to: String(recipientEmail).trim(),
      groupName: trip.name,
      reportId,
      subject: '',
      note: note ? String(note).trim().slice(0, 300) : '',
      pdfBase64: pdfBase64 || null,
      senderName: req.user?.name || trip.owner?.name || 'SmartSplit User',
      reportLabel: 'Temp Settlement Report',
      summary: {
        totalExpense: summary.totalSpent,
        settledAmount: summary.totalSettled,
        pendingDues: summary.totalToSettle,
        totalMembers: summary.memberCount,
        memberBalances: summary.memberBalances || [],
        settlementTransfers: (summary.settlements || []).map((s) => ({
          from: s.fromName,
          to: s.toName,
          amount: Number(s.amount || 0).toFixed(2)
        }))
      }
    });

    res.json({ message: `Settlement report successfully sent to ${String(recipientEmail).trim()}!` });
  } catch (err) {
    console.error('sendTempTripReportEmail error:', err);
    res.status(500).json({ message: err.message || 'Failed to send report email' });
  }
};

exports.sendTempTripReportWhatsApp = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid trip ID' });
    }

    const { phoneNumber, countryCode, note, imageBase64 } = req.body || {};
    if (!phoneNumber || !String(phoneNumber).trim()) {
      return res.status(400).json({ success: false, message: 'Recipient WhatsApp number is required' });
    }
    if (!imageBase64) {
      return res.status(400).json({ success: false, message: 'Report image payload is required' });
    }

    const trip = await TempTrip.findById(req.params.id).populate('owner', 'name email');
    if (!trip) {
      return res.status(404).json({ success: false, message: 'Temporary trip not found' });
    }

    const isOwner = trip.owner?._id?.toString() === req.user._id.toString();
    if (!isOwner && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const reportId = await ensureTempTripReportId(trip);
    const summary = calculateTempTripSummary(trip);
    const senderName = req.user?.name || trip.owner?.name || 'SmartSplit User';
    const caption = buildTempTripWhatsAppCaption({
      trip,
      summary,
      senderName,
      reportId,
      note
    });

    const result = await whatsappService.sendReportImage({
      phoneNumber: String(phoneNumber),
      countryCode: countryCode || '+91',
      imageBase64,
      caption,
      groupName: trip.name,
      reportId
    });

    res.json({
      success: true,
      message: result?.message || 'Report sent on WhatsApp successfully!',
      data: result
    });
  } catch (err) {
    console.error('sendTempTripReportWhatsApp error:', err);
    res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || 'Failed to send WhatsApp report'
    });
  }
};

exports.sendPublicTempReportEmail = async (req, res) => {
  try {
    const code = normalizeReportCode(req.params.reportId);
    const { recipientEmail, subject, note, pdfBase64 } = req.body || {};

    if (!recipientEmail || !String(recipientEmail).trim().includes('@')) {
      return res.status(400).json({ message: 'Please enter a valid recipient email address' });
    }

    const trip = await findTempTripByReportCode(code);
    if (!trip) return res.status(404).json({ message: 'Temporary settlement report not found' });

    const reportId = await ensureTempTripReportId(trip);
    const summary = calculateTempTripSummary(trip);

    await emailService.sendReportEmail({
      to: String(recipientEmail).trim(),
      groupName: trip.name,
      reportId,
      subject: '',
      note: note ? String(note).trim().slice(0, 300) : '',
      pdfBase64: pdfBase64 || null,
      senderName: req.user?.name || 'SmartSplit Shared Viewer',
      reportLabel: 'Temp Settlement Report',
      summary: {
        totalExpense: summary.totalSpent,
        settledAmount: summary.totalSettled,
        pendingDues: summary.totalToSettle,
        totalMembers: summary.memberCount,
        memberBalances: summary.memberBalances || [],
        settlementTransfers: (summary.settlements || []).map((s) => ({
          from: s.fromName,
          to: s.toName,
          amount: Number(s.amount || 0).toFixed(2)
        }))
      }
    });

    return res.json({
      success: true,
      message: `Report #${reportId} emailed to ${String(recipientEmail).trim()}!`
    });
  } catch (err) {
    console.error('sendPublicTempReportEmail error:', err);
    return res.status(500).json({ message: err.message || 'Failed to send report email' });
  }
};

exports.sendPublicTempReportWhatsApp = async (req, res) => {
  try {
    const code = normalizeReportCode(req.params.reportId);
    const { phoneNumber, countryCode, note, imageBase64 } = req.body || {};

    if (!phoneNumber || !String(phoneNumber).trim()) {
      return res.status(400).json({ success: false, message: 'Recipient WhatsApp number is required' });
    }
    if (!imageBase64) {
      return res.status(400).json({ success: false, message: 'Report image payload is required' });
    }

    const trip = await findTempTripByReportCode(code);
    if (!trip) {
      return res.status(404).json({ success: false, message: 'Temporary settlement report not found' });
    }

    const reportId = await ensureTempTripReportId(trip);
    const isOwner = Boolean(req.user && trip.owner?._id?.toString() === req.user._id.toString());
    const summary = calculateTempTripSummary(trip);
    const senderName = req.user?.name || 'SmartSplit Viewer';
    const caption = buildTempTripWhatsAppCaption({
      trip,
      summary,
      senderName,
      reportId,
      note,
      isGuest: !isOwner
    });

    const result = await whatsappService.sendReportImage({
      phoneNumber: String(phoneNumber),
      countryCode: countryCode || '+91',
      imageBase64,
      caption,
      groupName: trip.name,
      reportId
    });

    return res.json({
      success: true,
      message: `Report image sent to ${result.recipient} on WhatsApp`,
      recipient: result.recipient,
      provider: result.provider,
      messageId: result.messageId
    });
  } catch (err) {
    console.error('sendPublicTempReportWhatsApp error:', err);
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || 'Failed to send WhatsApp report'
    });
  }
};

// ========================
// ADMIN ENDPOINTS
// ========================

exports.adminGetAllTempTrips = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 15));
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim();
    const sort = String(req.query.sort || 'newest').trim();

    const query = {};
    if (status && ALLOWED_STATUSES.includes(status)) {
      query.status = status;
    }

    if (search) {
      const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const matchedUsers = await User.find({
        $or: [{ name: regex }, { email: regex }]
      }).select('_id').lean();
      const userIds = matchedUsers.map((u) => u._id);

      query.$or = [
        { name: regex },
        { description: regex },
        { reportId: regex },
        { 'members.name': regex },
        ...(userIds.length > 0 ? [{ owner: { $in: userIds } }] : [])
      ];
    }

    // Fetch all matching for KPIs/sorting accurately (temp trips are lightweight embedded docs)
    const [allTripsForStats, filteredDocs] = await Promise.all([
      TempTrip.find({}).select('owner status members expenses').lean(),
      TempTrip.find(query)
        .populate('owner', 'name email avatar role')
        .sort({ updatedAt: -1 })
        .lean()
    ]);

    let totalVolume = 0;
    let totalExpenses = 0;
    let totalMembers = 0;
    let activeTrips = 0;
    let settledTrips = 0;
    let archivedTrips = 0;
    const ownerSet = new Set();

    for (const t of allTripsForStats) {
      if (t.owner) ownerSet.add(t.owner.toString());
      if (t.status === 'settled') settledTrips += 1;
      else if (t.status === 'archived') archivedTrips += 1;
      else activeTrips += 1;

      totalMembers += (t.members || []).length;
      totalExpenses += (t.expenses || []).length;
      for (const exp of t.expenses || []) {
        totalVolume += Number(exp.amount) || 0;
      }
    }

    await Promise.all(filteredDocs.map((trip) => ensureTempTripReportId(trip)));
    let serialized = filteredDocs.map(serializeTempTrip);

    if (sort === 'oldest') {
      serialized.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    } else if (sort === 'highest_spend') {
      serialized.sort((a, b) => (b.summary?.totalSpent || 0) - (a.summary?.totalSpent || 0));
    } else if (sort === 'most_expenses') {
      serialized.sort((a, b) => (b.summary?.expenseCount || 0) - (a.summary?.expenseCount || 0));
    } else {
      serialized.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    }

    const total = serialized.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const pagedTrips = serialized.slice((page - 1) * limit, page * limit);

    res.json({
      trips: pagedTrips,
      total,
      page,
      pages,
      stats: {
        totalTrips: allTripsForStats.length,
        activeTrips,
        settledTrips,
        archivedTrips,
        totalVolume: Number(totalVolume.toFixed(2)),
        totalExpenses,
        totalMembers,
        uniqueOwners: ownerSet.size
      }
    });
  } catch (err) {
    console.error('adminGetAllTempTrips error:', err);
    res.status(500).json({ message: 'Failed to fetch temporary settlements' });
  }
};

exports.adminGetTempTripById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id)
      .populate('owner', 'name email avatar mobile mobileNumber role createdAt')
      .lean();

    if (!trip) {
      return res.status(404).json({ message: 'Temporary settlement not found' });
    }

    await ensureTempTripReportId(trip);

    res.json({ trip: serializeTempTrip(trip) });
  } catch (err) {
    console.error('adminGetTempTripById error:', err);
    res.status(500).json({ message: 'Failed to fetch temporary settlement details' });
  }
};

exports.adminUpdateTempTrip = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id);
    if (!trip) {
      return res.status(404).json({ message: 'Temporary settlement not found' });
    }

    const changes = {};

    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return res.status(400).json({ message: 'Trip name cannot be empty' });
      changes.name = { from: trip.name, to: name };
      trip.name = name;
    }

    if (req.body?.description !== undefined) {
      trip.description = String(req.body.description).trim();
    }

    if (req.body?.status !== undefined && ALLOWED_STATUSES.includes(req.body.status)) {
      changes.status = { from: trip.status, to: req.body.status };
      trip.status = req.body.status;
    }

    if (req.body?.members !== undefined) {
      const { members, error } = sanitizeMembers(req.body.members);
      if (error) return res.status(400).json({ message: error });
      changes.memberCount = { from: trip.members.length, to: members.length };
      trip.members = members;
    }

    await trip.save();
    await trip.populate('owner', 'name email avatar mobile mobileNumber role createdAt');

    await logAdminAction(req.user._id, 'UPDATE_TEMP_TRIP', trip._id, {
      tripName: trip.name,
      reportId: trip.reportId,
      changes
    });

    res.json({ trip: serializeTempTrip(trip) });
  } catch (err) {
    console.error('adminUpdateTempTrip error:', err);
    res.status(500).json({ message: err.message || 'Failed to update temporary settlement' });
  }
};

exports.adminDeleteTempTripExpense = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id);
    if (!trip) {
      return res.status(404).json({ message: 'Temporary settlement not found' });
    }

    const targetExp = trip.expenses.find((e) => e.id === req.params.expenseId);
    if (!targetExp) {
      return res.status(404).json({ message: 'Expense not found' });
    }

    trip.expenses = trip.expenses.filter((e) => e.id !== req.params.expenseId);
    await trip.save();
    await trip.populate('owner', 'name email avatar mobile mobileNumber role createdAt');

    await logAdminAction(req.user._id, 'DELETE_TEMP_TRIP_EXPENSE', trip._id, {
      tripName: trip.name,
      expenseId: targetExp.id,
      description: targetExp.description,
      amount: targetExp.amount
    });

    res.json({ trip: serializeTempTrip(trip) });
  } catch (err) {
    console.error('adminDeleteTempTripExpense error:', err);
    res.status(500).json({ message: 'Failed to delete expense' });
  }
};

exports.adminDeleteTempTrip = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'Invalid trip ID' });
    }

    const trip = await TempTrip.findById(req.params.id).lean();
    if (!trip) {
      return res.status(404).json({ message: 'Temporary settlement not found' });
    }

    const summary = calculateTempTripSummary(trip);
    await TempTrip.deleteOne({ _id: trip._id });

    await logAdminAction(req.user._id, 'DELETE_TEMP_TRIP', trip._id, {
      tripName: trip.name,
      reportId: trip.reportId,
      owner: trip.owner,
      totalSpent: summary.totalSpent,
      expenseCount: summary.expenseCount
    });

    res.json({ message: 'Temporary settlement deleted successfully' });
  } catch (err) {
    console.error('adminDeleteTempTrip error:', err);
    res.status(500).json({ message: 'Failed to delete temporary settlement' });
  }
};
