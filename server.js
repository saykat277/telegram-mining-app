require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI;
const ADMIN_SECRET = process.env.ADMIN_SECRET || 'ChangeThisAdminPin123';

// প্ল্যান কনফিগারেশন (৩০ দিনের হিসেবে মাসিক রিটার্ন %)
const PLANS = {
  starter:  { id: 'starter',  name: 'Starter',      min: 50,   max: 249.99,  monthlyRate: 0.06 },
  silver:   { id: 'silver',   name: 'Silver',       min: 250,  max: 999.99,  monthlyRate: 0.07 },
  gold:     { id: 'gold',     name: 'Gold',         min: 1000, max: 2499.99, monthlyRate: 0.08 },
  platinum: { id: 'platinum', name: 'Platinum',     min: 2500, max: 4999.99, monthlyRate: 0.09 },
  diamond:  { id: 'diamond',  name: 'Diamond VIP',  min: 5000, max: 5000,    monthlyRate: 0.10 }
};

// MongoDB Schemas
const userSchema = new mongoose.Schema({
  telegramId: { type: String, required: true, unique: true },
  username: { type: String, default: 'Investor' },
  balance: { type: Number, default: 0 },
  totalDeposited: { type: Number, default: 0 },
  totalWithdrawn: { type: Number, default: 0 },
  walletAddress: { type: String, default: '' },
  isBanned: { type: Boolean, default: false },
  activePlan: {
    planId: { type: String, default: null },
    planName: { type: String, default: null },
    investedAmount: { type: Number, default: 0 },
    monthlyRate: { type: Number, default: 0 },
    startTime: { type: Date, default: null },
    lastClaimTime: { type: Date, default: null }
  }
}, { timestamps: true });

const depositSchema = new mongoose.Schema({
  telegramId: String,
  amount: Number,
  txHash: String,
  network: { type: String, default: 'USDT (TRC20)' },
  status: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' }
}, { timestamps: true });

const withdrawSchema = new mongoose.Schema({
  telegramId: String,
  amount: Number,
  walletAddress: String,
  network: { type: String, default: 'USDT (TRC20)' },
  status: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' }
}, { timestamps: true });

const settingsSchema = new mongoose.Schema({
  key: { type: String, unique: true },
  depositsEnabled: { type: Boolean, default: true },
  withdrawalsEnabled: { type: Boolean, default: true },
  depositWallet: { type: String, default: 'TYourTRC20WalletAddressHere' }
});

const User = mongoose.model('User', userSchema);
const Deposit = mongoose.model('Deposit', depositSchema);
const Withdraw = mongoose.model('Withdraw', withdrawSchema);
const Settings = mongoose.model('Settings', settingsSchema);

// লাইভ মাইনিং আর্নিং হিসাব করার ফাংশন
function calculatePendingMining(user, now = new Date()) {
  const plan = user.activePlan;
  if (!plan || !plan.planId || !plan.investedAmount || !plan.monthlyRate) {
    return 0;
  }
  const baseTime = plan.lastClaimTime ? new Date(plan.lastClaimTime) : new Date(plan.startTime);
  if (!baseTime || isNaN(baseTime.getTime())) return 0;

  const elapsedMs = Math.max(0, now.getTime() - baseTime.getTime());
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  const totalMonthlyProfit = plan.investedAmount * plan.monthlyRate;
  const earned = (totalMonthlyProfit * elapsedMs) / thirtyDaysMs;
  return Number(earned.toFixed(6));
}

// অ্যাডমিন অথেনটিকেশন মিডলওয়্যার
function requireAdmin(req, res, next) {
  const token = req.headers['x-admin-secret'];
  if (!token || token !== ADMIN_SECRET) {
    return res.status(401).json({ error: 'Unauthorized admin access' });
  }
  next();
}

// হেলথ চেক
app.get('/', (req, res) => {
  res.json({ status: 'OK', message: 'Telegram Investment & Mining Server is Running' });
});

