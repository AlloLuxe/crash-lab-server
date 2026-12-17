
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

app.get("/", (req, res) => {
  res.send("Crash Lab Server is running");
});

let round = 0;
let state = null;
let history = [];

const COUNTDOWN = 6000;
const PAUSE = 2500;

function generateMultiplier() {
  // Générateur aléatoire de démonstration.
  const r = Math.random();

  if (r < 0.22) {
    return +(1.05 + Math.random() * 0.65).toFixed(2);
  }

  if (r < 0.78) {
    return +(1.70 + Math.random() * 1.80).toFixed(2);
  }

  return +(3.50 + Math.random() * 5.50).toFixed(2);
}

function broadcast() {
  io.emit("game-state", state);
}

function createRound() {
  round++;

  const target = generateMultiplier();

  state = {
    round,
    target,
    phase: "waiting",
    countdownEndsAt: Date.now() + COUNTDOWN,
    startedAt: null,
    flightDuration: null,
    history: [...history]
  };

  broadcast();

  setTimeout(startFlight, COUNTDOWN);
}

function startFlight() {
  if (!state || state.phase !== "waiting") return;

  const duration = Math.max(
    1400,
    Math.min(
      12000,
      2100 * Math.log(state.target + 0.3)
    )
  );

  state.phase = "flying";
  state.startedAt = Date.now();
  state.flightDuration = duration;

  broadcast();

  setTimeout(explode, duration);
}

function explode() {
  if (!state || state.phase !== "flying") return;

  state.phase = "crashed";

  history.unshift({
    round: state.round,
    multiplier: state.target
  });

  history = history.slice(0, 30);

  state.history = [...history];

  broadcast();

  setTimeout(createRound, PAUSE);
}

io.on("connection", socket => {
  console.log("Client connected:", socket.id);

  if (state) {
    socket.emit("game-state", state);
  }

  socket.on("request-state", () => {
    if (state) {
      socket.emit("game-state", state);
    }
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected:", socket.id);
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log("Crash Lab server running on port", PORT);

  createRound();
});
