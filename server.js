
require('dotenv').config();
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');
const TelegramBot = require('node-telegram-bot-api');

const PORT = process.env.PORT || 3000;
const BRAND_NAME = process.env.BRAND_NAME || 'Topaz Bingo';
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const WEBAPP_URL = process.env.WEBAPP_URL || 'https://example.com';
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || '';

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Serve Mini App at root URL (fixes "Cannot GET /" on Render)
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

// ==================== IN-MEMORY STORES ====================
const users = new Map();
const transactions = new Map();

function getOrCreateUser(id, name = 'Player') {
  const key = String(id);
  if (!users.has(key)) {
    users.set(key, { id: key, name, balance: 1956.0 });
  }
  return users.get(key);
}

// ==================== TELEGRAM BOT ====================
let bot = null;
if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });

  bot.onText(/\/start/, (msg) => {
    const chatId = msg.chat.id;
    const firstName = msg.from?.first_name || 'Player';

    bot.sendMessage(
      chatId,
      `እንኳን ወደ *${BRAND_NAME}* በደህና መጡ፣ ${firstName}!\n\n` +
        `• ካርዶች፡ 1–500\n` +
        `• ንድፎች፡ Row, Column, Diagonal, Four Corners\n` +
        `ለመጀመር ከታች ያለውን ቁልፍ ይጫኑ።`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: `🎮 Play ${BRAND_NAME}`,
                web_app: { url: WEBAPP_URL }
              }
            ]
          ]
        }
      }
    );
  });

  bot.onText(/\/balance/, (msg) => {
    const userId = String(msg.from.id);
    const wallet = getOrCreateUser(userId, msg.from.first_name);
    bot.sendMessage(msg.chat.id, `💰 የአሁን Wallet፡ *${wallet.balance.toFixed(2)} ETB*`, {
      parse_mode: 'Markdown'
    });
  });

  // Handle Admin inline button approvals for Deposits / Withdrawals
  bot.on('callback_query', (query) => {
    const data = query.data || '';
    const adminId = String(query.from.id);
    if (ADMIN_CHAT_ID && adminId !== String(ADMIN_CHAT_ID)) {
      return bot.answerCallbackQuery(query.id, { text: 'Not authorized', show_alert: true });
    }

    const [action, txId] = data.split(':');
    const tx = transactions.get(txId);
    if (!tx || tx.status !== 'pending') {
      return bot.answerCallbackQuery(query.id, { text: 'Already processed' });
    }

    const user = getOrCreateUser(tx.userId, tx.userName);

    if (action === 'approve_dep') {
      tx.status = 'approved';
      user.balance = Number((user.balance + tx.amount).toFixed(2));
      io.emit('wallet:updated', { userId: user.id, balance: user.balance });
      bot.editMessageText(
        `${query.message.text}\n\n✅ *APPROVED (+${tx.amount.toFixed(2)} ETB)*`,
        { chat_id: query.message.chat.id, message_id: query.message.message_id, parse_mode: 'Markdown' }
      ).catch(() => {});
      if (/^\d+$/.test(user.id)) {
        bot.sendMessage(
          user.id,
          `✅ Deposit *${tx.amount.toFixed(2)} ETB* ጸድቋል። አዲስ Wallet፡ *${user.balance.toFixed(2)} ETB*`,
          { parse_mode: 'Markdown' }
        ).catch(() => {});
      }
      return bot.answerCallbackQuery(query.id, { text: 'Deposit approved!' });
    }

    if (action === 'reject_dep') {
      tx.status = 'rejected';
      bot.editMessageText(
        `${query.message.text}\n\n❌ *REJECTED*`,
        { chat_id: query.message.chat.id, message_id: query.message.message_id, parse_mode: 'Markdown' }
      ).catch(() => {});
      if (/^\d+$/.test(user.id)) {
        bot.sendMessage(
          user.id,
          `❌ የDeposit ጥያቄዎ (${tx.method}) አልጸደቀም። እባክዎ የSMS መልእክትዎን ያረጋግጡ።`
        ).catch(() => {});
      }
      return bot.answerCallbackQuery(query.id, { text: 'Deposit rejected' });
    }

    if (action === 'approve_wd') {
      tx.status = 'approved';
      bot.editMessageText(
        `${query.message.text}\n\n✅ *PAID (${tx.amount.toFixed(2)} ETB)*`,
        { chat_id: query.message.chat.id, message_id: query.message.message_id, parse_mode: 'Markdown' }
      ).catch(() => {});
      if (/^\d+$/.test(user.id)) {
        bot.sendMessage(
          user.id,
          `✅ Withdraw *${tx.amount.toFixed(2)} ETB* ተከፍሏል።`
        ).catch(() => {});
      }
      return bot.answerCallbackQuery(query.id, { text: 'Marked as paid!' });
    }
  });
}

