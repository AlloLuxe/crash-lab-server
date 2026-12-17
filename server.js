const express = require("express");
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);

const allowed = (process.env.ALLOWED_ORIGINS || "*")
  .split(",")
  .map(x => x.trim())
  .filter(Boolean);

const corsOptions = {
  origin(origin, cb) {
    if (!origin || allowed.includes("*") || allowed.includes(origin)) {
      return cb(null, true);
    }
    return cb(new Error("Origine non autorisée"));
  },
  methods: ["GET", "POST"]
};

app.use(cors(corsOptions));

const io = new Server(server, {
  cors: corsOptions,
  transports: ["websocket", "polling"]
});

const COUNTDOWN_MS = Math.max(3000, Number(process.env.COUNTDOWN_MS) || 6000);
const NEXT_ROUND_DELAY_MS = Math.max(1000, Number(process.env.NEXT_ROUND_DELAY_MS) || 3000);
const STARTING_BALANCE = Math.max(100, Number(process.env.STARTING_BALANCE) || 10000);

const MIN_STAKE = 10;
const MAX_STAKE = 1000000;

let game = {
  round: 0,
  phase: "waiting",
  target: 1.5,
  createdAt: Date.now(),
  countdownEndsAt: null,
  startedAt: null,
  crashedAt: null,
  history: [],
  nextRoundAt: null
};

const clients = new Map();

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "Crash Lab Simulation API",
    mode: "SIMULATION_ONLY",
    connectedClients: io.engine.clientsCount,
    round: game.round,
    phase: game.phase
  });
});

function randomTarget() {
  // Tirage fictif propre à Crash Lab.
  const r = crypto.randomInt(0, 10000) / 10000;

  if (r < 0.25) {
    return Number((1.01 + Math.random() * 0.69).toFixed(2));
  }

  if (r < 0.82) {
    return Number((1.70 + Math.random() * 1.80).toFixed(2));
  }

  return Number((3.50 + Math.random() * 6.50).toFixed(2));
}

function flightDuration(target) {
  return Math.max(
    1400,
    Math.min(18000, 2300 * Math.log(target + 0.3))
  );
}

function multiplierAt(now = Date.now()) {
  if (game.phase !== "flying" || !game.startedAt) {
    return 1;
  }

  const p = Math.max(
    0,
    Math.min(1, (now - game.startedAt) / flightDuration(game.target))
  );

  return Math.min(
    game.target,
    Math.exp(Math.log(game.target) * p)
  );
}

function getClient(id) {
  if (!clients.has(id)) {
    clients.set(id, {
      balance: STARTING_BALANCE,
      totalWagered: 0,
      totalReturned: 0,
      wins: 0,
      losses: 0,
      currentBet: null,
      auto: {
        enabled: false,
        baseStake: 100,
        maxStake: 500,
        cashoutAt: 2,
        maxRounds: 0,
        roundsPlaced: 0
      }
    });
  }

  return clients.get(id);
}

function publicClient(c) {
  return {
    balance: c.balance,
    totalWagered: c.totalWagered,
    totalReturned: c.totalReturned,
    profit: c.totalReturned - c.totalWagered,
    wins: c.wins,
    losses: c.losses,
    currentBet: c.currentBet ? { ...c.currentBet } : null,
    auto: { ...c.auto }
  };
}

function stateFor(role, clientId) {
  const c = clientId ? getClient(clientId) : null;

  const s = {
    phase: game.phase,
    round: game.round,
    createdAt: game.createdAt,
    countdownEndsAt: game.countdownEndsAt,
    startedAt: game.startedAt,
    crashedAt: game.crashedAt,
    nextRoundAt: game.nextRoundAt,
    multiplier: Number(multiplierAt().toFixed(2)),
    history: game.history.slice(0, 25),
    serverTime: Date.now(),
    simulation: true
  };

  // Le bot reçoit le résultat programmé par notre simulateur.
  if (role === "bot") {
    s.target = game.target;
  }

  if (c) {
    s.account = publicClient(c);
  }

  return s;
}

function emitAll() {
  for (const socket of io.sockets.sockets.values()) {
    socket.emit(
      "state",
      stateFor(socket.data.role, socket.data.clientId)
    );
  }
}

function sendError(socket, message) {
  socket.emit("action-error", { message });
}

