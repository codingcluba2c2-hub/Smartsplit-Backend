const ITool = require('./ITool');
const Group = require('../../../src/models/Group');
const User = require('../../../src/models/User');
const balanceService = require('../../../src/services/balanceService');

class GetBalance extends ITool {
  constructor() {
    super();
    this.name = 'GetBalance';
    this.description = 'Fetches the user current overall balance, total groups they are in, pending settlement amounts, and net balance for specific groups. ALWAYS use this tool when the user asks about their balance, owes, or group details.';
    this.schema = {
      type: 'object',
      properties: {}
    };
  }

  async execute(params, context) {
    const userId = context.userId;
    if (!userId || userId === 'anonymous') {
      return { error: 'User is not logged in or userId is missing from context.' };
    }

    try {
      console.log(`[Tool: GetBalance] Querying DB for user: ${userId}`);
      
      const user = await User.findById(userId).select('name email');
      
      // Get all groups the user is in
      const groups = await Group.find({ 'members.user': userId });
      const groupCount = groups.length;
      
      let totalOwes = 0;
      let totalOwedToUser = 0;
      let totalGroupExpensesAllGroups = 0;
      let groupDetails = [];

      for (const group of groups) {
        try {
          const summary = await balanceService.calculateGroupBalances(group._id);
          totalGroupExpensesAllGroups += Number(summary.totalExpense || 0);
          const memberBalance = summary.memberBalances.find(
            (m) => (m.user?._id || m.user || '').toString() === userId.toString()
          );

          if (memberBalance) {
            if (memberBalance.netBalance < 0) {
              totalOwes += Math.abs(memberBalance.netBalance);
            } else if (memberBalance.netBalance > 0) {
              totalOwedToUser += memberBalance.netBalance;
            }

            groupDetails.push({
              groupName: group.name,
              groupTotalExpense: Number((summary.totalExpense || 0).toFixed(2)),
              totalSettled: Number((summary.totalSettled || 0).toFixed(2)),
              netBalance: Number((memberBalance.netBalance || 0).toFixed(2)),
              totalPaidByYou: Number((memberBalance.totalPaid || 0).toFixed(2)),
              yourTotalShare: Number((memberBalance.totalShare || 0).toFixed(2))
            });
          }
        } catch (err) {
          console.error(`[Tool: GetBalance] Error calculating for group ${group._id}:`, err);
        }
      }

      const netTotalBalance = Number((totalOwedToUser - totalOwes).toFixed(2));

      return {
        userName: user ? user.name : 'Unknown',
        totalGroups: groupCount,
        totalGroupExpensesAllGroups: Number(totalGroupExpensesAllGroups.toFixed(2)),
        totalBalance: netTotalBalance,
        pendingAmountToPay: Number(totalOwes.toFixed(2)),
        pendingAmountToReceive: Number(totalOwedToUser.toFixed(2)),
        currency: 'INR',
        groupBreakdown: groupDetails
      };
    } catch (error) {
      console.error('[Tool: GetBalance] Error:', error);
      return { error: 'Failed to fetch balance from database.' };
    }
  }
}
module.exports = GetBalance;