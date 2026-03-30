const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));

// ============================================================
// ACCOUNTS — MongoDB (production) ou fichier local (dev)
// ============================================================
const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const STARTING_CULOTS = 500;

let accounts = {};
const sessions = new Map();
let accountsCol = null;

function restoreSessions() {
  for (const [key, acc] of Object.entries(accounts)) {
    if (acc.token) sessions.set(acc.token, key);
  }
}

function getAccountByToken(token) {
  let key = sessions.get(token);
  if (!key) {
    for (const [k, acc] of Object.entries(accounts)) {
      if (acc.token === token) { key = k; sessions.set(token, key); break; }
    }
  }
  return key && accounts[key] ? { key, account: accounts[key] } : null;
}

// Sauvegarde un seul compte (fire-and-forget async ou fichier selon le mode)
function saveAccount(key) {
  if (!accounts[key]) return;
  if (accountsCol) {
    const { _id, ...data } = { _id: key, ...accounts[key] };
    accountsCol.replaceOne({ _id: key }, { _id: key, ...accounts[key] }, { upsert: true })
      .catch(e => console.error('MongoDB save error:', e.message));
  } else {
    try { fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2)); }
    catch (e) { console.error('File save error:', e.message); }
  }
}

async function connectDB() {
  if (!process.env.MONGODB_URI) {
    // Mode développement : fichier local
    try {
      if (fs.existsSync(ACCOUNTS_FILE)) {
        accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
      }
    } catch (e) { console.error('Error loading accounts file:', e.message); }
    restoreSessions();
    console.log(`📁 Mode fichier local — ${Object.keys(accounts).length} comptes chargés`);
    return;
  }

  // Mode production : MongoDB Atlas
  try {
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(process.env.MONGODB_URI);
    await client.connect();
    const db = client.db('casino');
    accountsCol = db.collection('accounts');
    const docs = await accountsCol.find({}).toArray();
    for (const doc of docs) {
      const { _id, ...data } = doc;
      accounts[_id] = data;
    }
    restoreSessions();
    console.log(`✅ MongoDB connecté — ${Object.keys(accounts).length} comptes chargés`);
  } catch (e) {
    console.error('❌ Erreur MongoDB:', e.message, '— fallback fichier local');
    try {
      if (fs.existsSync(ACCOUNTS_FILE)) {
        accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
      }
    } catch (e2) {}
    restoreSessions();
  }
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
}

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

// ============================================================
// ROOMS
// ============================================================
const rooms = new Map();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function createRoom(code) {
  return {
    code,
    players: new Map(),
    autoClose: false,
    roulette: { phase: 'waiting', bets: new Map(), timer: null, history: [] },
    blackjack: { phase: 'waiting', hands: new Map(), dealer: [], deck: [], bets: new Map(), turnOrder: [], currentTurn: -1 },
  };
}

// Vérifie si une manche est en cours dans la room
function isGameActive(room) {
  const rouletteActive = room.roulette.phase === 'spinning';
  const bjActive = ['playing', 'dealer'].includes(room.blackjack.phase);
  return rouletteActive || bjActive;
}

// Ferme la room si elle est vide et marquée autoClose (ou si aucun jeu actif)
function maybeCloseRoom(code) {
  const room = rooms.get(code);
  if (!room) return;
  if (room.players.size === 0) {
    if (room.roulette.timer) clearInterval(room.roulette.timer);
    rooms.delete(code);
    console.log(`Room ${code} fermée.`);
  }
}

