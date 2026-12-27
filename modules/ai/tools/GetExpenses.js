const mongoose = require('mongoose');
const ITool = require('./ITool');
const Group = require('../../../src/models/Group');
const Expense = require('../../../src/models/Expense');
const Settlement = require('../../../src/models/Settlement');
const User = require('../../../src/models/User');
const { calculateGroupSummary, getExpenseShares, toCents, fromCents } = require('../../../src/services/balanceService');

class GetExpenses extends ITool {
  constructor() {
    super();
    this.name = 'GetExpenses';
    this.description = 'Fetches real expenses, total spending across all groups the user belongs to, per-group expense totals, and recent expense items exclusively for the authenticated user. ALWAYS use this tool when the user asks about total expenses, group spending, recent expenses, or expense breakdown.';
    this.schema = {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Number of recent expenses to return (default 10, max 25)' },
        groupName: { type: 'string', description: 'Optional group name filter' }
      }
    };
  }

  async execute(params = {}, context = {}) {
    const userId = context.userId;
    if (!userId || userId === 'anonymous' || !mongoose.Types.ObjectId.isValid(userId)) {
      return { error: 'User is not authenticated. Cannot query personal expenses.' };
    }

    try {
      const userIdStr = userId.toString();
      const userObjId = new mongoose.Types.ObjectId(userIdStr);
      const limit = Math.min(Math.max(parseInt(params.limit, 10) || 10, 1), 25);

      const user = await User.findById(userObjId).select('name email').lean();

      // Strictly query ONLY groups where the authenticated user is a member
      const userGroups = await Group.find({ 'members.user': userObjId })
        .select('name category isArchived createdAt members')
        .populate('members.user', 'name email')
        .lean();

      if (!userGroups.length) {
        return {
          userName: user?.name || 'User',
          currency: 'INR',
          totalGroups: 0,
          totalGroupExpensesAllGroups: 0,
          totalExpenseEntriesCount: 0,
          totalPaidByYouAllGroups: 0,
          totalYourShareAllGroups: 0,
          thisMonthGroupExpenses: 0,
          groupBreakdown: [],
          recentExpenses: []
        };
      }

      const groupFilter = params.groupName
        ? userGroups.filter((g) => (g.name || '').toLowerCase().includes(String(params.groupName).toLowerCase()))
        : userGroups;

      const targetGroups = groupFilter.length > 0 ? groupFilter : userGroups;
      const targetGroupIds = targetGroups.map((g) => g._id);
      const groupById = new Map(targetGroups.map((g) => [g._id.toString(), g]));

      const [expenses, settlements] = await Promise.all([
        Expense.find({ groupId: { $in: targetGroupIds } })
          .populate('paidBy', 'name email')
          .populate('addedBy', 'name')
          .sort({ date: -1, createdAt: -1 })
          .lean(),
        Settlement.find({ groupId: { $in: targetGroupIds } }).lean()
      ]);

      const now = new Date();
      const currentMonth = now.getMonth();
      const currentYear = now.getFullYear();

      let totalAllCents = 0;
      let totalPaidByUserCents = 0;
      let totalUserShareCents = 0;
      let thisMonthCents = 0;

      const expensesByGroupId = new Map();
      const settlementsByGroupId = new Map();
      for (const g of targetGroups) {
        expensesByGroupId.set(g._id.toString(), []);
        settlementsByGroupId.set(g._id.toString(), []);
      }

      for (const exp of expenses) {
        const gid = exp.groupId?.toString();
        if (!gid || !expensesByGroupId.has(gid)) continue;
        expensesByGroupId.get(gid).push(exp);

        const expCents = toCents(exp.amount);
        totalAllCents += expCents;

        const paidById = (exp.paidBy?._id || exp.paidBy || '').toString();
        if (paidById === userIdStr) {
          totalPaidByUserCents += expCents;
        }

        const shares = getExpenseShares(exp);
        if (shares[userIdStr]) {
          totalUserShareCents += shares[userIdStr];
        }

        const expDate = new Date(exp.date || exp.createdAt);
        if (!Number.isNaN(expDate.getTime()) && expDate.getMonth() === currentMonth && expDate.getFullYear() === currentYear) {
          thisMonthCents += expCents;
        }
      }

      for (const s of settlements) {
        const gid = s.groupId?.toString();
        if (gid && settlementsByGroupId.has(gid)) {
          settlementsByGroupId.get(gid).push(s);
        }
      }

      const groupBreakdown = targetGroups
        .map((g) => {
          const gid = g._id.toString();
          const gExpenses = expensesByGroupId.get(gid) || [];
          const gSettlements = settlementsByGroupId.get(gid) || [];
          const summary = calculateGroupSummary(gExpenses, gSettlements, g);
          const myBalanceRecord = summary.memberBalances.find(
            (m) => (m.user?._id || m.user || '').toString() === userIdStr
          );

          return {
            groupId: gid,
            groupName: g.name,
            category: g.category || 'General',
            isArchived: Boolean(g.isArchived),
            totalGroupExpenses: Number((summary.totalExpense || 0).toFixed(2)),
            totalSettled: Number((summary.totalSettled || 0).toFixed(2)),
            expensesCount: gExpenses.length,
            paidByYou: Number((myBalanceRecord?.totalPaid || 0).toFixed(2)),
            yourShare: Number((myBalanceRecord?.totalShare || 0).toFixed(2)),
            netBalance: Number((myBalanceRecord?.netBalance || 0).toFixed(2))
          };
        })
        .sort((a, b) => b.totalGroupExpenses - a.totalGroupExpenses);

      const recentExpenses = expenses.slice(0, limit).map((exp) => {
        const grp = groupById.get(exp.groupId?.toString() || '');
        const shares = getExpenseShares(exp);
        return {
          description: exp.description,
          amount: Number((exp.amount || 0).toFixed(2)),
          category: exp.category || 'General',
          groupName: grp?.name || 'Group',
          paidBy: exp.paidBy?.name || 'Member',
          yourShare: fromCents(shares[userIdStr] || 0),
          paymentMethod: exp.paymentMethod || 'UPI',
          date: new Date(exp.date || exp.createdAt).toISOString().split('T')[0]
        };
      });

      return {
        userName: user?.name || 'User',
        currency: 'INR',
        totalGroups: targetGroups.length,
        totalGroupExpensesAllGroups: fromCents(totalAllCents),
        totalExpenseEntriesCount: expenses.length,
        totalPaidByYouAllGroups: fromCents(totalPaidByUserCents),
        totalYourShareAllGroups: fromCents(totalUserShareCents),
        thisMonthGroupExpenses: fromCents(thisMonthCents),
        groupBreakdown,
        recentExpenses
      };
    } catch (error) {
      console.error('[Tool: GetExpenses] Error:', error);
      return { error: 'Failed to fetch expenses from database.' };
    }
  }
}

module.exports = GetExpenses;