function settleLoss(c) {
  if (!c.currentBet || c.currentBet.status !== "active") {
    return;
  }

  c.currentBet.status = "lost";
  c.currentBet.settledAt = Date.now();
  c.losses += 1;
  c.currentBet = null;
}

function settleWin(c, cashoutMultiplier, automatic = false) {
  if (
    !c.currentBet ||
    c.currentBet.status !== "active" ||
    game.phase !== "flying"
  ) {
    return false;
  }

  const actual = multiplierAt();

  if (actual + 0.0001 < cashoutMultiplier) {
    return false;
  }

  const bet = c.currentBet;
  const payout = Math.floor(
    bet.stake * cashoutMultiplier * 100
  ) / 100;

  c.balance = Math.round((c.balance + payout) * 100) / 100;
  c.totalReturned = Math.round((c.totalReturned + payout) * 100) / 100;
  c.wins += 1;

  c.currentBet = {
    ...bet,
    status: "cashed_out",
    cashoutAt: cashoutMultiplier,
    payout,
    profit: Math.round((payout - bet.stake) * 100) / 100,
    automatic,
    settledAt: Date.now()
  };

  return true;
}

function placeBet(c, stake, auto = false) {
  if (game.phase !== "waiting") {
    return {
      ok: false,
      message: "La mise est possible uniquement pendant la préparation."
    };
  }

  if (c.currentBet && c.currentBet.status === "active") {
    return {
      ok: false,
      message: "Une mise est déjà engagée pour cette manche."
    };
  }

  if (
    !Number.isFinite(stake) ||
    stake < MIN_STAKE ||
    stake > MAX_STAKE
  ) {
    return {
      ok: false,
      message: `La mise doit être comprise entre ${MIN_STAKE} et ${MAX_STAKE} crédits.`
    };
  }

  if (stake > c.balance) {
    return {
      ok: false,
      message: "Solde virtuel insuffisant."
    };
  }

  c.balance = Math.round((c.balance - stake) * 100) / 100;
  c.totalWagered = Math.round((c.totalWagered + stake) * 100) / 100;

  c.currentBet = {
    round: game.round,
    stake,
    status: "active",
    automatic: auto,
    placedAt: Date.now()
  };

  if (auto) {
    c.auto.roundsPlaced += 1;
  }

  return { ok: true };
}

function tryAutoBets() {
  if (game.phase !== "waiting") {
    return;
  }

  for (const c of clients.values()) {
    if (!c.auto.enabled) {
      continue;
    }

    if (c.currentBet && c.currentBet.status === "active") {
      continue;
    }

    if (
      c.auto.maxRounds > 0 &&
      c.auto.roundsPlaced >= c.auto.maxRounds
    ) {
      c.auto.enabled = false;
      continue;
    }

    const stake = Math.min(
      c.auto.baseStake,
      c.auto.maxStake,
      c.balance
    );

    const result = placeBet(c, stake, true);

    if (!result.ok) {
      c.auto.enabled = false;
    }
  }
}

function beginRound() {
  game.round += 1;
  game.phase = "waiting";
  game.target = randomTarget();
  game.createdAt = Date.now();
  game.countdownEndsAt = Date.now() + COUNTDOWN_MS;
  game.startedAt = null;
  game.crashedAt = null;
  game.nextRoundAt = null;

  for (const c of clients.values()) {
    if (c.currentBet && c.currentBet.status === "active") {
      settleLoss(c);
    }
  }

  tryAutoBets();
  emitAll();

  setTimeout(startFlight, COUNTDOWN_MS);
}

function startFlight() {
  if (game.phase !== "waiting") {
    return;
  }

  game.phase = "flying";
  game.startedAt = Date.now();
  game.countdownEndsAt = null;

  emitAll();

  setTimeout(
    crashRound,
    flightDuration(game.target)
  );
}

function crashRound() {
  if (game.phase !== "flying") {
    return;
  }

  game.phase = "crashed";
  game.crashedAt = Date.now();
  game.nextRoundAt = Date.now() + NEXT_ROUND_DELAY_MS;

  for (const c of clients.values()) {
    settleLoss(c);
  }

  game.history.unshift({
    round: game.round,
    target: game.target,
    crashedAt: game.crashedAt
  });

  game.history = game.history.slice(0, 25);

  emitAll();

  setTimeout(beginRound, NEXT_ROUND_DELAY_MS);
}