// ============================================================
// CARD HELPERS
// ============================================================
function createDeck(numDecks = 6) {
  const suits = ['♠', '♥', '♦', '♣'];
  const values = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  let deck = [];
  for (let d = 0; d < numDecks; d++)
    for (const suit of suits)
      for (const value of values)
        deck.push({ value, suit });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function cardScore(cards) {
  let score = 0, aces = 0;
  for (const card of cards) {
    if (card.value === 'A') { score += 11; aces++; }
    else if (['K', 'Q', 'J'].includes(card.value)) score += 10;
    else score += parseInt(card.value);
  }
  while (score > 21 && aces > 0) { score -= 10; aces--; }
  return score;
}

function isBlackjack(cards) { return cards.length === 2 && cardScore(cards) === 21; }

// ============================================================
// ROULETTE
// ============================================================
const ROULETTE_NUMBERS = [
  { n: 0, color: 'green' },
  ...[1,3,5,7,9,12,14,16,18,19,21,23,25,27,30,32,34,36].map(n => ({ n, color: 'red' })),
  ...[2,4,6,8,10,11,13,15,17,20,22,24,26,28,29,31,33,35].map(n => ({ n, color: 'black' })),
].sort((a, b) => a.n - b.n);

function spinRoulette() {
  return ROULETTE_NUMBERS[Math.floor(Math.random() * ROULETTE_NUMBERS.length)];
}

function resolveRouletteBet(bet, result) {
  const { type, value, amount } = bet;
  switch (type) {
    case 'number':  return result.n === parseInt(value) ? amount * 35 : -amount;
    case 'color':   return result.color === value ? amount * 2 : -amount;
    case 'even_odd':
      if (result.n === 0) return -amount;
      return (value === 'even' ? result.n % 2 === 0 : result.n % 2 !== 0) ? amount * 2 : -amount;
    case 'half':
      if (result.n === 0) return -amount;
      return (value === '1-18' ? result.n <= 18 : result.n > 18) ? amount * 2 : -amount;
    case 'dozen':
      if (result.n === 0) return -amount;
      return Math.ceil(result.n / 12) === parseInt(value) ? amount * 3 : -amount;
    case 'column':
      if (result.n === 0) return -amount;
      return (result.n % 3 === 0 ? 3 : result.n % 3) === parseInt(value) ? amount * 3 : -amount;
    default: return -amount;
  }
}

function startRouletteRound(room) {
  // Ne pas démarrer si la room est vide ou en cours de fermeture
  if (room.players.size === 0 || room.autoClose) {
    maybeCloseRoom(room.code);
    return;
  }
  const roulette = room.roulette;
  roulette.phase = 'betting';
  roulette.bets = new Map();
  io.to(room.code).emit('roulette:phase', { phase: 'betting', countdown: 20 });

  let countdown = 20;
  if (roulette.timer) clearInterval(roulette.timer);

  roulette.timer = setInterval(() => {
    countdown--;
    io.to(room.code).emit('roulette:tick', countdown);
    if (countdown <= 0) {
      clearInterval(roulette.timer);
      roulette.timer = null;
      roulette.phase = 'spinning';
      io.to(room.code).emit('roulette:phase', { phase: 'spinning' });

      setTimeout(() => {
        const result = spinRoulette();
        roulette.history.unshift(result);
        if (roulette.history.length > 20) roulette.history.pop();

        const results = [];
        for (const [socketId, bets] of roulette.bets) {
          const player = room.players.get(socketId);
          if (!player) continue;
          let totalWin = 0;
          for (const bet of bets) totalWin += resolveRouletteBet(bet, result);
          player.culots += totalWin;
          if (player.culots < 0) player.culots = 0;
          if (player.pseudoLower && accounts[player.pseudoLower]) {
            accounts[player.pseudoLower].culots = player.culots;
            saveAccount(player.pseudoLower);
          }
          results.push({ name: player.name, win: totalWin, culots: player.culots });
        }

        roulette.phase = 'result';
        io.to(room.code).emit('roulette:result', { result, results, history: roulette.history });
        broadcastPlayers(room);

        setTimeout(() => {
          // Si la room est vide ou en autoClose, on ferme proprement
          if (room.players.size === 0 || room.autoClose) {
            maybeCloseRoom(room.code);
          } else {
            startRouletteRound(room);
          }
        }, 5000);
      }, 3000);
    }
  }, 1000);
}

// ============================================================
// BLACKJACK
// ============================================================
function startBlackjackRound(room) {
  const bj = room.blackjack;
  bj.phase = 'betting'; bj.hands = new Map(); bj.bets = new Map();
  bj.dealer = []; bj.deck = createDeck(6); bj.turnOrder = []; bj.currentTurn = -1;
  io.to(room.code).emit('blackjack:phase', { phase: 'betting' });
}

function dealBlackjack(room) {
  const bj = room.blackjack;
  if (bj.bets.size === 0) {
    io.to(room.code).emit('blackjack:phase', { phase: 'waiting', message: 'Personne n\'a misé !' });
    return;
  }
  bj.phase = 'playing';
  bj.turnOrder = [...bj.bets.keys()];
  for (const sid of bj.turnOrder) bj.hands.set(sid, [bj.deck.pop(), bj.deck.pop()]);
  bj.dealer = [bj.deck.pop(), bj.deck.pop()];
  if (isBlackjack(bj.dealer)) { bj.phase = 'dealer'; resolveBlackjack(room); return; }
  bj.currentTurn = 0;
  broadcastBlackjackState(room);
}

function broadcastBlackjackState(room) {
  const bj = room.blackjack;
  const hands = {};
  for (const [sid, cards] of bj.hands) {
    const player = room.players.get(sid);
    hands[sid] = { name: player ? player.name : '?', cards, score: cardScore(cards), bet: bj.bets.get(sid) || 0, busted: cardScore(cards) > 21, blackjack: isBlackjack(cards) };
  }
  const showDealer = bj.phase === 'dealer' || bj.phase === 'result';
  io.to(room.code).emit('blackjack:state', {
    phase: bj.phase,
    hands,
    dealer: { cards: showDealer ? bj.dealer : [bj.dealer[0], { value: '?', suit: '?' }], score: showDealer ? cardScore(bj.dealer) : '?' },
    currentTurn: bj.currentTurn >= 0 && bj.currentTurn < bj.turnOrder.length ? bj.turnOrder[bj.currentTurn] : null,
    turnOrder: bj.turnOrder
  });
}

function nextBlackjackTurn(room) {
  const bj = room.blackjack;
  bj.currentTurn++;
  while (bj.currentTurn < bj.turnOrder.length) {
    const sid = bj.turnOrder[bj.currentTurn];
    const hand = bj.hands.get(sid);
    if (hand && cardScore(hand) < 21) break;
    bj.currentTurn++;
  }
  if (bj.currentTurn >= bj.turnOrder.length) { bj.phase = 'dealer'; dealerPlay(room); }
  else broadcastBlackjackState(room);
}

function dealerPlay(room) {
  const bj = room.blackjack;
  while (cardScore(bj.dealer) < 17) bj.dealer.push(bj.deck.pop());
  resolveBlackjack(room);
}

function resolveBlackjack(room) {
  const bj = room.blackjack;
  bj.phase = 'result';
  const dealerScore = cardScore(bj.dealer);
  const dealerBJ = isBlackjack(bj.dealer);
  const dealerBusted = dealerScore > 21;
  const results = [];

  for (const [sid, cards] of bj.hands) {
    const player = room.players.get(sid);
    if (!player) continue;
    const score = cardScore(cards);
    const playerBJ = isBlackjack(cards);
    const bet = bj.bets.get(sid) || 0;
    let win = 0, status = '';

    if (score > 21)                          { win = -bet;                  status = 'bust'; }
    else if (playerBJ && dealerBJ)           { win = 0;                     status = 'push'; }
    else if (playerBJ)                       { win = Math.floor(bet * 1.5); status = 'blackjack'; }
    else if (dealerBJ)                       { win = -bet;                  status = 'lose'; }
    else if (dealerBusted || score > dealerScore) { win = bet;             status = 'win'; }
    else if (score === dealerScore)          { win = 0;                     status = 'push'; }
    else                                     { win = -bet;                  status = 'lose'; }

    player.culots += win;
    if (player.culots < 0) player.culots = 0;
    if (player.pseudoLower && accounts[player.pseudoLower]) {
      accounts[player.pseudoLower].culots = player.culots;
      saveAccount(player.pseudoLower);
    }
    results.push({ sid, name: player.name, score, bet, win, status, culots: player.culots });
  }

  io.to(room.code).emit('blackjack:result', {
    dealer: { cards: bj.dealer, score: dealerScore, busted: dealerBusted, blackjack: dealerBJ },
    results
  });
  broadcastBlackjackState(room);
  broadcastPlayers(room);

  // Auto-close si la room était en attente de fermeture
  if (room.autoClose || room.players.size === 0) {
    maybeCloseRoom(room.code);
  }
}

// ============================================================
// SLOTS
// ============================================================
const SLOT_SYMBOLS = ['🍒', '🍋', '🍊', '🍇', '💎', '7️⃣', '🎰', '⭐'];
const SLOT_PAYOUTS = { '🍒': 2, '🍋': 3, '🍊': 4, '🍇': 5, '💎': 10, '7️⃣': 15, '🎰': 20, '⭐': 25 };

function calculateSlotWin(reels, bet) {
  if (reels[0] === reels[1] && reels[1] === reels[2]) return bet * (SLOT_PAYOUTS[reels[0]] || 2);
  if (reels[0] === reels[1] || reels[1] === reels[2] || reels[0] === reels[2]) return Math.floor(bet * 1.5);
  return -bet;
}

// ============================================================
// BROADCAST
// ============================================================
function broadcastPlayers(room) {
  const players = [];
  for (const [sid, p] of room.players) players.push({ id: sid, name: p.name, culots: p.culots });
  players.sort((a, b) => b.culots - a.culots);
  io.to(room.code).emit('players:update', players);
}

// ============================================================
// SOCKET
// ============================================================
io.on('connection', (socket) => {
  let currentRoom = null;
  let currentPseudoLower = null;

  // ── AUTH ──
  socket.on('auth:register', ({ pseudo, password }, cb) => {
    const key = pseudo.trim().toLowerCase();
    if (!pseudo || pseudo.trim().length < 2) return cb({ success: false, error: 'Pseudo trop court (min 2 caractères)' });
    if (!password || password.length < 4)  return cb({ success: false, error: 'Mot de passe trop court (min 4 caractères)' });
    if (accounts[key]) return cb({ success: false, error: 'Ce pseudo est déjà pris' });

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(password, salt);
    const token = generateToken();
    accounts[key] = { pseudo: pseudo.trim(), hash, salt, culots: STARTING_CULOTS, token };
    sessions.set(token, key);
    saveAccount(key);
    cb({ success: true, token, pseudo: pseudo.trim(), culots: STARTING_CULOTS });
  });

  socket.on('auth:login', ({ pseudo, password }, cb) => {
    const key = pseudo.trim().toLowerCase();
    const account = accounts[key];
    if (!account) return cb({ success: false, error: 'Compte introuvable' });

    const hash = hashPassword(password, account.salt);
    if (hash !== account.hash) return cb({ success: false, error: 'Mot de passe incorrect' });

    const token = generateToken();
    sessions.set(token, key);
    account.token = token;
    saveAccount(key);
    currentPseudoLower = key;
    cb({ success: true, token, pseudo: account.pseudo, culots: account.culots });
  });

  socket.on('auth:check', ({ token }, cb) => {
    const found = getAccountByToken(token);
    if (!found) return cb({ success: false });
    currentPseudoLower = found.key;
    cb({ success: true, pseudo: found.account.pseudo, culots: found.account.culots });
  });

  // ── ROOMS ──
  socket.on('room:create', ({ token, name }, cb) => {
    const found = getAccountByToken(token);
    if (!found) return cb({ success: false, error: 'Non connecté' });
    const { key } = found;
    currentPseudoLower = key;
    const displayName = name || accounts[key].pseudo;

    let code;
    do { code = generateRoomCode(); } while (rooms.has(code));
    const room = createRoom(code);
    rooms.set(code, room);
    room.players.set(socket.id, { name: displayName, culots: accounts[key].culots, pseudoLower: key });
    socket.join(code);
    currentRoom = code;
    cb({ success: true, code });
    broadcastPlayers(room);
  });

  socket.on('room:join', ({ token, code, name }, cb) => {
    const found = getAccountByToken(token);
    if (!found) return cb({ success: false, error: 'Non connecté' });
    const { key } = found;
    const roomCode = code.toUpperCase();
    const room = rooms.get(roomCode);
    if (!room) return cb({ success: false, error: 'Room introuvable' });
    if (room.players.size >= 8) return cb({ success: false, error: 'Room pleine (max 8)' });

    currentPseudoLower = key;
    const displayName = name || accounts[key].pseudo;

    // Si le même compte revient dans la room (reconnexion), retire l'ancienne entrée
    for (const [sid, p] of room.players) {
      if (p.pseudoLower === key) { room.players.delete(sid); break; }
    }

    // Si la room était en autoClose mais qu'un joueur revient, on annule
    room.autoClose = false;

    room.players.set(socket.id, { name: displayName, culots: accounts[key].culots, pseudoLower: key });
    socket.join(roomCode);
    currentRoom = roomCode;
    cb({ success: true, code: roomCode });
    broadcastPlayers(room);
    io.to(roomCode).emit('chat:message', { system: true, text: `${displayName} a rejoint la partie ! 🎲` });
  });

  // ── ROULETTE ──
  socket.on('roulette:start', () => {
    const room = rooms.get(currentRoom);
    if (!room || room.roulette.timer) return;
    startRouletteRound(room);
  });

  socket.on('roulette:bet', (bets) => {
    const room = rooms.get(currentRoom);
    if (!room || room.roulette.phase !== 'betting') return;
    const player = room.players.get(socket.id);
    if (!player) return;
    const total = bets.reduce((s, b) => s + b.amount, 0);
    if (total > player.culots || total <= 0) return;
    room.roulette.bets.set(socket.id, bets);
    io.to(currentRoom).emit('roulette:betPlaced', { name: player.name, total });
  });

  // ── BLACKJACK ──
  socket.on('blackjack:start', () => {
    const room = rooms.get(currentRoom);
    if (room) startBlackjackRound(room);
  });

  socket.on('blackjack:bet', (amount) => {
    const room = rooms.get(currentRoom);
    if (!room || room.blackjack.phase !== 'betting') return;
    const player = room.players.get(socket.id);
    if (!player || amount <= 0 || amount > player.culots) return;
    room.blackjack.bets.set(socket.id, amount);
    io.to(currentRoom).emit('blackjack:betPlaced', { name: player.name, amount });
  });

  socket.on('blackjack:deal',  () => { const r = rooms.get(currentRoom); if (r) dealBlackjack(r); });
  socket.on('blackjack:hit',   () => {
    const room = rooms.get(currentRoom);
    if (!room || room.blackjack.phase !== 'playing') return;
    const bj = room.blackjack;
    if (bj.turnOrder[bj.currentTurn] !== socket.id) return;
    const hand = bj.hands.get(socket.id);
    hand.push(bj.deck.pop());
    if (cardScore(hand) >= 21) nextBlackjackTurn(room);
    else broadcastBlackjackState(room);
  });
  socket.on('blackjack:stand', () => {
    const room = rooms.get(currentRoom);
    if (!room || room.blackjack.phase !== 'playing') return;
    if (room.blackjack.turnOrder[room.blackjack.currentTurn] !== socket.id) return;
    nextBlackjackTurn(room);
  });

  // ── SLOTS ──
  socket.on('slots:spin', (bet) => {
    const room = rooms.get(currentRoom);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (!player || bet <= 0 || bet > player.culots) return;
    const reels = SLOT_SYMBOLS.map(() => SLOT_SYMBOLS[Math.floor(Math.random() * SLOT_SYMBOLS.length)]);
    const win = calculateSlotWin(reels, bet);
    player.culots += win;
    if (player.culots < 0) player.culots = 0;
    if (player.pseudoLower && accounts[player.pseudoLower]) {
      accounts[player.pseudoLower].culots = player.culots;
      saveAccount(player.pseudoLower);
    }
    socket.emit('slots:result', { reels, win, culots: player.culots });
    io.to(currentRoom).emit('slots:playerSpin', { name: player.name, reels, win });
    broadcastPlayers(room);
  });

  // ── CHAT ──
  socket.on('chat:send', (text) => {
    if (!currentRoom || !text || text.length > 200) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (!player) return;
    io.to(currentRoom).emit('chat:message', { name: player.name, text, system: false });
  });

  // ── DISCONNECT ──
  socket.on('disconnect', () => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (player) {
      // Sauvegarde les Culots avant de partir
      if (player.pseudoLower && accounts[player.pseudoLower]) {
        accounts[player.pseudoLower].culots = player.culots;
        saveAccount(player.pseudoLower);
      }
      io.to(currentRoom).emit('chat:message', { system: true, text: `${player.name} a quitté la partie` });
    }
    room.players.delete(socket.id);

    // Si c'était son tour au blackjack, passe au suivant
    const bj = room.blackjack;
    if (bj.phase === 'playing' && bj.turnOrder[bj.currentTurn] === socket.id) nextBlackjackTurn(room);

    if (room.players.size === 0) {
      // Si une manche est en cours, on la laisse finir avant de fermer
      if (isGameActive(room)) {
        room.autoClose = true;
        console.log(`Room ${currentRoom} : dernier joueur parti, fermeture après la manche en cours`);
      } else {
        // Aucun jeu actif → fermeture immédiate
        if (room.roulette.timer) clearInterval(room.roulette.timer);
        rooms.delete(currentRoom);
        console.log(`Room ${currentRoom} fermée (vide).`);
      }
    } else {
      broadcastPlayers(room);
    }
  });
});

// ============================================================
// START
// ============================================================
const PORT = process.env.PORT || 3000;

connectDB().then(() => {
  server.listen(PORT, () => {
    console.log(`🎲 Casino Entre Potes lancé sur le port ${PORT}`);
    console.log(`   http://localhost:${PORT}`);
    console.log(`   Comptes en mémoire : ${Object.keys(accounts).length}`);
  });
});
