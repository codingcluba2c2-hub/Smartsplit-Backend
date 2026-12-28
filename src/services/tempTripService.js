const toCents = (value) => Math.round((Number(value) || 0) * 100);
const fromCents = (value) => Number((value / 100).toFixed(2));

const getExpenseSharesMap = (expense, memberIds) => {
  const validParticipants = (expense.participants || []).filter((id) => memberIds.includes(id));

  if (expense.splitType === 'exact' && Array.isArray(expense.splitDetails) && expense.splitDetails.length > 0) {
    return expense.splitDetails.reduce((acc, item) => {
      if (memberIds.includes(item.memberId)) {
        acc[item.memberId] = (acc[item.memberId] || 0) + toCents(item.amount);
      }
      return acc;
    }, {});
  }

  if (validParticipants.length === 0) return {};

  const totalCents = toCents(expense.amount);
  const baseShare = Math.floor(totalCents / validParticipants.length);
  const remainder = totalCents - baseShare * validParticipants.length;

  return validParticipants.reduce((acc, memberId, idx) => {
    acc[memberId] = baseShare + (idx === validParticipants.length - 1 ? remainder : 0);
    return acc;
  }, {});
};

const calculateTempTripSummary = (trip) => {
  const members = trip?.members || [];
  const expenses = trip?.expenses || [];
  const recordedSettlements = trip?.settlements || [];
  const memberIds = members.map((m) => m.id);
  const memberMap = members.reduce((acc, m) => {
    acc[m.id] = m;
    return acc;
  }, {});

  const ledger = members.reduce((acc, m) => {
    acc[m.id] = {
      memberId: m.id,
      name: m.name,
      totalPaidCents: 0,
      totalShareCents: 0,
      settledPaidCents: 0,
      settledReceivedCents: 0
    };
    return acc;
  }, {});

  let totalSpentCents = 0;

  expenses.forEach((expense) => {
    const amountCents = toCents(expense.amount);
    if (amountCents <= 0) return;

    totalSpentCents += amountCents;

    if (expense.paidBy && ledger[expense.paidBy]) {
      ledger[expense.paidBy].totalPaidCents += amountCents;
    }

    const shares = getExpenseSharesMap(expense, memberIds);
    Object.entries(shares).forEach(([memberId, shareCents]) => {
      if (ledger[memberId]) {
        ledger[memberId].totalShareCents += shareCents;
      }
    });
  });

  let totalSettledCents = 0;
  recordedSettlements.forEach((s) => {
    const amountCents = toCents(s.amount);
    if (amountCents <= 0) return;
    totalSettledCents += amountCents;
    if (s.fromId && ledger[s.fromId]) {
      ledger[s.fromId].settledPaidCents += amountCents;
    }
    if (s.toId && ledger[s.toId]) {
      ledger[s.toId].settledReceivedCents += amountCents;
    }
  });

  const memberBalances = Object.values(ledger).map((entry) => {
    const netBalanceCents =
      (entry.totalPaidCents - entry.totalShareCents) +
      (entry.settledPaidCents - entry.settledReceivedCents);
    return {
      memberId: entry.memberId,
      name: entry.name,
      totalPaid: fromCents(entry.totalPaidCents),
      totalShare: fromCents(entry.totalShareCents),
      settledPaid: fromCents(entry.settledPaidCents),
      settledReceived: fromCents(entry.settledReceivedCents),
      netBalance: fromCents(netBalanceCents),
      netBalanceCents
    };
  });

  const creditors = [];
  const debtors = [];

  memberBalances.forEach((entry) => {
    if (entry.netBalanceCents > 1) {
      creditors.push({ memberId: entry.memberId, amount: entry.netBalanceCents });
    } else if (entry.netBalanceCents < -1) {
      debtors.push({ memberId: entry.memberId, amount: Math.abs(entry.netBalanceCents) });
    }
  });

  creditors.sort((a, b) => b.amount - a.amount);
  debtors.sort((a, b) => b.amount - a.amount);

  const settlements = [];
  let i = 0;
  let j = 0;

  while (i < creditors.length && j < debtors.length) {
    const credit = creditors[i];
    const debt = debtors[j];
    const settleAmount = Math.min(credit.amount, debt.amount);

    settlements.push({
      fromId: debt.memberId,
      fromName: memberMap[debt.memberId]?.name || 'Member',
      toId: credit.memberId,
      toName: memberMap[credit.memberId]?.name || 'Member',
      amount: fromCents(settleAmount)
    });

    credit.amount -= settleAmount;
    debt.amount -= settleAmount;

    if (credit.amount < 1) i += 1;
    if (debt.amount < 1) j += 1;
  }

  const totalSpent = fromCents(totalSpentCents);
  const totalSettled = fromCents(totalSettledCents);
  const totalToSettle = fromCents(
    settlements.reduce((sum, s) => sum + toCents(s.amount), 0)
  );
  const perPersonAvg = members.length > 0 ? fromCents(Math.round(totalSpentCents / members.length)) : 0;

  const categoryBreakdown = {};
  expenses.forEach((exp) => {
    const cat = exp.category || 'General';
    categoryBreakdown[cat] = fromCents(toCents(categoryBreakdown[cat] || 0) + toCents(exp.amount));
  });

  return {
    totalSpent,
    totalSettled,
    totalToSettle,
    expenseCount: expenses.length,
    recordedSettlementCount: recordedSettlements.length,
    memberCount: members.length,
    perPersonAvg,
    transferCount: settlements.length,
    memberBalances,
    settlements,
    categoryBreakdown
  };
};

const serializeTempTrip = (tripDoc) => {
  const trip = typeof tripDoc.toObject === 'function' ? tripDoc.toObject() : { ...tripDoc };
  const summary = calculateTempTripSummary(trip);
  const id = trip._id ? trip._id.toString() : trip.id;
  const fallbackDate = (trip.createdAt ? new Date(trip.createdAt) : new Date()).toISOString().slice(0, 10).replace(/-/g, '');
  const reportId = trip.reportId || `SST-${fallbackDate}-${String(id || '0000').slice(-4).toUpperCase()}`;

  return {
    ...trip,
    id,
    _id: id,
    reportId,
    settlements: trip.settlements || [],
    summary
  };
};

module.exports = {
  calculateTempTripSummary,
  serializeTempTrip
};
