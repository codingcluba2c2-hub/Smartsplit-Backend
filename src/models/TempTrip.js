const mongoose = require('mongoose');

const tempMemberSchema = new mongoose.Schema({
  id: {
    type: String,
    required: true,
    trim: true
  },
  name: {
    type: String,
    required: [true, 'Member name is required'],
    trim: true
  },
  phone: {
    type: String,
    trim: true,
    default: ''
  },
  email: {
    type: String,
    trim: true,
    default: ''
  }
}, { _id: false });

const tempSplitDetailSchema = new mongoose.Schema({
  memberId: {
    type: String,
    required: true,
    trim: true
  },
  amount: {
    type: Number,
    required: true,
    min: 0
  }
}, { _id: false });

const tempExpenseSchema = new mongoose.Schema({
  id: {
    type: String,
    required: true,
    trim: true
  },
  description: {
    type: String,
    required: [true, 'Expense description is required'],
    trim: true
  },
  location: {
    type: String,
    trim: true,
    default: ''
  },
  amount: {
    type: Number,
    required: [true, 'Expense amount is required'],
    min: [0.01, 'Amount must be greater than 0']
  },
  paidBy: {
    type: String,
    required: [true, 'Payer member ID is required'],
    trim: true
  },
  category: {
    type: String,
    trim: true,
    default: 'General'
  },
  dateTime: {
    type: String,
    default: () => new Date().toISOString()
  },
  splitType: {
    type: String,
    enum: ['equal', 'exact'],
    default: 'equal'
  },
  participants: {
    type: [String],
    default: []
  },
  splitDetails: {
    type: [tempSplitDetailSchema],
    default: []
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
}, { _id: false });

const tempSettlementSchema = new mongoose.Schema({
  id: {
    type: String,
    required: true,
    trim: true
  },
  fromId: {
    type: String,
    required: [true, 'Payer member ID is required'],
    trim: true
  },
  toId: {
    type: String,
    required: [true, 'Receiver member ID is required'],
    trim: true
  },
  amount: {
    type: Number,
    required: [true, 'Settlement amount is required'],
    min: [0.01, 'Amount must be greater than 0']
  },
  paymentMethod: {
    type: String,
    enum: ['UPI', 'Cash', 'Bank', 'Other'],
    default: 'UPI'
  },
  note: {
    type: String,
    trim: true,
    default: ''
  },
  dateTime: {
    type: String,
    default: () => new Date().toISOString()
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, { _id: false });

const tempTripSchema = new mongoose.Schema({
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  clientTripId: {
    type: String,
    trim: true,
    index: true
  },
  reportId: {
    type: String,
    trim: true,
    index: true
  },
  name: {
    type: String,
    required: [true, 'Trip name is required'],
    trim: true
  },
  description: {
    type: String,
    trim: true,
    default: ''
  },
  status: {
    type: String,
    enum: ['active', 'settled', 'archived'],
    default: 'active',
    index: true
  },
  members: {
    type: [tempMemberSchema],
    validate: {
      validator: (arr) => Array.isArray(arr) && arr.length >= 2,
      message: 'A temporary trip must have at least 2 members'
    }
  },
  expenses: {
    type: [tempExpenseSchema],
    default: []
  },
  settlements: {
    type: [tempSettlementSchema],
    default: []
  }
}, {
  timestamps: true
});

tempTripSchema.index({ owner: 1, updatedAt: -1 });
tempTripSchema.index({ name: 'text', 'members.name': 'text', reportId: 'text' });

tempTripSchema.pre('save', function generateReportId() {
  if (!this.reportId) {
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const hash = this._id.toString().slice(-4).toUpperCase();
    this.reportId = `SST-${dateStr}-${hash}`;
  }
});

module.exports = mongoose.model('TempTrip', tempTripSchema);