// ==================== TELEGRAM AUTH HELPER ====================
function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  params.delete('hash');
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto
    .createHmac('sha256', 'WebAppData')
    .update(botToken)
    .digest();

  const computedHash = crypto
    .createHmac('sha256', secretKey)
    .update(dataCheckString)
    .digest('hex');

  if (computedHash !== hash) return null;

  const userJson = params.get('user');
  return userJson ? JSON.parse(userJson) : null;
}

// ==================== GAME ENGINE ====================
const PATTERNS = ['ROW', 'COLUMN', 'DIAGONAL', 'FOUR_CORNERS'];

const gameState = {
  roundId: 1,
  stake: 10,
  pattern: 'ROW',
  phase: 'LOBBY',
  countdown: 15,
  takenCards: new Map(),
  calledNumbers: [],
  pool: [],
  drawInterval: null,
  timerInterval: null
};

function resetPool() {
  const nums = Array.from({ length: 75 }, (_, i) => i + 1);
  for (let i = nums.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [nums[i], nums[j]] = [nums[j], nums[i]];
  }
  gameState.pool = nums;
  gameState.calledNumbers = [];
}

function getDerashPool() {
  const totalCards = gameState.takenCards.size;
  const gross = totalCards * gameState.stake;
  return Number((gross * 0.85).toFixed(2));
}

function broadcastState() {
  io.emit('game:state', {
    roundId: gameState.roundId,
    stake: gameState.stake,
    pattern: gameState.pattern,
    phase: gameState.phase,
    countdown: gameState.countdown,
    takenCards: Object.fromEntries(gameState.takenCards),
    cardsCount: gameState.takenCards.size,
    derash: getDerashPool(),
    calledNumbers: gameState.calledNumbers,
    lastNumber: gameState.calledNumbers[gameState.calledNumbers.length - 1] || null
  });
}

function generateCardGrid(cardNumber) {
  let seed = cardNumber * 2654435761;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const ranges = [
    [1, 15],
    [16, 30],
    [31, 45],
    [46, 60],
    [61, 75]
  ];

  const cols = ranges.map(([min, max]) => {
    const pool = [];
    for (let n = min; n <= max; n++) pool.push(n);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, 5);
  });

  return Array.from({ length: 5 }, (_, r) =>
    Array.from({ length: 5 }, (_, c) => (r === 2 && c === 2 ? 'FREE' : cols[c][r]))
  );
}

function checkPatternWin(grid, markedSet, pattern) {
  const isMarked = (r, c) => {
    const val = grid[r][c];
    return val === 'FREE' || markedSet.has(val);
  };

  if (pattern === 'ROW') {
    for (let r = 0; r < 5; r++) {
      if ([0, 1, 2, 3, 4].every((c) => isMarked(r, c))) return true;
    }
    return false;
  }
  if (pattern === 'COLUMN') {
    for (let c = 0; c < 5; c++) {
      if ([0, 1, 2, 3, 4].every((r) => isMarked(r, c))) return true;
    }
    return false;
  }
  if (pattern === 'DIAGONAL') {
    const d1 = [0, 1, 2, 3, 4].every((i) => isMarked(i, i));
    const d2 = [0, 1, 2, 3, 4].every((i) => isMarked(i, 4 - i));
    return d1 || d2;
  }
  if (pattern === 'FOUR_CORNERS') {
    return (
      isMarked(0, 0) &&
      isMarked(0, 4) &&
      isMarked(4, 0) &&
      isMarked(4, 4)
    );
  }
  return false;
}

