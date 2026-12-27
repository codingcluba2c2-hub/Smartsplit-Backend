const Conversations = require('../models/Conversations');
const ConversationHistory = require('../models/ConversationHistory');
const mongoose = require('mongoose');

class ConversationAdminRepository {
  async getDashboardStats() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const [convResults, todayConvCount, msgResults, todayMsgCount] = await Promise.all([
      Conversations.aggregate([
        { $match: { isDeleted: { $ne: true } } },
        {
          $group: {
            _id: null,
            totalConversations: { $sum: 1 },
            activeConversations: { $sum: { $cond: [{ $eq: ["$status", "Active"] }, 1, 0] } },
            resolved: { $sum: { $cond: [{ $eq: ["$status", "Closed"] }, 1, 0] } },
            escalated: { $sum: { $cond: [{ $eq: ["$status", "Handoff"] }, 1, 0] } },
            fallback: { $sum: { $cond: [{ $eq: ["$metadata.source", "Fallback"] }, 1, 0] } },
            avgConfidence: { $avg: "$metadata.confidence" },
            avgLatency: { $avg: "$metadata.latency" }
          }
        }
      ]),
      Conversations.countDocuments({ createdAt: { $gte: today }, isDeleted: { $ne: true } }),
      ConversationHistory.aggregate([
        { $match: { isDeleted: { $ne: true } } },
        {
          $group: {
            _id: null,
            totalMessages: { $sum: 1 },
            totalTokens: { $sum: { $ifNull: ["$tokenCount", 0] } }
          }
        }
      ]),
      ConversationHistory.countDocuments({ createdAt: { $gte: today }, isDeleted: { $ne: true } })
    ]);

    const data = convResults[0] || {
      totalConversations: 0,
      activeConversations: 0,
      resolved: 0,
      escalated: 0,
      fallback: 0,
      avgConfidence: 0,
      avgLatency: 0
    };
    const msgData = msgResults[0] || { totalMessages: 0, totalTokens: 0 };

    const total = data.totalConversations || 0;
    const resolvedRate = total > 0 ? (data.resolved / total) * 100 : 0;
    const fallbackRate = total > 0 ? (data.fallback / total) * 100 : 0;

    return {
      total: todayConvCount,
      totalConversations: total,
      activeConversations: data.activeConversations || 0,
      todayConversations: todayConvCount,
      totalMessages: msgData.totalMessages || 0,
      todayMessages: todayMsgCount,
      totalTokens: msgData.totalTokens || 0,
      resolved: data.resolved || 0,
      escalated: data.escalated || 0,
      fallback: data.fallback || 0,
      avgConfidence: data.avgConfidence || 0,
      avgLatency: data.avgLatency || 0,
      resolvedRate,
      fallbackRate
    };
  }

  async getPaginatedConversations(filters, page, limit, sortObj) {
    const skip = (page - 1) * limit;

    const matchStage = { $match: { isDeleted: { $ne: true } } };

    if (filters.status && filters.status !== 'all') matchStage.$match.status = filters.status;
    if (filters.source) matchStage.$match['metadata.source'] = filters.source;
    if (filters.intent) matchStage.$match['metadata.intent'] = filters.intent;

    if (filters.dateFrom || filters.dateTo) {
      matchStage.$match.createdAt = {};
      if (filters.dateFrom) matchStage.$match.createdAt.$gte = new Date(filters.dateFrom);
      if (filters.dateTo) matchStage.$match.createdAt.$lte = new Date(filters.dateTo);
    }

    const searchStage = [];
    if (filters.search && filters.search.trim()) {
      const q = filters.search.trim();
      const searchRegex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const orConds = [
        { title: searchRegex },
        { "metadata.topic": searchRegex },
        { "user.name": searchRegex },
        { "user.email": searchRegex },
        { "user.username": searchRegex },
        { lastMessage: searchRegex }
      ];
      if (mongoose.Types.ObjectId.isValid(q)) {
        orConds.push({ _id: new mongoose.Types.ObjectId(q) });
      }
      searchStage.push({ $match: { $or: orConds } });
    }

    const pipeline = [
      matchStage,
      {
        $lookup: {
          from: 'users',
          localField: 'userId',
          foreignField: '_id',
          as: 'user'
        }
      },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'conversationhistories',
          let: { convId: '$_id' },
          pipeline: [
            { $match: { $expr: { $eq: ['$conversationId', '$$convId'] }, isDeleted: { $ne: true } } },
            { $sort: { createdAt: -1 } },
            {
              $group: {
                _id: null,
                messageCount: { $sum: 1 },
                totalTokens: { $sum: { $ifNull: ['$tokenCount', 0] } },
                lastMessage: { $first: '$content' },
                lastRole: { $first: '$role' },
                lastMessageAt: { $first: '$createdAt' }
              }
            }
          ],
          as: 'historyStats'
        }
      },
      { $unwind: { path: '$historyStats', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          userId: 1,
          title: 1,
          status: 1,
          metadata: 1,
          createdAt: 1,
          updatedAt: 1,
          username: "$user.username",
          email: "$user.email",
          name: "$user.name",
          avatar: "$user.avatar",
          messageCount: { $ifNull: ['$historyStats.messageCount', 0] },
          totalTokens: { $ifNull: ['$historyStats.totalTokens', 0] },
          lastMessage: { $ifNull: ['$historyStats.lastMessage', ''] },
          lastRole: { $ifNull: ['$historyStats.lastRole', 'user'] },
          lastMessageAt: { $ifNull: ['$historyStats.lastMessageAt', '$updatedAt'] }
        }
      },
      ...searchStage,
      {
        $facet: {
          metadata: [{ $count: "total" }],
          data: [
            { $sort: sortObj || { lastMessageAt: -1, createdAt: -1 } },
            { $skip: skip },
            { $limit: limit }
          ]
        }
      }
    ];

    const result = await Conversations.aggregate(pipeline);
    const total = result[0].metadata[0] ? result[0].metadata[0].total : 0;
    const items = result[0].data;

    return { items, total };
  }

  async getConversationById(id) {
    const result = await Conversations.aggregate([
      { $match: { _id: new mongoose.Types.ObjectId(id), isDeleted: { $ne: true } } },
      {
        $lookup: {
          from: 'users',
          localField: 'userId',
          foreignField: '_id',
          as: 'user'
        }
      },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          userId: 1,
          title: 1,
          status: 1,
          metadata: 1,
          createdAt: 1,
          updatedAt: 1,
          username: "$user.username",
          email: "$user.email",
          name: "$user.name",
          avatar: "$user.avatar",
          mobile: "$user.mobile"
        }
      }
    ]);
    return result[0] || null;
  }

  async getConversationMessages(conversationId) {
    return await ConversationHistory.aggregate([
      { $match: { conversationId: new mongoose.Types.ObjectId(conversationId), isDeleted: { $ne: true } } },
      { $sort: { createdAt: 1 } }
    ]);
  }

  async softDeleteConversation(id) {
    return await Conversations.findByIdAndUpdate(id, { isDeleted: true, deletedAt: new Date() }, { new: true });
  }

  async bulkSoftDeleteConversations(ids) {
    return await Conversations.updateMany(
      { _id: { $in: ids } },
      { $set: { isDeleted: true, deletedAt: new Date() } }
    );
  }
}

module.exports = new ConversationAdminRepository();