// ইউজার ডাটা লোড বা তৈরি
app.post('/api/user/init', async (req, res) => {
  try {
    const { telegramId, username } = req.body;
    if (!telegramId) return res.status(400).json({ error: 'telegramId required' });

    let user = await User.findOne({ telegramId: String(telegramId) });
    if (!user) {
      user = await User.create({
        telegramId: String(telegramId),
        username: username || `User_${telegramId}`
      });
    } else if (username && user.username !== username) {
      user.username = username;
      await user.save();
    }

    if (user.isBanned) {
      return res.status(403).json({ error: 'Account suspended by admin' });
    }

    let settings = await Settings.findOne({ key: 'global' });
    if (!settings) {
      settings = await Settings.create({ key: 'global' });
    }

    const pendingMining = calculatePendingMining(user);
    res.json({ user, pendingMining, plans: Object.values(PLANS), settings });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// মাইনিং প্ল্যান শুরু করা ($50 - $5000)
app.post('/api/mining/start', async (req, res) => {
  try {
    const { telegramId, planId, amount } = req.body;
    const investAmt = Number(amount);
    const plan = PLANS[planId];

    if (!plan) return res.status(400).json({ error: 'Invalid plan selected' });
    if (isNaN(investAmt) || investAmt < 50 || investAmt > 5000) {
      return res.status(400).json({ error: 'Investment must be between $50 and $5000' });
    }
    if (investAmt < plan.min || investAmt > plan.max) {
      return res.status(400).json({
        error: `${plan.name} plan requires $${plan.min} to $${plan.max}`
      });
    }

    const user = await User.findOne({ telegramId: String(telegramId) });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.isBanned) return res.status(403).json({ error: 'User banned' });

    // আগের কোনো পেন্ডিং মাইনিং থাকলে ক্লেইম করে ব্যালেন্সে যোগ করা
    const prevEarned = calculatePendingMining(user);
    if (prevEarned > 0) {
      user.balance = Number((user.balance + prevEarned).toFixed(4));
    }

    if (user.balance < investAmt) {
      return res.status(400).json({ error: 'Insufficient balance to start this plan' });
    }

    user.balance = Number((user.balance - investAmt).toFixed(4));
    user.activePlan = {
      planId: plan.id,
      planName: plan.name,
      investedAmount: investAmt,
      monthlyRate: plan.monthlyRate,
      startTime: new Date(),
      lastClaimTime: new Date()
    };

    await user.save();
    res.json({ message: 'Mining started', user, pendingMining: 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// মাইনিং আর্নিং ক্লেইম করা
app.post('/api/mining/claim', async (req, res) => {
  try {
    const { telegramId } = req.body;
    const user = await User.findOne({ telegramId: String(telegramId) });
    if (!user) return res.status(404).json({ error: 'User not found' });

    const earned = calculatePendingMining(user);
    if (earned <= 0) {
      return res.status(400).json({ error: 'No mining profit available to claim yet' });
    }

    user.balance = Number((user.balance + earned).toFixed(4));
    user.activePlan.lastClaimTime = new Date();
    await user.save();

    res.json({ message: 'Claimed successfully', claimedAmount: earned, user, pendingMining: 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ডিপোজিট রিকোয়েস্ট সাবমিট ($50 - $5000)
app.post('/api/deposit/request', async (req, res) => {
  try {
    const { telegramId, amount, txHash, network } = req.body;
    const amt = Number(amount);

    const settings = await Settings.findOne({ key: 'global' });
    if (settings && !settings.depositsEnabled) {
      return res.status(400).json({ error: 'Deposits are currently paused' });
    }

    if (isNaN(amt) || amt < 50 || amt > 5000) {
      return res.status(400).json({ error: 'Deposit must be between $50 and $5000' });
    }
    if (!txHash || String(txHash).trim().length < 5) {
      return res.status(400).json({ error: 'Valid Transaction Hash (TxID) is required' });
    }

    const deposit = await Deposit.create({
      telegramId: String(telegramId),
      amount: amt,
      txHash: String(txHash).trim(),
      network: network || 'USDT (TRC20)'
    });

    res.json({ message: 'Deposit submitted for manual verification', deposit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// উইথড্র রিকোয়েস্ট (মিনিমাম $10 এবং সাথে সাথে ব্যালেন্স থেকে মাইনাস)
app.post('/api/withdraw/request', async (req, res) => {
  try {
    const { telegramId, amount, walletAddress, network } = req.body;
    const amt = Number(amount);

    const settings = await Settings.findOne({ key: 'global' });
    if (settings && !settings.withdrawalsEnabled) {
      return res.status(400).json({ error: 'Withdrawals are currently paused' });
    }

    if (isNaN(amt) || amt < 10) {
      return res.status(400).json({ error: 'Minimum withdrawal is $10' });
    }
    if (!walletAddress || String(walletAddress).trim().length < 8) {
      return res.status(400).json({ error: 'Valid wallet address required' });
    }

    const user = await User.findOne({ telegramId: String(telegramId) });
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.isBanned) return res.status(403).json({ error: 'Account suspended' });

    if (user.balance < amt) {
      return res.status(400).json({ error: 'Insufficient balance' });
    }

    // সাথে সাথে ইউজারের ব্যালেন্স থেকে ডলার মাইনাস
    user.balance = Number((user.balance - amt).toFixed(4));
    user.walletAddress = String(walletAddress).trim();
    await user.save();

    const withdraw = await Withdraw.create({
      telegramId: String(telegramId),
      amount: amt,
      walletAddress: String(walletAddress).trim(),
      network: network || 'USDT (TRC20)',
      status: 'Pending'
    });

    res.json({
      message: 'Withdraw request submitted and balance deducted',
      withdraw,
      user
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ইউজারের ডিপোজিট ও উইথড্র হিস্ট্রি
app.get('/api/history/:telegramId', async (req, res) => {
  try {
    const tid = String(req.params.telegramId);
    const deposits = await Deposit.find({ telegramId: tid }).sort({ createdAt: -1 });
    const withdraws = await Withdraw.find({ telegramId: tid }).sort({ createdAt: -1 });
    res.json({ deposits, withdraws });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ================= অ্যাডমিন এপিআইসমূহ =================

// অ্যাডমিন ড্যাশবোর্ড ওভারভিউ ও সব লিস্ট
app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  try {
    const users = await User.find().sort({ createdAt: -1 });
    const deposits = await Deposit.find().sort({ createdAt: -1 });
    const withdraws = await Withdraw.find().sort({ createdAt: -1 });
    let settings = await Settings.findOne({ key: 'global' });
    if (!settings) settings = await Settings.create({ key: 'global' });

    const totalApprovedDeposits = deposits
      .filter(d => d.status === 'Approved')
      .reduce((sum, d) => sum + d.amount, 0);

    const totalApprovedWithdraws = withdraws
      .filter(w => w.status === 'Approved')
      .reduce((sum, w) => sum + w.amount, 0);

    const pendingWithdrawAmount = withdraws
      .filter(w => w.status === 'Pending')
      .reduce((sum, w) => sum + w.amount, 0);

    const activeMinersCount = users.filter(u => u.activePlan && u.activePlan.planId).length;

    res.json({
      stats: {
        totalApprovedDeposits,
        totalApprovedWithdraws,
        pendingWithdrawAmount,
        activeMinersCount,
        totalUsers: users.length
      },
      users,
      deposits,
      withdraws,
      settings
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ডিপোজিট অ্যাপ্রুভ বা রিজেক্ট
app.post('/api/admin/deposit/action', requireAdmin, async (req, res) => {
  try {
    const { depositId, action } = req.body; // 'approve' | 'reject'
    const deposit = await Deposit.findById(depositId);
    if (!deposit) return res.status(404).json({ error: 'Deposit not found' });
    if (deposit.status !== 'Pending') {
      return res.status(400).json({ error: 'Already processed' });
    }

    if (action === 'approve') {
      deposit.status = 'Approved';
      const user = await User.findOne({ telegramId: deposit.telegramId });
      if (user) {
        user.balance = Number((user.balance + deposit.amount).toFixed(4));
        user.totalDeposited = Number((user.totalDeposited + deposit.amount).toFixed(4));
        await user.save();
      }
    } else if (action === 'reject') {
      deposit.status = 'Rejected';
    } else {
      return res.status(400).json({ error: 'Invalid action' });
    }

    await deposit.save();
    res.json({ message: `Deposit ${deposit.status}`, deposit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// উইথড্র অ্যাপ্রুভ বা রিজেক্ট (রিজেক্ট করলে ব্যালেন্স ফেরত যাবে)
app.post('/api/admin/withdraw/action', requireAdmin, async (req, res) => {
  try {
    const { withdrawId, action } = req.body; // 'approve' | 'reject'
    const withdraw = await Withdraw.findById(withdrawId);
    if (!withdraw) return res.status(404).json({ error: 'Withdraw not found' });
    if (withdraw.status !== 'Pending') {
      return res.status(400).json({ error: 'Already processed' });
    }

    if (action === 'approve') {
      withdraw.status = 'Approved';
      const user = await User.findOne({ telegramId: withdraw.telegramId });
      if (user) {
        user.totalWithdrawn = Number((user.totalWithdrawn + withdraw.amount).toFixed(4));
        await user.save();
      }
    } else if (action === 'reject') {
      withdraw.status = 'Rejected';
      const user = await User.findOne({ telegramId: withdraw.telegramId });
      if (user) {
        user.balance = Number((user.balance + withdraw.amount).toFixed(4));
        await user.save();
      }
    } else {
      return res.status(400).json({ error: 'Invalid action' });
    }

    await withdraw.save();
    res.json({ message: `Withdraw ${withdraw.status}`, withdraw });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ইউজার ব্যালেন্স ম্যানুয়ালি আপডেট বা ব্যান
app.post('/api/admin/user/update', requireAdmin, async (req, res) => {
  try {
    const { telegramId, balanceDelta, isBanned } = req.body;
    const user = await User.findOne({ telegramId: String(telegramId) });
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (typeof balanceDelta === 'number' && !isNaN(balanceDelta)) {
      user.balance = Math.max(0, Number((user.balance + balanceDelta).toFixed(4)));
    }
    if (typeof isBanned === 'boolean') {
      user.isBanned = isBanned;
    }

    await user.save();
    res.json({ message: 'User updated', user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// গ্লোবাল সেটিংস আপডেট
app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const { depositsEnabled, withdrawalsEnabled, depositWallet } = req.body;
    let settings = await Settings.findOne({ key: 'global' });
    if (!settings) settings = new Settings({ key: 'global' });

    if (typeof depositsEnabled === 'boolean') settings.depositsEnabled = depositsEnabled;
    if (typeof withdrawalsEnabled === 'boolean') settings.withdrawalsEnabled = withdrawalsEnabled;
    if (typeof depositWallet === 'string') settings.depositWallet = depositWallet.trim();

    await settings.save();
    res.json({ message: 'Settings saved', settings });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ডাটাবেস কানেক্ট করে সার্ভার চালু
mongoose.connect(MONGO_URI)
  .then(() => {
    console.log('MongoDB Connected Successfully');
    app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
  })
  .catch(err => {
    console.error('MongoDB connection error:', err.message);
  });