function startLiveRound() {
  clearInterval(gameState.timerInterval);
  clearInterval(gameState.drawInterval);

  if (gameState.takenCards.size === 0) {
    gameState.countdown = 15;
    startLobbyTimer();
    return;
  }

  gameState.phase = 'LIVE';
  resetPool();
  broadcastState();

  gameState.drawInterval = setInterval(() => {
    if (gameState.pool.length === 0 || gameState.phase !== 'LIVE') {
      clearInterval(gameState.drawInterval);
      startNextLobbyRound();
      return;
    }
    const nextNum = gameState.pool.pop();
    gameState.calledNumbers.push(nextNum);
    io.emit('game:number', {
      number: nextNum,
      calledNumbers: gameState.calledNumbers
    });
  }, 3000);
}

function startNextLobbyRound() {
  clearInterval(gameState.drawInterval);
  gameState.roundId += 1;
  gameState.phase = 'LOBBY';
  gameState.countdown = 15;
  gameState.takenCards.clear();
  gameState.calledNumbers = [];
  gameState.pattern = PATTERNS[gameState.roundId % PATTERNS.length];
  broadcastState();
  startLobbyTimer();
}

function startLobbyTimer() {
  clearInterval(gameState.timerInterval);
  gameState.timerInterval = setInterval(() => {
    if (gameState.phase !== 'LOBBY') return;
    gameState.countdown -= 1;
    if (gameState.countdown <= 0) {
      startLiveRound();
    } else {
      io.emit('game:tick', { countdown: gameState.countdown });
    }
  }, 1000);
}

// ==================== SOCKET.IO EVENTS ====================
io.on('connection', (socket) => {
  const initData = socket.handshake.auth?.initData || '';
  const verifiedUser = verifyTelegramInitData(initData, BOT_TOKEN);
  const userId = verifiedUser ? String(verifiedUser.id) : `guest_${socket.id.slice(0, 6)}`;
  const userName = verifiedUser?.first_name || 'Guest';
  const user = getOrCreateUser(userId, userName);

  socket.emit('auth:user', user);
  broadcastState();

  socket.on('lobby:toggleCard', ({ cardNumber }) => {
    if (gameState.phase !== 'LOBBY') return;
    const num = Number(cardNumber);
    if (!Number.isInteger(num) || num < 1 || num > 500) return;

    const currentOwner = gameState.takenCards.get(num);
    const ownedByMe = [...gameState.takenCards.entries()].filter(([, uid]) => uid === user.id);

    if (currentOwner === user.id) {
      gameState.takenCards.delete(num);
      user.balance = Number((user.balance + gameState.stake).toFixed(2));
    } else if (!currentOwner) {
      if (ownedByMe.length >= 2) {
        return socket.emit('error:msg', 'በአንድ ዙር እስከ 2 ካርድ ብቻ መምረጥ ይቻላል።');
      }
      if (user.balance < gameState.stake) {
        return socket.emit('error:msg', 'በቂ Wallet Balance የለም።');
      }
      user.balance = Number((user.balance - gameState.stake).toFixed(2));
      gameState.takenCards.set(num, user.id);
    } else {
      return socket.emit('error:msg', `ካርድ #${num} በሌላ ተጫዋች ተይዟል።`);
    }

    socket.emit('auth:user', user);
    broadcastState();
  });

  socket.on('game:claimBingo', ({ cardNumber, markedNumbers }) => {
    if (gameState.phase !== 'LIVE') return;
    const num = Number(cardNumber);
    if (gameState.takenCards.get(num) !== user.id) {
      return socket.emit('bingo:invalid', 'ይህ ካርድ የእርስዎ አይደለም።');
    }

    const calledSet = new Set(gameState.calledNumbers);
    const validMarked = new Set(
      (Array.isArray(markedNumbers) ? markedNumbers : []).filter((n) => calledSet.has(Number(n)))
    );

    const grid = generateCardGrid(num);
    const won = checkPatternWin(grid, validMarked, gameState.pattern);

    if (!won) {
      return socket.emit('bingo:invalid', `የ ${gameState.pattern} ንድፍ ገና አልተሟላም።`);
    }

    const payout = getDerashPool();
    user.balance = Number((user.balance + payout).toFixed(2));

    io.emit('bingo:winner', {
      winnerId: user.id,
      winnerName: user.name,
      cardNumber: num,
      pattern: gameState.pattern,
      payout
    });

    if (bot && /^\d+$/.test(user.id)) {
      bot.sendMessage(
        user.id,
        `🎉 እንኳን ደስ አለዎት! በካርድ #${num} (${gameState.pattern}) *${payout.toFixed(2)} ETB* አሸንፈዋል።`,
        { parse_mode: 'Markdown' }
      ).catch(() => {});
    }

    startNextLobbyRound();
  });
});