// Mise à jour du multiplicateur et contrôle de l'Auto Cashout.
setInterval(() => {
  if (game.phase === "flying") {
    const current = multiplierAt();

    for (const c of clients.values()) {
      const bet = c.currentBet;

      if (
        bet &&
        bet.status === "active" &&
        bet.automatic &&
        current >= c.auto.cashoutAt
      ) {
        settleWin(c, c.auto.cashoutAt, true);
      }
    }
  }

  emitAll();
}, 100);

io.on("connection", socket => {
  socket.data.role =
    socket.handshake.auth?.role === "bot"
      ? "bot"
      : "crash";

  const rawId = String(
    socket.handshake.auth?.clientId || ""
  );

  socket.data.clientId =
    /^[a-zA-Z0-9_-]{8,80}$/.test(rawId)
      ? rawId
      : null;

  if (
    socket.data.role === "crash" &&
    !socket.data.clientId
  ) {
    socket.emit("action-error", {
      message: "Identifiant de session invalide. Rechargez la page."
    });
  }

  socket.emit(
    "state",
    stateFor(socket.data.role, socket.data.clientId)
  );

  socket.on("request-state", () => {
    socket.emit(
      "state",
      stateFor(socket.data.role, socket.data.clientId)
    );
  });

  socket.on("place-bet", ({ stake } = {}) => {
    if (
      socket.data.role !== "crash" ||
      !socket.data.clientId
    ) {
      return;
    }

    const result = placeBet(
      getClient(socket.data.clientId),
      Number(stake),
      false
    );

    if (!result.ok) {
      return sendError(socket, result.message);
    }

    emitAll();
  });

  socket.on("cashout", () => {
    if (
      socket.data.role !== "crash" ||
      !socket.data.clientId
    ) {
      return;
    }

    const c = getClient(socket.data.clientId);

    if (
      !c.currentBet ||
      c.currentBet.status !== "active"
    ) {
      return sendError(
        socket,
        "Aucune mise active à encaisser."
      );
    }

    if (game.phase !== "flying") {
      return sendError(
        socket,
        "Le retrait est disponible uniquement pendant le vol."
      );
    }

    const value = Number(multiplierAt().toFixed(2));

    if (!settleWin(c, value, false)) {
      return sendError(
        socket,
        "Retrait impossible : la manche est terminée."
      );
    }

    emitAll();
  });

  socket.on("configure-auto", (settings = {}) => {
    if (
      socket.data.role !== "crash" ||
      !socket.data.clientId
    ) {
      return;
    }

    const c = getClient(socket.data.clientId);

    const baseStake = Number(settings.baseStake);
    const maxStake = Number(settings.maxStake);
    const cashoutAt = Number(settings.cashoutAt);

    const maxRounds = Math.max(
      0,
      Math.floor(Number(settings.maxRounds) || 0)
    );

    if (
      ![baseStake, maxStake, cashoutAt].every(Number.isFinite) ||
      baseStake < MIN_STAKE ||
      maxStake < baseStake ||
      maxStake > MAX_STAKE ||
      cashoutAt < 1.01 ||
      cashoutAt > 1000 ||
      maxRounds < 0 ||
      maxRounds > 10000
    ) {
      return sendError(
        socket,
        "Paramètres Auto Bet invalides. Vérifiez les montants et le multiplicateur."
      );
    }

    c.auto = {
      ...c.auto,
      baseStake,
      maxStake,
      cashoutAt,
      maxRounds
    };

    emitAll();
  });

  socket.on("toggle-auto", ({ enabled } = {}) => {
    if (
      socket.data.role !== "crash" ||
      !socket.data.clientId
    ) {
      return;
    }

    const c = getClient(socket.data.clientId);
    c.auto.enabled = Boolean(enabled);

    if (!c.auto.enabled) {
      c.auto.roundsPlaced = 0;
    }

    emitAll();
  });

  socket.on("reset-demo", () => {
    if (
      socket.data.role !== "crash" ||
      !socket.data.clientId
    ) {
      return;
    }

    clients.set(socket.data.clientId, {
      balance: STARTING_BALANCE,
      totalWagered: 0,
      totalReturned: 0,
      wins: 0,
      losses: 0,
      currentBet: null,
      auto: {
        enabled: false,
        baseStake: 100,
        maxStake: 500,
        cashoutAt: 2,
        maxRounds: 0,
        roundsPlaced: 0
      }
    });

    emitAll();
  });
});

beginRound();

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log(`Crash Lab API active sur le port ${PORT}`);
});