// ==================== HTTP API ROUTES ====================
app.get('/health', (_req, res) => {
  res.json({ ok: true, brand: BRAND_NAME, phase: gameState.phase, roundId: gameState.roundId });
});

// Real Deposit Request (sends SMS to Admin Telegram with Approve/Reject buttons)
app.post('/api/deposit', (req, res) => {
  const { initData, method, smsText, amount } = req.body || {};
  if (!smsText || String(smsText).trim().length < 5) {
    return res.status(400).json({ ok: false, error: 'Please paste your payment SMS or reference code.' });
  }

  const verifiedUser = verifyTelegramInitData(initData, BOT_TOKEN);
  const userId = verifiedUser ? String(verifiedUser.id) : 'guest';
  const userName = verifiedUser?.first_name || 'Player';
  const parsedAmount = Number(amount) > 0 ? Number(amount) : 100;

  const txId = `dep_${Date.now()}`;
  const tx = {
    id: txId,
    type: 'deposit',
    userId,
    userName,
    method: method || 'CBE',
    amount: parsedAmount,
    smsText: String(smsText).trim(),
    status: 'pending',
    createdAt: new Date().toISOString()
  };
  transactions.set(txId, tx);

  if (bot && ADMIN_CHAT_ID) {
    bot.sendMessage(
      ADMIN_CHAT_ID,
      `💵 *New Deposit Request*\n` +
        `👤 Player: ${userName} (\`${userId}\`)\n` +
        `🏦 Method: ${tx.method}\n` +
        `💰 Amount: ${tx.amount.toFixed(2)} ETB\n` +
        `📩 SMS:\n\`${tx.smsText}\``,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[
            { text: `✅ Approve (+${tx.amount} ETB)`, callback_data: `approve_dep:${txId}` },
            { text: '❌ Reject', callback_data: `reject_dep:${txId}` }
          ]]
        }
      }
    ).catch(() => {});
  }

  res.json({ ok: true, tx });
});

// Real Withdraw Request (deducts balance & notifies Admin Telegram)
app.post('/api/withdraw', (req, res) => {
  const { initData, amount, account } = req.body || {};
  const amt = Number(amount);
  if (!amt || amt < 10) {
    return res.status(400).json({ ok: false, error: 'Minimum withdraw is 10 ETB.' });
  }
  if (!account || String(account).trim().length < 6) {
    return res.status(400).json({ ok: false, error: 'Enter a valid CBE or Telebirr account.' });
  }

  const verifiedUser = verifyTelegramInitData(initData, BOT_TOKEN);
  const userId = verifiedUser ? String(verifiedUser.id) : 'guest';
  const userName = verifiedUser?.first_name || 'Player';
  const user = getOrCreateUser(userId, userName);

  if (user.balance < amt) {
    return res.status(400).json({ ok: false, error: 'Insufficient balance.' });
  }

  user.balance = Number((user.balance - amt).toFixed(2));
  const txId = `wd_${Date.now()}`;
  const tx = {
    id: txId,
    type: 'withdraw',
    userId,
    userName,
    amount: amt,
    account: String(account).trim(),
    status: 'pending',
    createdAt: new Date().toISOString()
  };
  transactions.set(txId, tx);

  if (bot && ADMIN_CHAT_ID) {
    bot.sendMessage(
      ADMIN_CHAT_ID,
      `🏧 *New Withdraw Request*\n` +
        `👤 Player: ${userName} (\`${userId}\`)\n` +
        `💰 Amount: *${amt.toFixed(2)} ETB*\n` +
        `🏦 Account: \`${tx.account}\``,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[
            { text: '✅ Mark Paid', callback_data: `approve_wd:${txId}` }
          ]]
        }
      }
    ).catch(() => {});
  }

  res.json({ ok: true, balance: user.balance, tx });
});

// ==================== START SERVER ====================
server.listen(PORT, () => {
  console.log(`${BRAND_NAME} server running on http://localhost:${PORT}`);
  startLobbyTimer();
});
